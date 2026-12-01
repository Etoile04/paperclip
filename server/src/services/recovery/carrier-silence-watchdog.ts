// NFM-6116 Mechanic 2 — carrier heartbeat silence watchdog.
//
// Monitor/routine carrier heartbeat silence is invisible to every existing
// watchdog (observed 24.3 h in the W49 episode; a dead carrier is
// indistinguishable from an idle one). This module owns the pure decision
// surface: which carriers are silent, what the watchdog does per carrier
// (bounded re-arm → recovery-owner escalation), and how simultaneous re-arms
// are capped per tick so a synchronized carrier fan-out cannot become a
// dispatch storm.
//
// Ladder (time-based; re-arm spacing is enforced upstream by the carrier's
// own claim staleness — monitors re-claim only after the fleet-pressure
// stale-claim window, routine makeups only when no routine run materialized
// in the window — so the sweep cannot pump unbounded re-dispatches):
//   - silence > 30 min  ⇒ re-arm (auto-wake), detected well inside the ≤1 h
//     target (detection ≤ 30 min + one scheduler tick).
//   - silence > 60 min  ⇒ the re-arm window elapsed without a heartbeat:
//     escalate to the recovery owner — once per episode, rate-limited on the
//     same 6 h window the stranded arm uses unless genuinely new evidence
//     (a new failed run verdict) exists.

export const CARRIER_SILENCE_THRESHOLD_MS = 30 * 60 * 1000;
export const CARRIER_ESCALATION_SILENCE_THRESHOLD_MS = 60 * 60 * 1000;
export const CARRIER_WATCHDOG_PER_TICK_REARM_CAP = 5;
export const CARRIER_WATCHDOG_ESCALATION_RATE_LIMIT_MS = 6 * 60 * 60 * 1000;

export type CarrierKind = "monitor" | "routine";

export type CarrierSilenceObservation = {
  carrierId: string;
  kind: CarrierKind;
  /**
   * When the carrier should next have produced a heartbeat:
   * `monitorNextCheckAt` / the schedule trigger's expected fire time.
   * Null ⇒ the carrier has no scheduled next check at all.
   */
  expectedFireAt: Date | null;
  /** Last carrier heartbeat observed (successful run / materialized routine run). */
  lastHeartbeatAt: Date | null;
  /** Whether a live run currently holds the carrier. */
  hasLiveRun: boolean;
  /** Whether the owning agent owns at least one scheduled carrier. */
  ownsScheduledCarrier?: boolean;
  /** Owning agent/adapter runtime status, when probed. */
  adapterStatus?: string | null;
  /** Since when the adapter has held that status, when probed. */
  adapterStatusSince?: Date | null;
  now: Date;
};

export type CarrierSilence = {
  silent: boolean;
  silenceMs: number | null;
  reason: string | null;
};

function elapsedSince(reference: Date | null | undefined, now: Date): number | null {
  if (!reference) return null;
  const ms = now.getTime() - reference.getTime();
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

/**
 * Decide whether one carrier is silent. A carrier is silent when its
 * expected fire time is overdue past the threshold with no live run, when a
 * present monitor policy has lost its next check while its last heartbeat
 * ages past the threshold, or when its owning adapter has sat in error
 * status past the threshold.
 */
export function detectCarrierSilence(observation: CarrierSilenceObservation): CarrierSilence {
  const overdueMs = elapsedSince(observation.expectedFireAt, observation.now);
  if (
    observation.expectedFireAt != null &&
    overdueMs != null &&
    overdueMs > CARRIER_SILENCE_THRESHOLD_MS &&
    !observation.hasLiveRun
  ) {
    return { silent: true, silenceMs: overdueMs, reason: `overdue by ${Math.round(overdueMs / 1000)}s` };
  }

  if (
    observation.expectedFireAt == null &&
    !observation.hasLiveRun &&
    observation.ownsScheduledCarrier !== false
  ) {
    const quietMs = elapsedSince(observation.lastHeartbeatAt, observation.now);
    if (quietMs != null && quietMs > CARRIER_SILENCE_THRESHOLD_MS) {
      return {
        silent: true,
        silenceMs: quietMs,
        reason: `no next check and no heartbeat for ${Math.round(quietMs / 1000)}s`,
      };
    }
  }

  if (
    observation.adapterStatus === "error" &&
    observation.ownsScheduledCarrier !== false
  ) {
    const errorMs = elapsedSince(observation.adapterStatusSince, observation.now);
    if (errorMs != null && errorMs > CARRIER_SILENCE_THRESHOLD_MS) {
      return {
        silent: true,
        silenceMs: errorMs,
        reason: `adapter error for ${Math.round(errorMs / 1000)}s`,
      };
    }
  }

  return { silent: false, silenceMs: null, reason: null };
}

export type CarrierWatchdogAction =
  | { kind: "rearm" }
  | { kind: "escalate" }
  | { kind: "wait"; reason: string };

/**
 * Time-based escalation ladder per silence episode. Re-arm while the silence
 * is inside the re-arm window; escalate to the recovery owner once the
 * window elapsed without a heartbeat. Re-escalation is rate-limited to one
 * per window unless genuinely new evidence exists (new failed run verdict).
 */
export function decideCarrierWatchdogAction(input: {
  silenceMs: number | null;
  now: Date;
  lastEscalationAt: Date | null;
  hasNewEvidence?: boolean;
}): CarrierWatchdogAction {
  if (input.silenceMs == null) {
    return { kind: "wait", reason: "no measurable silence" };
  }
  if (input.silenceMs <= CARRIER_ESCALATION_SILENCE_THRESHOLD_MS) {
    return { kind: "rearm" };
  }

  const sinceEscalationMs = elapsedSince(input.lastEscalationAt, input.now);
  const insideRateLimitWindow =
    sinceEscalationMs != null && sinceEscalationMs < CARRIER_WATCHDOG_ESCALATION_RATE_LIMIT_MS;
  if (insideRateLimitWindow && !input.hasNewEvidence) {
    return {
      kind: "wait",
      reason: "recovery owner already escalated; rate-limit window active without new evidence",
    };
  }
  return { kind: "escalate" };
}

/**
 * Per-tick dispatch cap, oldest silence first. The deferred remainder stays
 * queued (FIFO) so a synchronized fan-out drains across ticks instead of
 * synchronizing into one burst.
 */
export function selectCarrierRearmsForTick<T extends { carrierId: string; silenceMs: number | null }>(
  silentCarriers: readonly T[],
  cap: number = CARRIER_WATCHDOG_PER_TICK_REARM_CAP,
): T[] {
  return [...silentCarriers]
    .sort((a, b) => (b.silenceMs ?? 0) - (a.silenceMs ?? 0) || a.carrierId.localeCompare(b.carrierId))
    .slice(0, Math.max(0, cap));
}
