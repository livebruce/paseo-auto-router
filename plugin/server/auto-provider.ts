import { randomUUID } from "node:crypto";
import {
  negotiateProviderCapabilities,
  ProviderEventSchema,
  type ProviderContent,
  type ProviderEvent,
  type ProviderInput,
  type ProviderPermissionRequest,
  type ProviderRegistration,
  type ProviderTimelineItem,
} from "@getpaseo/plugin/server/provider";
import { z } from "zod";
import { AUTO_PROVIDER_ID, type RoutingValues } from "../shared/settings";
import { buildHandoff, type HandoffEntry } from "./handoff";
import { TimelineRelay } from "./relay";
import { firstRunCandidates, isUnconfigured, parseReroute, planRoutes, type RoutePlan } from "./routing";
import type { AgentHandle, DelegatePermission, PaseoApi, SendAttachment } from "./types";

/** Set by the plugin's `agent.open.before` hook so the provider knows which Paseo agent it serves. */
export const AGENT_ID_ENV = "AUTO_ROUTER_AGENT_ID";
const MODEL_ID = "auto";
const MODEL_LABEL = "Auto";
const HANDOFF_TAIL = 80;
const CONTINUE_PROMPT = "Continue the conversation from the handoff summary.";

const BindingSchema = z.object({ target: z.string(), reason: z.string(), delegateId: z.string() });
const PersistedSchema = z.object({ key: z.string(), binding: BindingSchema.optional() });
type Binding = z.infer<typeof BindingSchema>;
type Persisted = z.infer<typeof PersistedSchema>;
type Input<T extends ProviderInput["type"]> = Extract<ProviderInput, { type: T }>;

interface Turn {
  id: string;
  delegate?: AgentHandle;
  dispatched: boolean;
  sawStart: boolean;
  canceled: boolean;
  permissions: Set<string>;
  unsubscribe?: () => void;
  unshownKinds: Set<string>;
}

interface Session {
  id: string;
  agentId?: string;
  cwd: string;
  title?: string;
  state: Persisted;
  active?: Turn;
}

interface Work {
  text: string;
  images: Array<{ data: string; mimeType: string }>;
  attachments: SendAttachment[];
  /** Present for `/reroute`; `target` and `instructions` are parsed once providers are known. */
  reroute?: { args: string; target?: string; instructions: string };
}

export interface AutoProviderDependencies {
  host(): PaseoApi;
  readSettings(): Promise<RoutingValues>;
}

function agentIdOf(session: Session): string {
  if (!session.agentId) throw new Error("Auto could not identify its Paseo agent");
  return session.agentId;
}

export function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Maps a delegate permission onto the Auto chat. A request the provider schema rejects still
 * reaches the user in a reduced form, so the delegate never waits on a card nobody can see.
 */
export function mapPermission(request: DelegatePermission): ProviderPermissionRequest {
  const { provider: _provider, ...rest } = request as DelegatePermission & { provider?: unknown };
  const full = ProviderEventSchema.safeParse({
    type: "session.permission",
    sessionId: "mapping",
    request: JSON.parse(JSON.stringify(rest)),
  });
  if (full.success && full.data.type === "session.permission") return full.data.request;
  return {
    id: request.id,
    name: request.name,
    kind: request.kind,
    title: request.title ?? `Allow ${request.name}?`,
    description: [request.description, "Auto could not show every detail. Open the delegate chat for the full request."]
      .filter(Boolean)
      .join("\n\n"),
  };
}

export function splitContent(content: readonly ProviderContent[]): Omit<Work, "reroute"> {
  const text: string[] = [];
  const images: Work["images"] = [];
  const attachments: SendAttachment[] = [];
  for (const block of content) {
    // A text attachment shares `type: "text"` with plain text; only the attachment has a MIME type.
    if (block.type === "text" && !("mimeType" in block)) text.push(block.text);
    else if (block.type === "image") images.push({ data: block.data, mimeType: block.mimeType });
    else attachments.push(block as SendAttachment);
  }
  return { text: text.join("\n"), images, attachments };
}

