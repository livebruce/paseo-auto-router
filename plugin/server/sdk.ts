/**
 * What newer Paseo hosts can do. Auto supports 0.19, whose SDK its types come from; `cancel` and
 * `delete` came in 0.23. The host is asked each time, so no version number is compared.
 */
import type { AgentHandle } from "./types";

type NewerHandle = AgentHandle & {
  /** Stops the running turn and leaves the session open. */
  cancel?(): Promise<void>;
  /** Removes the agent and its history for good. */
  delete?(): Promise<void>;
};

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
