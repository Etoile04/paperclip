import { describe, expect, it } from "vitest";
import {
  CARRIER_ESCALATION_SILENCE_THRESHOLD_MS,
  CARRIER_SILENCE_THRESHOLD_MS,
  CARRIER_WATCHDOG_ESCALATION_RATE_LIMIT_MS,
  CARRIER_WATCHDOG_PER_TICK_REARM_CAP,
  decideCarrierWatchdogAction,
  detectCarrierSilence,
  selectCarrierRearmsForTick,
} from "./carrier-silence-watchdog.js";

const MIN_MS = 60 * 1000;
const HOUR_MS = 60 * MIN_MS;
const now = new Date("2026-12-01T12:00:00.000Z");

const monitorCarrier = (overrides: Partial<Parameters<typeof detectCarrierSilence>[0]> = {}) =>
  ({
    carrierId: "issue-1",
    kind: "monitor",
    expectedFireAt: new Date(now.getTime() - 31 * MIN_MS),
    lastHeartbeatAt: new Date(now.getTime() - 2 * HOUR_MS),
    hasLiveRun: false,
    now,
    ...overrides,
  }) as Parameters<typeof detectCarrierSilence>[0];

describe("carrier silence constants (NFM-6116 Mechanic 2)", () => {
  it("detects silence within the ≤1h target: 30min threshold", () => {
    expect(CARRIER_SILENCE_THRESHOLD_MS).toBe(30 * MIN_MS);
  });

  it("bounds the escalation ladder in time: re-arm window at 60min, capped per tick", () => {
    expect(CARRIER_ESCALATION_SILENCE_THRESHOLD_MS).toBe(60 * MIN_MS);
    expect(CARRIER_WATCHDOG_PER_TICK_REARM_CAP).toBe(5);
  });

  it("rate-limits re-escalation on the same 6h window the stranded arm uses", () => {
    expect(CARRIER_WATCHDOG_ESCALATION_RATE_LIMIT_MS).toBe(6 * HOUR_MS);
  });
});

describe("detectCarrierSilence", () => {
  it("flags an overdue monitor carrier with no live run", () => {
    const d = detectCarrierSilence(monitorCarrier());
    expect(d.silent).toBe(true);
    expect(d.silenceMs).toBe(31 * MIN_MS);
    expect(d.reason).toContain("overdue");
  });

  it("does not flag an overdue monitor carrier that still has a live run", () => {
    expect(detectCarrierSilence(monitorCarrier({ hasLiveRun: true })).silent).toBe(false);
  });

  it("does not flag a carrier inside the threshold", () => {
    expect(
      detectCarrierSilence(monitorCarrier({ expectedFireAt: new Date(now.getTime() - 10 * MIN_MS) })).silent,
    ).toBe(false);
  });

  it("flags a monitor policy with no next check whose last run finished beyond the threshold", () => {
    const d = detectCarrierSilence(
      monitorCarrier({ expectedFireAt: null, lastHeartbeatAt: new Date(now.getTime() - 45 * MIN_MS) }),
    );
    expect(d.silent).toBe(true);
    expect(d.reason).toContain("no next check");
  });

  it("flags a routine trigger claimed past its expected fire with no run materialized", () => {
    const d = detectCarrierSilence(
      monitorCarrier({
        kind: "routine",
        carrierId: "trigger-1",
        expectedFireAt: new Date(now.getTime() - 40 * MIN_MS),
        lastHeartbeatAt: new Date(now.getTime() - 3 * HOUR_MS),
      }),
    );
    expect(d.silent).toBe(true);
  });

  it("flags a scheduled-carrier owner whose adapter has been in error beyond the threshold", () => {
    const d = detectCarrierSilence(
      monitorCarrier({
        expectedFireAt: new Date(now.getTime() + 5 * MIN_MS),
        adapterStatus: "error",
        adapterStatusSince: new Date(now.getTime() - 35 * MIN_MS),
      }),
    );
    expect(d.silent).toBe(true);
    expect(d.reason).toContain("adapter error");
  });

  it("does not flag a fresh adapter error inside the threshold", () => {
    expect(
      detectCarrierSilence(
        monitorCarrier({
          expectedFireAt: new Date(now.getTime() + 5 * MIN_MS),
          adapterStatus: "error",
          adapterStatusSince: new Date(now.getTime() - 2 * MIN_MS),
        }),
      ).silent,
    ).toBe(false);
  });

  it("ignores adapter errors on agents that own no scheduled carrier", () => {
    expect(
      detectCarrierSilence(
        monitorCarrier({
          expectedFireAt: null,
          lastHeartbeatAt: now,
          adapterStatus: "error",
          adapterStatusSince: new Date(now.getTime() - 35 * MIN_MS),
          ownsScheduledCarrier: false,
        }),
      ).silent,
    ).toBe(false);
  });
});

