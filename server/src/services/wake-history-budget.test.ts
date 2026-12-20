import { describe, expect, it } from "vitest";
import type { ExecutionContinuationEnvelope } from "@paperclipai/shared";
import {
  WAKE_HISTORY_DIGEST_BUDGET_BYTES,
  WAKE_HISTORY_EXCERPT_CHARS,
  WAKE_HISTORY_METADATA_ESTIMATE_CHARS,
  WAKE_HISTORY_TAIL_BOUNDED_MESSAGES,
  WAKE_HISTORY_TAIL_BUDGET_BYTES,
  WAKE_HISTORY_TAIL_FLOOR,
  WAKE_HISTORY_TRIGGER_BYTES,
  WAKE_HISTORY_TRIGGER_COMMENTS,
  buildWakeHistoryDigest,
  resolveWakeHistoryConfig,
  selectWakeHistoryTailIds,
  shouldSummarizeWakeHistory,
  shouldTailBoundWakeHistory,
} from "./wake-history-budget.js";

type WakeMessage = ExecutionContinuationEnvelope["messages"][number];

const message = (overrides: Partial<WakeMessage> = {}): WakeMessage => ({
  id: overrides.id ?? `m-${Math.random().toString(36).slice(2)}`,
  authorType: "agent",
  authorId: "agent-1",
  createdByRunId: null,
  body: "",
  createdAt: "2026-12-12T00:00:00.000Z",
  updatedAt: "2026-12-12T00:00:00.000Z",
  deleted: false,
  sourceTrust: null,
  ...overrides,
});

const commentRow = (body: string) => ({ body });

describe("resolveWakeHistoryConfig", () => {
  it("defaults to enabled with the CTO-spec thresholds", () => {
    expect(resolveWakeHistoryConfig({})).toEqual({
      enabled: true,
      triggerComments: WAKE_HISTORY_TRIGGER_COMMENTS,
      triggerBytes: WAKE_HISTORY_TRIGGER_BYTES,
      tailBudgetBytes: WAKE_HISTORY_TAIL_BUDGET_BYTES,
      tailFloorMessages: WAKE_HISTORY_TAIL_FLOOR,
      digestBudgetBytes: WAKE_HISTORY_DIGEST_BUDGET_BYTES,
      excerptChars: WAKE_HISTORY_EXCERPT_CHARS,
      tailBoundedMessages: WAKE_HISTORY_TAIL_BOUNDED_MESSAGES,
    });
    expect(WAKE_HISTORY_TRIGGER_COMMENTS).toBe(100);
    expect(WAKE_HISTORY_TRIGGER_BYTES).toBe(524_288);
    expect(WAKE_HISTORY_TAIL_BUDGET_BYTES).toBe(262_144);
    expect(WAKE_HISTORY_TAIL_FLOOR).toBe(20);
    expect(WAKE_HISTORY_DIGEST_BUDGET_BYTES).toBe(131_072);
    expect(WAKE_HISTORY_EXCERPT_CHARS).toBe(220);
    expect(WAKE_HISTORY_METADATA_ESTIMATE_CHARS).toBe(200);
    expect(WAKE_HISTORY_TAIL_BOUNDED_MESSAGES).toBe(24);
  });

  it("reads the tail_bounded agent-message cap from the environment", () => {
    expect(
      resolveWakeHistoryConfig({
        PAPERCLIP_WAKE_HISTORY_TAIL_MESSAGES: "12",
      }),
    ).toMatchObject({ tailBoundedMessages: 12 });
    expect(
      resolveWakeHistoryConfig({ PAPERCLIP_WAKE_HISTORY_TAIL_MESSAGES: "abc" }),
    ).toMatchObject({ tailBoundedMessages: 24 });
    expect(
      resolveWakeHistoryConfig({ PAPERCLIP_WAKE_HISTORY_TAIL_MESSAGES: "0" }),
    ).toMatchObject({ tailBoundedMessages: 24 });
  });

  it("reads numeric trigger overrides from the environment", () => {
    expect(
      resolveWakeHistoryConfig({
        PAPERCLIP_WAKE_HISTORY_TRIGGER_COMMENTS: "25",
        PAPERCLIP_WAKE_HISTORY_TRIGGER_BYTES: "1024",
      }),
    ).toMatchObject({ triggerComments: 25, triggerBytes: 1024 });
  });

  it("falls back to defaults for malformed or non-positive overrides", () => {
    expect(
      resolveWakeHistoryConfig({ PAPERCLIP_WAKE_HISTORY_TRIGGER_COMMENTS: "abc" }),
    ).toMatchObject({ triggerComments: 100 });
    expect(
      resolveWakeHistoryConfig({ PAPERCLIP_WAKE_HISTORY_TRIGGER_BYTES: "-5" }),
    ).toMatchObject({ triggerBytes: 524_288 });
    expect(
      resolveWakeHistoryConfig({ PAPERCLIP_WAKE_HISTORY_TRIGGER_COMMENTS: "0" }),
    ).toMatchObject({ triggerComments: 100 });
  });

  it("disables summarization only for the kill-switch value", () => {
    expect(
      resolveWakeHistoryConfig({ PAPERCLIP_WAKE_HISTORY_SUMMARIZATION: "off" }).enabled,
    ).toBe(false);
    expect(
      resolveWakeHistoryConfig({ PAPERCLIP_WAKE_HISTORY_SUMMARIZATION: " off " }).enabled,
    ).toBe(false);
    expect(
      resolveWakeHistoryConfig({ PAPERCLIP_WAKE_HISTORY_SUMMARIZATION: "on" }).enabled,
    ).toBe(true);
    expect(
      resolveWakeHistoryConfig({ PAPERCLIP_WAKE_HISTORY_SUMMARIZATION: "" }).enabled,
    ).toBe(true);
  });
});

