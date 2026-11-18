import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { isDispositionAssigneeSelfRestore } from "../services/issue-assignee-self-restore.js";

const ASSIGNEE_AGENT_ID = "11111111-1111-4111-8111-111111111111";
const PREVIOUS_AGENT_ID = "22222222-2222-4222-8222-222222222222";
const OTHER_ACTOR_ID = "99999999-9999-4999-8999-999999999999";
const RUN_ID = "44444444-4444-4444-8444-444444444444";
const EARLIER_RUN_ID = "55555555-5555-4555-8555-555555555555";

const mockIssueService = vi.hoisted(() => ({
  getById: vi.fn(),
  getByIdentifier: vi.fn(),
  getByIdForUpdate: vi.fn(),
  update: vi.fn(),
  addComment: vi.fn(),
  findMentionedAgents: vi.fn(),
  getRelationSummaries: vi.fn(),
  getDependencyReadiness: vi.fn(),
  listWakeableBlockedDependents: vi.fn(),
  getWakeableParentAfterChildCompletion: vi.fn(),
  getCurrentScheduledRetry: vi.fn(),
  listReviewAttention: vi.fn(),
  assertCheckoutOwner: vi.fn(async () => ({ adoptedFromRunId: null })),
}));

const mockPauseGate = vi.hoisted(() => vi.fn(async (): Promise<Record<string, unknown> | null> => null));
const mockAccessDecide = vi.hoisted(() => vi.fn(async (input: { action?: string }) => ({
  allowed: true,
  action: input.action,
  reason: "allow_explicit_grant",
  explanation: "Allowed by test grant.",
})));

const mockHeartbeatService = vi.hoisted(() => ({
  wakeup: vi.fn(async () => undefined),
  reportRunActivity: vi.fn(async () => undefined),
  getRun: vi.fn(async () => null),
  getActiveRunForAgent: vi.fn(async () => null),
  cancelRun: vi.fn(async () => null),
}));

vi.mock("../services/native-runtime/native-question-bridge.js", () => ({
  deliverNativeQuestionResponse: vi.fn(async () => "not_native"),
  nativeQuestionRunToCancel: vi.fn(async () => null),
  validateNativeQuestionResponseInput: vi.fn(),
}));

vi.mock("../services/runner-goals.js", () => ({
  runnerGoalService: () => ({
    projection: vi.fn(async () => null),
    act: vi.fn(),
  }),
  RunnerGoalActionError: class RunnerGoalActionError extends Error {},
  RunnerGoalConflictError: class RunnerGoalConflictError extends Error {},
}));