describe("decideCarrierWatchdogAction", () => {
  it("re-arms while silence is inside the re-arm window", () => {
    expect(
      decideCarrierWatchdogAction({ silenceMs: 31 * MIN_MS, now, lastEscalationAt: null }),
    ).toEqual({ kind: "rearm" });
    expect(
      decideCarrierWatchdogAction({ silenceMs: CARRIER_ESCALATION_SILENCE_THRESHOLD_MS, now, lastEscalationAt: null }),
    ).toEqual({ kind: "rearm" });
  });

  it("escalates to the recovery owner once silence outlasts the re-arm window", () => {
    expect(
      decideCarrierWatchdogAction({ silenceMs: 75 * MIN_MS, now, lastEscalationAt: null }),
    ).toEqual({ kind: "escalate" });
  });

  it("does not re-escalate inside the rate-limit window without new evidence", () => {
    expect(
      decideCarrierWatchdogAction({
        silenceMs: 3 * HOUR_MS,
        now,
        lastEscalationAt: new Date(now.getTime() - HOUR_MS),
        hasNewEvidence: false,
      }),
    ).toMatchObject({ kind: "wait" });
  });

  it("re-escalates inside the window when new evidence exists", () => {
    expect(
      decideCarrierWatchdogAction({
        silenceMs: 3 * HOUR_MS,
        now,
        lastEscalationAt: new Date(now.getTime() - HOUR_MS),
        hasNewEvidence: true,
      }),
    ).toEqual({ kind: "escalate" });
  });

  it("re-escalates once the rate-limit window has elapsed", () => {
    expect(
      decideCarrierWatchdogAction({
        silenceMs: 3 * HOUR_MS,
        now,
        lastEscalationAt: new Date(now.getTime() - CARRIER_WATCHDOG_ESCALATION_RATE_LIMIT_MS),
        hasNewEvidence: false,
      }),
    ).toEqual({ kind: "escalate" });
  });

  it("waits when silence is not measurable", () => {
    expect(
      decideCarrierWatchdogAction({ silenceMs: null, now, lastEscalationAt: null }),
    ).toMatchObject({ kind: "wait" });
  });
});

describe("selectCarrierRearmsForTick", () => {
  const silent = (id: string, silenceMs: number) => ({
    carrierId: id,
    silenceMs,
  });

  it("dispatches at most the per-tick cap, oldest silence first", () => {
    const candidates = [
      silent("a", 35 * MIN_MS),
      silent("b", 50 * MIN_MS),
      silent("c", 40 * MIN_MS),
      silent("d", 45 * MIN_MS),
      silent("e", 42 * MIN_MS),
      silent("f", 90 * MIN_MS),
      silent("g", 120 * MIN_MS),
    ];
    const picked = selectCarrierRearmsForTick(candidates, CARRIER_WATCHDOG_PER_TICK_REARM_CAP);
    expect(picked).toHaveLength(5);
    expect(picked.map((c) => c.carrierId)).toEqual(["g", "f", "b", "d", "e"]);
  });

  it("returns everything when under the cap", () => {
    const candidates = [silent("a", 35 * MIN_MS), silent("b", 40 * MIN_MS)];
    expect(selectCarrierRearmsForTick(candidates, CARRIER_WATCHDOG_PER_TICK_REARM_CAP)).toHaveLength(2);
  });

  it("bounds a synchronized 15-carrier fan-out to the per-tick cap (anti-thundering-herd)", () => {
    const burst = Array.from({ length: 15 }, (_, i) => silent(`c${i}`, 31 * MIN_MS + i));
    const picked = selectCarrierRearmsForTick(burst, CARRIER_WATCHDOG_PER_TICK_REARM_CAP);
    expect(picked).toHaveLength(CARRIER_WATCHDOG_PER_TICK_REARM_CAP);
    // deferred remainder is preserved (FIFO, not dropped): the next tick
    // drains the next capped batch — 15 carriers clear in 3 ticks, never
    // as one synchronized burst.
    const remaining = burst.filter((c) => !picked.includes(c));
    expect(remaining).toHaveLength(10);
    const nextTick = selectCarrierRearmsForTick(remaining, CARRIER_WATCHDOG_PER_TICK_REARM_CAP);
    expect(nextTick).toHaveLength(CARRIER_WATCHDOG_PER_TICK_REARM_CAP);
    expect(nextTick.every((c) => !picked.includes(c))).toBe(true);
  });
});
