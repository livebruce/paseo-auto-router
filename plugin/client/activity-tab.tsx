import { useCallback, useEffect, useRef, useState } from "react";
import { Text } from "react-native";
import { useRpc } from "@getpaseo/plugin/client";
import { SettingsAction, SettingsCard, SettingsRow, SettingsSection } from "@getpaseo/plugin/client/ui";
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

export function ActivityTab({ theme }: { theme: Theme }) {
  const read = useRpc(readActivity);
  const clear = useRpc(clearActivity);
  const [{ data, error }, setLoaded] = useState<Loaded>({ data: null, error: null });
  const [busy, setBusy] = useState(true);
  const [confirming, setConfirming] = useState(false);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);

  const load = useCallback(
    async (first?: () => Promise<unknown>) => {
      setBusy(true);
      try {
        await first?.();
        const next = await read({});
        if (live.current) setLoaded({ data: next, error: null });
      } catch (failure) {
        // What was already shown stays, with the reason it is not newer.
        if (live.current) setLoaded((current) => ({ ...current, error: failure instanceof Error ? failure.message : String(failure) }));
      } finally {
        if (live.current) setBusy(false);
      }
    },
    [read],
  );
  // Read once, when the tab opens; Refresh reads again.
  const opened = useRef(false);
  useEffect(() => {
    if (opened.current) return;
    opened.current = true;
    void load();
  }, [load]);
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
            error={error ? `Could not read the routing log: ${error}` : null}
            actionLabel="Refresh"
            disabled={busy}
            onPress={() => void load()}
            testID="auto-router-activity-period"
          />
        </SettingsCard>
      </SettingsSection>
      {data && !data.empty ? <Figures data={data} theme={theme} /> : null}
      {data && !data.empty ? (
        <SettingsSection title="Routing log">
          <SettingsCard>
            <SettingsAction
              label={confirming ? "Clear all recorded activity?" : "Clear activity"}
              hint={confirming ? "This deletes the routing log from your daemon. Press again to confirm." : "Deletes the routing log. Your tiers and chats stay as they are."}
              actionLabel={confirming ? "Confirm clear" : "Clear"}
              disabled={busy}
              onPress={() => {
                setConfirming(!confirming);
                if (confirming) void load(() => clear({}));
              }}
              testID="auto-router-activity-clear"
            />
          </SettingsCard>
        </SettingsSection>
      ) : null}
    </>
  );
}

function Figures({ data, theme }: { data: Activity; theme: Theme }) {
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
                tier.typicalMs === null ? "Turn time not recorded" : `Typical turn ${duration(tier.typicalMs)}`,
              ].join(" · ")}
              testID={`auto-router-activity-tier-${index}`}
            />
          ))}
        </SettingsCard>
      </SettingsSection>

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
              <SettingsRow label="Offers to move to a harder tier" hint={`Accepted ${classifier.accepted} · Declined ${classifier.declined}`} testID="auto-router-activity-offers" />
            </>
          ) : (
            <SettingsRow label="Off" hint="Choose A model under Classifier on Overview to use one." testID="auto-router-activity-classifier" />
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
