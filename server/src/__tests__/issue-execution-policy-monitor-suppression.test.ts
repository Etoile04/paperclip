import { describe, expect, it } from "vitest";
import { applyIssueExecutionPolicyTransition, normalizeIssueExecutionPolicy } from "../services/issue-execution-policy.ts";

// NFM-6224 D2: truthful monitor state on blocked issues. A blocked issue with
// an armed monitor used to keep rendering `scheduled` with a past-due
// nextCheckAt while the scheduler provably never dispatches (three enforcement
// layers, all unchanged). The blocked transition now records suppression
// WITHOUT destroying the arm — restoring to in_progress/in_review genuinely
// re-enables dispatch, so the arm must survive the block intact.
const coderAgentId = "11111111-1111-4111-8111-111111111111";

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

const armedPolicy = normalizeIssueExecutionPolicy({
  stages: [],
  monitor: armedMonitor,
})!;

const scheduledMonitorState = {
  status: "scheduled",
  nextCheckAt: "2026-12-12T04:20:00.000Z",
  lastTriggeredAt: null,
  attemptCount: 2,
  notes: "mf-116 re-arm",
  scheduledBy: "assignee",
  clearedAt: null,
  clearReason: null,
};

function blockedArmedIssue() {
  return {
    status: "blocked",
    assigneeAgentId: coderAgentId,
    assigneeUserId: null,
    executionPolicy: armedPolicy,
    executionState: {
      status: "idle",
      currentStageId: null,
      currentStageIndex: null,
      currentStageType: null,
      currentParticipant: null,
      returnAssignee: null,
      reviewRequest: null,
      completedStageIds: [],
      lastDecisionId: null,
      lastDecisionOutcome: null,
      monitor: { ...scheduledMonitorState },
    },
    monitorAttemptCount: 2,
    monitorNextCheckAt: new Date("2026-12-12T04:20:00.000Z"),
    monitorLastTriggeredAt: null,
    monitorNotes: "mf-116 re-arm",
    monitorScheduledBy: "assignee",
  };
}

