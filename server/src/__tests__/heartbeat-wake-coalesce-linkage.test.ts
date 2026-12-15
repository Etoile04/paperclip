import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  companies,
  createDb,
  heartbeatRuns,
} from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { heartbeatService } from "../services/heartbeat.js";

// NFM-6200: the unbound-wake coalescing merge rewrites context_snapshot via
// `{...existing, ...incoming}`, and deriveTaskKey is a fallback chain
// (taskKey ?? taskId ?? issueId) — an equal derived scope does NOT imply an
// equal linkage pair. When an incoming wake adds a taskId (or issueId) key
// that the existing run's snapshot lacked, the denormalized
// context_issue_id / context_task_id columns must be recomputed from the
// MERGED snapshot, or the run's column mirrors go stale until the next
// deploy-time backfill repairs them.
describe("wakeup coalescing keeps context linkage columns on the merged snapshot", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase(
      "heartbeat-coalesce-linkage-",
    );
    db = createDb(temporary.connectionString);
  }, 120_000);

  afterAll(async () => {
    await temporary.cleanup();
  });

  it("recomputes the linkage columns when the merge adds a taskId the existing run lacked", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const queuedRunId = randomUUID();
    // The existing queued run is issue-bound (scope derives from issueId,
    // context_task_id null); the incoming unbound wake derives the SAME scope
    // from a taskId — the divergent pair the fallback chain lets coalesce.
    const sharedScope = `C${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}-1`;

    await db.insert(companies).values({
      id: companyId,
      name: "Coalesce linkage",
      issuePrefix: `C${companyId.slice(0, 7)}`,
      defaultResponsibleUserId: "board-user",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Maya",
      role: "ceo",
      status: "running",
      adapterType: "process",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { maxConcurrentRuns: 1 } },
    });
    await db.insert(heartbeatRuns).values({
      id: queuedRunId,
      companyId,
      agentId,
      status: "queued",
      contextSnapshot: { issueId: sharedScope, wakeReason: "issue_assigned" },
    });

    const heartbeat = heartbeatService(db);
    const coalesced = await heartbeat.wakeup(agentId, {
      source: "on_demand",
      triggerDetail: "manual",
      reason: "heartbeat_timer",
      contextSnapshot: { taskId: sharedScope },
    });

    // The wake must coalesce into the queued run, not queue a fresh one.
    expect(coalesced?.id).toBe(queuedRunId);
    const mergedSnapshot = coalesced?.contextSnapshot as Record<string, unknown>;
    expect(mergedSnapshot.issueId).toBe(sharedScope);
    expect(mergedSnapshot.taskId).toBe(sharedScope);
    // The column mirrors must match the merged snapshot: context_task_id must
    // flip from null to the merged taskId while context_issue_id carries over.
    expect(coalesced?.contextIssueId).toBe(sharedScope);
    expect(coalesced?.contextTaskId).toBe(sharedScope);
  });
});