describe("shouldSummarizeWakeHistory", () => {
  it("never summarizes when the kill switch disabled the feature", () => {
    const config = { ...resolveWakeHistoryConfig({}), enabled: false };
    expect(
      shouldSummarizeWakeHistory(
        Array.from({ length: 1000 }, () => commentRow("x")),
        config,
      ),
    ).toBe(false);
  });

  it("stays on the full path at exactly the comment threshold and summarizes past it", () => {
    const config = resolveWakeHistoryConfig({});
    expect(
      shouldSummarizeWakeHistory(
        Array.from({ length: WAKE_HISTORY_TRIGGER_COMMENTS }, () => commentRow("x")),
        config,
      ),
    ).toBe(false);
    expect(
      shouldSummarizeWakeHistory(
        Array.from({ length: WAKE_HISTORY_TRIGGER_COMMENTS + 1 }, () => commentRow("x")),
        config,
      ),
    ).toBe(true);
  });

  it("uses the serialized byte estimate against the byte threshold", () => {
    const config = resolveWakeHistoryConfig({});
    const exactBudgetBody = "x".repeat(
      WAKE_HISTORY_TRIGGER_BYTES - WAKE_HISTORY_METADATA_ESTIMATE_CHARS,
    );
    expect(shouldSummarizeWakeHistory([commentRow(exactBudgetBody)], config)).toBe(false);
    expect(
      shouldSummarizeWakeHistory([commentRow(`${exactBudgetBody}x`)], config),
    ).toBe(true);
  });

  it("summarizes when byte weight exceeds the threshold even with few comments", () => {
    const config = resolveWakeHistoryConfig({});
    expect(
      shouldSummarizeWakeHistory(
        [commentRow("x".repeat(524_289)), commentRow("small")],
        config,
      ),
    ).toBe(true);
  });
});

