import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  companies,
  createDb,
  executionWorkspaces,
  heartbeatRuns,
  issueRecoveryActions,
  issues,
  projects,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "../../__tests__/helpers/embedded-postgres.js";
import { recoveryService } from "./service.js";

// NFM-6224 D3a/D3b acceptance scenarios. The recovery scanner used to match
// issue-bound runs via `contextSnapshot ->> 'issueId'`, which is blind to runs
// that carry the binding on the denormalized `context_issue_id` column with
// the snapshot key unset (NFM-6222 verdict: SRE runs 315fbc6d / 752a90b8 were
// invisible while the scanner re-blocked NFM-6173 on a stale setup_failed
// terminal). AC1: column-bound in-flight run -> no re-block. AC2: repaired
// precondition -> exactly one bounded recheck dispatch. AC3: still-unavailable
// workspace -> re-block as today. AC4: column-bound runs are matched at all.

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

type TestDb = ReturnType<typeof createDb>;
type TempDb = Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
const openTestDbs: TempDb[] = [];

const SETUP_FAILED_MESSAGE =
  "Issue NFM-6173 requested inherited execution workspace reuse for WORKSPACE_ID_TOKEN, but the workspace could not be restored. Repair or unarchive the referenced execution workspace, or intentionally clear the issue's reuse_existing workspace binding before retrying.";

type Fixture = {
  db: TestDb;
  companyId: string;
  agentId: string;
  issueId: string;
  workspaceId: string;
};

async function seedFixture(): Promise<Fixture> {
  const temporary = await startEmbeddedPostgresTestDatabase("recovery-run-matching-");
  openTestDbs.push(temporary);
  const db = createDb(temporary.connectionString);
  const companyId = randomUUID();
  const agentId = randomUUID();
  const issueId = randomUUID();
  const projectId = randomUUID();
  const workspaceId = randomUUID();
  await db.insert(companies).values({
    id: companyId,
    name: "Recovery run matching",
    issuePrefix: `RRM${companyId.slice(0, 4)}`,
    requireBoardApprovalForNewAgents: false,
  });
  await db.insert(agents).values({
    id: agentId,
    companyId,
    name: "RecoveryRunMatchingAgent",
    role: "engineer",
    status: "active",
    adapterType: "codex_local",
    adapterConfig: {},
    runtimeConfig: {},
    permissions: {},
  });
  await db.insert(projects).values({ id: projectId, companyId, name: "Run matching" });
  // issues.execution_workspace_id and execution_workspaces.source_issue_id
  // reference each other — insert the bare issue, then the workspace, then bind.
  await db.insert(issues).values({
    id: issueId,
    companyId,
    identifier: `RRM-1`,
    title: "Recovery run matching lane",
    description: "Fixture issue for recovery run-matching acceptance tests.",
    status: "in_progress",
    assigneeAgentId: agentId,
    executionWorkspacePreference: "reuse_existing",
    originKind: "manual",
  });
  await db.insert(executionWorkspaces).values({
    id: workspaceId,
    companyId,
    projectId,
    sourceIssueId: issueId,
    mode: "task_session",
    strategyType: "git_worktree",
    name: "lane-worktree",
    status: "active",
    cwd: "/tmp/does-not-matter",
  });
  await fixturelessIssueBinding(db, issueId, workspaceId);
  return { db, companyId, agentId, issueId, workspaceId };
}

function runValues(input: {
  companyId: string;
  agentId: string;
  issueId: string;
  status: string;
  errorCode?: string | null;
  error?: string | null;
  contextIssueId: string | null;
  contextSnapshot: Record<string, unknown>;
  createdAt: Date;
  /** Failed pre-adapter runs carry bootstrap evidence proving no provider work started. */
  resultJson?: Record<string, unknown> | null;
}) {
  return {
    companyId: input.companyId,
    agentId: input.agentId,
    invocationSource: "automation",
    triggerDetail: "system",
    status: input.status,
    errorCode: input.errorCode ?? null,
    error: input.error ?? null,
    resultJson: input.resultJson ?? null,
    contextIssueId: input.contextIssueId,
    contextTaskId: null,
    contextSnapshot: input.contextSnapshot,
    createdAt: input.createdAt,
    updatedAt: input.createdAt,
  };
}

