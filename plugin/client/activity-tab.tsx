import { useCallback, useEffect, useRef, useState } from "react";
import { Text } from "react-native";
import { useRpc } from "@getpaseo/plugin/client";
import { SettingsAction, SettingsCard, SettingsRow, SettingsSection } from "@getpaseo/plugin/client/ui";
import { providerLabel, quotaLabel, type ProviderMap } from "../shared/catalog";
import { ACTIVITY_DAYS, CORRECTION_MESSAGES, type Activity } from "../shared/activity";
import { clearActivity, readActivity } from "../shared/rpc";
import { type Theme } from "./parts";

const METHOD_LABELS: Record<Activity["methods"][number]["method"], string> = {
  keyword: "A keyword",
  pattern: "A pattern",
  classifier: "The classifier",
  default: "The default tier",
  unrecorded: "Not recorded",
};

const FAILURE_LABELS: Record<Activity["classifier"]["failures"][number]["failure"], string> = {
  timeout: "Took too long",
  quota: "Out of quota",
  error: "Provider error",
  "no-reply": "Empty answer",
  "bad-reply": "Unusable answer",
  unavailable: "Model not available",
};

/** "0.8 s", "42 s", "3 min 5 s", "2 h 10 min". */
export function duration(ms: number): string {
  if (ms < 9_950) return `${(ms / 1000).toFixed(1)} s`;
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds} s`;
  if (seconds < 3_600) return `${Math.floor(seconds / 60)} min${seconds % 60 ? ` ${seconds % 60} s` : ""}`;
  const minutes = Math.round(seconds / 60);
  return `${Math.floor(minutes / 60)} h${minutes % 60 ? ` ${minutes % 60} min` : ""}`;
}

const day = (at: string) => new Date(at).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
const moment = (at: string) => new Date(at).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const corrected = ({ up, down }: { up: number; down: number }) => `Corrected up ${up}, down ${down}`;

type Loaded = { data: Activity | null; error: string | null };

/** A second press this soon is a double-click on Clear, not an answer to the question it brought up. */
const CONFIRM_AFTER_MS = 800;

/** `revision` is that of the saved settings: tier names and order come from them. */
export function ActivityTab({ theme, revision, providers }: { theme: Theme; revision: unknown; providers: ProviderMap | null }) {
  const read = useRpc(readActivity);
  const clear = useRpc(clearActivity);
  const [{ data, error }, setLoaded] = useState<Loaded>({ data: null, error: null });
  const [busy, setBusy] = useState(true);
  const [confirming, setConfirming] = useState(false);
  const askedAt = useRef(0);
  const live = useRef(true);
  /** The newest read; an older one that answers later is dropped. */
  const latest = useRef(0);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);

  const load = useCallback(
    async (clearFirst = false) => {
      const request = ++latest.current;
      const now = () => live.current && latest.current === request;
      setBusy(true);
      let doing = "clear";
      try {
        if (clearFirst) await clear({});
        doing = "read";
        const next = await read({});
        if (now()) setLoaded({ data: next, error: null });
      } catch (failure) {
        // What was already shown stays, with the reason it is not newer.
        const reason = failure instanceof Error ? failure.message : String(failure);
        if (now()) setLoaded((current) => ({ ...current, error: `Could not ${doing} the routing log: ${reason}` }));
      } finally {
        if (now()) setBusy(false);
      }
    },
    [read, clear],
  );
  // Read when the tab opens and when the settings are saved, such as a tier just renamed; Refresh reads again.
  const loadedFor = useRef<{ revision: unknown } | null>(null);
  useEffect(() => {
    if (loadedFor.current && loadedFor.current.revision === revision) return;
    loadedFor.current = { revision };
    void load();
  }, [load, revision]);
  useEffect(() => {
    if (!confirming) return;
    const done = setTimeout(() => setConfirming(false), 6000);
    return () => clearTimeout(done);
  }, [confirming]);

  const period = data?.since ? `Since ${day(data.since)}, when the log starts` : `The last ${ACTIVITY_DAYS} days`;
  return (
    <>
      <SettingsSection title="Activity" testID="auto-router-activity">
        <SettingsCard>
          <SettingsAction
            label={data ? (data.empty ? "Nothing recorded yet" : period) : busy ? "Loading activity…" : "Activity is not available"}
            hint={data?.empty ? "Send a chat to Auto, then come back to see what it chose." : "Counted from the routing log on your daemon, which holds no message text."}
            error={error}
            actionLabel="Refresh"
            disabled={busy}
            onPress={() => void load()}
            testID="auto-router-activity-period"
          />
        </SettingsCard>
      </SettingsSection>
      {data && !data.empty ? <Figures data={data} theme={theme} providers={providers} /> : null}
      {data && !data.empty ? (
        <SettingsSection title="Routing log">
          <SettingsCard>
            <SettingsAction
              label={confirming ? "Clear all recorded activity?" : "Clear activity"}
              hint={confirming ? "This deletes the routing log from your daemon. Press again to confirm." : "Deletes the routing log. Your tiers and chats stay as they are."}
              actionLabel={confirming ? "Confirm clear" : "Clear"}
              disabled={busy}
              onPress={() => {
                if (!confirming) askedAt.current = Date.now();
                else if (Date.now() - askedAt.current < CONFIRM_AFTER_MS) return;
                setConfirming(!confirming);
                if (confirming) void load(true);
              }}
              testID="auto-router-activity-clear"
            />
          </SettingsCard>
        </SettingsSection>
      ) : null}
    </>
  );
}

function Figures({ data, theme, providers }: { data: Activity; theme: Theme; providers: ProviderMap | null }) {
  const chats = data.quotas.reduce((sum, item) => sum + item.chats, 0);
  const { classifier } = data;
  return (
    <>
      <SettingsSection
        title="By tier"
        info={`A correction is your first move to another tier within ${CORRECTION_MESSAGES} messages of Auto's choice. A later move to a harder tier counts as work that grew. Both count for the tier you left.`}
      >
        <SettingsCard>
          {data.tiers.map((tier, index) => (
            <SettingsRow
              key={tier.key}
              label={tier.removed ? `${tier.name} · removed` : tier.name}
              hint={[
                `Chosen ${tier.chosen}`,
                corrected(tier),
                `Work grew ${tier.grew}`,
                `Failed turns ${tier.failed}`,
                `Stopped turns ${tier.stopped}`,
                ...(tier.interrupted ? [`Interrupted turns ${tier.interrupted}`] : []),
                tier.typicalMs === null ? "Turn time not recorded" : `Typical turn ${duration(tier.typicalMs)}`,
              ].join(" · ")}
              testID={`auto-router-activity-tier-${index}`}
            />
          ))}
        </SettingsCard>
      </SettingsSection>

      {data.quotas.length ? (
        <SettingsSection title="By quota" info="Counts each chat that started on a quota or moved to it. Antigravity has two quotas.">
          <SettingsCard>
            {data.quotas.map((item) => (
              <SettingsRow
                key={item.quota}
                label={quotaLabel(providers, item.quota)}
                hint={`${item.chats} chat${item.chats === 1 ? "" : "s"} · ${Math.round((item.chats / chats) * 100)}%`}
                testID={`auto-router-activity-quota-${item.quota}`}
              />
            ))}
          </SettingsCard>
        </SettingsSection>
      ) : null}

      {data.outages.length ? (
        <SettingsSection title="Outages" info="Messages a provider could not finish because it was overloaded or had a server error, and what came next.">
          <SettingsCard>
            {data.outages.map((item) => (
              <SettingsRow
                key={item.provider}
                label={providerLabel(providers, item.provider)}
                hint={`${item.total} outage${item.total === 1 ? "" : "s"} · Continued on another model ${item.moved} · Tried again ${item.retried} · Stopped ${item.stopped}`}
                testID={`auto-router-activity-outage-${item.provider}`}
              />
            ))}
          </SettingsCard>
        </SettingsSection>
      ) : null}

      {data.left.length ? (
        <SettingsSection title="Chats moved off Auto" info="Chats you moved from Auto to a provider of your own choice, and how many came back to Auto later.">
          <SettingsCard>
            {data.left.map((item) => (
              <SettingsRow
                key={item.provider}
                label={`To ${providerLabel(providers, item.provider)}`}
                hint={`Moved ${item.chats} · Came back ${item.returned}`}
                testID={`auto-router-activity-left-${item.provider}`}
              />
            ))}
          </SettingsCard>
        </SettingsSection>
      ) : null}

      <SettingsSection title="How the tier was chosen">
        <SettingsCard>
          {data.methods.map((item) => (
            <SettingsRow
              key={item.method}
              label={METHOD_LABELS[item.method]}
              hint={item.method === "unrecorded" ? `Chosen ${item.chosen} · from before version 1.4` : `Chosen ${item.chosen} · ${corrected(item)}`}
              testID={`auto-router-activity-method-${item.method}`}
            />
          ))}
        </SettingsCard>
      </SettingsSection>

      {data.builds > 0 ? (
        <SettingsSection title="After planning">
          <SettingsCard>
            <SettingsRow label="Plans built on the build tier" hint={String(data.builds)} testID="auto-router-activity-builds" />
          </SettingsCard>
        </SettingsSection>
      ) : null}

      {data.reviews.length || data.reviewsSkipped ? (
        <SettingsSection title="Reviews" info="By who made the reviewing model. Sent and dismissed count what you did with the findings.">
          <SettingsCard>
            {data.reviews.map((item) => (
              <SettingsRow
                key={item.maker}
                label={item.maker}
                hint={[
                  `With findings ${item.findings}`,
                  `None found ${item.clean}`,
                  ...(item.unclear ? [`Unclear answer ${item.unclear}`] : []),
                  `Failed ${item.failed}`,
                  `Sent to builder ${item.sent}`,
                  `Dismissed ${item.dismissed}`,
                  ...(item.typicalMs === null ? [] : [`Typical review ${duration(item.typicalMs)}`]),
                ].join(" · ")}
                testID={`auto-router-activity-review-${item.maker}`}
              />
            ))}
            {data.reviewsSkipped ? <SettingsRow label="Not run" hint={`${data.reviewsSkipped} · The chat says why, such as no other maker's model with room`} testID="auto-router-activity-reviews-skipped" /> : null}
          </SettingsCard>
        </SettingsSection>
      ) : null}

      <SettingsSection title="Classifier">
        <SettingsCard>
          {classifier.on || classifier.answered + classifier.failed + classifier.skipped > 0 ? (
            <>
              <SettingsRow
                label={classifier.on ? "Answers" : "Answers, before it was turned off"}
                hint={[
                  `Answered ${classifier.answered}`,
                  `Failed ${classifier.failed}`,
                  `Skipped checks ${classifier.skipped}`,
                  ...(classifier.typicalMs === null ? [] : [`Typical answer ${duration(classifier.typicalMs)}`]),
                ].join(" · ")}
                testID="auto-router-activity-classifier"
              />
              {classifier.failures.length ? (
                <SettingsRow label="Why it failed" hint={classifier.failures.map(({ failure, times }) => `${FAILURE_LABELS[failure]} ${times}`).join(" · ")} testID="auto-router-activity-classifier-failures" />
              ) : null}
              <SettingsRow label="Offers to move to a harder tier" hint={`Accepted ${classifier.accepted} · Declined ${classifier.declined}`} testID="auto-router-activity-offers" />
              <SettingsRow label="Offers to move to an easier tier" hint={`Accepted ${classifier.easierAccepted} · Declined ${classifier.easierDeclined}`} testID="auto-router-activity-easier" />
              <SettingsRow label="Thinking raised for harder messages" hint={String(data.thinkingRaised)} testID="auto-router-activity-thinking" />
            </>
          ) : (
            <SettingsRow label="Off" hint="Pick a classifier model on Overview to use one." testID="auto-router-activity-classifier" />
          )}
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Recent corrections">
        <SettingsCard>
          {data.corrections.length === 0 ? <SettingsRow label="None" hint="You have not moved a chat soon after Auto chose its tier." testID="auto-router-activity-corrections-none" /> : null}
          {data.corrections.map((item, index) => (
            <SettingsRow
              key={`${item.at}-${index}`}
              label={`${item.from} → ${item.to}`}
              hint={`${item.direction === "up" ? "Up" : "Down"} · Auto chose ${item.from} by ${item.keyword ? `the keyword “${item.keyword}”` : METHOD_LABELS[item.method].toLowerCase()}`}
              testID={`auto-router-activity-correction-${index}`}
            >
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>{moment(item.at)}</Text>
            </SettingsRow>
          ))}
        </SettingsCard>
      </SettingsSection>
    </>
  );
}