describe("shouldTailBoundWakeHistory", () => {
  it("stays full at exactly the tail cap and bounds past it", () => {
    const config = resolveWakeHistoryConfig({});
    expect(
      shouldTailBoundWakeHistory(
        Array.from({ length: WAKE_HISTORY_TAIL_BOUNDED_MESSAGES }, () => commentRow("x")),
        config,
      ),
    ).toBe(false);
    expect(
      shouldTailBoundWakeHistory(
        Array.from({ length: WAKE_HISTORY_TAIL_BOUNDED_MESSAGES + 1 }, () => commentRow("x")),
        config,
      ),
    ).toBe(true);
  });

  it("never tail-bounds when the kill switch disabled the feature", () => {
    const config = { ...resolveWakeHistoryConfig({}), enabled: false };
    expect(
      shouldTailBoundWakeHistory(
        Array.from({ length: 1000 }, () => commentRow("x")),
        config,
      ),
    ).toBe(false);
  });
});

describe("selectWakeHistoryTailIds", () => {
  it("keeps every user-authored message verbatim regardless of budget", () => {
    const config = resolveWakeHistoryConfig({});
    const userMessages = Array.from({ length: 30 }, (_, index) =>
      message({
        id: `user-${index}`,
        authorType: "user",
        authorId: "local-board",
        body: "u".repeat(5_000),
        createdAt: new Date(Date.UTC(2026, 11, 12, 0, 0, index)).toISOString(),
      }),
    );
    const tail = selectWakeHistoryTailIds(userMessages, config);
    expect(tail.size).toBe(30);
    for (const m of userMessages) expect(tail.has(m.id)).toBe(true);
  });

  it("treats run-authored user-attributed messages as agent history, not user authority", () => {
    const config = resolveWakeHistoryConfig({});
    const runAuthored = message({
      id: "run-authored",
      authorType: "user",
      createdByRunId: "run-1",
      body: "progress note",
    });
    const budgetFiller = Array.from({ length: 200 }, (_, index) =>
      message({
        id: `agent-${index}`,
        body: "a".repeat(5_000),
        createdAt: new Date(Date.UTC(2026, 11, 12, 1, 0, index)).toISOString(),
      }),
    );
    const tail = selectWakeHistoryTailIds([runAuthored, ...budgetFiller], config);
    expect(tail.has("run-authored")).toBe(false);
  });

  it("walks the newest agent messages until the measured tail budget is spent", () => {
    const config = resolveWakeHistoryConfig({});
    const filler = Array.from({ length: 400 }, (_, index) =>
      message({
        id: `agent-${index}`,
        body: "a".repeat(1_000),
        createdAt: new Date(Date.UTC(2026, 11, 12, 2, 0, index)).toISOString(),
      }),
    );
    const perMessageBytes = JSON.stringify(filler[0]!).length;
    const expectedNewestCount = Math.floor(WAKE_HISTORY_TAIL_BUDGET_BYTES / perMessageBytes);
    expect(expectedNewestCount).toBeGreaterThan(WAKE_HISTORY_TAIL_FLOOR);
    expect(expectedNewestCount).toBeLessThan(filler.length);
    const tail = selectWakeHistoryTailIds(filler, config);
    expect(tail.size).toBe(expectedNewestCount);
    const newestIds = filler.slice(-expectedNewestCount).map((m) => m.id);
    for (const id of newestIds) expect(tail.has(id)).toBe(true);
    expect(tail.has(filler[filler.length - expectedNewestCount - 1]!.id)).toBe(false);
  });

  it("always includes at least the floor number of newest agent messages", () => {
    const config = resolveWakeHistoryConfig({});
    const filler = Array.from({ length: 30 }, (_, index) =>
      message({
        id: `agent-${index}`,
        body: "a".repeat(20_000),
        createdAt: new Date(Date.UTC(2026, 11, 12, 3, 0, index)).toISOString(),
      }),
    );
    const tail = selectWakeHistoryTailIds(filler, config);
    expect(tail.size).toBe(WAKE_HISTORY_TAIL_FLOOR);
    const newestFloor = filler.slice(-WAKE_HISTORY_TAIL_FLOOR).map((m) => m.id);
    for (const id of newestFloor) expect(tail.has(id)).toBe(true);
    expect(tail.has(filler[0]!.id)).toBe(false);
  });

  it("includes every agent message when there are fewer than the floor", () => {
    const config = resolveWakeHistoryConfig({});
    const filler = Array.from({ length: 5 }, (_, index) =>
      message({
        id: `agent-${index}`,
        body: "a".repeat(20_000),
        createdAt: new Date(Date.UTC(2026, 11, 12, 4, 0, index)).toISOString(),
      }),
    );
    const tail = selectWakeHistoryTailIds(filler, config);
    expect(tail.size).toBe(5);
  });

  it("caps the newest agent messages at the tail_bounded count", () => {
    const config = resolveWakeHistoryConfig({});
    const filler = Array.from({ length: 40 }, (_, index) =>
      message({
        id: `agent-${index}`,
        body: "a".repeat(500),
        createdAt: new Date(Date.UTC(2026, 11, 12, 7, 0, index)).toISOString(),
      }),
    );
    const tail = selectWakeHistoryTailIds(
      filler,
      config,
      WAKE_HISTORY_TAIL_BOUNDED_MESSAGES,
    );
    expect(tail.size).toBe(WAKE_HISTORY_TAIL_BOUNDED_MESSAGES);
    const newest = filler.slice(-WAKE_HISTORY_TAIL_BOUNDED_MESSAGES).map((m) => m.id);
    for (const id of newest) expect(tail.has(id)).toBe(true);
    expect(tail.has(filler[0]!.id)).toBe(false);
    expect(tail.has(filler[filler.length - WAKE_HISTORY_TAIL_BOUNDED_MESSAGES - 1]!.id)).toBe(
      false,
    );
  });

  it("keeps user-authored messages verbatim past the tail_bounded count", () => {
    const config = resolveWakeHistoryConfig({});
    const users = Array.from({ length: 3 }, (_, index) =>
      message({
        id: `user-${index}`,
        authorType: "user",
        authorId: "local-board",
        body: "directive",
        createdAt: new Date(Date.UTC(2026, 11, 12, 8, 0, index)).toISOString(),
      }),
    );
    const filler = Array.from({ length: 40 }, (_, index) =>
      message({
        id: `agent-${index}`,
        body: "a".repeat(500),
        createdAt: new Date(Date.UTC(2026, 11, 12, 9, 0, index)).toISOString(),
      }),
    );
    const tail = selectWakeHistoryTailIds(
      [...users, ...filler],
      config,
      WAKE_HISTORY_TAIL_BOUNDED_MESSAGES,
    );
    expect(tail.size).toBe(WAKE_HISTORY_TAIL_BOUNDED_MESSAGES + users.length);
    for (const m of users) expect(tail.has(m.id)).toBe(true);
    for (const id of filler.slice(-WAKE_HISTORY_TAIL_BOUNDED_MESSAGES).map((m) => m.id)) {
      expect(tail.has(id)).toBe(true);
    }
    expect(tail.has(filler[0]!.id)).toBe(false);
  });

  it("keeps the byte-budget floor binding under the tail_bounded count", () => {
    const config = resolveWakeHistoryConfig({});
    const filler = Array.from({ length: 40 }, (_, index) =>
      message({
        id: `agent-${index}`,
        body: "a".repeat(20_000),
        createdAt: new Date(Date.UTC(2026, 11, 12, 10, 0, index)).toISOString(),
      }),
    );
    const tail = selectWakeHistoryTailIds(
      filler,
      config,
      WAKE_HISTORY_TAIL_BOUNDED_MESSAGES,
    );
    // Each 20 KB message blows the 256 KB budget past the floor, so the
    // byte budget binds before the count cap is reached.
    expect(tail.size).toBe(WAKE_HISTORY_TAIL_FLOOR);
  });
});