function buildServicesIndexMock() {
  return {
    companyService: () => ({
      getById: vi.fn(async () => ({ id: "company-1" })),
    }),
    accessService: () => ({
      canUser: vi.fn(async () => true),
      decide: mockAccessDecide,
      hasPermission: vi.fn(async () => true),
    }),
    agentService: () => ({
      getById: vi.fn(async () => null),
      resolveByReference: vi.fn(async (_companyId: string, raw: string) => ({
        ambiguous: false,
        agent: { id: raw },
      })),
    }),
    companySkillService: () => ({
      completeTestRunForIssue: vi.fn(async () => null),
    }),
    documentAnnotationService: () => ({ remapOpenThreadsForDocument: async () => [] }),
    documentService: () => ({}),
    executionWorkspaceService: () => ({}),
    feedbackService: () => ({
      listIssueVotesForUser: vi.fn(async () => []),
      saveIssueVote: vi.fn(async () => ({ vote: null, consentEnabledNow: false, sharingEnabled: false })),
    }),
    goalService: () => ({}),
    heartbeatService: () => mockHeartbeatService,
    instanceSettingsService: () => ({
      get: vi.fn(async () => ({
        id: "instance-settings-1",
        general: {
          censorUsernameInLogs: false,
          feedbackDataSharingPreference: "prompt",
        },
      })),
      listCompanyIds: vi.fn(async () => ["company-1"]),
    }),
    issueApprovalService: () => ({}),
    issueReferenceService: () => ({
      deleteDocumentSource: async () => undefined,
      diffIssueReferenceSummary: () => ({
        addedReferencedIssues: [],
        removedReferencedIssues: [],
        currentReferencedIssues: [],
      }),
      emptySummary: () => ({ outbound: [], inbound: [] }),
      listIssueReferenceSummary: async () => ({ outbound: [], inbound: [] }),
      syncComment: async () => undefined,
      syncDocument: async () => undefined,
      syncIssue: async () => undefined,
    }),
    issueRecoveryActionService: () => ({
      getActiveForIssue: vi.fn(async () => null),
      listActiveForIssues: vi.fn(async () => new Map()),
    }),
    issueTreeControlService: () => ({ getActivePauseHoldGate: mockPauseGate }),
    issueService: () => mockIssueService,
    issueThreadInteractionService: () => ({
      expirePendingInteractionsForTerminalIssue: vi.fn(async () => []),
      expireRequestConfirmationsSupersededByComment: vi.fn(async () => []),
      expireStaleRequestConfirmationsForIssueDocument: vi.fn(async () => []),
    }),
    logActivity: vi.fn(async () => undefined),
    projectService: () => ({}),
    questionResponseDeliveryService: () => ({
      deliver: vi.fn(async () => undefined),
    }),
    routineService: () => ({
      syncRunStatusForIssue: vi.fn(async () => undefined),
    }),
    workProductService: () => ({}),
  };
}

vi.mock("../services/index.js", buildServicesIndexMock);

/**
 * A chainable query-builder stub. Every queued array is handed to the next
 * awaited query, in call order; an exhausted queue resolves to an empty set.
 */
function makeStubDb() {
  const queue: unknown[][] = [];
  let selectCallCount = 0;
  const chain: Record<string, unknown> = {};
  const chainable = chain as unknown as {
    select: () => unknown;
    from: () => unknown;
    where: () => unknown;
    orderBy: () => unknown;
    limit: () => unknown;
    for: () => unknown;
    then: (onFulfilled?: (rows: unknown[]) => unknown) => Promise<unknown>;
  };
  const select = () => {
    selectCallCount += 1;
    return chainable;
  };
  chainable.select = select;
  chainable.from = () => chainable;
  chainable.where = () => chainable;
  chainable.orderBy = () => chainable;
  chainable.limit = () => chainable;
  chainable.for = () => chainable;
  chainable.then = (onFulfilled?: (rows: unknown[]) => unknown) =>
    Promise.resolve(queue.shift() ?? []).then(onFulfilled);
  return {
    pushRows(rows: unknown[]) {
      queue.push(rows);
    },
    selectCallCount: () => selectCallCount,
    transaction: async (cb: (tx: unknown) => unknown) => cb(chainable),
    select: select as unknown as Db["select"],
  };
}

const ISSUE_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

/** A heartbeatRuns row whose snapshot points at the target issue, so the
 * cross-issue influence cap short-circuits without counting the write. */
function runRowFor(actorAgentId: string, runId: string) {
  return {
    id: runId,
    companyId: "company-1",
    agentId: actorAgentId,
    responsibleUserId: null,
    contextSnapshot: { issueId: ISSUE_ID },
  };
}

type Db = Parameters<typeof isDispositionAssigneeSelfRestore>[0];

async function createApp() {
  const [{ errorHandler }, { issueRoutes }] = await Promise.all([
    vi.importActual<typeof import("../middleware/index.js")>("../middleware/index.js"),
    vi.importActual<typeof import("../routes/issues.js")>("../routes/issues.js"),
  ]);
  const db = makeStubDb();
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    if (req.header("x-test-actor") === "agent") {
      (req as Record<string, unknown>).actor = {
        type: "agent",
        agentId: req.header("x-test-agent-id") ?? ASSIGNEE_AGENT_ID,
        companyId: "company-1",
        companyIds: ["company-1"],
        source: "agent_key",
        runId: req.header("x-paperclip-run-id") ?? null,
        keyId: "test-key",
        isInstanceAdmin: false,
      };
    } else {
      (req as Record<string, unknown>).actor = {
        type: "board",
        userId: "local-board",
        companyIds: ["company-1"],
        source: "local_implicit",
        runId: req.header("x-paperclip-run-id") ?? null,
        isInstanceAdmin: false,
      };
    }
    next();
  });
  app.use("/api", issueRoutes(db as unknown as Db, {} as never));
  app.use(errorHandler);
  return { app, db };
}

