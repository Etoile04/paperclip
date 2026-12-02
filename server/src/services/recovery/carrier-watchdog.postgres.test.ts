import { randomUUID } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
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
  agentRuntimeState,
  routineRuns,
  routineTriggers,
  routines,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "../../__tests__/helpers/embedded-postgres.js";
import { heartbeatService } from "../heartbeat.js";
import { routineService } from "../routines.js";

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
    // Routine-carrier fixtures reference agents and cascade from companies —
    // clear them before the agents delete (FK routines_assignee_agent_id).
    await db.delete(agentRuntimeState);
    await db.delete(routineRuns);
    await db.delete(routineTriggers);
    await db.delete(routines);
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
    scheduledRetryReason?: string;
    scheduledRetryAttempt?: number;
    runtimeMode?: string;
  }): Promise<string> {
    const runId = randomUUID();
    const now = new Date();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId: input.companyId,
      agentId: input.agentId,
      invocationSource: "on_demand",
      status: "failed",
      ...(input.runtimeMode ? { runtimeMode: input.runtimeMode } : {}),
      startedAt: new Date(now.getTime() - 5 * MIN_MS),
      finishedAt: now,
      error: "forced terminal death fixture",
      errorCode: input.errorCode,
      contextSnapshot: { issueId: input.issueId, wakeReason: "issue_assigned" },
      processLossRetryCount: 1,
      ...(input.withTrackedChild ? { processPid: 42424, processGroupId: 42425 } : {}),
      ...(input.scheduledRetryReason
        ? { scheduledRetryReason: input.scheduledRetryReason }
        : {}),
      ...(input.scheduledRetryAttempt != null
        ? { scheduledRetryAttempt: input.scheduledRetryAttempt }
        : {}),
      resultJson: input.resultJson ?? null,
    });
    return runId;
  }

  // Routine-carrier fixture for the watchdog's routine probe (wired through
  // the real routineService probe so the detection surface is exercised
  // end-to-end at the DB layer).
  async function seedRoutineTriggerCarrier(input: {
    companyId: string;
    agentId: string;
    now: Date;
  }): Promise<{ routineId: string; triggerId: string }> {
    const routineId = randomUUID();
    const triggerId = randomUUID();
    await db.insert(routines).values({
      id: routineId,
      companyId: input.companyId,
      title: "carrier watchdog routine fixture",
      assigneeAgentId: input.agentId,
      status: "active",
    });
    await db.insert(routineTriggers).values({
      id: triggerId,
      companyId: input.companyId,
      routineId,
      kind: "schedule",
      enabled: true,
      archived: false,
      cronExpression: "*/5 * * * *",
      timezone: "UTC",
      nextRunAt: new Date(input.now.getTime() - 31 * MIN_MS),
      lastFiredAt: new Date(input.now.getTime() - 36 * MIN_MS),
    });
    return { routineId, triggerId };
  }

  function carrierRoutineProbe() {
    return {
      carrierSilenceRoutineProbe: {
        listSilentCarriers: (now: Date) => routineService(db as never).listSilentRoutineCarriers(now),
        // Detection-surface tests only: the real makeup dispatch detaches
        // run-prep work (ensureRuntimeState) that races this file's afterEach
        // cleanup. The dispatch path itself is bounded by the probe's own
        // spacing gate, covered in the routine-service unit lane.
        makeupDispatch: async () => false,
      },
    };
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

  it("AC1: acpx_turn_failed with a spent transient contract (true W49 row) also schedules a re-arm", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const issueId = await seedIssue({ companyId, agentId, status: "in_progress" });
    // True W49 signature (review Finding 1): the failed rung-2 run carries the
    // PERSISTED error-family contract — which survives ladder exhaustion —
    // AND its spent transient-ladder accounting. The probe must be spend-aware
    // (unspent rungs < ladder max), or this exact row strands at not_eligible.
    // runtimeMode "native" is the real acpx/Native-runner death shape — a
    // legacy-mode row with two spent provider attempts would (correctly) hit
    // the reconciliation veto instead.
    const runId = await seedTerminalDeadRun({
      companyId,
      agentId,
      issueId,
      errorCode: "acpx_turn_failed",
      runtimeMode: "native",
      resultJson: {
        errorFamily: "transient_upstream",
        executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
      },
      scheduledRetryReason: "transient_failure",
      scheduledRetryAttempt: 2,
    });

    const heartbeat = heartbeatService(db as never);
    const result = await heartbeat.scheduleTerminalDeathRearm!(runId);
    expect(result.outcome).toBe("scheduled");
    if (result.outcome !== "scheduled") return;
    const rearmRow = (
      await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, result.run.id)).limit(1)
    )[0];
    expect(rearmRow!.scheduledRetryReason).toBe("terminal_death_rearm");
    expect(rearmRow!.scheduledRetryAttempt).toBe(1);
  });

  it("AC1: the production transient-exhaustion branch hands an exhausted W49 run to the re-arm", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const issueId = await seedIssue({ companyId, agentId, status: "in_progress" });
    // The exhaustion site first spends the transient ladder in full and only
    // then hands the run to the bounded terminal-death re-arm. This drives
    // that exact two-step production branch.
    const runId = await seedTerminalDeadRun({
      companyId,
      agentId,
      issueId,
      errorCode: "acpx_turn_failed",
      runtimeMode: "native",
      resultJson: {
        errorFamily: "transient_upstream",
        executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
      },
      scheduledRetryReason: "transient_failure",
      scheduledRetryAttempt: 2,
    });

    const heartbeat = heartbeatService(db as never);
    const result = await heartbeat.transientExhaustionRearm!(runId);
    expect(result.outcome).toBe("scheduled");
    if (result.outcome !== "scheduled") return;
    expect(result.run.scheduledRetryReason).toBe("terminal_death_rearm");
  });

  it("AC3: an unspent transient ladder still owns the failed run — no terminal re-arm bleed", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const issueId = await seedIssue({ companyId, agentId, status: "in_progress" });
    // Rung 1 failed with unspent budget: the transient ladder schedules its
    // own rung 2; the terminal-death re-arm must NOT touch this run.
    const runId = await seedTerminalDeadRun({
      companyId,
      agentId,
      issueId,
      errorCode: "acpx_turn_failed",
      runtimeMode: "native",
      resultJson: {
        errorFamily: "transient_upstream",
        executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
      },
      scheduledRetryReason: "transient_failure",
      scheduledRetryAttempt: 1,
    });

    const heartbeat = heartbeatService(db as never);
    const result = await heartbeat.transientExhaustionRearm!(runId);
    expect(result.outcome).toBe("scheduled");
    if (result.outcome !== "scheduled") return;
    expect(result.run.scheduledRetryReason).toBe("transient_failure");
    expect(result.run.scheduledRetryAttempt).toBe(2);
  });

  it("AC1: a terminal death still needing reconciliation is not blindly replayed — it falls to the explicit disposition", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const issueId = await seedIssue({ companyId, agentId, status: "in_progress" });
    // Provider work started and the run needs reconciliation: a fresh turn
    // cannot safely replay it. The re-arm must NOT schedule; the caller's
    // fall-through (release + strand-reconciler escalation) owns the
    // disposition — audited, not silent. A veto decline is distinct from
    // budget exhaustion (review M3) and carries its own audit event.
    const runId = await seedTerminalDeadRun({
      companyId,
      agentId,
      issueId,
      errorCode: "acpx_turn_failed",
      resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: true } },
    });

    const heartbeat = heartbeatService(db as never);
    const result = await heartbeat.scheduleTerminalDeathRearm!(runId);
    expect(result.outcome).toBe("veto_declined");
    if (result.outcome !== "veto_declined") return;
    expect(result.errorCode).toBe("legacy_execution_requires_reconciliation");
    const [vetoEvent] = await db
      .select()
      .from(heartbeatRunEvents)
      .where(and(eq(heartbeatRunEvents.runId, runId), eq(heartbeatRunEvents.eventType, "lifecycle")))
      .orderBy(desc(heartbeatRunEvents.seq))
      .limit(1);
    expect(vetoEvent?.message).toContain("Terminal-death re-arm declined");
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

  it("AC2: a monitor policy that lost its next check is detected via its last heartbeat (review Finding 2)", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const now = new Date();
    // Lost-next-check signature: monitor policy retained in executionPolicy
    // but monitorNextCheckAt cleared — indistinguishable from idle today. The
    // last terminal run finished 45 min ago, past the silence threshold.
    const issueId = await seedIssue({ companyId, agentId, status: "in_progress" });
    await db
      .update(issues)
      .set({ executionPolicy: { monitor: { kind: "heartbeat", serviceName: "svc" } } })
      .where(eq(issues.id, issueId));
    await db.insert(heartbeatRuns).values({
      id: randomUUID(),
      companyId,
      agentId,
      invocationSource: "automation",
      status: "succeeded",
      startedAt: new Date(now.getTime() - 50 * MIN_MS),
      finishedAt: new Date(now.getTime() - 45 * MIN_MS),
      contextSnapshot: { issueId, wakeReason: "issue_monitor_due" },
    });

    const heartbeat = heartbeatService(db as never);
    const result = await heartbeat.carrierHeartbeatSilenceWatchdogTick(now);
    expect(result.silent).toBe(1);
    expect(result.rearmed).toBe(1);
    const [comment] = await db
      .select()
      .from(issueComments)
      .where(eq(issueComments.issueId, issueId))
      .limit(1);
    // Review M4: the re-arm emits the [HEARTBEAT]-class system comment.
    expect(comment?.body).toContain("[HEARTBEAT]");
  });

  it("AC2: a lost-next-check monitor whose last heartbeat is fresh is not flagged", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const now = new Date();
    const issueId = await seedIssue({ companyId, agentId, status: "in_progress" });
    await db
      .update(issues)
      .set({ executionPolicy: { monitor: { kind: "heartbeat", serviceName: "svc" } } })
      .where(eq(issues.id, issueId));
    await db.insert(heartbeatRuns).values({
      id: randomUUID(),
      companyId,
      agentId,
      invocationSource: "automation",
      status: "succeeded",
      startedAt: new Date(now.getTime() - 10 * MIN_MS),
      finishedAt: new Date(now.getTime() - 5 * MIN_MS),
      contextSnapshot: { issueId, wakeReason: "issue_monitor_due" },
    });

    const heartbeat = heartbeatService(db as never);
    const result = await heartbeat.carrierHeartbeatSilenceWatchdogTick(now);
    expect(result.silent).toBe(0);
  });

  it("AC2: an adapter stuck in error beyond the threshold on a scheduled-carrier owner is detected and re-armed (review Finding 2)", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const now = new Date();
    // The W49 24.3h-silence signature: the carrier's schedule itself is intact
    // (next check still in the future) but the owning adapter has sat in
    // error status past the threshold.
    const issueId = await seedIssue({
      companyId,
      agentId,
      status: "in_progress",
      monitorNextCheckAt: new Date(now.getTime() + 5 * MIN_MS),
    });
    await db
      .update(agents)
      .set({ status: "error", updatedAt: new Date(now.getTime() - 35 * MIN_MS) })
      .where(eq(agents.id, agentId));

    const heartbeat = heartbeatService(db as never);
    const result = await heartbeat.carrierHeartbeatSilenceWatchdogTick(now);
    expect(result.silent).toBe(1);
    expect(result.rearmed).toBe(1);
    // Inside the re-arm window: no escalation, carrier stays live.
    const [issueRow] = await db.select().from(issues).where(eq(issues.id, issueId)).limit(1);
    expect(issueRow!.status).toBe("in_progress");
  });

  it("AC2: an adapter in error without any scheduled carrier is not flagged", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const now = new Date();
    await db
      .update(agents)
      .set({ status: "error", updatedAt: new Date(now.getTime() - 35 * MIN_MS) })
      .where(eq(agents.id, agentId));

    const heartbeat = heartbeatService(db as never);
    const result = await heartbeat.carrierHeartbeatSilenceWatchdogTick(now);
    expect(result.silent).toBe(0);
    expect(result.rearmed).toBe(0);
  });

  // NFM-6118: the adapter-error persistence gate must age on the error-entry
  // clock, not on row touches. Timer-opted agents churn updated_at (and
  // last_heartbeat_at) on every interval claim with no status write, and
  // evaluateAgentInvokability does not block on status='error' — so without
  // the churn-immune clock the surface stays dark for a timer-opted agent
  // sitting in error past the threshold.
  it("AC2 (NFM-6118): a timer-opted agent with a churning updatedAt but error persisted past the threshold is still reported silent", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const now = new Date();
    // The W49-style shape: the carrier's schedule itself is intact (next
    // check still in the future) while the owning adapter sits in error.
    const issueId = await seedIssue({
      companyId,
      agentId,
      status: "in_progress",
      monitorNextCheckAt: new Date(now.getTime() + 5 * MIN_MS),
    });
    await db
      .update(agents)
      .set({
        status: "error",
        errorEnteredAt: new Date(now.getTime() - 35 * MIN_MS),
        updatedAt: new Date(now.getTime() - 2 * MIN_MS),
      })
      .where(eq(agents.id, agentId));

    const heartbeat = heartbeatService(db as never);
    const result = await heartbeat.carrierHeartbeatSilenceWatchdogTick(now);
    expect(result.silent).toBe(1);
    expect(result.rearmed).toBe(1);
    const [issueRow] = await db.select().from(issues).where(eq(issues.id, issueId)).limit(1);
    expect(issueRow!.monitorWakeRequestedAt).toBeNull();
  });

  it("AC2 (NFM-6118): a fresh adapter error inside the threshold is not flagged even when updatedAt churns", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const now = new Date();
    await seedIssue({
      companyId,
      agentId,
      status: "in_progress",
      monitorNextCheckAt: new Date(now.getTime() + 5 * MIN_MS),
    });
    await db
      .update(agents)
      .set({
        status: "error",
        errorEnteredAt: new Date(now.getTime() - 5 * MIN_MS),
        updatedAt: new Date(now.getTime() - 1 * MIN_MS),
      })
      .where(eq(agents.id, agentId));

    const heartbeat = heartbeatService(db as never);
    const result = await heartbeat.carrierHeartbeatSilenceWatchdogTick(now);
    expect(result.silent).toBe(0);
    expect(result.rearmed).toBe(0);
  });

  it("NFM-6118: finalizeAgentStatus stamps errorEnteredAt on entering error, keeps it on repeat failures, clears it on leaving error", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const heartbeat = heartbeatService(db as never);

    await heartbeat.finalizeAgentStatus!(agentId, "failed", "boom");
    let [row] = await db.select().from(agents).where(eq(agents.id, agentId)).limit(1);
    expect(row!.status).toBe("error");
    expect(row!.errorEnteredAt).toBeInstanceOf(Date);
    const firstStamp = row!.errorEnteredAt!;

    // A repeat failure while already in error must NOT refresh the stamp —
    // refreshing would churn the clock the same way the timer claims do.
    await new Promise((resolve) => setTimeout(resolve, 20));
    await heartbeat.finalizeAgentStatus!(agentId, "failed", "boom again");
    [row] = await db.select().from(agents).where(eq(agents.id, agentId)).limit(1);
    expect(row!.status).toBe("error");
    expect(row!.errorEnteredAt!.getTime()).toBe(firstStamp.getTime());

    // Leaving error clears the clock alongside errorReason.
    await heartbeat.finalizeAgentStatus!(agentId, "succeeded", null);
    [row] = await db.select().from(agents).where(eq(agents.id, agentId)).limit(1);
    expect(row!.status).toBe("idle");
    expect(row!.errorEnteredAt).toBeNull();
    expect(row!.errorReason).toBeNull();
  });

  it("AC2: a same-carrier escalation inside the rate-limit window suppresses re-escalation without new evidence (review M5)", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const now = new Date();
    const issueId = await seedIssue({
      companyId,
      agentId,
      status: "in_progress",
      monitorNextCheckAt: new Date(now.getTime() - 75 * MIN_MS),
      monitorWakeRequestedAt: new Date(now.getTime() - 70 * MIN_MS),
    });
    // A recent arm attempt exists (10 min ago) and no new failed-run verdict
    // arrived since: the recovery layer's 6h window must suppress the repeat.
    await db.insert(issueRecoveryActions).values({
      companyId,
      sourceIssueId: issueId,
      kind: "stranded_recovery",
      status: "resolved",
      cause: "carrier_silence",
      fingerprint: "carrier-watchdog-fixture",
      nextAction: "monitor",
      lastAttemptAt: new Date(now.getTime() - 10 * MIN_MS),
    });

    const heartbeat = heartbeatService(db as never);
    const result = await heartbeat.carrierHeartbeatSilenceWatchdogTick(now);
    expect(result.silent).toBe(1);
    expect(result.escalated).toBe(0);
    const [issueRow] = await db.select().from(issues).where(eq(issues.id, issueId)).limit(1);
    expect(issueRow!.status).toBe("in_progress");
  });

  it("AC2: an overdue routine trigger is detected by the watchdog via the routine probe", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const now = new Date();
    await seedRoutineTriggerCarrier({ companyId, agentId, now });

    const heartbeat = heartbeatService(db as never, carrierRoutineProbe());
    const result = await heartbeat.carrierHeartbeatSilenceWatchdogTick(now);
    expect(result.silent).toBe(1);
  });

  it("AC2: a routine carrier with an open routine run is not flagged silent (review M6 live-run cross-check)", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const now = new Date();
    const { triggerId } = await seedRoutineTriggerCarrier({ companyId, agentId, now });
    // The expected fire DID materialize a routine run and it is still open —
    // the watchdog must not flag the carrier (or pump a duplicate makeup).
    await db.insert(routineRuns).values({
      id: randomUUID(),
      companyId,
      routineId: (await db.select().from(routineTriggers).where(eq(routineTriggers.id, triggerId)).limit(1))[0]!
        .routineId,
      triggerId,
      source: "schedule",
      status: "received",
      triggeredAt: new Date(now.getTime() - 30 * MIN_MS),
    });

    const heartbeat = heartbeatService(db as never, carrierRoutineProbe());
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