describe("buildWakeHistoryDigest", () => {
  it("orders entries oldest to newest with author provenance and capped excerpts", () => {
    const config = resolveWakeHistoryConfig({});
    const input = [
      message({ id: "old-agent", authorType: "agent", body: "b".repeat(500) }),
      message({ id: "middle-user", authorType: "user", authorId: "board", body: "u".repeat(300) }),
      message({
        id: "run-note",
        authorType: "user",
        createdByRunId: "run-9",
        body: "r".repeat(10),
      }),
      message({ id: "new-agent", authorType: "system", authorId: null, body: "s" }),
    ];
    const digest = buildWakeHistoryDigest(input, config);
    expect(digest.map((entry) => entry.id)).toEqual([
      "old-agent",
      "middle-user",
      "run-note",
      "new-agent",
    ]);
    expect(digest[0]).toMatchObject({
      id: "old-agent",
      authorType: "agent",
      authorId: "agent-1",
      createdByRunId: null,
      deleted: false,
      excerpt: "b".repeat(WAKE_HISTORY_EXCERPT_CHARS),
    });
    expect(digest[1]).toMatchObject({ authorType: "user", authorId: "board" });
    expect(digest[2]).toMatchObject({ authorType: "user", createdByRunId: "run-9" });
    expect(digest[3]).toMatchObject({ authorType: "system", authorId: null });
  });

  it("marks deleted comments with the deleted placeholder excerpt", () => {
    const digest = buildWakeHistoryDigest(
      [message({ id: "gone", body: "", deleted: true })],
      resolveWakeHistoryConfig({}),
    );
    expect(digest[0]).toMatchObject({ id: "gone", deleted: true, excerpt: "[deleted]" });
  });

  it("keeps the serialized digest within the budget by stripping oldest excerpts", () => {
    const config = resolveWakeHistoryConfig({});
    const input = Array.from({ length: 400 }, (_, index) =>
      message({
        id: `agent-${index}`,
        body: "d".repeat(200),
        createdAt: new Date(Date.UTC(2026, 11, 12, 5, 0, index)).toISOString(),
      }),
    );
    const digest = buildWakeHistoryDigest(input, config);
    expect(digest).toHaveLength(400);
    const serialized = JSON.stringify(digest).length;
    expect(serialized).toBeLessThanOrEqual(WAKE_HISTORY_DIGEST_BUDGET_BYTES);

    const firstExcerptIndex = digest.findIndex((entry) => entry.excerpt !== undefined);
    expect(firstExcerptIndex).toBeGreaterThan(0);
    for (let index = 0; index < firstExcerptIndex; index += 1) {
      expect(digest[index]?.excerpt).toBeUndefined();
      expect(digest[index]).toMatchObject({ id: `agent-${index}`, authorType: "agent" });
      expect(digest[index]?.createdAt).toBeDefined();
    }
    for (let index = firstExcerptIndex; index < digest.length; index += 1) {
      expect(digest[index]?.excerpt).toBe("d".repeat(200));
    }
  });

  it("keeps every excerpt when the digest fits the budget", () => {
    const config = resolveWakeHistoryConfig({});
    const input = Array.from({ length: 50 }, (_, index) =>
      message({
        id: `agent-${index}`,
        body: "d".repeat(200),
        createdAt: new Date(Date.UTC(2026, 11, 12, 6, 0, index)).toISOString(),
      }),
    );
    const digest = buildWakeHistoryDigest(input, config);
    expect(digest.every((entry) => entry.excerpt === "d".repeat(200))).toBe(true);
    expect(JSON.stringify(digest).length).toBeLessThanOrEqual(WAKE_HISTORY_DIGEST_BUDGET_BYTES);
  });
});