function makeIssue(overrides: Record<string, unknown> = {}) {
  return {
    id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    companyId: "company-1",
    status: "todo",
    priority: "medium",
    projectId: null,
    goalId: null,
    parentId: null,
    assigneeAgentId: null,
    assigneeUserId: null,
    createdByUserId: "local-board",
    identifier: "PAP-999",
    title: "Self-restore wake test",
    executionPolicy: null,
    executionState: null,
    hiddenAt: null,
    ...overrides,
  };
}

function releasedActivity(overrides: Record<string, unknown> = {}) {
  return {
    id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
    companyId: "company-1",
    actorType: "agent",
    actorId: ASSIGNEE_AGENT_ID,
    action: "issue.released",
    entityType: "issue",
    entityId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    agentId: ASSIGNEE_AGENT_ID,
    runId: RUN_ID,
    createdAt: new Date(Date.now() - 1000),
    ...overrides,
  };
}

/** Queues the db reads the agent-actor PATCH path performs, in call order:
 * 1. heartbeat run lookup for watchdog-scope resolution, 2. heartbeat run
 * lookup inside the cross-issue influence cap transaction (satisfied by the
 * run's own source issue, so it short-circuits), 3. candidate release-activity
 * lookup, 4. intervening-ownership lookup. */
function queueAgentPatchReads(
  db: ReturnType<typeof makeStubDb>,
  actorAgentId: string,
  runId: string,
  releaseRows: unknown[],
  interveningRows: unknown[] = [],
) {
  db.pushRows([]); // heartbeat run lookup: no watchdog scope
  db.pushRows([runRowFor(actorAgentId, runId)]);
  db.pushRows(releaseRows);
  db.pushRows(interveningRows);
}

