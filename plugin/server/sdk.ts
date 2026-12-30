/**
 * What newer Paseo hosts can do. Auto supports 0.19, whose SDK its types come from; `cancel` and
 * `delete`, `applyConfig` and `update` came in 0.23. The host is asked each time, so no version
 * number is compared.
 */
import type { AgentHandle } from "./types";

type NewerHandle = AgentHandle & {
  /** Stops the running turn and leaves the session open. */
  cancel?(): Promise<void>;
  /** Removes the agent and its history for good. */
  delete?(): Promise<void>;
  /** Changes a session's model and settings in place. */
  applyConfig?(patch: ConfigPatch, options?: { expectedProvider?: string }): Promise<unknown>;
  update?(patch: { title?: string; labels?: Record<string, string> }): Promise<unknown>;
};

/** Model and thinking are always named together: null means the provider's default. */
export interface ConfigPatch {
  model: string | null;
  thinkingOptionId: string | null;
  modeId?: string;
  options?: Record<string, unknown>;
}

/** True when the host can change an open session's model. */
export const canConfigure = (handle: AgentHandle) => typeof (handle as NewerHandle).applyConfig === "function";

/**
 * Changes a session's model and settings and keeps its conversation. Claude rejects an unknown
 * thinking level after it has already changed the model, so after any error, or a host that ended up
 * elsewhere, the earlier settings are put back. Throws when the change did not hold.
 */
export async function reconfigure(handle: AgentHandle, provider: string, next: ConfigPatch, before: ConfigPatch): Promise<void> {
  const newer = handle as NewerHandle;
  try {
    await newer.applyConfig!(next, { expectedProvider: provider });
    const agent = (await handle.refresh())?.agent;
    if (!agent || (next.model && agent.model !== next.model) || (next.thinkingOptionId && agent.thinkingOptionId !== next.thinkingOptionId)) {
      throw new Error("the change did not take effect");
    }
  } catch (error) {
    await newer.applyConfig!(before, { expectedProvider: provider }).catch(() => undefined);
    throw error;
  }
}

/** Renames an agent and updates its labels, as far as the host can. */
export async function relabel(handle: AgentHandle, title: string, labels: Record<string, string>): Promise<void> {
  await (handle as NewerHandle).update?.({ title, labels }).catch(() => undefined);
}

/** True when the host can delete agents. */
export const canDelete = (handle: AgentHandle) => typeof (handle as NewerHandle).delete === "function";

/**
 * When a provider acknowledges a cancel but its turn does not end, the host waits 2 s, then marks the
 * turn canceled itself and `cancel` resolves as usual. The provider can still be working then, and
 * refuse the next message. Only the time taken tells, so a cancel this slow is not trusted.
 */
const TRUSTED_CANCEL_MS = 1_500;

/** Stops an agent's running turn. Without a cancel that surely worked, a reload closes and reopens its session. */
export async function stopTurn(handle: AgentHandle): Promise<void> {
  const newer = handle as NewerHandle;
  if (typeof newer.cancel === "function") {
    const started = performance.now();
    try {
      await newer.cancel();
      if (performance.now() - started < TRUSTED_CANCEL_MS) return;
    } catch {
      // The reload below stops the turn too.
    }
  }
  await handle.reload();
}

/**
 * Removes a classifier helper, also one still answering. Only for helpers: a delegate holds the
 * user's work and is archived, never deleted.
 */
export async function removeHelper(handle: AgentHandle): Promise<void> {
  const newer = handle as NewerHandle;
  if (typeof newer.delete === "function") {
    try {
      await newer.delete();
      return;
    } catch {
      // Archiving below at least stops it and takes it off the lists.
    }
  }
  await handle.archive();
}
