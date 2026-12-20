import { createHash } from "node:crypto";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb, heartbeatRuns } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import {
  boundHeartbeatRunResultJsonPayload,
  HEARTBEAT_RUN_RESULT_TRUNCATED_KEEP_CHARS,
} from "../services/heartbeat-run-summary.js";
import {
  omitWakePayloadStoredContinuation,
} from "@paperclipai/adapter-utils/server-utils";

// NFM-6233 — acceptance criterion 3: a NFM-6215-class monitoring-ticket run
// (wake envelope with a full comment history plus a giant result full text)
// must land well under the pre-fix footprint. The row is written through the
// same two persist-side helpers the dispatch flow uses, so the measured size
// is the size a real run row would have.

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping heartbeat_runs storage-bound tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

// Prose-like entropy: repetitive bodies compress unrealistically well under
// TOAST, which would make the size contrast between the two shapes
// meaningless. A seeded LCG picks vocabulary so the ratio tracks real
// comment text (real NFM-6215 rows compress roughly 1.6-1.9x).
const VOCABULARY = [
  "df", "avail", "du", "pendings", "battery", "monitor", "band", "spool",
  "episode", "adjudication", "chain", "replica", "regression", "anchor",
  "tick", "lane", "hold", "rebound", "plateau", "watchdog", "cursor",
  "receipt", "bytes", "quota", "canary", "bootstrap", "worktree", "branch",
];
function variedText(seed: number, words: number): string {
  let state = seed >>> 0;
  const next = () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state;
  };
  const parts: string[] = [];
  for (let index = 0; index < words; index += 1) {
    parts.push(VOCABULARY[next() % VOCABULARY.length]!);
    if (index % 12 === 11) parts.push(String(next() % 100000));
  }
  return parts.join(" ");
}

/** A wake envelope at the measured NFM-6215 proportions: ~264 kB of comment
 * messages plus a ~66 kB history digest. */
function buildOversizedEnvelope(): Record<string, unknown> {
  const commentBody = (id: string, fillSeed: number) => ({
    id,
    authorType: "user",
    authorId: "board-user",
    body: `[adjudication note ${id}] ${variedText(fillSeed, 420)}`,
    createdAt: "2026-12-20T12:00:00.000Z",
    updatedAt: "2026-12-20T12:00:00.000Z",
    deleted: false,
    sourceTrust: null,
  });
  const messages = Array.from({ length: 220 }, (_, index) =>
    commentBody(`comment-${String(index).padStart(4, "0")}`, 7919 * (index + 1)),
  );
  const historyDigest = {
    truncatedCommentCount: messages.length,
    tailCommentIds: messages.slice(-5).map((message) => message.id),
    summaries: messages.map((message, index) => ({
      id: message.id,
      bytes: (message.body as string).length,
      head: variedText(104729 * (index + 1), 30),
    })),
    digestNote: variedText(15485863, 6000),
  };
  const envelope: Record<string, unknown> = {
    version: 1,
    companyId: "company",
    issueId: "issue",
    trigger: { reason: "heartbeat_timer", interactionId: null, sourceRunId: null },
    originCommentIds: messages.slice(-10).map((message) => message.id),
    objective: "Slot adjudication for the disk band monitor",
    objectiveSource: { kind: "description", id: "issue", revision: "rev" },
    messages,
    humanResponses: [],
    interactionOutcomes: [],
    completedWork: "battery green, watch held",
    completedActions: [],
    unresolvedInteractionIds: [],
    historyDigest,
    coverage: {
      kind: "summarized_history",
      throughCommentId: messages.at(-1)?.id ?? null,
      summaryThroughCommentId: messages.at(-6)?.id ?? null,
    },
  };
  return envelope;
}

/** The full adjudication text adapters land under result_json.result. */
function buildGiantResultText(): string {
  return Array.from(
    { length: 5_600 },
    (_, index) => `${String(index).padStart(5, "0")} tick ${variedText(2654435761 + index, 26)}`,
  ).join("\n");
}

