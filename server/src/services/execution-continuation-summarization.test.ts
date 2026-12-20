import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  companies,
  createDb,
  issueComments,
  issues,
} from "@paperclipai/db";
import { renderPaperclipWakePrompt } from "@paperclipai/adapter-utils/server-utils";
import type { ExecutionContinuationEnvelope } from "@paperclipai/shared";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "../__tests__/helpers/embedded-postgres.js";
import { buildExecutionContinuation } from "./execution-continuation.js";
import { WAKE_HISTORY_TAIL_BOUNDED_MESSAGES } from "./wake-history-budget.js";

const baseTime = Date.UTC(2026, 11, 12, 0, 0, 0);
const INSERT_CHUNK = 100;

const support = await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)(
  "bounded wake envelopes for long threads",
  () => {
    let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
    let db: ReturnType<typeof createDb>;
    const companyId = randomUUID();
    const agentId = randomUUID();
    beforeAll(async () => {
      database = await startEmbeddedPostgresTestDatabase(
        "paperclip-continuation-summarization-",
      );
      db = createDb(database.connectionString);
      await db
        .insert(companies)
        .values({ id: companyId, name: "Summarization", issuePrefix: "SUM" });
      await db
        .insert(agents)
        .values({
          id: agentId,
          companyId,
          name: "Executor",
          role: "engineer",
          adapterType: "paperclip_runner",
        });
    }, 30_000);
    afterAll(async () => {
      await database?.cleanup();
    });
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    const createIssue = async (title: string) => {
      const issueId = randomUUID();
      await db.insert(issues).values({
        id: issueId,
        companyId,
        title,
        status: "in_progress",
        assigneeAgentId: agentId,
      });
      return issueId;
    };

    const insertComments = async (
      issueId: string,
      rows: Array<{
        id: string;
        authorType: "user" | "agent" | "system";
        body: string;
        authorUserId?: string;
        createdByRunId?: string;
        deleted?: boolean;
      }>,
    ) => {
      for (let start = 0; start < rows.length; start += INSERT_CHUNK) {
        const chunk = rows.slice(start, start + INSERT_CHUNK);
        await db.insert(issueComments).values(
          chunk.map((row, offset) => ({
            id: row.id,
            companyId,
            issueId,
            authorType: row.authorType,
            authorUserId: row.authorUserId,
            authorAgentId: row.authorType === "agent" ? agentId : null,
            createdByRunId: row.createdByRunId,
            body: row.body,
            deletedAt: row.deleted ? new Date(baseTime - 1) : null,
            createdAt: new Date(baseTime + (start + offset) * 1_000),
          })),
        );
      }
    };

    const build = (issueId: string, context: Record<string, unknown> = {}) =>
      buildExecutionContinuation({
        db,
        companyId,
        issueId,
        agentId,
        context,
        summary: null,
        exposeLowTrustRaw: false,
      });

    const agentCommentIds = (count: number) =>
      Array.from({ length: count }, () => randomUUID());

    it("keeps the byte-identical full-history envelope below the tail cap", async () => {
      // NFM-6234 moved the full-envelope boundary to the tail cap: threads
      // past 24 comments tail-bound even below the 6174 summarize trigger.
      const issueId = await createIssue("Full history lab");
      const agentIds = agentCommentIds(WAKE_HISTORY_TAIL_BOUNDED_MESSAGES - 1);
      const userId = randomUUID();
      await insertComments(issueId, [
        {
          id: userId,
          authorType: "user",
          authorUserId: "local-board",
          body: "user directive zero",
        },
        ...agentIds.map((id, index) => ({
          id,
          authorType: "agent" as const,
          body: `agent note ${index}`,
        })),
      ]);
      const envelope = await build(issueId);
      expect(envelope.coverage).toEqual({
        kind: "full_task_history",
        throughCommentId: agentIds.at(-1),
        summaryThroughCommentId: null,
      });
      expect("historyDigest" in envelope).toBe(false);
      expect(envelope.messages).toHaveLength(WAKE_HISTORY_TAIL_BOUNDED_MESSAGES);
      expect(envelope.messages.map((message) => message.id)).toEqual([
        userId,
        ...agentIds,
      ]);
      expect(envelope.messages[0]).toMatchObject({
        id: userId,
        authorType: "user",
        body: "user directive zero",
      });
    });

    it("switches to a summarized envelope at 101 comments with a bounded tail", async () => {
      const issueId = await createIssue("Summarized lab");
      const agentIds = agentCommentIds(100);
      const userId = randomUUID();
      await insertComments(issueId, [
        {
          id: userId,
          authorType: "user",
          authorUserId: "local-board",
          body: "user directive zero",
        },
        ...agentIds.map((id, index) => ({
          id,
          authorType: "agent" as const,
          body: `a`.repeat(26_000) + ` note ${index}`,
        })),
      ]);
      const envelope = await build(issueId);
      expect(envelope.coverage.kind).toBe("summarized_history");
      expect(envelope.messages).toHaveLength(21);
      expect(envelope.messages[0]).toMatchObject({
        id: userId,
        body: "user directive zero",
      });
      expect(
        envelope.messages.slice(1).map((message) => message.id),
      ).toEqual(agentIds.slice(-20));
      expect("historyDigest" in envelope).toBe(true);
      expect(envelope.historyDigest).toHaveLength(80);
      expect(envelope.historyDigest?.map((entry) => entry.id)).toEqual(
        agentIds.slice(0, 80),
      );
      expect(envelope.historyDigest?.[0]).toMatchObject({
        authorType: "agent",
        deleted: false,
        excerpt: "a".repeat(220),
      });
      expect(envelope.coverage.throughCommentId).toBe(agentIds.at(-1));
      expect(envelope.coverage.summaryThroughCommentId).toBe(agentIds[79]);
    });

    it("triggers summarization on serialized byte weight below the comment threshold", async () => {
      const overId = await createIssue("Byte weight over");
      const overAgentId = agentCommentIds(1)[0]!;
      const overUserId = randomUUID();
      await insertComments(overId, [
        {
          id: overUserId,
          authorType: "user",
          authorUserId: "local-board",
          body: "small directive",
        },
        {
          id: overAgentId,
          authorType: "agent",
          body: "x".repeat(523_874),
        },
      ]);
      const over = await build(overId);
      expect(over.coverage.kind).toBe("summarized_history");

      const underId = await createIssue("Byte weight under");
      const underAgentId = agentCommentIds(1)[0]!;
      const underUserId = randomUUID();
      await insertComments(underId, [
        {
          id: underUserId,
          authorType: "user",
          authorUserId: "local-board",
          body: "small directive",
        },
        {
          id: underAgentId,
          authorType: "agent",
          body: "x".repeat(523_873),
        },
      ]);
      const under = await build(underId);
      expect(under.coverage).toEqual({
        kind: "full_task_history",
        throughCommentId: underAgentId,
        summaryThroughCommentId: null,
      });
      expect("historyDigest" in under).toBe(false);
    });

    it("honors the PAPERCLIP_WAKE_HISTORY_TRIGGER_* env overrides", async () => {
      const issueId = await createIssue("Env override lab");
      const agentIds = agentCommentIds(5);
      const userId = randomUUID();
      await insertComments(issueId, [
        {
          id: userId,
          authorType: "user",
          authorUserId: "local-board",
          body: "directive",
        },
        ...agentIds.map((id, index) => ({
          id,
          authorType: "agent" as const,
          body: `note ${index}`,
        })),
      ]);
      vi.stubEnv("PAPERCLIP_WAKE_HISTORY_TRIGGER_COMMENTS", "5");
      const lowered = await build(issueId);
      expect(lowered.coverage.kind).toBe("summarized_history");
      vi.stubEnv("PAPERCLIP_WAKE_HISTORY_TRIGGER_COMMENTS", "50");
      const raised = await build(issueId);
      expect(raised.coverage.kind).toBe("full_task_history");

      const byteIssueId = await createIssue("Env byte override lab");
      const byteIds = agentCommentIds(2);
      await insertComments(byteIssueId, byteIds.map((id) => ({
        id,
        authorType: "agent" as const,
        body: "y".repeat(1_000),
      })));
      vi.stubEnv("PAPERCLIP_WAKE_HISTORY_TRIGGER_BYTES", "2048");
      const byteOver = await build(byteIssueId);
      expect(byteOver.coverage.kind).toBe("summarized_history");
      vi.stubEnv("PAPERCLIP_WAKE_HISTORY_TRIGGER_BYTES", "4096");
      const byteUnder = await build(byteIssueId);
      expect(byteUnder.coverage.kind).toBe("full_task_history");
    });

    it("kill switch PAPERCLIP_WAKE_HISTORY_SUMMARIZATION=off restores today's envelope", async () => {
      const issueId = await createIssue("Kill switch lab");
      const agentIds = agentCommentIds(120);
      const userId = randomUUID();
      await insertComments(issueId, [
        {
          id: userId,
          authorType: "user",
          authorUserId: "local-board",
          body: "user directive zero",
        },
        ...agentIds.map((id, index) => ({
          id,
          authorType: "agent" as const,
          body: `agent note ${index}`,
        })),
      ]);
      vi.stubEnv("PAPERCLIP_WAKE_HISTORY_SUMMARIZATION", "off");
      const envelope = await build(issueId);
      expect(envelope.coverage).toEqual({
        kind: "full_task_history",
        throughCommentId: agentIds.at(-1),
        summaryThroughCommentId: null,
      });
      expect(envelope.messages).toHaveLength(121);
      expect("historyDigest" in envelope).toBe(false);
    });

    it("retains every user comment verbatim regardless of age, including deleted", async () => {
      const issueId = await createIssue("User authority lab");
      const agentIds = agentCommentIds(130);
      const oldestUserId = randomUUID();
      const middleUserId = randomUUID();
      const deletedUserId = randomUUID();
      await insertComments(issueId, [
        ...agentIds.slice(0, 10).map((id, index) => ({
          id,
          authorType: "agent" as const,
          body: `agent note ${index}`,
        })),
        {
          id: oldestUserId,
          authorType: "user" as const,
          authorUserId: "local-board",
          body: "oldest user directive",
        },
        ...agentIds.slice(10, 70).map((id, index) => ({
          id,
          authorType: "agent" as const,
          body: `agent note ${index + 10}`,
        })),
        {
          id: middleUserId,
          authorType: "user" as const,
          authorUserId: "local-board",
          body: "middle user directive",
        },
        ...agentIds.slice(70).map((id, index) => ({
          id,
          authorType: "agent" as const,
          body: `agent note ${index + 70}`,
        })),
        {
          id: deletedUserId,
          authorType: "user" as const,
          authorUserId: "local-board",
          body: "deleted user directive",
          deleted: true,
        },
      ]);
      const envelope = await build(issueId);
      expect(envelope.coverage.kind).toBe("summarized_history");
      const userMessages = envelope.messages.filter(
        (message) => message.createdByRunId == null && message.authorType === "user",
      );
      expect(userMessages.map((message) => message.id).sort()).toEqual(
        [oldestUserId, middleUserId, deletedUserId].sort(),
      );
      expect(userMessages.find((m) => m.id === oldestUserId)).toMatchObject({
        body: "oldest user directive",
        deleted: false,
      });
      expect(userMessages.find((m) => m.id === middleUserId)).toMatchObject({
        body: "middle user directive",
        deleted: false,
      });
      expect(userMessages.find((m) => m.id === deletedUserId)).toMatchObject({
        body: "",
        deleted: true,
      });
      const digestIds = new Set(envelope.historyDigest?.map((entry) => entry.id));
      expect(digestIds.has(oldestUserId)).toBe(false);
      expect(digestIds.has(middleUserId)).toBe(false);
      expect(digestIds.has(deletedUserId)).toBe(false);
    });

    it("bounds the digest by budget, stripping oldest excerpts first", async () => {
      const issueId = await createIssue("Digest budget lab");
      const agentIds = agentCommentIds(600);
      const userId = randomUUID();
      await insertComments(issueId, [
        {
          id: agentIds[0],
          authorType: "agent",
          body: "removed content",
          deleted: true,
        },
        {
          id: userId,
          authorType: "user",
          authorUserId: "local-board",
          body: "directive",
        },
        ...agentIds.slice(1).map((id, index) => ({
          id,
          authorType: "agent" as const,
          body: "d".repeat(1_000),
        })),
      ]);
      const envelope = await build(issueId);
      expect(envelope.coverage.kind).toBe("summarized_history");
      const digest = envelope.historyDigest ?? [];
      const tailAgentCount =
        envelope.messages.length - (envelope.messages.some((m) => m.id === userId) ? 1 : 0);
      expect(digest).toHaveLength(agentIds.length - tailAgentCount);
      expect(digest.map((entry) => entry.id)).toEqual(
        agentIds.slice(0, agentIds.length - tailAgentCount),
      );
      expect(digest.some((entry) => entry.id === userId)).toBe(false);
      expect(JSON.stringify(digest).length).toBeLessThanOrEqual(131_072);
      const deletedEntry = digest[0]!;
      expect(deletedEntry).toMatchObject({ id: agentIds[0], deleted: true });
      const firstExcerptIndex = digest.findIndex(
        (entry) => entry.excerpt !== undefined,
      );
      expect(firstExcerptIndex).toBeGreaterThan(0);
      expect(digest[firstExcerptIndex]?.excerpt).toBe("d".repeat(220));
      expect(digest.at(-1)?.excerpt).toBe("d".repeat(220));
    });

    it("still enforces originCommentIds integrity in summarized mode", async () => {
      const issueId = await createIssue("Origin integrity lab");
      const agentIds = agentCommentIds(110);
      const userId = randomUUID();
      await insertComments(issueId, [
        {
          id: userId,
          authorType: "user",
          authorUserId: "local-board",
          body: "directive",
        },
        ...agentIds.map((id) => ({
          id,
          authorType: "agent" as const,
          body: "a".repeat(20_000),
        })),
      ]);
      const digestCoveredId = agentIds[5]!;
      const envelope = await build(issueId, { commentId: digestCoveredId });
      expect(envelope.coverage.kind).toBe("summarized_history");
      expect(envelope.originCommentIds).toContain(digestCoveredId);
      expect(envelope.messages.some((message) => message.id === digestCoveredId)).toBe(
        false,
      );
      await expect(
        build(issueId, { commentId: randomUUID() }),
      ).rejects.toThrow("continuation_source_context_missing");
    });

    it(
      "regression: a 500-comment ~2.5 MB thread produces a bounded, dispatchable wake",
      async () => {
        const issueId = await createIssue("Mega-thread regression lab");
        const agentIds = agentCommentIds(490);
        const userIds = Array.from({ length: 10 }, () => randomUUID());
        const body = "a".repeat(5_100);
        const rows: Array<{
          id: string;
          authorType: "user" | "agent";
          body: string;
          authorUserId?: string;
        }> = [];
        for (let index = 0; index < 500; index += 1) {
          if (index % 50 === 0) {
            const userId = userIds[index / 50]!;
            rows.push({
              id: userId,
              authorType: "user",
              authorUserId: "local-board",
              body: `user directive ${index}`,
            });
          } else {
            rows.push({ id: agentIds[index - 1 - Math.floor(index / 50)]!, authorType: "agent", body });
          }
        }
        await insertComments(issueId, rows);
        const totalBodyBytes = rows.reduce((sum, row) => sum + row.body.length, 0);
        expect(totalBodyBytes).toBeGreaterThan(2_400_000);

        const envelope = await build(issueId);
        expect(envelope.coverage.kind).toBe("summarized_history");
        const historyBytes =
          JSON.stringify(envelope.messages).length +
          JSON.stringify(envelope.historyDigest ?? []).length;
        expect(historyBytes).toBeLessThanOrEqual(400 * 1024);
        for (const userId of userIds) {
          const message = envelope.messages.find((m) => m.id === userId);
          expect(message?.body).toBe(
            `user directive ${userIds.indexOf(userId) * 50}`,
          );
        }
        expect(JSON.stringify(envelope.historyDigest).length).toBeLessThanOrEqual(131_072);

        const prompt = renderPaperclipWakePrompt(
          { issue: { id: issueId, title: "Mega-thread regression lab" }, executionContinuation: envelope },
          { resumedSession: false },
        );
        const [requestSection] = prompt.split("### Untrusted continuation evidence");
        expect(prompt).toContain("History is summarized: comments through");
        expect(prompt).not.toContain("History is complete through the coverage cursor");
        expect(requestSection).toContain('"historyDigest"');
        expect(prompt.length).toBeLessThan(500_000);
      },
      60_000,
    );

    it("keeps the byte-identical full envelope at exactly the tail cap", async () => {
      const issueId = await createIssue("Tail cap edge lab");
      const agentIds = agentCommentIds(WAKE_HISTORY_TAIL_BOUNDED_MESSAGES);
      const userId = randomUUID();
      await insertComments(issueId, [
        {
          id: userId,
          authorType: "user",
          authorUserId: "local-board",
          body: "directive",
        },
        ...agentIds.map((id) => ({
          id,
          authorType: "agent" as const,
          body: "small agent note",
        })),
      ]);
      const envelope = await build(issueId);
      expect(envelope.coverage.kind).toBe("full_task_history");
      expect("historyDigest" in envelope).toBe(false);
      expect(envelope.messages).toHaveLength(WAKE_HISTORY_TAIL_BOUNDED_MESSAGES + 1);
    });

    it("switches to a tail_bounded envelope past the cap below the summarize trigger", async () => {
      const issueId = await createIssue("Tail bounded lab");
      const agentIds = agentCommentIds(30);
      const userId = randomUUID();
      await insertComments(issueId, [
        {
          id: userId,
          authorType: "user",
          authorUserId: "local-board",
          body: "user directive zero",
        },
        ...agentIds.map((id, index) => ({
          id,
          authorType: "agent" as const,
          body: `agent note ${index}`,
        })),
      ]);
      const envelope = await build(issueId);
      expect(envelope.coverage.kind).toBe("tail_bounded");
      const expectedTail = agentIds.slice(-WAKE_HISTORY_TAIL_BOUNDED_MESSAGES);
      expect(envelope.messages.map((message) => message.id)).toEqual([
        userId,
        ...expectedTail,
      ]);
      expect(envelope.coverage.throughCommentId).toBe(agentIds.at(-1));
      const digested = agentIds.slice(0, agentIds.length - WAKE_HISTORY_TAIL_BOUNDED_MESSAGES);
      expect(envelope.historyDigest?.map((entry) => entry.id)).toEqual(digested);
      expect(envelope.coverage.summaryThroughCommentId).toBe(digested.at(-1));
    });

    it("retains every user comment verbatim under tail_bounded even older than the window", async () => {
      const issueId = await createIssue("Tail user authority lab");
      const firstUserId = randomUUID();
      const secondUserId = randomUUID();
      const agentIds = agentCommentIds(40);
      await insertComments(issueId, [
        {
          id: firstUserId,
          authorType: "user",
          authorUserId: "local-board",
          body: "first directive",
        },
        ...agentIds.slice(0, 19).map((id, index) => ({
          id,
          authorType: "agent" as const,
          body: `agent note ${index}`,
        })),
        {
          id: secondUserId,
          authorType: "user",
          authorUserId: "local-board",
          body: "second directive",
        },
        ...agentIds.slice(19).map((id, index) => ({
          id,
          authorType: "agent" as const,
          body: `agent note ${index + 19}`,
        })),
      ]);
      const envelope = await build(issueId);
      expect(envelope.coverage.kind).toBe("tail_bounded");
      for (const id of [firstUserId, secondUserId]) {
        const message = envelope.messages.find((row) => row.id === id);
        expect(message?.authorType).toBe("user");
        expect(message?.body).toBeTruthy();
      }
      // The user-request read path (envelope builder + heartbeat dispatch)
      // searches the verbatim messages for the newest user direction — the
      // authority floor must keep it reachable.
      expect(envelope.objective).toBe("second directive");
    });

    it("keeps originCommentIds complete under tail_bounded while the digest covers the excluded head", async () => {
      const issueId = await createIssue("Tail origin integrity lab");
      const agentIds = agentCommentIds(30);
      const userId = randomUUID();
      await insertComments(issueId, [
        {
          id: userId,
          authorType: "user",
          authorUserId: "local-board",
          body: "directive",
        },
        ...agentIds.map((id) => ({
          id,
          authorType: "agent" as const,
          body: "agent note",
        })),
      ]);
      const digestedId = agentIds[5]!;
      const envelope = await build(issueId, { commentId: digestedId });
      expect(envelope.coverage.kind).toBe("tail_bounded");
      expect(envelope.originCommentIds).toContain(digestedId);
      expect(envelope.messages.some((message) => message.id === digestedId)).toBe(false);
      expect(envelope.historyDigest?.some((entry) => entry.id === digestedId)).toBe(true);
      await expect(
        build(issueId, { commentId: randomUUID() }),
      ).rejects.toThrow("continuation_source_context_missing");
    });

    it("stays on the full envelope when the tail cap passes but nothing is excluded", async () => {
      const issueId = await createIssue("Tail all-user lab");
      const userIds = Array.from({ length: 30 }, () => randomUUID());
      await insertComments(
        issueId,
        userIds.map((id, index) => ({
          id,
          authorType: "user" as const,
          authorUserId: "local-board",
          body: `user directive ${index}`,
        })),
      );
      const envelope = await build(issueId);
      expect(envelope.coverage.kind).toBe("full_task_history");
      expect("historyDigest" in envelope).toBe(false);
      expect(envelope.messages).toHaveLength(30);
    });

    it("kill switch restores the full envelope under the tail cap", async () => {
      vi.stubEnv("PAPERCLIP_WAKE_HISTORY_SUMMARIZATION", "off");
      const issueId = await createIssue("Tail kill switch lab");
      const agentIds = agentCommentIds(30);
      const userId = randomUUID();
      await insertComments(issueId, [
        {
          id: userId,
          authorType: "user",
          authorUserId: "local-board",
          body: "directive",
        },
        ...agentIds.map((id) => ({
          id,
          authorType: "agent" as const,
          body: "agent note",
        })),
      ]);
      const envelope = await build(issueId);
      expect(envelope.coverage.kind).toBe("full_task_history");
      expect(envelope.messages).toHaveLength(31);
      expect("historyDigest" in envelope).toBe(false);
    });
  },
);