describe("disposition self-restore wake suppression (route level)", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.doUnmock("../routes/issues.js");
    vi.doUnmock("../routes/authz.js");
    vi.doUnmock("../middleware/index.js");
    vi.clearAllMocks();
    mockAccessDecide.mockImplementation(async (input) => ({ allowed: true, action: input.action, reason: "allow_explicit_grant", explanation: "Allowed by test grant." }));
    mockPauseGate.mockResolvedValue(null);
    mockIssueService.findMentionedAgents.mockResolvedValue([]);
    mockIssueService.getByIdentifier.mockResolvedValue(null);
    mockIssueService.getByIdForUpdate.mockImplementation(async () => mockIssueService.getById());
    mockIssueService.getRelationSummaries.mockResolvedValue({ blockedBy: [], blocks: [] });
    mockIssueService.getDependencyReadiness.mockResolvedValue({ unresolvedBlockerCount: 0 });
    mockIssueService.listWakeableBlockedDependents.mockResolvedValue([]);
    mockIssueService.getWakeableParentAfterChildCompletion.mockResolvedValue(null);
    mockIssueService.getCurrentScheduledRetry.mockResolvedValue(null);
    mockIssueService.listReviewAttention.mockResolvedValue(new Map());
  });

  it("suppresses issue_assigned when an agent restores its own assignee in the same run as its release", async () => {
    const existing = makeIssue({ status: "todo", assigneeAgentId: null });
    const updated = makeIssue({ status: "in_progress", assigneeAgentId: ASSIGNEE_AGENT_ID });
    mockIssueService.getById.mockResolvedValue(existing);
    mockIssueService.update.mockResolvedValue(updated);

    const { app, db } = await createApp();
    queueAgentPatchReads(db, ASSIGNEE_AGENT_ID, RUN_ID, [releasedActivity()]);

    const res = await request(app)
      .patch(`/api/issues/${existing.id}`)
      .set("x-test-actor", "agent")
      .set("x-test-agent-id", ASSIGNEE_AGENT_ID)
      .set("x-paperclip-run-id", RUN_ID)
      .send({ assigneeAgentId: ASSIGNEE_AGENT_ID, status: "in_progress" });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
  });

  it("keys suppression on the assignment change, not the route shape (combined status + assignee restore)", async () => {
    const existing = makeIssue({ status: "todo", assigneeAgentId: null });
    const updated = makeIssue({ status: "in_progress", assigneeAgentId: ASSIGNEE_AGENT_ID });
    mockIssueService.getById.mockResolvedValue(existing);
    mockIssueService.update.mockResolvedValue(updated);

    const { app, db } = await createApp();
    queueAgentPatchReads(db, ASSIGNEE_AGENT_ID, RUN_ID, [releasedActivity()]);

    const res = await request(app)
      .patch(`/api/issues/${existing.id}`)
      .set("x-test-actor", "agent")
      .set("x-test-agent-id", ASSIGNEE_AGENT_ID)
      .set("x-paperclip-run-id", RUN_ID)
      .send({ status: "in_progress", assigneeAgentId: ASSIGNEE_AGENT_ID, priority: "high" });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    expect(mockHeartbeatService.wakeup).not.toHaveBeenCalled();
  });

  it("still wakes a genuine agent-to-agent transfer (actor differs from new assignee)", async () => {
    const existing = makeIssue({ status: "in_progress", assigneeAgentId: PREVIOUS_AGENT_ID });
    const updated = makeIssue({ status: "in_progress", assigneeAgentId: ASSIGNEE_AGENT_ID });
    mockIssueService.getById.mockResolvedValue(existing);
    mockIssueService.update.mockResolvedValue(updated);

    const { app, db } = await createApp();
    queueAgentPatchReads(db, PREVIOUS_AGENT_ID, RUN_ID, [], []);

    const res = await request(app)
      .patch(`/api/issues/${existing.id}`)
      .set("x-test-actor", "agent")
      .set("x-test-agent-id", PREVIOUS_AGENT_ID)
      .set("x-paperclip-run-id", RUN_ID)
      .send({ assigneeAgentId: ASSIGNEE_AGENT_ID });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    await vi.waitFor(() => expect(mockHeartbeatService.wakeup).toHaveBeenCalledTimes(1));
    expect(mockHeartbeatService.wakeup).toHaveBeenCalledWith(
      ASSIGNEE_AGENT_ID,
      expect.objectContaining({ reason: "issue_assigned" }),
    );
  });

  it("still wakes a board assignment even when it lands on the agent that held the issue", async () => {
    const existing = makeIssue({ status: "todo", assigneeAgentId: null });
    const updated = makeIssue({ status: "todo", assigneeAgentId: ASSIGNEE_AGENT_ID });
    mockIssueService.getById.mockResolvedValue(existing);
    mockIssueService.update.mockResolvedValue(updated);

    const { app } = await createApp();

    const res = await request(app)
      .patch(`/api/issues/${existing.id}`)
      .send({ assigneeAgentId: ASSIGNEE_AGENT_ID });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    await vi.waitFor(() => expect(mockHeartbeatService.wakeup).toHaveBeenCalledTimes(1));
    expect(mockHeartbeatService.wakeup).toHaveBeenCalledWith(
      ASSIGNEE_AGENT_ID,
      expect.objectContaining({ reason: "issue_assigned" }),
    );
  });

  it("still wakes an orphan self-claim with no same-run prior release", async () => {
    const existing = makeIssue({ status: "todo", assigneeAgentId: null });
    const updated = makeIssue({ status: "in_progress", assigneeAgentId: ASSIGNEE_AGENT_ID });
    mockIssueService.getById.mockResolvedValue(existing);
    mockIssueService.update.mockResolvedValue(updated);

    const { app, db } = await createApp();
    queueAgentPatchReads(db, ASSIGNEE_AGENT_ID, RUN_ID, [], []);

    const res = await request(app)
      .patch(`/api/issues/${existing.id}`)
      .set("x-test-actor", "agent")
      .set("x-test-agent-id", ASSIGNEE_AGENT_ID)
      .set("x-paperclip-run-id", RUN_ID)
      .send({ assigneeAgentId: ASSIGNEE_AGENT_ID, status: "in_progress" });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    await vi.waitFor(() => expect(mockHeartbeatService.wakeup).toHaveBeenCalledTimes(1));
    expect(mockHeartbeatService.wakeup).toHaveBeenCalledWith(
      ASSIGNEE_AGENT_ID,
      expect.objectContaining({ reason: "issue_assigned" }),
    );
  });

  it("still wakes when the prior release belongs to a different run", async () => {
    const existing = makeIssue({ status: "todo", assigneeAgentId: null });
    const updated = makeIssue({ status: "in_progress", assigneeAgentId: ASSIGNEE_AGENT_ID });
    mockIssueService.getById.mockResolvedValue(existing);
    mockIssueService.update.mockResolvedValue(updated);

    const { app, db } = await createApp();
    queueAgentPatchReads(db, ASSIGNEE_AGENT_ID, RUN_ID, [releasedActivity({ runId: EARLIER_RUN_ID })]);

    const res = await request(app)
      .patch(`/api/issues/${existing.id}`)
      .set("x-test-actor", "agent")
      .set("x-test-agent-id", ASSIGNEE_AGENT_ID)
      .set("x-paperclip-run-id", RUN_ID)
      .send({ assigneeAgentId: ASSIGNEE_AGENT_ID, status: "in_progress" });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    await vi.waitFor(() => expect(mockHeartbeatService.wakeup).toHaveBeenCalledTimes(1));
    expect(mockHeartbeatService.wakeup).toHaveBeenCalledWith(
      ASSIGNEE_AGENT_ID,
      expect.objectContaining({ reason: "issue_assigned" }),
    );
  });

  it("still wakes when a different actor changed ownership between the release and the restore", async () => {
    const existing = makeIssue({ status: "todo", assigneeAgentId: null });
    const updated = makeIssue({ status: "in_progress", assigneeAgentId: ASSIGNEE_AGENT_ID });
    mockIssueService.getById.mockResolvedValue(existing);
    mockIssueService.update.mockResolvedValue(updated);

    const { app, db } = await createApp();
    queueAgentPatchReads(
      db,
      ASSIGNEE_AGENT_ID,
      RUN_ID,
      [releasedActivity()],
      [releasedActivity({
        id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
        action: "issue.checked_out",
        actorType: "agent",
        actorId: OTHER_ACTOR_ID,
        agentId: OTHER_ACTOR_ID,
      })],
    );

    const res = await request(app)
      .patch(`/api/issues/${existing.id}`)
      .set("x-test-actor", "agent")
      .set("x-test-agent-id", ASSIGNEE_AGENT_ID)
      .set("x-paperclip-run-id", RUN_ID)
      .send({ assigneeAgentId: ASSIGNEE_AGENT_ID, status: "in_progress" });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    await vi.waitFor(() => expect(mockHeartbeatService.wakeup).toHaveBeenCalledTimes(1));
    expect(mockHeartbeatService.wakeup).toHaveBeenCalledWith(
      ASSIGNEE_AGENT_ID,
      expect.objectContaining({ reason: "issue_assigned" }),
    );
  });
});

