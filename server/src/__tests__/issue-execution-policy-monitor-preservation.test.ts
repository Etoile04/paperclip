import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { agents, companies, createDb, issues } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { issueService } from "../services/issues.ts";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

// A monitor arm shaped like the SRE soak-lane arm on NFM-6048: monitor-bearing
// policy block plus the scheduler columns the monitor scheduler claims on.
const armedMonitor = {
  nextCheckAt: "2026-12-12T04:20:00.000Z",
  notes: "mf-116 re-arm",
  scheduledBy: "assignee",
  kind: "external_service",
  serviceName: "sre-d2g3-soak-tick",
  externalRef: "mf-115",
  timeoutAt: null,
  maxAttempts: null,
  recoveryPolicy: "wake_owner",
};
const armedPolicy = { mode: "normal", commentRequired: true, stages: [], monitor: armedMonitor };

type TestDb = Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
const openTestDbs: TestDb[] = [];

async function seedIssueWithArmedMonitor(): Promise<{
  db: ReturnType<typeof createDb>;
  issueId: string;
}> {
  const tempDb = await startEmbeddedPostgresTestDatabase("paperclip-monitor-preservation-");
  openTestDbs.push(tempDb);
  const db = createDb(tempDb.connectionString);
  const companyId = randomUUID();
  const agentId = randomUUID();
  const issueId = randomUUID();
  await db.insert(companies).values({
    id: companyId,
    name: "Paperclip",
    issuePrefix: "MNP",
    requireBoardApprovalForNewAgents: false,
  });
  await db.insert(agents).values({
    id: agentId,
    companyId,
    name: "MonitorPreservationAgent",
    role: "engineer",
    status: "active",
    adapterType: "codex_local",
    adapterConfig: {},
    runtimeConfig: {},
    permissions: {},
  });
  await db.insert(issues).values({
    id: issueId,
    companyId,
    title: "Monitor arm survives teardown",
    status: "in_progress",
    priority: "medium",
    assigneeAgentId: agentId,
    executionPolicy: armedPolicy,
    monitorNextCheckAt: new Date(armedMonitor.nextCheckAt),
    monitorWakeRequestedAt: null,
    monitorAttemptCount: 115,
    monitorLastTriggeredAt: new Date("2026-12-12T00:20:15.798Z"),
    monitorNotes: "mf-115 tick notes",
    monitorScheduledBy: "assignee",
  });
  return { db, issueId };
}

async function readIssueRow(db: ReturnType<typeof createDb>, issueId: string) {
  const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
  return row ?? null;
}

describeEmbeddedPostgres("executionPolicy writes preserve armed monitors (NFM-6176)", () => {
  afterAll(async () => {
    for (const tempDb of openTestDbs.splice(0)) {
      await tempDb.cleanup();
    }
  });

  it("keeps the armed monitor block when a writer replaces executionPolicy without one", async () => {
    const { db, issueId } = await seedIssueWithArmedMonitor();

    // Plugin-host style verbatim patch: a policy object that carries no
    // monitor key must not drop the monitor armed on the row.
    await issueService(db).update(issueId, {
      executionPolicy: {
        mode: "normal",
        commentRequired: true,
        stages: [],
        authorizationPolicy: { trustPreset: "standard" },
      },
    });

    const row = await readIssueRow(db, issueId);
    expect(row?.executionPolicy).toMatchObject({ monitor: armedMonitor });
    expect(row?.executionPolicy).toMatchObject({
      authorizationPolicy: { trustPreset: "standard" },
    });
    expect(row?.monitorNextCheckAt?.toISOString()).toBe(armedMonitor.nextCheckAt);
  });

  it("clears the scheduler columns when executionPolicy is explicitly nulled", async () => {
    const { db, issueId } = await seedIssueWithArmedMonitor();

    await issueService(db).update(issueId, { executionPolicy: null });

    const row = await readIssueRow(db, issueId);
    expect(row?.executionPolicy).toBeNull();
    expect(row?.monitorNextCheckAt).toBeNull();
    expect(row?.monitorWakeRequestedAt).toBeNull();
    // History columns are retained: a clear is not a fire.
    expect(row?.monitorAttemptCount).toBe(115);
    expect(row?.monitorLastTriggeredAt?.toISOString()).toBe("2026-12-12T00:20:15.798Z");
    expect(row?.monitorNotes).toBe("mf-115 tick notes");
  });

  it("keeps an armed monitor intact across settlement-shaped updates that never target the monitor", async () => {
    const { db, issueId } = await seedIssueWithArmedMonitor();

    // The dying-run teardown sequence: wake-queue release clears the
    // execution lock columns, then the checkout claim, then an idempotent
    // status rest write — none of them mention the monitor.
    await issueService(db).update(issueId, {
      executionRunId: null,
      executionAgentNameKey: null,
      executionLockedAt: null,
    });
    await issueService(db).update(issueId, { checkoutRunId: null });
    await issueService(db).update(issueId, { status: "in_progress" });

    const row = await readIssueRow(db, issueId);
    expect(row?.executionPolicy).toEqual(armedPolicy);
    expect(row?.monitorNextCheckAt?.toISOString()).toBe(armedMonitor.nextCheckAt);
    expect(row?.monitorAttemptCount).toBe(115);
    expect(row?.monitorNotes).toBe("mf-115 tick notes");
  });

  it("honors an explicit monitor block passed with executionPolicy", async () => {
    const { db, issueId } = await seedIssueWithArmedMonitor();

    // Recovery provider-quota shape: the caller arms a fresh monitor block
    // and the scheduler columns together. The write must not double-process it.
    const refreshedMonitor = { ...armedMonitor, notes: "provider quota retry refreshed" };
    await issueService(db).update(issueId, {
      executionPolicy: { ...armedPolicy, monitor: refreshedMonitor },
      monitorNextCheckAt: new Date("2026-12-12T08:00:00.000Z"),
      monitorNotes: refreshedMonitor.notes,
    });

    const row = await readIssueRow(db, issueId);
    expect(row?.executionPolicy).toEqual({
      mode: "normal",
      commentRequired: true,
      stages: [],
      monitor: refreshedMonitor,
    });
    expect(row?.monitorNextCheckAt?.toISOString()).toBe("2026-12-12T08:00:00.000Z");
    expect(row?.monitorNotes).toBe("provider quota retry refreshed");
  });
});