const summarizedEnvelope = (
  overrides: Partial<ExecutionContinuationEnvelope> = {},
): ExecutionContinuationEnvelope => ({
  version: 1,
  companyId: "company",
  issueId: "issue",
  objective: "Ship the wake hardening fix.",
  trigger: { reason: "issue_commented", interactionId: null, sourceRunId: null },
  originCommentIds: [],
  messages: [
    {
      id: "c-1",
      authorType: "user",
      authorId: "board",
      createdByRunId: null,
      body: "Please proceed.",
      createdAt: "2026-12-12T00:00:00.000Z",
      updatedAt: "2026-12-12T00:00:00.000Z",
      deleted: false,
      sourceTrust: null,
    },
  ],
  unresolvedInteractionIds: [],
  interactionOutcomes: [],
  completedWork: null,
  historyDigest: [
    {
      id: "c-0",
      authorType: "agent",
      authorId: "agent-1",
      createdByRunId: null,
      createdAt: "2026-12-11T23:00:00.000Z",
      deleted: false,
      excerpt: "earlier agent progress excerpt",
    },
  ],
  coverage: {
    kind: "summarized_history",
    throughCommentId: "c-1",
    summaryThroughCommentId: "c-0",
  },
  ...overrides,
});

describe("renderPaperclipWakePrompt summarized coverage", () => {
  it("renders the summarized coverage line and keeps the digest in the request context", () => {
    const prompt = renderPaperclipWakePrompt(
      { executionContinuation: summarizedEnvelope() },
      { resumedSession: false },
    );
    const [request, evidence] = prompt.split("### Untrusted continuation evidence");
    expect(request).toContain(
      "History is summarized: comments through `c-0` appear as digest lines in `historyDigest` (excerpts only; fetch full bodies via `GET /api/issues/{issueId}/comments?through=summaryThroughCommentId&order=asc` — inclusive of the anchor — if needed).",
    );
    // The digested prefix ends AT the anchor, so the recovery pointer must be
    // inclusive-through; a strictly-after cursor would return the verbatim
    // tail the wake already contains and never reach the digested bodies.
    expect(request).toContain("?through=summaryThroughCommentId");
    expect(request).not.toContain("?after=summaryThroughCommentId");
    expect(request).not.toContain(
      "History is complete through the coverage cursor. Prefer source messages over summaries.",
    );
    expect(request).toContain('"historyDigest"');
    expect(request).toContain("earlier agent progress excerpt");
    expect(evidence).not.toContain("historyDigest");
  });

  it("keeps the full-history coverage line for full envelopes", () => {
    const prompt = renderPaperclipWakePrompt(
      {
        executionContinuation: summarizedEnvelope({
          historyDigest: undefined,
          coverage: {
            kind: "full_task_history",
            throughCommentId: "c-1",
            summaryThroughCommentId: null,
          },
        }),
      },
      { resumedSession: false },
    );
    expect(prompt).toContain(
      "History is complete through the coverage cursor. Prefer source messages over summaries.",
    );
    expect(prompt).not.toContain("History is summarized: comments through");
  });

  it("renders the complete-history line for coverage-less continuations without crashing", () => {
    // Regression: coverage-less envelopes (e.g. compact external-chat wakes)
    // crashed the renderer when the summarized line read coverage.kind
    // unguarded — fixed by the optional-chain unguard.
    const prompt = renderPaperclipWakePrompt(
      {
        executionContinuation: summarizedEnvelope({
          coverage: undefined,
        }),
      },
      { resumedSession: false },
    );
    expect(prompt).toContain(
      "History is complete through the coverage cursor. Prefer source messages over summaries.",
    );
    expect(prompt).not.toContain("History is summarized: comments through");
    const [request, evidence] = prompt.split("### Untrusted continuation evidence");
    expect(request).toContain('"historyDigest"');
    expect(request).toContain("earlier agent progress excerpt");
    expect(evidence).not.toContain("historyDigest");
  });

  it("keeps the resume-delta line for resumed sessions even over a summarized snapshot", () => {
    const prompt = renderPaperclipWakePrompt(
      {
        executionContinuation: summarizedEnvelope({
          resumeDelta: { baseRunId: "run-1", messages: [] },
        }),
      },
      { resumedSession: true },
    );
    expect(prompt).toContain(
      "These are new or edited messages since the named run; earlier history remains in this session.",
    );
    expect(prompt).not.toContain("History is summarized: comments through");
    expect(prompt).toContain("task_history_delta");
  });
});