describe("NFM-6224 D2: monitor suppression on blocked issues", () => {
  it("records suppression on the blocked transition without destroying the arm", () => {
    const result = applyIssueExecutionPolicyTransition({
      issue: blockedArmedIssue(),
      policy: armedPolicy,
      previousPolicy: armedPolicy,
      requestedStatus: "blocked",
      requestedAssigneePatch: {},
      actor: { agentId: coderAgentId },
    });

    // The arm survives: no policy strip, no scheduler-column clear.
    expect(result.patch.executionPolicy).toBeUndefined();
    expect(result.patch.monitorNextCheckAt).toBeUndefined();

    const monitor = (result.patch.executionState as Record<string, any>).monitor;
    expect(monitor.status).toBe("suppressed_blocked");
    expect(monitor.nextCheckAt).toBe("2026-12-12T04:20:00.000Z");
    expect(monitor.suppressedReason).toBe("issue_blocked");
    expect(typeof monitor.suppressedAt).toBe("string");
    expect(monitor.clearedAt).toBeNull();
    expect(monitor.clearReason).toBeNull();
    // Arm metadata is preserved for the resume path.
    expect(monitor.attemptCount).toBe(2);
    expect(monitor.serviceName).toBe("sre-d2g3-soak-tick");
    expect(monitor.scheduledBy).toBe("assignee");
  });

  it("keeps the write invariant: explicitly updating a monitor on a blocked issue still throws", () => {
    expect(() =>
      applyIssueExecutionPolicyTransition({
        issue: {
          ...blockedArmedIssue(),
          executionPolicy: null,
          executionState: null,
          monitorAttemptCount: 0,
          monitorNextCheckAt: null,
          monitorNotes: null,
          monitorScheduledBy: null,
        },
        policy: armedPolicy,
        previousPolicy: null,
        requestedStatus: "blocked",
        requestedAssigneePatch: {},
        actor: { agentId: coderAgentId },
        monitorExplicitlyUpdated: true,
      }),
    ).toThrow("Monitor can only be scheduled");
  });

  it("clears the suppression marker when the issue is restored to in_progress", () => {
    const result = applyIssueExecutionPolicyTransition({
      issue: blockedArmedIssue(),
      policy: armedPolicy,
      previousPolicy: armedPolicy,
      requestedStatus: "in_progress",
      requestedAssigneePatch: {},
      actor: { agentId: coderAgentId },
    });

    // The arm re-renders as genuinely dispatchable.
    expect(result.patch.monitorNextCheckAt).toEqual(new Date("2026-12-12T04:20:00.000Z"));
    const monitor = (result.patch.executionState as Record<string, any>).monitor;
    expect(monitor.status).toBe("scheduled");
    expect(monitor.nextCheckAt).toBe("2026-12-12T04:20:00.000Z");
    expect(monitor.suppressedAt).toBeNull();
    expect(monitor.suppressedReason).toBeNull();
  });

  it("also clears the suppression marker when restored to in_review", () => {
    const result = applyIssueExecutionPolicyTransition({
      issue: blockedArmedIssue(),
      policy: armedPolicy,
      previousPolicy: armedPolicy,
      requestedStatus: "in_review",
      requestedAssigneePatch: {},
      actor: { agentId: coderAgentId },
    });

    const monitor = (result.patch.executionState as Record<string, any>).monitor;
    expect(monitor.status).toBe("scheduled");
    expect(monitor.suppressedAt).toBeNull();
    expect(monitor.suppressedReason).toBeNull();
  });

  it("records suppression on a status-preserving patch of an already-blocked armed issue (legacy rows heal)", () => {
    const result = applyIssueExecutionPolicyTransition({
      issue: blockedArmedIssue(),
      policy: armedPolicy,
      previousPolicy: armedPolicy,
      requestedAssigneePatch: {},
      actor: { agentId: coderAgentId },
    });

    const monitor = (result.patch.executionState as Record<string, any>).monitor;
    expect(monitor.status).toBe("suppressed_blocked");
    expect(monitor.suppressedReason).toBe("issue_blocked");
  });

  it("strips the arm for non-blocked invalid statuses (todo) exactly as before", () => {
    const result = applyIssueExecutionPolicyTransition({
      issue: blockedArmedIssue(),
      policy: armedPolicy,
      previousPolicy: armedPolicy,
      requestedStatus: "todo",
      requestedAssigneePatch: {},
      actor: { agentId: coderAgentId },
    });

    // A monitor-only policy (no stages) strips to null — the arm is destroyed.
    expect(result.patch.executionPolicy).toBeNull();
    expect(result.patch.monitorNextCheckAt).toBeNull();
    const monitor = (result.patch.executionState as Record<string, any>).monitor;
    expect(monitor.status).toBe("cleared");
    expect(monitor.clearReason).toBe("invalid_status");
  });

  it("still clears (not suppresses) a bounds-exhausted arm on a blocked transition", () => {
    const exhaustedPolicy = normalizeIssueExecutionPolicy({
      stages: [],
      monitor: { ...armedMonitor, timeoutAt: "2026-12-11T00:00:00.000Z" },
    })!;
    const result = applyIssueExecutionPolicyTransition({
      issue: blockedArmedIssue(),
      policy: exhaustedPolicy,
      previousPolicy: exhaustedPolicy,
      requestedStatus: "blocked",
      requestedAssigneePatch: {},
      actor: { agentId: coderAgentId },
    });

    expect(result.patch.monitorNextCheckAt).toBeNull();
    const monitor = (result.patch.executionState as Record<string, any>).monitor;
    expect(monitor.status).toBe("cleared");
    expect(monitor.clearReason).toBe("timeout_exceeded");
  });

  it("auto-clears on done exactly as before, with null suppression fields", () => {
    const result = applyIssueExecutionPolicyTransition({
      issue: { ...blockedArmedIssue(), status: "in_progress" },
      policy: armedPolicy,
      previousPolicy: armedPolicy,
      requestedStatus: "done",
      requestedAssigneePatch: {},
      actor: { agentId: coderAgentId },
    });

    expect(result.patch.executionPolicy).toBeNull();
    expect(result.patch.monitorNextCheckAt).toBeNull();
    const monitor = (result.patch.executionState as Record<string, any>).monitor;
    expect(monitor.status).toBe("cleared");
    expect(monitor.clearReason).toBe("done");
    expect(monitor.suppressedAt).toBeNull();
    expect(monitor.suppressedReason).toBeNull();
  });
});