describe("isDispositionAssigneeSelfRestore (unit)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("short-circuits without querying when the actor is not an agent", async () => {
    const db = makeStubDb();
    const result = await isDispositionAssigneeSelfRestore(db as unknown as Db, {
      companyId: "company-1",
      issueId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      assigneeAgentId: ASSIGNEE_AGENT_ID,
      actorType: "user",
      actorId: "local-board",
      actorAgentId: null,
      actorRunId: null,
    });
    expect(result).toBe(false);
    expect(db.selectCallCount()).toBe(0);
  });

  it("short-circuits without querying when the actor is not the new assignee", async () => {
    const db = makeStubDb();
    const result = await isDispositionAssigneeSelfRestore(db as unknown as Db, {
      companyId: "company-1",
      issueId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      assigneeAgentId: ASSIGNEE_AGENT_ID,
      actorType: "agent",
      actorId: PREVIOUS_AGENT_ID,
      actorAgentId: PREVIOUS_AGENT_ID,
      actorRunId: RUN_ID,
    });
    expect(result).toBe(false);
    expect(db.selectCallCount()).toBe(0);
  });

  it("returns true for an exact same-run release with no intervening ownership change", async () => {
    const db = makeStubDb();
    db.pushRows([releasedActivity()]);
    db.pushRows([]);
    const result = await isDispositionAssigneeSelfRestore(db as unknown as Db, {
      companyId: "company-1",
      issueId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      assigneeAgentId: ASSIGNEE_AGENT_ID,
      actorType: "agent",
      actorId: ASSIGNEE_AGENT_ID,
      actorAgentId: ASSIGNEE_AGENT_ID,
      actorRunId: RUN_ID,
    });
    expect(result).toBe(true);
  });

  it("returns false when no release by the assignee exists in the lookback window", async () => {
    const db = makeStubDb();
    db.pushRows([]);
    const result = await isDispositionAssigneeSelfRestore(db as unknown as Db, {
      companyId: "company-1",
      issueId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      assigneeAgentId: ASSIGNEE_AGENT_ID,
      actorType: "agent",
      actorId: ASSIGNEE_AGENT_ID,
      actorAgentId: ASSIGNEE_AGENT_ID,
      actorRunId: RUN_ID,
    });
    expect(result).toBe(false);
  });

  it("requires an exact run match for actors that carry run identity", async () => {
    const db = makeStubDb();
    db.pushRows([releasedActivity({ runId: EARLIER_RUN_ID })]);
    const result = await isDispositionAssigneeSelfRestore(db as unknown as Db, {
      companyId: "company-1",
      issueId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      assigneeAgentId: ASSIGNEE_AGENT_ID,
      actorType: "agent",
      actorId: ASSIGNEE_AGENT_ID,
      actorAgentId: ASSIGNEE_AGENT_ID,
      actorRunId: RUN_ID,
    });
    expect(result).toBe(false);
    // Only the release lookup ran; no intervening query without an anchor.
    expect(db.selectCallCount()).toBe(1);
  });

  it("falls back to the most recent release for actors without run identity", async () => {
    const db = makeStubDb();
    db.pushRows([releasedActivity({ runId: null })]);
    db.pushRows([]);
    const result = await isDispositionAssigneeSelfRestore(db as unknown as Db, {
      companyId: "company-1",
      issueId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      assigneeAgentId: ASSIGNEE_AGENT_ID,
      actorType: "agent",
      actorId: ASSIGNEE_AGENT_ID,
      actorAgentId: ASSIGNEE_AGENT_ID,
      actorRunId: null,
    });
    expect(result).toBe(true);
  });

  it("rejects when the intervening-ownership lookup returns any activity", async () => {
    const db = makeStubDb();
    db.pushRows([releasedActivity()]);
    db.pushRows([releasedActivity({
      id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
      action: "issue.updated",
      actorType: "agent",
      actorId: OTHER_ACTOR_ID,
      agentId: OTHER_ACTOR_ID,
    })]);
    const result = await isDispositionAssigneeSelfRestore(db as unknown as Db, {
      companyId: "company-1",
      issueId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      assigneeAgentId: ASSIGNEE_AGENT_ID,
      actorType: "agent",
      actorId: ASSIGNEE_AGENT_ID,
      actorAgentId: ASSIGNEE_AGENT_ID,
      actorRunId: RUN_ID,
    });
    expect(result).toBe(false);
  });
});