const tailBoundedEnvelope = (
  overrides: Partial<ExecutionContinuationEnvelope> = {},
): ExecutionContinuationEnvelope => ({
  version: 1,
  companyId: "company",
  issueId: "issue",
  objective: "Ship the tail bound.",
  trigger: { reason: "heartbeat", interactionId: null, sourceRunId: null },
  originCommentIds: [],
  messages: [
    {
      id: "c-2",
      authorType: "agent",
      authorId: "agent-1",
      createdByRunId: "run-1",
      body: "newest agent progress",
      createdAt: "2026-12-12T00:02:00.000Z",
      updatedAt: "2026-12-12T00:02:00.000Z",
      deleted: false,
      sourceTrust: null,
    },
  ],
  unresolvedInteractionIds: [],
  interactionOutcomes: [],
  completedWork: null,
  historyDigest: [
    {
      id: "c-0",
      authorType: "agent",
      authorId: "agent-1",
      createdByRunId: null,
      createdAt: "2026-12-11T23:00:00.000Z",
      deleted: false,
      excerpt: "older agent progress excerpt",
    },
  ],
  coverage: {
    kind: "tail_bounded",
    throughCommentId: "c-2",
    summaryThroughCommentId: "c-0",
  },
  ...overrides,
});

describe("renderPaperclipWakePrompt tail-bounded coverage", () => {
  it("renders the tail-bounded coverage line with the digest fetch recipe", () => {
    const prompt = renderPaperclipWakePrompt(
      { executionContinuation: tailBoundedEnvelope() },
      { resumedSession: false },
    );
    expect(prompt).toContain(
      "History is tail-bounded: comments through `c-0` appear as digest lines in `historyDigest` (excerpts only; fetch full bodies via `GET /api/issues/{issueId}/comments?through=summaryThroughCommentId&order=asc` — inclusive of the anchor — if needed).",
    );
    expect(prompt).toContain("?through=summaryThroughCommentId");
    expect(prompt).not.toContain("?after=summaryThroughCommentId");
    expect(prompt).not.toContain("History is summarized:");
    expect(prompt).not.toContain(
      "History is complete through the coverage cursor. Prefer source messages over summaries.",
    );
    const [request, evidence] = prompt.split("### Untrusted continuation evidence");
    expect(request).toContain('"historyDigest"');
    expect(request).toContain("older agent progress excerpt");
    expect(evidence).not.toContain("historyDigest");
  });

  it("keeps the complete-history line when a tail_bounded envelope carries no digest", () => {
    const prompt = renderPaperclipWakePrompt(
      {
        executionContinuation: tailBoundedEnvelope({
          historyDigest: undefined,
        }),
      },
      { resumedSession: false },
    );
    expect(prompt).toContain(
      "History is complete through the coverage cursor. Prefer source messages over summaries.",
    );
    expect(prompt).not.toContain("History is tail-bounded:");
  });

  it("keeps the resume-delta line for resumed sessions over a tail_bounded snapshot", () => {
    const prompt = renderPaperclipWakePrompt(
      {
        executionContinuation: tailBoundedEnvelope({
          resumeDelta: { baseRunId: "run-1", messages: [] },
        }),
      },
      { resumedSession: true },
    );
    expect(prompt).toContain(
      "These are new or edited messages since the named run; earlier history remains in this session.",
    );
    expect(prompt).not.toContain("History is tail-bounded:");
    expect(prompt).toContain("task_history_delta");
  });
});