export function createAutoProvider(deps: AutoProviderDependencies): ProviderRegistration {
  return {
    id: AUTO_PROVIDER_ID,
    label: "Auto",
    description: "Sends each chat to a provider chosen by your routing rules and keeps it there.",
    icon: "icon.svg",
    async connect(request) {
      const capabilities = negotiateProviderCapabilities(request.capabilities, [
        "prompt.message",
        "prompt.image",
        "prompt.command",
        "session.persistence",
        "session.can_stop_runtime",
        "permission",
      ]);
      const sessions = new Map<string, Session>();
      const listeners = new Set<(event: ProviderEvent) => void>();
      const emit = (event: ProviderEvent) => {
        for (const listener of listeners) listener(event);
      };

      function row(session: Session, item: ProviderTimelineItem, turn?: Turn) {
        const checked = ProviderEventSchema.safeParse({ type: "timeline.item", sessionId: session.id, item });
        if (checked.success) {
          emit(checked.data);
          return;
        }
        if (turn?.unshownKinds.has(item.type)) return;
        turn?.unshownKinds.add(item.type);
        emit({
          type: "timeline.item",
          sessionId: session.id,
          item: {
            id: `${item.id}:unshown`,
            type: "notification",
            level: "warning",
            message: `Auto could not show a ${item.type.replace(/_/g, " ")} row from the delegate. Open the delegate chat to see it.`,
          },
        });
      }

      function note(session: Session, turn: Turn, key: string, level: "info" | "warning", message: string) {
        row(session, { id: `auto:${turn.id}:${key}`, type: "notification", level, message });
      }

      function persist(session: Session) {
        emit({ type: "session.persistence", sessionId: session.id, persistence: { version: 1, data: session.state } });
      }

      function finish(session: Session, turn: Turn, state: "completed" | "canceled" | "failed", message?: string) {
        if (session.active !== turn) return;
        session.active = undefined;
        turn.unsubscribe?.();
        for (const permissionId of turn.permissions) {
          emit({ type: "session.permission_resolved", sessionId: session.id, permissionId });
        }
        emit({
          type: "session.turn",
          sessionId: session.id,
          turnId: turn.id,
          state,
          ...(message ? { error: { message } } : {}),
        });
      }

      function open(input: Input<"session.open">) {
        // Paseo also opens sessions with no agent, such as to list a draft's composer controls.
        const agentId = input.config.env?.[AGENT_ID_ENV];
        const stored = PersistedSchema.safeParse(input.persistence?.data);
        const session: Session = {
          id: input.sessionId,
          agentId,
          cwd: input.config.cwd,
          title: input.config.title,
          state: stored.success ? stored.data : { key: randomUUID() },
        };
        sessions.set(input.sessionId, session);
        emit({
          type: "session.opened",
          requestId: input.requestId,
          sessionId: input.sessionId,
          cwd: input.config.cwd,
          capabilities,
          restoration: "core",
          persistence: { version: 1, data: session.state },
        });
        emit({
          type: "session.config",
          sessionId: input.sessionId,
          config: { model: MODEL_ID, models: [{ id: MODEL_ID, label: MODEL_LABEL }], modes: [], thinkingOptions: [] },
        });
        if (capabilities.includes("prompt.command")) {
          emit({
            type: "session.commands",
            sessionId: input.sessionId,
            commands: [
              {
                name: "reroute",
                description: "Move this chat to another provider with a handoff summary",
                argumentHint: "[provider/model] [instructions]",
              },
            ],
          });
        }
        // Paseo owns the Auto chat's history, so there is nothing to replay.
        emit({ type: "session.ready", requestId: input.requestId, sessionId: input.sessionId });
      }

      async function knownProviders(api: PaseoApi) {
        try {
          const snapshot = await api.providers.snapshot();
          return new Map(snapshot.entries.map((entry) => [entry.provider, entry]));
        } catch {
          return null;
        }
      }

      /** Paseo creates agents from `provider/model`; a bare provider target uses its default model. */
      async function resolveModel(
        api: PaseoApi,
        target: string,
        known: ReadonlyArray<{ id: string; isDefault?: boolean; isSelectable?: boolean }> | undefined,
      ): Promise<string> {
        if (target.includes("/")) return target;
        const models = known?.length ? known : ((await api.providers.listModels(target)).models ?? []);
        const selectable = models.filter((model) => model.isSelectable !== false);
        const model = selectable.find((candidate) => candidate.isDefault) ?? selectable[0];
        if (!model) throw new Error(`${target} reports no model to use`);
        return `${target}/${model.id}`;
      }

      async function startDelegate(api: PaseoApi, session: Session, turn: Turn, plan: RoutePlan) {
        const skipped = [...plan.skipped];
        const providers = await knownProviders(api);
        for (const candidate of plan.candidates) {
          if (turn.canceled) return null;
          const entry = providers?.get(candidate.provider);
          if (providers && !entry) {
            skipped.push({ target: candidate.target, reason: "provider not found" });
            continue;
          }
          if (entry?.enabled === false) {
            skipped.push({ target: candidate.target, reason: "provider disabled" });
            continue;
          }
          if (entry?.status === "unavailable" || entry?.status === "error") {
            skipped.push({ target: candidate.target, reason: entry.error ? `unavailable: ${entry.error}` : "unavailable" });
            continue;
          }
          try {
            const config = await resolveModel(api, candidate.target, entry?.models);
            // No prompt goes with creation, so a failure here cannot have delivered the message.
            const handle = await api.agents.create({
              parent: agentIdOf(session),
              cwd: session.cwd,
              title: `Auto · ${candidate.target}`,
              idempotencyKey: `${session.state.key}:${turn.id}:${candidate.target}`,
              config: { provider: config },
            });
            return { handle, candidate, skipped };
          } catch (error) {
            skipped.push({ target: candidate.target, reason: `failed to start: ${describeError(error)}` });
          }
        }
        if (turn.canceled) return null;
        if (plan.candidates.length === 0 && skipped.length === 0) {
          throw new Error("Auto has no route. Set a default target in Settings → Plugins → Auto router.");
        }
        throw new Error(`No route could start. ${skipped.map((item) => `${item.target}: ${item.reason}`).join("; ")}`);
      }

      async function handoffFor(
        api: PaseoApi,
        session: Session,
        values: RoutingValues,
        fromTarget: string | null,
        toTarget: string,
        currentText: string,
      ): Promise<SendAttachment | null> {
        const page = await api.agents.ref(agentIdOf(session)).timeline.refetch({ direction: "tail", limit: HANDOFF_TAIL });
        const entries = page.entries.map(({ item }) => item as HandoffEntry);
        // The current message reaches the delegate as its prompt, not as history.
        const last = entries.at(-1);
        if (last?.type === "user_message" && last.text?.trim() === currentText.trim()) entries.pop();
        const handoff = buildHandoff({
          entries,
          hasOlder: page.hasOlder,
          fromTarget,
          toTarget,
          title: session.title,
          cwd: session.cwd,
          budgetChars: values.handoffBudgetChars,
        });
        if (!handoff) return null;
        return { type: "text", mimeType: "text/plain", title: "Auto handoff", text: handoff.text } as SendAttachment;
      }

      async function resolveDelegate(api: PaseoApi, session: Session, turn: Turn, work: Work) {
        const values = await deps.readSettings();
        const previous = session.state.binding;
        if (previous && !work.reroute) {
          if (work.images.length > 0 && values.textOnlyTargets.includes(previous.target)) {
            throw new Error(
              `This chat runs on ${previous.target}, which is set as text-only. Remove the image, or use /reroute to move the chat to a provider that reads images.`,
            );
          }
          const handle = api.agents.ref(previous.delegateId);
          // Only a missing or archived delegate is replaced; any other failure is shown to the user.
          const refreshed = await handle.refresh().catch((error: unknown) => {
            if (/not found|unknown agent/i.test(describeError(error))) return null;
            throw error;
          });
          if (refreshed && !refreshed.agent.archivedAt) return { handle, binding: previous, handoff: null };
          note(
            session,
            turn,
            "lost",
            "warning",
            `The ${previous.target} delegate is no longer available. Auto is starting a new one with a handoff summary.`,
          );
        }

        const routingText = work.reroute ? work.reroute.instructions : work.text;
        const plan = planRoutes(values, routingText, {
          hasImages: work.images.length > 0,
          exclude: work.reroute ? previous?.target : undefined,
          explicit: work.reroute?.target,
        });
        const firstRun = isUnconfigured(values) && plan.candidates.length === 0;
        if (firstRun) {
          const providers = await knownProviders(api);
          plan.candidates.push(...firstRunCandidates([...(providers?.values() ?? [])]));
          if (plan.candidates.length === 0) {
            throw new Error(
              "Auto has no routes and no provider is available. Enable a provider in Settings → Providers, then set a default target in Settings → Plugins → Auto router.",
            );
          }
        }
        const started = await startDelegate(api, session, turn, plan);
        if (!started) return null;
        const binding: Binding = {
          target: started.candidate.target,
          reason: started.candidate.reason,
          delegateId: started.handle.id,
        };
        session.state = { ...session.state, binding };
        persist(session);
        const skippedText = started.skipped.length
          ? ` Skipped ${started.skipped.map((item) => `${item.target} (${item.reason})`).join(", ")}.`
          : "";
        note(session, turn, "route", "info", `Auto → ${binding.target} · ${binding.reason}.${skippedText}`);
        if (firstRun) {
          note(session, turn, "setup", "warning", "Choose where Auto sends chats in Settings → Plugins → Auto router.");
        }

        const handoff = previous
          ? await handoffFor(api, session, values, previous.target, binding.target, work.reroute ? `/reroute ${work.reroute.args}` : work.text).catch((error: unknown) => {
              note(session, turn, "handoff", "warning", `Auto could not build a handoff summary: ${describeError(error)}`);
              return null;
            })
          : null;
        return { handle: started.handle, binding, handoff };
      }

      async function runTurn(session: Session, turn: Turn, work: Work) {
        try {
          const api = deps.host();
          if (work.reroute) {
            const providers = await knownProviders(api);
            work = { ...work, reroute: { args: work.reroute.args, ...parseReroute(work.reroute.args, new Set(providers?.keys() ?? [])) } };
          }
          const resolved = await resolveDelegate(api, session, turn, work);
          if (!resolved || session.active !== turn) return;
          const delegate = resolved.handle;
          turn.delegate = delegate;
          const relay = new TimelineRelay(`delegate:${turn.id}`);
          const subscription = delegate.timeline.subscribe(({ event }) => {
            if (session.active !== turn || !turn.dispatched) return;
            switch (event.type) {
              case "timeline": {
                const item = relay.accept(event.item);
                if (item) row(session, item, turn);
                return;
              }
              case "turn_started":
                turn.sawStart = true;
                return;
              case "permission_requested": {
                const request = mapPermission(event.request);
                turn.permissions.add(request.id);
                emit({ type: "session.permission", sessionId: session.id, request });
                return;
              }
              case "permission_resolved":
                turn.permissions.delete(event.requestId);
                emit({ type: "session.permission_resolved", sessionId: session.id, permissionId: event.requestId });
                return;
              // A terminal event before this turn started belongs to the delegate's previous turn.
              case "turn_completed":
                if (turn.sawStart) finish(session, turn, "completed");
                return;
              case "turn_canceled":
                if (turn.sawStart) finish(session, turn, "canceled");
                return;
              case "turn_failed":
                finish(session, turn, "failed", event.error);
                return;
              case "subscription_restored":
                note(session, turn, `restored:${randomUUID()}`, "warning", "Auto reconnected to the delegate. Some output may be missing here; the delegate chat has all of it.");
                return;
              case "error":
                finish(session, turn, "failed", `Auto lost the delegate stream: ${event.error}`);
                return;
            }
          });
          turn.unsubscribe = subscription;
          await subscription.ready;
          if (session.active !== turn) return;
          const instructions = work.reroute ? work.reroute.instructions || CONTINUE_PROMPT : work.text;
          const attachments = resolved.handoff ? [...work.attachments, resolved.handoff] : work.attachments;
          turn.dispatched = true;
          // From here the delegate may have the message, so no other delegate is tried.
          await delegate.send(instructions, {
            messageId: turn.id,
            ...(work.images.length ? { images: work.images } : {}),
            ...(attachments.length ? { attachments } : {}),
          });
        } catch (error) {
          finish(session, turn, "failed", describeError(error));
        }
      }

      function prompt(input: Input<"session.prompt">) {
        const { sessionId, prompt: message } = input;
        const session = sessions.get(sessionId);
        const reject = (reason: string) =>
          emit({
            type: "session.prompt_result",
            sessionId,
            clientMessageId: message.clientMessageId,
            result: { type: "failed", error: { message: reason } },
          });
        if (!session) return reject("Auto session is not open");
        if (!session.agentId) return reject("Auto could not identify its Paseo agent. Reload the auto-router plugin and try again.");
        if (session.active) return reject("Auto is still working on the previous message");

        let work: Work;
        let shownText: string;
        if (message.input.type === "command") {
          if (message.input.name !== "reroute") return reject(`Auto has no /${message.input.name} command`);
          work = { text: "", images: [], attachments: [], reroute: { args: message.input.arguments, instructions: "" } };
          shownText = `/reroute ${message.input.arguments}`.trim();
        } else {
          work = splitContent(message.input.content);
          shownText = work.text;
        }

        const turn: Turn = {
          id: message.clientMessageId,
          dispatched: false,
          sawStart: false,
          canceled: false,
          permissions: new Set(),
          unshownKinds: new Set(),
        };
        session.active = turn;
        row(session, { id: `user:${turn.id}`, type: "user_message", text: shownText, clientMessageId: turn.id });
        emit({ type: "session.prompt_result", sessionId, clientMessageId: turn.id, result: { type: "turn", turnId: turn.id } });
        emit({ type: "session.turn", sessionId, turnId: turn.id, state: "started" });
        void runTurn(session, turn, work);
      }

      async function interrupt(input: Input<"session.interrupt">) {
        const session = sessions.get(input.sessionId);
        const turn = session?.active;
        if (session && turn) {
          turn.canceled = true;
          if (turn.dispatched && turn.delegate) {
            // The SDK has no interrupt; reload stops the running turn and reopens the delegate.
            await turn.delegate.reload().catch((error: unknown) => {
              note(session, turn, "stop", "warning", `Auto could not stop the delegate: ${describeError(error)}`);
            });
          }
          finish(session, turn, "canceled");
        }
        emit({ type: "request.completed", requestId: input.requestId });
      }

      async function dispatch(input: ProviderInput) {
        switch (input.type) {
          case "catalog":
            emit({
              type: "catalog",
              requestId: input.requestId,
              catalog: {
                models: [{ id: MODEL_ID, label: MODEL_LABEL, description: "Routes each chat with your Auto rules", isDefault: true }],
                modes: [],
                defaultModel: MODEL_ID,
              },
            });
            return;
          case "sessions":
            emit({ type: "sessions", requestId: input.requestId, sessions: [] });
            return;
          case "session.open":
            open(input);
            return;
          case "session.prompt":
            prompt(input);
            return;
          case "session.permission": {
            const delegate = sessions.get(input.sessionId)?.active?.delegate;
            if (!delegate) return;
            await delegate.respondToPermission({ requestId: input.permissionId, response: input.response });
            return;
          }
          case "session.interrupt":
            await interrupt(input);
            return;
          case "session.can_stop_runtime":
            emit({
              type: "session.can_stop_runtime",
              requestId: input.requestId,
              sessionId: input.sessionId,
              canStop: !sessions.get(input.sessionId)?.active,
            });
            return;
          case "session.close": {
            const session = sessions.get(input.sessionId);
            const turn = session?.active;
            if (session && turn) {
              if (turn.dispatched && turn.delegate) void turn.delegate.reload().catch(() => undefined);
              finish(session, turn, "canceled", "Auto closed while the delegate was working");
            }
            sessions.delete(input.sessionId);
            emit({ type: "session.closed", sessionId: input.sessionId });
            emit({ type: "request.completed", requestId: input.requestId });
            return;
          }
          default:
            if ("requestId" in input) {
              emit({ type: "request.failed", requestId: input.requestId, error: { message: `Auto does not support ${input.type}` } });
            }
        }
      }

      return {
        version: 1,
        capabilities,
        async send(input) {
          void dispatch(input).catch((error: unknown) => {
            if ("requestId" in input) {
              emit({ type: "request.failed", requestId: input.requestId, error: { message: describeError(error) } });
            }
          });
        },
        onEvent(listener) {
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
          };
        },
        async close() {
          for (const session of sessions.values()) session.active?.unsubscribe?.();
          sessions.clear();
          listeners.clear();
        },
      };
    },
  };
}
