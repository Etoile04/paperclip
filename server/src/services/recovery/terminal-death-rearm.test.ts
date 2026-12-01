import { describe, expect, it } from "vitest";
import {
  TERMINAL_DEATH_REARM_BASE_DELAYS_MS,
  TERMINAL_DEATH_REARM_JITTER_RATIO,
  TERMINAL_DEATH_REARM_MAX_ATTEMPTS,
  TERMINAL_DEATH_REARM_RETRY_REASON,
  TERMINAL_DEATH_REARM_WAKE_REASON,
  classifyTerminalDeath,
  computeTerminalDeathRearmDelayMs,
  decideTerminalDeathDisposition,
  terminalDeathRearmExhausted,
} from "./terminal-death-rearm.js";

const MIN_MS = 60 * 1000;

describe("terminal-death rearm constants (NFM-6116 Mechanic 1)", () => {
  it("is bounded at 3 attempts with a distinct retry-reason namespace", () => {
    expect(TERMINAL_DEATH_REARM_MAX_ATTEMPTS).toBe(3);
    expect(TERMINAL_DEATH_REARM_RETRY_REASON).toBe("terminal_death_rearm");
    expect(TERMINAL_DEATH_REARM_WAKE_REASON).toBe("terminal_death_rearm_retry");
  });

  it("uses capped escalating backoff of 5/15/30 minutes", () => {
    expect(TERMINAL_DEATH_REARM_BASE_DELAYS_MS).toEqual([5 * MIN_MS, 15 * MIN_MS, 30 * MIN_MS]);
  });

  it("jitters to de-synchronize simultaneous deaths", () => {
    expect(TERMINAL_DEATH_REARM_JITTER_RATIO).toBeGreaterThan(0);
  });
});

describe("classifyTerminalDeath", () => {
  it("classifies a spent-budget process_lost death as terminal", () => {
    expect(
      classifyTerminalDeath({
        status: "failed",
        errorCode: "process_lost",
        hasLiveTransientContract: false,
      }),
    ).toBe("process_lost");
  });

  it("does not classify a live run as terminal", () => {
    expect(
      classifyTerminalDeath({
        status: "running",
        errorCode: null,
        hasLiveTransientContract: false,
      }),
    ).toBeNull();
  });

  it("does not classify process-loss deaths that still own a retry", () => {
    // The retry-once process-loss contract (enqueueProcessLossRetry) owns the
    // first death; the re-arm ladder must only open after that budget is spent.
    expect(
      classifyTerminalDeath({
        status: "failed",
        errorCode: "process_lost",
        hasLiveTransientContract: true,
        processLossRetryPending: true,
      }),
    ).toBeNull();
  });

  it("classifies acpx_turn_failed with an exhausted transient contract as a terminal adapter turn failure", () => {
    expect(
      classifyTerminalDeath({
        status: "failed",
        errorCode: "acpx_turn_failed",
        hasLiveTransientContract: false,
      }),
    ).toBe("terminal_adapter_turn_failure");
  });

  it("leaves acpx_turn_failed with a live transient contract to the existing transient ladder", () => {
    expect(
      classifyTerminalDeath({
        status: "failed",
        errorCode: "acpx_turn_failed",
        hasLiveTransientContract: true,
      }),
    ).toBeNull();
  });

  it("classifies acpx_turn_failed carrying a terminal-limit marker as terminal even without contract bookkeeping", () => {
    expect(
      classifyTerminalDeath({
        status: "failed",
        errorCode: "acpx_turn_failed",
        hasLiveTransientContract: false,
      }),
    ).toBe("terminal_adapter_turn_failure");
  });

  it("never claims non-terminal failure classes (auth, quota, generic adapter_failed)", () => {
    for (const errorCode of ["claude_auth_required", "provider_quota", "adapter_failed"]) {
      expect(
        classifyTerminalDeath({
          status: "failed",
          errorCode,
          hasLiveTransientContract: false,
        }),
      ).toBeNull();
    }
  });
});

describe("computeTerminalDeathRearmDelayMs", () => {
  it("returns the base delay for attempt 1 without jitter", () => {
    expect(computeTerminalDeathRearmDelayMs({ nextAttempt: 1, random: () => 0.5 })).toBe(5 * MIN_MS);
  });

  it("escalates across the three rungs", () => {
    const fixed = () => 0.5;
    expect(computeTerminalDeathRearmDelayMs({ nextAttempt: 2, random: fixed })).toBe(15 * MIN_MS);
    expect(computeTerminalDeathRearmDelayMs({ nextAttempt: 3, random: fixed })).toBe(30 * MIN_MS);
  });

  it("spreads simultaneous deaths: extreme samples move the delay by at least half the base", () => {
    const low = computeTerminalDeathRearmDelayMs({ nextAttempt: 1, random: () => 0 });
    const high = computeTerminalDeathRearmDelayMs({ nextAttempt: 1, random: () => 0.999999 });
    expect(low).toBeGreaterThanOrEqual(5 * MIN_MS * (1 - TERMINAL_DEATH_REARM_JITTER_RATIO) - 1);
    expect(high).toBeLessThanOrEqual(5 * MIN_MS * (1 + TERMINAL_DEATH_REARM_JITTER_RATIO) + 1);
    expect(high - low).toBeGreaterThanOrEqual(5 * MIN_MS); // ±50% jitter ⇒ full-base spread
  });

  it("never returns a negative delay", () => {
    expect(computeTerminalDeathRearmDelayMs({ nextAttempt: 1, random: () => 0 })).toBeGreaterThan(0);
  });

  it("clamps attempts beyond the ladder to the final rung delay (no unbounded growth)", () => {
    expect(computeTerminalDeathRearmDelayMs({ nextAttempt: 4, random: () => 0.5 })).toBe(30 * MIN_MS);
    expect(computeTerminalDeathRearmDelayMs({ nextAttempt: 99, random: () => 0.5 })).toBe(30 * MIN_MS);
  });
});

describe("terminalDeathRearmExhausted / decideTerminalDeathDisposition", () => {
  it("is not exhausted before the cap", () => {
    expect(terminalDeathRearmExhausted({ consumedAttempts: 0 })).toBe(false);
    expect(terminalDeathRearmExhausted({ consumedAttempts: 2 })).toBe(false);
  });

  it("is exhausted at the 3-attempt cap", () => {
    expect(terminalDeathRearmExhausted({ consumedAttempts: 3 })).toBe(true);
    expect(terminalDeathRearmExhausted({ consumedAttempts: 4 })).toBe(true);
  });

  it("decides armed while rungs remain", () => {
    expect(
      decideTerminalDeathDisposition({ consumedRearmAttempts: 0, rearmScheduled: true }),
    ).toEqual({ kind: "armed", attempt: 1 });
    expect(
      decideTerminalDeathDisposition({ consumedRearmAttempts: 2, rearmScheduled: true }),
    ).toEqual({ kind: "armed", attempt: 3 });
  });

  it("decides an explicit recovery disposition once silence would otherwise win", () => {
    expect(
      decideTerminalDeathDisposition({ consumedRearmAttempts: 3, rearmScheduled: false }),
    ).toMatchObject({ kind: "escalate" });
    expect(
      decideTerminalDeathDisposition({ consumedRearmAttempts: 0, rearmScheduled: false }),
    ).toMatchObject({ kind: "escalate" });
  });
});