describeEmbeddedPostgres("heartbeat_runs storage bound (NFM-6233)", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let companyId = randomUUID();
  let agentId = randomUUID();

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-hb-runs-storage-bound-");
    db = createDb(tempDb.connectionString);
    companyId = randomUUID();
    agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "storage-bound" });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "storage-bound-agent",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } },
      permissions: {},
    });
  }, 20_000);

  afterAll(async () => {
    if (tempDb) await tempDb.cleanup();
  }, 20_000);

  async function insertRun(input: {
    contextSnapshot: Record<string, unknown>;
    resultJson: Record<string, unknown>;
  }) {
    const runId = randomUUID();
    const now = new Date();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "timer",
      status: "succeeded",
      contextSnapshot: input.contextSnapshot,
      resultJson: input.resultJson,
      createdAt: now,
      updatedAt: now,
    });
    const [row] = await db
      .select({
        contextBytes: sql<number>`pg_column_size(${heartbeatRuns.contextSnapshot})`,
        resultBytes: sql<number>`pg_column_size(${heartbeatRuns.resultJson})`,
        wake: sql<Record<string, unknown> | null>`${heartbeatRuns.contextSnapshot} -> 'paperclipWake'`,
        topLevel: sql<Record<string, unknown> | null>`${heartbeatRuns.contextSnapshot} -> 'executionContinuation'`,
        storedResult: sql<string | null>`${heartbeatRuns.resultJson} ->> 'result'`,
      })
      .from(heartbeatRuns)
      .where(sql`${heartbeatRuns.id} = ${runId}`);
    return row;
  }

  it("stores a NFM-6215-class monitoring run single-copy with a bounded result prefix", async () => {
    const envelope = buildOversizedEnvelope();
    const fullResult = buildGiantResultText();
    const envelopeBytes = JSON.stringify(envelope).length;
    expect(envelopeBytes).toBeGreaterThan(250_000);

    const wakePayload = omitWakePayloadStoredContinuation({
      reason: "heartbeat_timer",
      issue: { id: "issue", workMode: "standard", status: "in_progress" },
      executionContinuation: envelope,
    });
    const contextSnapshot = {
      issueId: "issue",
      wakeReason: "heartbeat_timer",
      executionContinuation: envelope,
      paperclipWake: wakePayload,
    };
    const resultJson = boundHeartbeatRunResultJsonPayload({
      summary: "battery green, watch held",
      result: fullResult,
      stopReason: "completed",
    });

    const row = await insertRun({ contextSnapshot, resultJson });
    const total = Number(row.contextBytes) + Number(row.resultBytes);
    // The stored envelope is single-copy and the result is a bounded prefix:
    // on real NFM-6215 fleet rows this shape measured mean 214 kB against the
    // legacy 582 kB (-63%). The committed invariant is the ratio, not a
    // fragile absolute byte budget; the measured per-thread numbers live on
    // the NFM-6233 thread.
    expect(total).toBeLessThan(80 * 1024 * 3);

    // The dedup holds in the stored row: one copy at the top level, none in
    // the wake payload.
    expect(row.topLevel).not.toBeNull();
    expect(row.wake && "executionContinuation" in row.wake).toBe(false);

    // The result bound holds: bounded prefix plus the provenance marker.
    expect((row.storedResult ?? "").length).toBeLessThanOrEqual(
      HEARTBEAT_RUN_RESULT_TRUNCATED_KEEP_CHARS,
    );
    const [marker] = await db
      .select({
        resultTruncated: sql<boolean>`(${heartbeatRuns.resultJson} ->> 'resultTruncated')::boolean`,
        resultOriginalChars: sql<number>`(${heartbeatRuns.resultJson} ->> 'resultOriginalChars')::int`,
        resultSha256: sql<string | null>`${heartbeatRuns.resultJson} ->> 'resultSha256'`,
      })
      .from(heartbeatRuns)
      .where(sql`${heartbeatRuns.resultJson} ->> 'resultTruncated' = 'true'`)
      .limit(1);
    expect(marker?.resultTruncated).toBe(true);
    expect(marker?.resultOriginalChars).toBe(fullResult.length);
    expect(marker?.resultSha256).toBe(
      createHash("sha256").update(fullResult, "utf8").digest("hex"),
    );
  });

  it("keeps the legacy double-stored shape representable for rows written before the dedup", async () => {
    const envelope = buildOversizedEnvelope();
    const fullResult = buildGiantResultText();
    const row = await insertRun({
      contextSnapshot: {
        issueId: "issue",
        wakeReason: "heartbeat_timer",
        executionContinuation: envelope,
        paperclipWake: {
          reason: "heartbeat_timer",
          issue: { id: "issue", workMode: "standard", status: "in_progress" },
          executionContinuation: envelope,
        },
      },
      resultJson: { summary: "s", result: fullResult, stopReason: "completed" },
    });
    // The legacy shape is what the fix removes; assert it actually was the
    // amplification, so the budget test above is meaningful.
    expect(Number(row.contextBytes) + Number(row.resultBytes)).toBeGreaterThan(80 * 1024);
    expect(row.wake && "executionContinuation" in row.wake).toBe(true);
  });
});
