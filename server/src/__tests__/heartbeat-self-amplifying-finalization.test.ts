import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  authUsers,
  companies,
  createDb,
  heartbeatRunEvents,
  heartbeatRuns,
  issueComments,
  issues,
  projectWorkspaces,
  projects,
} from "@paperclipai/db";

const adapterExecute = vi.hoisted(() => vi.fn(async () => ({
  exitCode: 0,
  signal: null,
  timedOut: false,
  summary: "unused default summary",
  resultJson: {},
  provider: "test",
  model: "legacy-test",
})));

vi.mock("../adapters/index.js", () => ({
  getServerAdapter: () => ({
    type: "codex_local",
    execute: adapterExecute,
    supportsLocalAgentJwt: false,
  }),
  findActiveServerAdapter: () => ({
    type: "codex_local",
    execute: adapterExecute,
    supportsLocalAgentJwt: false,
  }),
  runningProcesses: new Map(),
}));

import { heartbeatService } from "../services/heartbeat.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { drainHeartbeatRunsToQuiescence } from "./helpers/drain-heartbeat-runs.js";

const COMPACTING_LIMIT_TEXT =
  "Compacting failed: API Error: The model has reached its context window limit.";
const PROMPT_TOO_LONG_TEXT =
  "Compacting failed: prompt is too long: 250000 tokens > 200000 maximum.";
const CONNECTION_TEXT =
  "Connection refused (ECONNREFUSED) while contacting the provider endpoint.";

const failureScenarios = [
  {
    name: "limit-category",
    adapterResult: {
      exitCode: 1,
      signal: null,
      timedOut: false,
      errorMessage: COMPACTING_LIMIT_TEXT,
      summary: COMPACTING_LIMIT_TEXT,
      resultJson: {
        terminalSessionFailure: {
          category: "limit",
          title: "Compaction failed",
          details: "The model has reached its context window limit.",
        },
      },
      provider: "test",
      model: "legacy-test",
    },
  },
  {
    name: "regex-only-prompt-too-long",
    adapterResult: {
      exitCode: 1,
      signal: null,
      timedOut: false,
      errorMessage: PROMPT_TOO_LONG_TEXT,
      summary: PROMPT_TOO_LONG_TEXT,
      resultJson: {},
      provider: "test",
      model: "legacy-test",
    },
  },
] as const;

describe("self-amplifying failure presentation suppression", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db: ReturnType<typeof createDb>;
  const companyId = randomUUID();
  const agentId = randomUUID();
  const projectId = randomUUID();
  const projectWorkspaceId = randomUUID();
  const responsibleUserId = randomUUID();

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("paperclip-self-amplifying-");
    db = createDb(temporary.connectionString);
    await instanceSettingsService(db).updateExperimental({ enableNativeRunner: false });
    await db.insert(authUsers).values({
      id: responsibleUserId,
      name: "Responsible user",
      email: `${responsibleUserId}@example.test`,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(companies).values({
      id: companyId,
      name: "Self-amplifying suppression snapshot",
      issuePrefix: "SAS",
      status: "active",
      defaultResponsibleUserId: responsibleUserId,
    });
    await db.insert(projects).values({ id: projectId, companyId, name: "Suppression project", status: "active" });
    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Primary",
      cwd: fileURLToPath(new URL("../../../", import.meta.url)),
      isPrimary: true,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Suppression agent",
      adapterType: "codex_local",
      status: "idle",
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } },
    });
  }, 30_000);

  afterAll(async () => {
    if (temporary) {
      await drainHeartbeatRunsToQuiescence(db, heartbeatService(db));
      await temporary.cleanup();
    }
  });

  async function seedIssue(): Promise<string> {
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      projectId,
      projectWorkspaceId,
      title: "Survive a dying tick without feeding the thread",
      status: "in_progress",
      workMode: "standard",
      assigneeAgentId: agentId,
    });
    return issueId;
  }

  async function runFailingHeartbeat(adapterResult: Record<string, unknown>) {
    const issueId = await seedIssue();
    const heartbeat = heartbeatService(db);
    const queued = await heartbeat.wakeup(agentId, {
      source: "automation",
      triggerDetail: "system",
      reason: "issue_commented",
      payload: { issueId },
      contextSnapshot: { issueId, taskId: issueId },
    });
    expect(queued).not.toBeNull();
    adapterExecute.mockImplementationOnce(
      async () => adapterResult as Awaited<ReturnType<typeof adapterExecute>>,
    );
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
    const runId = queued!.id;
    const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
    const lifecycleEvents = await db
      .select()
      .from(heartbeatRunEvents)
      .where(and(eq(heartbeatRunEvents.runId, runId), eq(heartbeatRunEvents.eventType, "lifecycle")));
    return { run, comments, lifecycleEvents };
  }

  it.each(failureScenarios)(
    "adds zero bytes to the thread for a self-amplifying death (%s)",
    async ({ adapterResult }) => {
      const { run, comments, lifecycleEvents } = await runFailingHeartbeat(adapterResult);

      expect(run.status).toBe("failed");
      expect(comments).toHaveLength(0);

      const resultJson = run.resultJson as Record<string, unknown>;
      const suppressed = resultJson.presentationSuppressed as Record<string, unknown>;
      expect(suppressed).toMatchObject({
        reasonCode: "self_amplifying_failure_suppressed",
        errorCode: "adapter_failed",
      });
      expect(typeof suppressed.suppressedAt).toBe("string");
      expect(() => new Date(suppressed.suppressedAt as string).toISOString()).not.toThrow();

      const presentationDecision = resultJson.presentationDecision as Record<string, unknown>;
      expect(presentationDecision).toMatchObject({
        commentAction: "none",
        commentId: null,
      });
      expect(presentationDecision.reasonCodes).toContain("self_amplifying_failure_suppressed");

      expect(lifecycleEvents.length).toBeGreaterThan(0);
      expect(
        lifecycleEvents.some((event) => (event.payload as Record<string, unknown> | null)?.commentSuppressed === true),
      ).toBe(true);
    },
  );

  it("records the bucketed limit category on the suppression record", async () => {
    const { run } = await runFailingHeartbeat(failureScenarios[0].adapterResult);
    const resultJson = run.resultJson as Record<string, unknown>;
    expect((resultJson.presentationSuppressed as Record<string, unknown>).category).toBe("limit");
  });

  it("keeps today's comment for an ordinary connection failure", async () => {
    const { run, comments, lifecycleEvents } = await runFailingHeartbeat({
      exitCode: 1,
      signal: null,
      timedOut: false,
      errorMessage: CONNECTION_TEXT,
      summary: "Run failed: Connection refused while contacting the provider endpoint.",
      resultJson: {
        terminalSessionFailure: {
          category: "connection",
          title: "Provider connection failure",
          details: CONNECTION_TEXT,
        },
      },
      provider: "test",
      model: "legacy-test",
    });

    expect(run.status).toBe("failed");
    expect(comments).toHaveLength(1);
    expect(comments[0]?.body).toContain("Connection refused");

    const resultJson = run.resultJson as Record<string, unknown>;
    expect(resultJson.presentationSuppressed).toBeUndefined();
    expect(resultJson.presentationDecision).toMatchObject({ commentAction: "create" });
    expect(
      lifecycleEvents.every((event) => (event.payload as Record<string, unknown> | null)?.commentSuppressed === undefined),
    ).toBe(true);
  });
});