// Mirrors the setup-failure writer's resultJson (heartbeat.ts setupFailureResultJson):
// bootstrap evidence that the provider never started — this is what exempts a
// setup_failed terminal from legacy execution reconciliation.
const SETUP_FAILED_RESULT_JSON = {
  executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
};

async function fixturelessIssueBinding(db: TestDb, issueId: string, workspaceId: string) {
  await db
    .update(issues)
    .set({ executionWorkspaceId: workspaceId })
    .where(eq(issues.id, issueId));
}

async function recoveryActionFor(fixture: Fixture) {
  const [action] = await fixture.db
    .select()
    .from(issueRecoveryActions)
    .where(
      and(
        eq(issueRecoveryActions.companyId, fixture.companyId),
        eq(issueRecoveryActions.sourceIssueId, fixture.issueId),
      ),
    )
    .limit(1);
  return action ?? null;
}

describeEmbeddedPostgres("recovery scanner matches issue-bound runs via context_issue_id (NFM-6224)", () => {
  afterAll(async () => {
    for (const temporary of openTestDbs.splice(0)) {
      await temporary.cleanup();
    }
  }, 120_000);

  it("AC1/AC4: a column-bound in-flight run is visible — the scan does not re-block", async () => {
    const fixture = await seedFixture();
    const staleAt = new Date(Date.now() - 3 * 60 * 60 * 1000);
    // The stale setup_failed terminal, snapshot-bound (legacy shape).
    await fixture.db.insert(heartbeatRuns).values(
      runValues({
        companyId: fixture.companyId,
        agentId: fixture.agentId,
        issueId: fixture.issueId,
        status: "failed",
        errorCode: "setup_failed",
        resultJson: SETUP_FAILED_RESULT_JSON,
        error: SETUP_FAILED_MESSAGE.replace("WORKSPACE_ID_TOKEN", fixture.workspaceId),
        contextIssueId: fixture.issueId,
        contextSnapshot: { issueId: fixture.issueId, taskId: fixture.issueId, wakeReason: "issue_monitor_due" },
        createdAt: staleAt,
      }),
    );
    // The live SRE timer run: bound via the COLUMN with the snapshot key unset
    // (the NFM-6203-era divergence), actively running at scan time.
    await fixture.db.insert(heartbeatRuns).values(
      runValues({
        companyId: fixture.companyId,
        agentId: fixture.agentId,
        issueId: fixture.issueId,
        status: "running",
        contextIssueId: fixture.issueId,
        contextSnapshot: { wakeReason: "issue_monitor_due", source: "timer" },
        createdAt: new Date(Date.now() - 5 * 60 * 1000),
      }),
    );

    const enqueueWakeup = vi.fn().mockResolvedValue({ id: randomUUID() });
    const service = recoveryService(fixture.db, { enqueueWakeup });
    const result = await service.reconcileStrandedAssignedIssues();

    expect(result.escalated).toBe(0);
    expect(result.issueIds).not.toContain(fixture.issueId);
    expect(enqueueWakeup).not.toHaveBeenCalled();
    const [issue] = await fixture.db.select().from(issues).where(eq(issues.id, fixture.issueId));
    expect(issue.status).toBe("in_progress");
    expect(await recoveryActionFor(fixture)).toBeNull();
  });

  it("AC2: repaired workspace precondition enqueues exactly one bounded recheck dispatch instead of re-blocking", async () => {
    const fixture = await seedFixture();
    const workspaceId = fixture.workspaceId;
    await fixture.db.insert(heartbeatRuns).values(
      runValues({
        companyId: fixture.companyId,
        agentId: fixture.agentId,
        issueId: fixture.issueId,
        status: "failed",
        errorCode: "setup_failed",
        resultJson: SETUP_FAILED_RESULT_JSON,
        error: SETUP_FAILED_MESSAGE.replace("WORKSPACE_ID_TOKEN", workspaceId),
        contextIssueId: fixture.issueId,
        contextSnapshot: { issueId: fixture.issueId, taskId: fixture.issueId, wakeReason: "issue_monitor_due" },
        createdAt: new Date(Date.now() - 3 * 60 * 60 * 1000),
      }),
    );

    const enqueueWakeup = vi.fn().mockResolvedValue({ id: randomUUID() });
    const service = recoveryService(fixture.db, { enqueueWakeup });
    const result = await service.reconcileStrandedAssignedIssues();

    expect(result.escalated).toBe(0);
    expect(result.workspaceRecheckEnqueued).toBe(1);
    expect(enqueueWakeup).toHaveBeenCalledTimes(1);
    const call = enqueueWakeup.mock.calls[0];
    // call[0] = agentId, call[1] = wakeup input
    expect(call[0]).toBe(fixture.agentId);
    expect(call[1].contextSnapshot.workspaceRecheckOfRunId).toBeDefined();
    expect(call[1].contextSnapshot.issueId).toBe(fixture.issueId);
    expect(call[1].reason).toBe("issue_continuation_needed");
    const [issue] = await fixture.db.select().from(issues).where(eq(issues.id, fixture.issueId));
    expect(issue.status).toBe("in_progress");
    expect(await recoveryActionFor(fixture)).toBeNull();
  });

  it("AC2 (bounded): a second failure of the recheck-driven run re-blocks — no loop", async () => {
    const fixture = await seedFixture();
    const originalTerminalAt = new Date(Date.now() - 3 * 60 * 60 * 1000);
    const recheckRunId = randomUUID();
    // Original stale terminal…
    await fixture.db.insert(heartbeatRuns).values(
      runValues({
        companyId: fixture.companyId,
        agentId: fixture.agentId,
        issueId: fixture.issueId,
        status: "failed",
        errorCode: "setup_failed",
        resultJson: SETUP_FAILED_RESULT_JSON,
        error: SETUP_FAILED_MESSAGE.replace("WORKSPACE_ID_TOKEN", fixture.workspaceId),
        contextIssueId: fixture.issueId,
        contextSnapshot: { issueId: fixture.issueId, taskId: fixture.issueId },
        createdAt: originalTerminalAt,
      }),
    );
    // …then the recheck-driven dispatch that failed again with the same shape.
    // Its context carries the bounded marker naming the original terminal.
    await fixture.db.insert(heartbeatRuns).values(
      runValues({
        companyId: fixture.companyId,
        agentId: fixture.agentId,
        issueId: fixture.issueId,
        status: "failed",
        errorCode: "setup_failed",
        resultJson: SETUP_FAILED_RESULT_JSON,
        error: SETUP_FAILED_MESSAGE.replace("WORKSPACE_ID_TOKEN", fixture.workspaceId),
        contextIssueId: fixture.issueId,
        contextSnapshot: {
          issueId: fixture.issueId,
          taskId: fixture.issueId,
          wakeReason: "issue_continuation_needed",
          retryReason: "issue_continuation_needed",
          source: "issue.setup_failed_workspace_recheck",
          workspaceRecheckOfRunId: recheckRunId,
        },
        createdAt: new Date(Date.now() - 10 * 60 * 1000),
      }),
    );

    const enqueueWakeup = vi.fn().mockResolvedValue({ id: randomUUID() });
    const service = recoveryService(fixture.db, { enqueueWakeup });
    const result = await service.reconcileStrandedAssignedIssues();

    expect(result.escalated).toBe(1);
    expect(result.workspaceRecheckEnqueued).toBe(0);
    expect(enqueueWakeup).not.toHaveBeenCalled();
    const [issue] = await fixture.db.select().from(issues).where(eq(issues.id, fixture.issueId));
    expect(issue.status).toBe("blocked");
  });

  it("AC3: a still-archived workspace re-blocks as today", async () => {
    const fixture = await seedFixture();
    await fixture.db
      .update(executionWorkspaces)
      .set({ status: "archived", cleanupReason: "worktree_cleanup" })
      .where(eq(executionWorkspaces.id, fixture.workspaceId));
    await fixture.db.insert(heartbeatRuns).values(
      runValues({
        companyId: fixture.companyId,
        agentId: fixture.agentId,
        issueId: fixture.issueId,
        status: "failed",
        errorCode: "setup_failed",
        resultJson: SETUP_FAILED_RESULT_JSON,
        error: SETUP_FAILED_MESSAGE.replace("WORKSPACE_ID_TOKEN", fixture.workspaceId),
        contextIssueId: fixture.issueId,
        contextSnapshot: { issueId: fixture.issueId, taskId: fixture.issueId },
        createdAt: new Date(Date.now() - 3 * 60 * 60 * 1000),
      }),
    );

    const enqueueWakeup = vi.fn().mockResolvedValue({ id: randomUUID() });
    const service = recoveryService(fixture.db, { enqueueWakeup });
    const result = await service.reconcileStrandedAssignedIssues();

    expect(result.workspaceRecheckEnqueued).toBe(0);
    expect(result.escalated).toBe(1);
    expect(enqueueWakeup).not.toHaveBeenCalled();
    const [issue] = await fixture.db.select().from(issues).where(eq(issues.id, fixture.issueId));
    expect(issue.status).toBe("blocked");
    const action = await recoveryActionFor(fixture);
    expect(action).not.toBeNull();
  });

  it("AC3 (fail-closed): a non-reuse setup_failed shape re-blocks without any recheck", async () => {
    const fixture = await seedFixture();
    await fixture.db.insert(heartbeatRuns).values(
      runValues({
        companyId: fixture.companyId,
        agentId: fixture.agentId,
        issueId: fixture.issueId,
        status: "failed",
        errorCode: "setup_failed",
        resultJson: SETUP_FAILED_RESULT_JSON,
        error: "spawn git ENOENT: the base project checkout path is empty.",
        contextIssueId: fixture.issueId,
        contextSnapshot: { issueId: fixture.issueId, taskId: fixture.issueId },
        createdAt: new Date(Date.now() - 3 * 60 * 60 * 1000),
      }),
    );

    const enqueueWakeup = vi.fn().mockResolvedValue({ id: randomUUID() });
    const service = recoveryService(fixture.db, { enqueueWakeup });
    const result = await service.reconcileStrandedAssignedIssues();

    expect(result.workspaceRecheckEnqueued).toBe(0);
    expect(result.escalated).toBe(1);
    expect(enqueueWakeup).not.toHaveBeenCalled();
  });

  it("AC4: the latest terminal run bound via the column supersedes an older snapshot-bound terminal", async () => {
    const fixture = await seedFixture();
    // Older snapshot-bound failed terminal…
    await fixture.db.insert(heartbeatRuns).values(
      runValues({
        companyId: fixture.companyId,
        agentId: fixture.agentId,
        issueId: fixture.issueId,
        status: "failed",
        errorCode: "setup_failed",
        resultJson: SETUP_FAILED_RESULT_JSON,
        error: SETUP_FAILED_MESSAGE.replace("WORKSPACE_ID_TOKEN", fixture.workspaceId),
        contextIssueId: fixture.issueId,
        contextSnapshot: { issueId: fixture.issueId, taskId: fixture.issueId },
        createdAt: new Date(Date.now() - 3 * 60 * 60 * 1000),
      }),
    );
    // …newer column-bound failed terminal with a DIFFERENT code. If the
    // scanner still matched on the snapshot key it would cite the OLD run.
    await fixture.db.insert(heartbeatRuns).values(
      runValues({
        companyId: fixture.companyId,
        agentId: fixture.agentId,
        issueId: fixture.issueId,
        status: "failed",
        errorCode: "budget_exhausted",
        error: "budget exhausted for this billing period",
        resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } },
        contextIssueId: fixture.issueId,
        // Divergent binding shape: column carries the issue, snapshot carries
        // only the taskId (the wake-coalesce merge shape) — issueId unset.
        contextSnapshot: { wakeReason: "issue_monitor_due", taskId: fixture.issueId },
        createdAt: new Date(Date.now() - 10 * 60 * 1000),
      }),
    );

    const enqueueWakeup = vi.fn().mockResolvedValue({ id: randomUUID() });
    const service = recoveryService(fixture.db, { enqueueWakeup });
    const result = await service.reconcileStrandedAssignedIssues();

    expect(result.escalated).toBe(1);
    const action = await recoveryActionFor(fixture);
    expect(action).not.toBeNull();
    const evidence = (action?.evidence ?? {}) as Record<string, unknown>;
    expect(evidence.latestRunErrorCode).toBe("budget_exhausted");
  });
});
