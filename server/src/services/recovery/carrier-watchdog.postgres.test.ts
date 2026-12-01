import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agentWakeupRequests,
  agents,
  companies,
  heartbeatRunEvents,
  heartbeatRuns,
  issueComments,
  issueRecoveryActions,
  issues,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "../../__tests__/helpers/embedded-postgres.js";
import { heartbeatService } from "../heartbeat.js";

// NFM-6116 AC1/AC2 evidence at the DB layer: a forced terminal death on an
// in-flight issue must yield a scheduled re-arm (no silent strand state), and
// the carrier heartbeat-silence watchdog must auto-wake a silent monitor
// carrier and escalate persisting silence to the recovery owner.
const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres carrier-watchdog tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

const MIN_MS = 60 * 1000;

describeEmbeddedPostgres("terminal-death re-arm + carrier silence watchdog (NFM-6116)", () => {
  let db!: ReturnType<typeof import("@paperclipai/db").createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-carrier-watchdog-");
    db = (await import("@paperclipai/db")).createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.delete(issueComments);
    await db.delete(issueRecoveryActions);
    await db.delete(activityLog);
    await db.delete(issues);
    await db.delete(heartbeatRunEvents);
    await db.delete(heartbeatRuns);
    await db.delete(agentWakeupRequests);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedCompanyAndAgent(input: { adapterType?: string } = {}): Promise<{
    companyId: string;
    agentId: string;
  }> {
    const companyId = randomUUID();
    const agentId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `CW${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CarrierWatchdogFixture",
      role: "engineer",
      status: "active",
      adapterType: input.adapterType ?? "codex_local",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } },
      permissions: {},
    });
    return { companyId, agentId };
  }

  async function seedIssue(input: {
    companyId: string;
    agentId: string;
    status?: string;
    monitorNextCheckAt?: Date | null;
    monitorWakeRequestedAt?: Date | null;
  }): Promise<string> {
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId: input.companyId,
      title: "NFM-6116 watchdog fixture issue",
      status: input.status ?? "in_progress",
      priority: "medium",
      assigneeAgentId: input.agentId,
      monitorNextCheckAt: input.monitorNextCheckAt ?? null,
      monitorWakeRequestedAt: input.monitorWakeRequestedAt ?? null,
    });
    return issueId;
  }

  async function seedTerminalDeadRun(input: {
    companyId: string;
    agentId: string;
    issueId: string;
    errorCode: string;
    resultJson?: Record<string, unknown>;
    withTrackedChild?: boolean;
  }): Promise<string> {
    const runId = randomUUID();
    const now = new Date();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId: input.companyId,
      agentId: input.agentId,
      invocationSource: "on_demand",
      status: "failed",
      startedAt: new Date(now.getTime() - 5 * MIN_MS),
      finishedAt: now,
      error: "forced terminal death fixture",
      errorCode: input.errorCode,
      contextSnapshot: { issueId: input.issueId, wakeReason: "issue_assigned" },
      processLossRetryCount: 1,
      ...(input.withTrackedChild ? { processPid: 42424, processGroupId: 42425 } : {}),
      resultJson: input.resultJson ?? null,
    });
    return runId;
  }

  it("AC1: a forced process_lost terminal death on an in-flight issue schedules a bounded re-arm rung", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const issueId = await seedIssue({ companyId, agentId, status: "in_progress" });
    // Production orphan-reap shape: tracked local child + spent retry-once
    // budget = positive death evidence (the NFM-4784/4785 contract shape).
    const runId = await seedTerminalDeadRun({
      companyId,
      agentId,
      issueId,
      errorCode: "process_lost",
      withTrackedChild: true,
    });

    const heartbeat = heartbeatService(db as never);
    const result = await heartbeat.scheduleTerminalDeathRearm!(runId);
    expect(result.outcome).toBe("scheduled");
    if (result.outcome !== "scheduled") return;

    const rearmRow = (
      await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, result.run.id)).limit(1)
    )[0];
    expect(rearmRow).toBeTruthy();
    expect(rearmRow!.status).toBe("scheduled_retry");
    expect(rearmRow!.scheduledRetryAt).not.toBeNull();
    expect(rearmRow!.scheduledRetryReason).toBe("terminal_death_rearm");
    expect(rearmRow!.contextSnapshot?.issueId).toBe(issueId);
  });

  it("AC1: acpx_turn_failed with a spent transient contract also schedules a re-arm", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const issueId = await seedIssue({ companyId, agentId, status: "in_progress" });
    // W49 signature: the session never started provider work (pre-window
    // egress contention) — bootstrap evidence with providerWorkStarted=false
    // needs no reconciliation, so the fresh re-arm dispatch is safe.
    const runId = await seedTerminalDeadRun({
      companyId,
      agentId,
      issueId,
      errorCode: "acpx_turn_failed",
      resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } },
    });

    const heartbeat = heartbeatService(db as never);
    const result = await heartbeat.scheduleTerminalDeathRearm!(runId);
    expect(result.outcome).toBe("scheduled");
    if (result.outcome !== "scheduled") return;
    const rearmRow = (
      await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, result.run.id)).limit(1)
    )[0];
    expect(rearmRow!.scheduledRetryReason).toBe("terminal_death_rearm");
  });

  it("AC1: a terminal death still needing reconciliation is not blindly replayed — it falls to the explicit disposition", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const issueId = await seedIssue({ companyId, agentId, status: "in_progress" });
    // Provider work started and the run needs reconciliation: a fresh turn
    // cannot safely replay it. The re-arm must NOT schedule; the caller's
    // fall-through (release + strand-reconciler escalation) owns the
    // disposition — audited, not silent.
    const runId = await seedTerminalDeadRun({
      companyId,
      agentId,
      issueId,
      errorCode: "acpx_turn_failed",
      resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: true } },
    });

    const heartbeat = heartbeatService(db as never);
    const result = await heartbeat.scheduleTerminalDeathRearm!(runId);
    expect(result.outcome).toBe("rearm_exhausted");
  });

  it("AC1: non-terminal failure classes are not eligible (no ladder bleed)", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const issueId = await seedIssue({ companyId, agentId, status: "in_progress" });
    const runId = await seedTerminalDeadRun({ companyId, agentId, issueId, errorCode: "claude_auth_required" });

    const heartbeat = heartbeatService(db as never);
    const result = await heartbeat.scheduleTerminalDeathRearm!(runId);
    expect(result.outcome).toBe("not_eligible");
  });

  it("AC2: one watchdog tick auto-wakes a silent monitor carrier (stale claim cleared)", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const now = new Date();
    await seedIssue({
      companyId,
      agentId,
      status: "in_progress",
      monitorNextCheckAt: new Date(now.getTime() - 31 * MIN_MS),
      monitorWakeRequestedAt: new Date(now.getTime() - 20 * MIN_MS),
    });

    const heartbeat = heartbeatService(db as never);
    const result = await heartbeat.carrierHeartbeatSilenceWatchdogTick(now);
    expect(result.silent).toBe(1);
    expect(result.rearmed).toBe(1);

    const [issueRow] = await db.select().from(issues).where(eq(issues.companyId, companyId)).limit(1);
    expect(issueRow!.monitorWakeRequestedAt).toBeNull();
  });

  it("AC2: persisting silence escalates to the recovery owner (blocked + recovery action)", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const now = new Date();
    await seedIssue({
      companyId,
      agentId,
      status: "in_progress",
      monitorNextCheckAt: new Date(now.getTime() - 75 * MIN_MS),
      monitorWakeRequestedAt: new Date(now.getTime() - 70 * MIN_MS),
    });

    const heartbeat = heartbeatService(db as never);
    const result = await heartbeat.carrierHeartbeatSilenceWatchdogTick(now);
    expect(result.silent).toBe(1);
    expect(result.escalated).toBe(1);

    const [issueRow] = await db.select().from(issues).where(eq(issues.companyId, companyId)).limit(1);
    expect(issueRow!.status).toBe("blocked");
    const [action] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.companyId, companyId))
      .limit(1);
    expect(action).toBeTruthy();
  });

  it("AC2: a carrier with a live run is not flagged silent", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const now = new Date();
    const issueId = await seedIssue({
      companyId,
      agentId,
      status: "in_progress",
      monitorNextCheckAt: new Date(now.getTime() - 31 * MIN_MS),
    });
    await db.insert(heartbeatRuns).values({
      id: randomUUID(),
      companyId,
      agentId,
      invocationSource: "automation",
      status: "running",
      contextSnapshot: { issueId, wakeReason: "issue_monitor_due" },
    });

    const heartbeat = heartbeatService(db as never);
    const result = await heartbeat.carrierHeartbeatSilenceWatchdogTick(now);
    expect(result.silent).toBe(0);
    expect(result.rearmed).toBe(0);
  });

  it("AC2: the watchdog never flags healthy carriers", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const now = new Date();
    await seedIssue({
      companyId,
      agentId,
      status: "in_progress",
      monitorNextCheckAt: new Date(now.getTime() + 5 * MIN_MS),
    });

    const heartbeat = heartbeatService(db as never);
    const result = await heartbeat.carrierHeartbeatSilenceWatchdogTick(now);
    expect(result.silent).toBe(0);
  });

  it("AC3: the transient ladder of the source run is untouched by a re-arm (per-reason accounting)", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const issueId = await seedIssue({ companyId, agentId, status: "in_progress" });
    const runId = await seedTerminalDeadRun({
      companyId,
      agentId,
      issueId,
      errorCode: "process_lost",
      withTrackedChild: true,
    });

    const heartbeat = heartbeatService(db as never);
    const result = await heartbeat.scheduleTerminalDeathRearm!(runId);
    expect(result.outcome).toBe("scheduled");
    if (result.outcome !== "scheduled") return;

    const [sourceRow] = await db
      .select()
      .from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.id, runId)))
      .limit(1);
    // The source run's audit state is unchanged: still failed process_lost.
    expect(sourceRow!.status).toBe("failed");
    expect(sourceRow!.errorCode).toBe("process_lost");
    // The re-arm rung carries its own reason namespace.
    const rearmRow = (
      await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, result.run.id)).limit(1)
    )[0];
    expect(rearmRow!.scheduledRetryReason).toBe("terminal_death_rearm");
    expect(rearmRow!.scheduledRetryReason).not.toBe("transient_failure");
  });
});
