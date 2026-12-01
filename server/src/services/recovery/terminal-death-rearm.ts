// NFM-6116 Mechanic 1 — bounded re-arm on terminal run death.
//
// On `process_lost` / terminal-classified deaths (e.g. `acpx_turn_failed` at
// terminal-limit) the existing transient ladders exhaust and the engine leaves
// the issue with zero scheduled future wake (the W43–W49 Monday-burst strand
// class). This module owns the pure decision surface for ONE additional
// bounded re-arm ladder: ≤3 attempts, escalating capped backoff with jitter,
// then an explicit recovery disposition instead of silence.
//
// Bounds are hard: the ladder lives in its own retry-reason namespace, so it
// can never extend — or be extended by — the `transient_failure` ladder (the
// transient ladder stays 2 × 30 s exactly as before; audit-trail semantics
// unchanged). Simultaneous deaths are de-synchronized by ±50% multiplicative
// jitter so N stranded issues cannot re-dispatch as a thundering herd at a
// window boundary.

export const TERMINAL_DEATH_REARM_RETRY_REASON = "terminal_death_rearm";
export const TERMINAL_DEATH_REARM_WAKE_REASON = "terminal_death_rearm_retry";
export const TERMINAL_DEATH_REARM_MAX_ATTEMPTS = 3;
export const TERMINAL_DEATH_REARM_BASE_DELAYS_MS = [
  5 * 60 * 1000,
  15 * 60 * 1000,
  30 * 60 * 1000,
] as const;
export const TERMINAL_DEATH_REARM_JITTER_RATIO = 0.5;

export type TerminalDeathClass = "process_lost" | "terminal_adapter_turn_failure";

export type TerminalDeathInput = {
  status: string;
  errorCode: string | null | undefined;
  /** Caller-probed: does the run still own an unspent transient ladder rung? */
  hasLiveTransientContract: boolean;
  /**
   * Caller-probed: does the process-loss retry-once contract still own this
   * death (`enqueueProcessLossRetry` will fire)? The re-arm ladder must only
   * open after that budget is spent.
   */
  processLossRetryPending?: boolean;
};

/**
 * Classify a finalized run as a terminal death that the existing ladders do
 * NOT cover. Returns null when any live ladder still owns the run — those
 * keep their existing semantics (AC3).
 */
export function classifyTerminalDeath(input: TerminalDeathInput): TerminalDeathClass | null {
  if (input.status !== "failed") return null;
  const errorCode = input.errorCode?.trim() ?? "";
  if (!errorCode) return null;

  if (errorCode === "process_lost") {
    if (input.processLossRetryPending || input.hasLiveTransientContract) return null;
    return "process_lost";
  }

  if (errorCode === "acpx_turn_failed") {
    if (input.hasLiveTransientContract) return null;
    // Exhausted contract ⇒ the transient ladder spent itself on this run
    // (the W49 carrier signature). A terminal-limit marker strengthens the
    // evidence but is not required: without a live ladder this run has no
    // scheduled future wake, which is exactly the strand class.
    return "terminal_adapter_turn_failure";
  }

  return null;
}

const MAX_JITTERED_DELAY_FACTOR = 1 + TERMINAL_DEATH_REARM_JITTER_RATIO;

/**
 * Delay (ms) for the next re-arm rung: base escalating backoff with ±50%
 * multiplicative jitter. Attempts beyond the ladder clamp to the final rung
 * so a miscount can never grow the delay unboundedly.
 */
export function computeTerminalDeathRearmDelayMs(input: {
  nextAttempt: number;
  random?: () => number;
}): number {
  const attempt = Math.max(1, Math.floor(input.nextAttempt));
  const rungIndex = Math.min(attempt - 1, TERMINAL_DEATH_REARM_BASE_DELAYS_MS.length - 1);
  const baseDelayMs = TERMINAL_DEATH_REARM_BASE_DELAYS_MS[rungIndex];
  const random = input.random ?? Math.random;
  const sample = Math.min(Math.max(random(), 0), 1);
  const jittered = baseDelayMs * (1 + (sample * 2 - 1) * TERMINAL_DEATH_REARM_JITTER_RATIO);
  return Math.max(0, Math.min(Math.round(jittered), Math.round(baseDelayMs * MAX_JITTERED_DELAY_FACTOR)));
}

export function terminalDeathRearmExhausted(input: { consumedAttempts: number }): boolean {
  return input.consumedAttempts >= TERMINAL_DEATH_REARM_MAX_ATTEMPTS;
}

export type TerminalDeathDisposition =
  | { kind: "armed"; attempt: number }
  | { kind: "escalate"; reason: string };

/**
 * What the terminal-death path must do for this run: arm the next bounded
 * rung, or fall through to the explicit recovery disposition (recovery action
 * + recovery-owner escalation) instead of leaving silence.
 */
export function decideTerminalDeathDisposition(input: {
  consumedRearmAttempts: number;
  rearmScheduled: boolean;
}): TerminalDeathDisposition {
  if (input.rearmScheduled) {
    return { kind: "armed", attempt: input.consumedRearmAttempts + 1 };
  }
  return {
    kind: "escalate",
    reason:
      "terminal-death re-arm budget exhausted; explicit recovery disposition required (no silent strand)",
  };
}
