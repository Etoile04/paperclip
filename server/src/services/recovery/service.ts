import { isAiAuthenticationBlocked } from "../ai-auth-failure.js";
import { noteIssueListMutation } from "../../lib/issue-list-freshness.js";
import { isNativeWorkspaceExportRepairCause } from "@paperclipai/shared";
import { settleSlackConversation } from "../slack-conversation-lifecycle.js";
import { externalConversationStateSql } from "../slack-conversation-state.js";
import { executionRetryAccounting } from "../execution-recovery-attempt.js";
import { isExplicitContinuationRetryClaim } from "../explicit-continuation-retry-claim.js";
import {
  decideLegacyContinuation, legacyDispositionEpisode, legacyDispositionFingerprint,
  LEGACY_DISPOSITION_REPAIR_INSTRUCTION, type LegacyDispositionEpisode,
} from "./legacy-continuation.js";
import { hasLiveLegacyController } from "../legacy-controller-lease.js";
import { instanceSettingsService } from "../instance-settings.js";
import { isWaitingConversation, settleConversationTurn, deliverConversationComments } from "../agent-conversations.js";
import {
  and,
  asc,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  ne,
  not,
  notExists,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  DEFAULT_ISSUE_GRAPH_LIVENESS_AUTO_RECOVERY_LOOKBACK_HOURS,
} from "@paperclipai/shared";
import {
  hasCommittedNativeBoardResponseWait,
  readNativeBoardResponseWaitSource,
} from "../native-runtime/native-board-response-wait.js";
import { authorizeChatConversationForBoundRun } from "../native-runtime/chat-attachment-reuse.js";
import {
  ONBOARDING_FIRST_TASK_ORIGIN_KIND,
  PROVIDER_QUOTA_MONITOR_SERVICE_NAME,
  ISSUE_DISPOSITION_REPAIR_RETRY_REASON,
  requiresExecutionReconciliation,
  type IssueCommentMetadata,
  type IssueCommentPresentation,
} from "@paperclipai/shared";
import {
  agents,
  agentTaskSessions,
  agentWakeupRequests,
  approvals,
  activityLog,
  chatConversations,
  companies,
  heartbeatRunEvents,
  heartbeatRunWatchdogDecisions,
  heartbeatRuns,
  contextLinkageFromSnapshot,
  executionWorkspaces,
  issueAttachments,
  issueComments,
  issueApprovals,
  issueRecoveryActions,
  issueRelations,
  issueThreadInteractions,
  issues,
  nativeRunFinalizations,
  nativeRunResults,
  statusDecisions,
  routines,
  workAssessments,
} from "@paperclipai/db";
import { parseObject, asBoolean, asNumber } from "../../adapters/utils.js";
import { runningProcesses } from "../../adapters/index.js";
import {
  isNativeRunnerOwnershipHeld,
  nativeRunnerOwnershipNotHeldCondition,
} from "../native-runtime/native-runner-ownership.js";
import { visibleIssueCondition } from "../issue-visibility.js";
import { forbidden, notFound } from "../../errors.js";
import { logger } from "../../middleware/logger.js";
import {
  isPidAlive,
  isProcessGroupAlive,
  terminateLocalService,
} from "../local-service-supervisor.js";
import { redactCurrentUserText } from "../../log-redaction.js";
import { redactSensitiveText } from "../../redaction.js";
import { isUniqueViolation } from "../../db-errors.js";
import {
  logActivity,
  publishActivity,
  type ActivityPublication,
} from "../activity-log.js";
import { appendHeartbeatRunEvent } from "../heartbeat-run-events.js";
import { emitAgentTaskRun } from "../agent-task-run-telemetry.js";
import { budgetService } from "../budgets.js";
import { unadmittedChatWakeupCondition } from "../durable-chat-wakeup.js";
import { issueRecoveryActionService } from "../issue-recovery-actions.js";
import {
  legacyExecutionNeedsReconciliationWithEvidence,
  terminalizeLegacyExecution,
} from "../legacy-execution-recovery.js";
import { issueTreeControlService } from "../issue-tree-control.js";
import { isExternalChatPresentationContext } from "../heartbeat-run-summary.js";
import {
  CHAT_CONTROL_RECOVERY_STOP_CODE,
  CHAT_CONTROL_RECOVERY_UNRESOLVED_CODE,
  readChatControlRecoveryStop,
} from "../chat-control-recovery-stop.js";
import {
  TERMINAL_HEARTBEAT_RUN_STATUSES,
  issueService,
  executeIssuePostCommitActions,
  type IssuePostCommitAction,
} from "../issues.js";
import {
  applyIssueMonitorPolicyTransition,
  normalizeIssueExecutionPolicy,
  parseIssueExecutionState,
} from "../issue-execution-policy.js";
import {
  ISSUE_BLOCKERS_RESOLVED_WAKE_REASON,
  buildIssueBlockersResolvedWakeStateKey,
  findExistingIssueBlockersResolvedWakeForReadyState,
} from "../issue-dependency-wakeups.js";
import { evaluateAgentInvokabilityFromDb } from "../agent-invokability.js";
import { isHeartbeatWakeOnDemandEnabled } from "../heartbeat-policy.js";
import { getRunLogStore } from "../run-log-store.js";
import { probeRunTranscriptLiveness, type RunTranscriptLiveness } from "../run-transcript-liveness.js";
import {
  DEFAULT_MAX_SUCCESSFUL_RUN_HANDOFF_ATTEMPTS,
  FINISH_SUCCESSFUL_RUN_HANDOFF_REASON,
  OPEN_EXECUTING_CHILDREN_HANDOFF_SKIP_REASON,
  STATUS_PRESERVING_IN_PROGRESS_REASSERTION_SKIP_REASON,
  SUCCESSFUL_RUN_MISSING_STATE_REASON,
  buildSuccessfulRunHandoffExhaustedNotice,
  isPluginManagedIssueLifecycle,
  noticeMetadataReferencesRecoveryAction,
  runEndedWithCorrectiveRunDischarge,
  type SuccessfulRunHandoffNotice,
} from "./successful-run-handoff.js";
import {
  SANDBOX_PROVIDER_PLUGIN_NOT_READY_REASON,
  sandboxProviderPluginRemedy,
  buildExecutionReviewParticipantRecoveryNoticeSeed,
  buildExecutionReviewParticipantUnavailableNoticeSeed,
  buildStrandedRecoveryEscalationNotice,
  type StrandedRecoveryNoticeSeed,
} from "./stranded-notice.js";
import {
  RECOVERY_ORIGIN_KINDS,
  buildIssueGraphLivenessLeafKey,
  isStrandedIssueRecoveryOriginKind,
  parseIssueGraphLivenessIncidentKey,
} from "./origins.js";
import {
  classifyIssueGraphLiveness,
  type IssueLivenessFinding,
} from "./issue-graph-liveness.js";
import {
  recoveryAssigneeAdapterOverrides,
  withRecoveryModelProfileHint,
} from "./successful-run-handoff.js";
import { withRecoveryContext } from "./status-only-context.js";
import { isAutomaticRecoverySuppressedByPauseHold } from "./pause-hold-guard.js";
import {
  collectDispositionRepairSourceState,
  dispositionRepairDelayMs,
  DISPOSITION_REPAIR_MAX_ATTEMPTS,
} from "./disposition-repair.js";
import {
  createActiveRunWatchdog,
  WatchdogDecisionApplicationError,
  type WatchdogDecisionActor,
} from "../../modules/active-run-watchdog/index.js";
import {
  emitReconciliationAudit,
  type ReconciliationAuditEvent,
} from "../adr009-reconcile-audit.js";

// NFM-6224 D3a: issue-bound run matching is DUAL. The denormalized
// context_issue_id column (0317 write path + backfill) is primary so runs
// bound via the column with the snapshot key unset are visible (the
// 09:20:40Z mid-flight re-block class, NFM-6222 D3a); the legacy
// contextSnapshot.issueId fallback is retained so pre-backfill rows and
// snapshot-style bindings keep their original visibility (behavior
// otherwise identical to the pre-column predicates).
function issueBoundRunSql(issueId: string) {
  return or(
    eq(heartbeatRuns.contextIssueId, issueId),
    sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${issueId}`,
  );
}

const EXECUTION_PATH_HEARTBEAT_RUN_STATUSES = [
  "queued",
  "running",
  "scheduled_retry",
] as const;
// NFM-4784: observability_lost is unsuccessful-but-outcome-unknown — recovery
// must not treat it as a clean completion, nor synthesize a verdict from it.
const UNSUCCESSFUL_HEARTBEAT_RUN_TERMINAL_STATUSES = [
  "interrupted",
  "failed",
  "cancelled",
  "timed_out",
  "observability_lost",
] as const;
// Local mirrors of the shared lookback bounds (packages/shared/src/types/instance.ts):
// the merged shared barrel only re-exports the DEFAULT, not MAX/MIN.
const MAX_ISSUE_GRAPH_LIVENESS_AUTO_RECOVERY_LOOKBACK_HOURS = 24 * 30;
const MIN_ISSUE_GRAPH_LIVENESS_AUTO_RECOVERY_LOOKBACK_HOURS = 1;
export const ACTIVE_RUN_OUTPUT_SUSPICION_THRESHOLD_MS = 60 * 60 * 1000;
export const ACTIVE_RUN_OUTPUT_CRITICAL_THRESHOLD_MS = 4 * 60 * 60 * 1000;
export const ACTIVE_RUN_OUTPUT_CONTINUE_REARM_MS = 30 * 60 * 1000;
const ACTIVE_RUN_OUTPUT_EVIDENCE_TAIL_BYTES = 8 * 1024;
const STRANDED_ISSUE_RECOVERY_ORIGIN_KIND =
  RECOVERY_ORIGIN_KINDS.strandedIssueRecovery;
const STALE_ACTIVE_RUN_EVALUATION_ORIGIN_KIND =
  RECOVERY_ORIGIN_KINDS.staleActiveRunEvaluation;
const DEFERRED_WAKE_CONTEXT_KEY = "_paperclipWakeContext";
const SESSIONED_LOCAL_ADAPTERS = new Set([
  "claude_local",
  "codex_local",
  "cursor",
  "gemini_local",
  "hermes_local",
  "opencode_local",
  "pi_local",
]);
const EXECUTION_REVIEW_PARTICIPANT_RECOVERY_REASON =
  "execution_review_participant_recovery";
const STRANDED_BOARD_ESCALATION_POLICY = "board_escalation_no_takeover_v1";
const DISPOSITION_REPAIR_IDEMPOTENCY_INDEX =
  "agent_wakeup_requests_disposition_repair_idempotency_uq";
const RESOLVED_DEPENDENCY_WAKE_BACKSTOP_CANDIDATE_LIMIT = 500;

// GGU-809: when a stranded `in_progress` issue would otherwise hit the
// `isRepeatedProductiveContinuationRecovery` escalation path, exempt the
// escalation if the assignee posted a comment or attachment within this window.
// Batch workflows (e.g. Image Spec multi-frame generation) make real progress
// every heartbeat and would otherwise trigger a recovery issue after just two
// productive heartbeats. Floor the override at 60s to keep the exemption from
// being effectively disabled by misconfiguration.
export const STRANDED_RECENT_PROGRESS_EXEMPTION_MS = Math.max(
  60_000,
  Number(process.env.STRANDED_RECENT_PROGRESS_EXEMPTION_MS) || 30 * 60 * 1000,
);

// NFM-4798 (B): when a harness-liveness escalation was closed `done` while the
// detected invariant still holds, the next scan re-arms that SAME issue instead
// of minting a new one — but no sooner than this cooldown, so a close/re-open
// loop cannot burn agent wakes at scan cadence (the NFM-4570 storm fired 10
// escalations in ~40 minutes this way). Floor at 60s so misconfiguration
// cannot effectively disable the bound.
export const LIVENESS_ESCALATION_REARM_COOLDOWN_MS = Math.max(
  60_000,
  Number(process.env.LIVENESS_ESCALATION_REARM_COOLDOWN_MS) || 60 * 60 * 1000,
);

type RecoveryWakeupOptions = {
  source?: "timer" | "assignment" | "on_demand" | "automation";
  triggerDetail?: "manual" | "ping" | "callback" | "system";
  reason?: string | null;
  payload?: Record<string, unknown> | null;
  idempotencyKey?: string | null;
  requestedByActorType?: "user" | "agent" | "system";
  requestedByActorId?: string | null;
  contextSnapshot?: Record<string, unknown>;
  issueStateGuard?: {
    statuses: string[];
    assigneeAgentId: string;
  };
};

type RecoveryWakeup = (
  agentId: string,
  opts?: RecoveryWakeupOptions,
) => Promise<typeof heartbeatRuns.$inferSelect | null>;

type ResolvedDependencyWakeBackstopSource =
  "issue_graph_liveness.backstop" | "workspace.finalize";

type ResolvedDependencyWakeBackstopOptions = {
  runId?: string | null;
  companyId?: string | null;
  blockerIssueId?: string | null;
  source?: ResolvedDependencyWakeBackstopSource;
};

type LatestIssueRun =
  | (Pick<
      typeof heartbeatRuns.$inferSelect,
      | "id"
      | "agentId"
      | "status"
      | "error"
      | "errorCode"
      | "contextSnapshot"
      | "livenessState"
      | "startedAt"
      | "createdAt"
    > & {
      resultJson?: unknown;
    })
  | null;
type SuccessfulLatestIssueRun = NonNullable<LatestIssueRun> & {
  status: "succeeded";
};

export type StrandedRecoveryCause =
  | "stranded_assigned_issue"
  | "deliberate_wait_without_target"
  | "process_lost"
  | "provider_quota"
  | "codex_output_inactivity_monitor"
  | "workspace_validation_failed"
  | "configuration_incomplete"
  | "native_session_interrupted"
  | "native_runner_process_exited"
  | "provider_transport_failed"
  | "provider_frame_too_large"
  | "execution_review_participant_recovery"
  | typeof SUCCESSFUL_RUN_MISSING_STATE_REASON;

const NATIVE_RUNNER_RECOVERY_CAUSES = new Set<StrandedRecoveryCause>([
  "native_session_interrupted",
  "native_runner_process_exited",
  "provider_transport_failed",
  "provider_frame_too_large",
]);

export function shouldRouteRecoveryToOriginalAgent(
  cause: StrandedRecoveryCause,
): boolean {
  return (
    cause === "process_lost" ||
    cause === SUCCESSFUL_RUN_MISSING_STATE_REASON ||
    cause === "codex_output_inactivity_monitor" ||
    NATIVE_RUNNER_RECOVERY_CAUSES.has(cause)
  );
}

type StrandedPreviousStatus = "todo" | "in_progress" | "in_review";

type SuccessfulRunHandoffRecoveryEvidence = {
  sourceRunId: string | null;
  correctiveRunId: string;
  missingDisposition: string;
  handoffAttempt: number;
  maxHandoffAttempts: number;
};

function compactRecoveryPresentation(title: string): IssueCommentPresentation {
  const normalizedTitle = title.trim();
  return {
    kind: "system_notice",
    tone: "warning",
    title:
      normalizedTitle.length > 160
        ? `${normalizedTitle.slice(0, 159)}…`
        : normalizedTitle,
    detailsDefaultOpen: false,
    density: "compact",
  };
}

function recoveryCauseTitle(cause: StrandedRecoveryCause) {
  switch (cause) {
    case "process_lost":
      return "retries exhausted";
    case "codex_output_inactivity_monitor":
      return "output-inactivity retry exhausted";
    case "workspace_validation_failed":
      return "workspace validation failed";
    case "configuration_incomplete":
      return "configuration incomplete";
    case "execution_review_participant_recovery":
      return "reviewer recovery failed";
    case "provider_quota":
      return "provider quota unavailable";
    case SUCCESSFUL_RUN_MISSING_STATE_REASON:
      return "missing disposition recovery failed";
    default:
      return "execution path recovery failed";
  }
}

function recoveryNoticeMetadata(input: {
  cause: string;
  latestRun: LatestIssueRun;
  recoveryActionId?: string | null;
  previousStatus: string;
  recoveryOwner?: Pick<typeof agents.$inferSelect, "id" | "name"> | null;
}): IssueCommentMetadata {
  const rows: IssueCommentMetadata["sections"][number]["rows"] = [
    ...(input.recoveryActionId
      ? [
          {
            type: "key_value" as const,
            label: "Recovery action",
            value: input.recoveryActionId,
          },
        ]
      : []),
    { type: "key_value", label: "Cause", value: input.cause },
    {
      type: "key_value",
      label: "Previous status",
      value: input.previousStatus,
    },
    ...(input.recoveryOwner
      ? [
          {
            type: "agent_link" as const,
            label: "Recovery owner",
            agentId: input.recoveryOwner.id,
            name: input.recoveryOwner.name.slice(0, 160),
          },
        ]
      : [
          {
            type: "key_value" as const,
            label: "Recovery owner",
            value: "board",
          },
        ]),
    ...(input.latestRun
      ? [
          {
            type: "run_link" as const,
            label: "Latest run",
            runId: input.latestRun.id,
            title: input.latestRun.status,
          },
        ]
      : []),
  ];

  return {
    version: 1,
    sourceRunId: input.latestRun?.id ?? null,
    sections: [{ title: "Recovery", rows }],
  };
}

function readRecoveryRunErrorFamily(latestRun: LatestIssueRun) {
  const result = parseObject(latestRun?.resultJson);
  return readNonEmptyString(result.errorFamily);
}

function isProviderQuotaRecovery(latestRun: LatestIssueRun) {
  if (latestRun?.errorCode === "provider_quota") return true;
  if (readRecoveryRunErrorFamily(latestRun) === "provider_quota") return true;
  if (latestRun?.errorCode !== "adapter_failed") return false;
  return /(?:usage|rate|quota) limit|you(?:'|’)ve hit your (?:\w+ )?limit|quota (?:exceeded|reset)|try again after/i.test(
    latestRun.error ?? "",
  );
}

function resolveStrandedRecoveryCause(
  latestRun: LatestIssueRun,
  explicitCause?: StrandedRecoveryCause,
): StrandedRecoveryCause {
  if (explicitCause) return explicitCause;
  if (isProviderQuotaRecovery(latestRun)) return "provider_quota";
  if (latestRun?.errorCode === "process_lost") return "process_lost";
  if (latestRun?.errorCode === "codex_output_inactivity_monitor") {
    return "codex_output_inactivity_monitor";
  }
  if (
    NATIVE_RUNNER_RECOVERY_CAUSES.has(
      latestRun?.errorCode as StrandedRecoveryCause,
    )
  ) {
    return latestRun!.errorCode as StrandedRecoveryCause;
  }
  return "stranded_assigned_issue";
}

function readWorkspaceValidationPayload(
  latestRun: LatestIssueRun,
): Record<string, unknown> | null {
  const payload = parseObject(
    parseObject(latestRun?.resultJson).workspaceValidation,
  );
  return Object.keys(payload).length > 0 ? payload : null;
}

function readWorkspaceValidationFingerprint(
  latestRun: LatestIssueRun,
): string | null {
  const payload = readWorkspaceValidationPayload(latestRun);
  return readNonEmptyString(payload?.fingerprint);
}

function readConfigurationIncompletePayload(
  latestRun: LatestIssueRun,
): Record<string, unknown> | null {
  const payload = parseObject(
    parseObject(latestRun?.resultJson).configurationIncomplete,
  );
  return Object.keys(payload).length > 0 ? payload : null;
}

function readConfigurationIncompleteFingerprint(
  latestRun: LatestIssueRun,
): string | null {
  return readNonEmptyString(
    readConfigurationIncompletePayload(latestRun)?.fingerprint,
  );
}

export type RunOutputSilenceSummary = {
  lastOutputAt: Date | null;
  lastOutputSeq: number;
  lastOutputStream: "stdout" | "stderr" | null;
  silenceStartedAt: Date | null;
  silenceAgeMs: number | null;
  level: "not_applicable" | "ok" | "suspicious" | "critical" | "snoozed" | "observability_lost";
  suspicionThresholdMs: number;
  criticalThresholdMs: number;
  snoozedUntil: Date | null;
  evaluationIssueId: string | null;
  evaluationIssueIdentifier: string | null;
  evaluationIssueAssigneeAgentId: string | null;
};

// Ported from fork `@paperclipai/shared` (types/instance.ts): the merged shared
// package carries the lookback constants but not these preview shapes.
export interface IssueGraphLivenessAutoRecoveryPreviewItem {
  issueId: string;
  identifier: string | null;
  title: string;
  state: string;
  severity: string;
  reason: string;
  recoveryIssueId: string;
  recoveryIdentifier: string | null;
  recoveryTitle: string | null;
  recommendedOwnerAgentId: string | null;
  incidentKey: string;
  latestDependencyUpdatedAt: string;
  dependencyPath: Array<{
    issueId: string;
    identifier: string | null;
    title: string;
    status: string;
  }>;
}

export interface IssueGraphLivenessAutoRecoveryPreview {
  lookbackHours: number;
  cutoff: string;
  generatedAt: string;
  findings: number;
  recoverableFindings: number;
  skippedOutsideLookback: number;
  items: IssueGraphLivenessAutoRecoveryPreviewItem[];
}

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function formatDuration(ms: number | null) {
  if (ms === null) return "unknown";
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  return remainingMinutes > 0 ? `${hours}h ${remainingMinutes}m` : `${hours}h`;
}

function unwrapDatabaseConflictError(error: unknown) {
  if (!error || typeof error !== "object") return null;

  const candidate = error as {
    code?: string;
    constraint?: string;
    constraint_name?: string;
    message?: string;
    cause?: unknown;
  };

  if (
    typeof candidate.code === "string" ||
    typeof candidate.constraint === "string" ||
    typeof candidate.constraint_name === "string"
  ) {
    return candidate;
  }

  const cause = candidate.cause;
  if (!cause || typeof cause !== "object") return candidate;

  return cause as {
    code?: string;
    constraint?: string;
    constraint_name?: string;
    message?: string;
  };
}

function summarizeRunFailureForIssueComment(run: LatestIssueRun) {
  if (!run) return null;

  if (readNonEmptyString(run.error) || readNonEmptyString(run.errorCode)) {
    return " Latest retry failure details were withheld from the issue thread; inspect the linked run for evidence.";
  }
  return null;
}

function didAutomaticRecoveryFail(
  latestRun: LatestIssueRun,
  expectedRetryReason:
    | "assignment_recovery"
    | "issue_continuation_needed"
    | typeof EXECUTION_REVIEW_PARTICIPANT_RECOVERY_REASON,
) {
  if (!latestRun) return false;

  const latestContext = parseObject(latestRun.contextSnapshot);
  const latestRetryReason = readNonEmptyString(latestContext.retryReason);
  return (
    latestRetryReason === expectedRetryReason &&
    UNSUCCESSFUL_HEARTBEAT_RUN_TERMINAL_STATUSES.includes(
      latestRun.status as (typeof UNSUCCESSFUL_HEARTBEAT_RUN_TERMINAL_STATUSES)[number],
    )
  );
}

function isTerminalIssueRun(latestRun: LatestIssueRun) {
  if (!latestRun) return false;
  return TERMINAL_HEARTBEAT_RUN_STATUSES.has(latestRun.status);
}

const TRANSIENT_INFRA_CONTINUATION_ERROR_CODES = new Set<string>([
  "adapter_failed",
  "codex_transient_upstream",
  "codex_harness_crash",
  "claude_transient_upstream",
  "provider_quota",
  "timeout",
]);

const NON_RETRYABLE_CONTINUATION_ERROR_CODES = new Set<string>([
  "native_provider_model_rejected",
  "provider_tool_definition_invalid",
  "adapter_engine_unavailable",
  "agent_not_invokable",
  "agent_not_found",
  "budget_blocked",
  "budget_exhausted",
  "issue_paused",
  "issue_dependencies_blocked",
  // This is the fail-closed fallback for exceptions raised before an adapter
  // process starts. Known transient preflight failures use dedicated bounded
  // retry paths instead of generic issue continuation recovery.
  "setup_failed",
  // Setup owns the shared durable retry budget for temporary Git scans.
  // Generic continuation must not retry permanent failures or reset that budget.
  "workspace_git_scan_timeout",
  "workspace_git_scan_saturated",
  "workspace_git_scan_cancelled",
  "workspace_git_scan_output_limit",
  "workspace_git_scan_failed",
  "low_trust_isolation_unavailable",
  "low_trust_requires_isolated_workspace",
  "low_trust_boundary_mismatch",
  "low_trust_requires_sandbox_environment",
  "low_trust_runtime_services_denied",
]);

// A continuation cancelled with this code is a *deliberate wait* (the latest run
// reported it was parked for review/approval), not a lost execution path. When the
// issue has a real waiting target we convert it into a normal dependency wait rather
// than escalating it as stranded.
const CONTINUATION_WAITING_ON_REVIEW_ERROR_CODE =
  "issue_continuation_waiting_on_review";
const INTERACTION_CONTINUATION_REQUEUE_MAX_ATTEMPTS = 3;

const CONTINUATION_RECOVERY_TRANSIENT_MAX_ATTEMPTS = 3;
const CONTINUATION_RECOVERY_DEFAULT_MAX_ATTEMPTS = 1;
const CONTINUATION_RECOVERY_TRANSIENT_BASE_BACKOFF_MS = 60_000;
export const PROVIDER_QUOTA_RECOVERY_DEFAULT_BACKOFF_MS = 60 * 60 * 1000;

const PROVIDER_QUOTA_ERROR_RE =
  /(?:you(?:'|’)ve hit your (?:\w+ )?limit|usage limit(?: reached| exceeded)?|provider quota|quota (?:limit )?exceeded|model (?:is )?at capacity)/i;
const CONFIGURATION_INCOMPLETE_ERROR_RE =
  /(?:model_not_found|model [^\n]{0,120} not found|missing (?:api )?(?:key|credentials?)|credentials? (?:are |is )?missing|no (?:api )?(?:key|credentials?) (?:was |were )?(?:found|configured|provided)|api key (?:is )?(?:not set|unavailable))/i;

export type AdapterFailureRecoveryClassification =
  | { kind: "provider_quota"; retryAt: Date; parsedResetTime: boolean }
  | { kind: "configuration_incomplete" }
  | null;

function parseProviderQuotaClockReset(error: string, now: Date) {
  const match = error.match(
    /(?:try again at|resets?(?:\s+at)?)\s+(\d{1,2})(?::(\d{2}))?\s*(?:([ap])\.?\s*m\.?)?(?:\s*\(([^)]+)\)|\s+([A-Z]{2,5}))?/i,
  );
  if (!match) return null;

  const hourValue = Number.parseInt(match[1] ?? "", 10);
  const minute = Number.parseInt(match[2] ?? "0", 10);
  const meridiem = (match[3] ?? "").toLowerCase();
  if (!Number.isInteger(hourValue)) return null;
  if (
    meridiem ? hourValue < 1 || hourValue > 12 : hourValue < 0 || hourValue > 23
  )
    return null;
  if (!Number.isInteger(minute) || minute < 0 || minute > 59) return null;

  let hour = meridiem ? hourValue % 12 : hourValue;
  if (meridiem === "p") hour += 12;
  const timeZone = (match[4] ?? match[5])?.trim();
  if (!timeZone) {
    const retryAt = new Date(now);
    retryAt.setUTCHours(hour, minute, 0, 0);
    if (retryAt.getTime() <= now.getTime())
      retryAt.setUTCDate(retryAt.getUTCDate() + 1);
    return retryAt;
  }

  try {
    const wallClock = (date: Date) =>
      Object.fromEntries(
        new Intl.DateTimeFormat("en-US", {
          timeZone,
          hourCycle: "h23",
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
          hour: "2-digit",
          minute: "2-digit",
        })
          .formatToParts(date)
          .map((part) => [part.type, part.value]),
      );
    const nowParts = wallClock(now);
    const buildRetryAt = (dayOffset: number) => {
      const targetDay = new Date(
        Date.UTC(
          Number(nowParts.year),
          Number(nowParts.month) - 1,
          Number(nowParts.day) + dayOffset,
          hour,
          minute,
        ),
      );
      let candidate = targetDay;
      const targetMs = targetDay.getTime();
      for (let attempt = 0; attempt < 4; attempt += 1) {
        const actual = wallClock(candidate);
        const actualMs = Date.UTC(
          Number(actual.year),
          Number(actual.month) - 1,
          Number(actual.day),
          Number(actual.hour),
          Number(actual.minute),
        );
        const adjustment = targetMs - actualMs;
        if (adjustment === 0) break;
        candidate = new Date(candidate.getTime() + adjustment);
      }
      return candidate;
    };
    const sameDay = buildRetryAt(0);
    return sameDay.getTime() > now.getTime() ? sameDay : buildRetryAt(1);
  } catch {
    return null;
  }
}

export function classifyAdapterFailureForRecovery(
  latestRun: Pick<
    NonNullable<LatestIssueRun>,
    "error" | "errorCode" | "resultJson"
  >,
  now = new Date(),
): AdapterFailureRecoveryClassification {
  // An engine prerequisite cannot be repaired by asking the same unavailable
  // engine to retry. Use the existing configuration-blocker path.
  if (latestRun.errorCode === "adapter_engine_unavailable" || latestRun.errorCode === "provider_tool_definition_invalid" || latestRun.errorCode === "native_provider_model_rejected") {
    return { kind: "configuration_incomplete" };
  }
  if (
    latestRun.errorCode !== "adapter_failed" &&
    latestRun.errorCode !== "provider_quota" &&
    latestRun.errorCode !== "configuration_incomplete"
  ) {
    return null;
  }
  const resultJson = parseObject(latestRun.resultJson);
  const error = [
    latestRun.errorCode ?? "",
    latestRun.error ?? "",
    JSON.stringify(resultJson),
  ].join("\n");
  if (
    latestRun.errorCode === "configuration_incomplete" ||
    CONFIGURATION_INCOMPLETE_ERROR_RE.test(error)
  ) {
    return { kind: "configuration_incomplete" };
  }
  if (
    latestRun.errorCode !== "provider_quota" &&
    !PROVIDER_QUOTA_ERROR_RE.test(error)
  )
    return null;

  const persistedRetryAt =
    readNonEmptyString(resultJson.retryNotBefore) ??
    readNonEmptyString(resultJson.transientRetryNotBefore) ??
    readNonEmptyString(resultJson.providerQuotaRetryNotBefore);
  const parsedPersistedRetryAt = persistedRetryAt
    ? new Date(persistedRetryAt)
    : null;
  if (
    parsedPersistedRetryAt &&
    !Number.isNaN(parsedPersistedRetryAt.getTime()) &&
    parsedPersistedRetryAt > now
  ) {
    return {
      kind: "provider_quota",
      retryAt: parsedPersistedRetryAt,
      parsedResetTime: true,
    };
  }

  const parsedClockReset = parseProviderQuotaClockReset(error, now);
  if (parsedClockReset) {
    return {
      kind: "provider_quota",
      retryAt: parsedClockReset,
      parsedResetTime: true,
    };
  }
  return {
    kind: "provider_quota",
    retryAt: new Date(
      now.getTime() + PROVIDER_QUOTA_RECOVERY_DEFAULT_BACKOFF_MS,
    ),
    parsedResetTime: false,
  };
}

type ContinuationRetryClassification = {
  kind:
    | "transient_infra"
    | "non_retryable"
    | "deliberate_wait_without_target"
    | "default";
  maxAttempts: number;
  baseBackoffMs: number;
  errorCode: string | null;
};

export function classifyContinuationFailure(
  latestRun: LatestIssueRun,
): ContinuationRetryClassification {
  const errorCode = readNonEmptyString(latestRun?.errorCode);
  if (errorCode === CONTINUATION_WAITING_ON_REVIEW_ERROR_CODE) {
    return {
      kind: "deliberate_wait_without_target",
      maxAttempts: DISPOSITION_REPAIR_MAX_ATTEMPTS,
      baseBackoffMs: CONTINUATION_RECOVERY_TRANSIENT_BASE_BACKOFF_MS,
      errorCode,
    };
  }
  if (isAiAuthenticationBlocked(latestRun) || (errorCode && NON_RETRYABLE_CONTINUATION_ERROR_CODES.has(errorCode))) {
    return {
      kind: "non_retryable",
      maxAttempts: 0,
      baseBackoffMs: 0,
      errorCode,
    };
  }
  if (errorCode && TRANSIENT_INFRA_CONTINUATION_ERROR_CODES.has(errorCode)) {
    return {
      kind: "transient_infra",
      maxAttempts: CONTINUATION_RECOVERY_TRANSIENT_MAX_ATTEMPTS,
      baseBackoffMs: CONTINUATION_RECOVERY_TRANSIENT_BASE_BACKOFF_MS,
      errorCode,
    };
  }
  return {
    kind: "default",
    maxAttempts: CONTINUATION_RECOVERY_DEFAULT_MAX_ATTEMPTS,
    baseBackoffMs: 0,
    errorCode,
  };
}

// ─── NFM-6224 D3b: bounded precondition re-check for stale setup_failed terminals ───

const INHERITED_WORKSPACE_REUSE_MESSAGE_MARKERS = [
  "inherited execution workspace reuse",
  "could not be restored",
] as const;

const WORKSPACE_UUID_RE = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;

/**
 * Recognizes the inherited-workspace-reuse-unavailable setup_failed shape
 * (NFM-6222 verdict Q1: "requested inherited execution workspace reuse for
 * <workspace>, but the workspace could not be restored[ because <cause>].").
 * Structural source first — the issue's live executionWorkspaceId binding is
 * what a re-dispatch would reuse — with the message UUID as a regex fallback.
 * Returns the workspace id to re-validate, or null (fail-closed: re-block).
 */
export function parseInheritedWorkspaceReuseUnavailable(
  error: string | null | undefined,
  boundWorkspaceId: string | null | undefined,
): string | null {
  const message = typeof error === "string" ? error : "";
  if (!INHERITED_WORKSPACE_REUSE_MESSAGE_MARKERS.every((marker) => message.includes(marker))) {
    return null;
  }
  const bound = readNonEmptyString(boundWorkspaceId);
  if (bound) return bound;
  return readNonEmptyString(WORKSPACE_UUID_RE.exec(message)?.[1]);
}

export type SetupFailedWorkspaceRecheckDecision =
  | { kind: "enqueue_recheck" }
  | {
      kind: "reblock";
      reason:
        | "not_setup_failed"
        | "precondition_shape_unrecognized"
        | "recheck_budget_spent"
        | "workspace_still_unavailable";
    };

/**
 * Bounded second-chance decision for a stale non-retryable setup_failed
 * terminal (NFM-6224 D3b.2). Only the proven-repairable shape
 * (setup_failed + inherited-workspace-reuse-unavailable) with a currently
 * available binding workspace gets ONE re-check-driven continuation; every
 * other shape, a spent re-check budget, or a still-unavailable workspace
 * fails closed to the ordinary re-block. The classification table is
 * untouched — setup_failed stays non-retryable.
 */
export function decideSetupFailedWorkspaceRecheck(input: {
  errorCode: string | null;
  runError: string | null | undefined;
  boundWorkspaceId: string | null | undefined;
  recheckAttemptSpent: boolean;
  workspaceAvailable: boolean;
}): SetupFailedWorkspaceRecheckDecision {
  if (input.errorCode !== "setup_failed") {
    return { kind: "reblock", reason: "not_setup_failed" };
  }
  const workspaceId = parseInheritedWorkspaceReuseUnavailable(input.runError, input.boundWorkspaceId);
  if (!workspaceId) {
    return { kind: "reblock", reason: "precondition_shape_unrecognized" };
  }
  if (input.recheckAttemptSpent) {
    return { kind: "reblock", reason: "recheck_budget_spent" };
  }
  if (!input.workspaceAvailable) {
    return { kind: "reblock", reason: "workspace_still_unavailable" };
  }
  return { kind: "enqueue_recheck" };
}

// NFM-4279: an `in_progress` delegation parent with open children that are
// actively executing owns a valid disposition — the children hold the next
// action, so the missing-disposition handoff machinery must not fire.

export type OpenChildIssueRow = {
  id: string;
  companyId: string;
  identifier: string | null;
  assigneeAgentId: string | null;
};

export type ChildIssueExecutionProbe = {
  isAgentInvokable: (agentId: string) => Promise<boolean>;
  hasActiveExecutionPath: (companyId: string, issueId: string) => Promise<boolean>;
};

// The `executing` qualifier is load-bearing: an open child with no invokable
// assignee and no active execution path does NOT satisfy the delegation skip
// (a stuck child means the parent should still be nudged). Probes are injected
// so the predicate stays unit-testable without a database.
export async function hasExecutingChildIssue(
  children: readonly OpenChildIssueRow[],
  probe: ChildIssueExecutionProbe,
): Promise<boolean> {
  for (const child of children) {
    if (child.assigneeAgentId != null && (await probe.isAgentInvokable(child.assigneeAgentId))) {
      return true;
    }
    if (await probe.hasActiveExecutionPath(child.companyId, child.id)) {
      return true;
    }
  }
  return false;
}

// Shared open-children filter: parentId match, not hidden, not terminal.
// Mirrors blocker semantics — cancelled children never count as resolved.
export function buildOpenChildIssuesWhere(companyId: string, parentId: string): SQL<unknown> {
  return and(
    eq(issues.companyId, companyId),
    eq(issues.parentId, parentId),
    isNull(issues.hiddenAt),
    notInArray(issues.status, ["done", "cancelled"]),
  ) as SQL<unknown>;
}

export type ExhaustedHandoffDisposition = { kind: "escalate" } | { kind: "skip"; reason: string };

// Layer 2 (defensive): before escalating an exhausted corrective handoff run,
// re-check the issue for a now-valid disposition. Open executing children mean
// delegation is still in flight and escalation would loop (NFM-4277). A
// corrective run that ended by reasserting in_progress recorded a liveness
// assertion — escalating it re-creates the arm/flip loop (NFM-4958 Point B).
export function decideExhaustedHandoffDisposition(input: {
  hasOpenExecutingChildren: boolean;
  correctiveRunAssertedLiveness: boolean;
}): ExhaustedHandoffDisposition {
  if (input.hasOpenExecutingChildren) {
    return { kind: "skip", reason: OPEN_EXECUTING_CHILDREN_HANDOFF_SKIP_REASON };
  }
  if (input.correctiveRunAssertedLiveness) {
    return { kind: "skip", reason: STATUS_PRESERVING_IN_PROGRESS_REASSERTION_SKIP_REASON };
  }
  return { kind: "escalate" };
}

// NFM-4958 3: cap source-scoped stranded arms at one per window. A second arm
// inside the window is skipped unless new evidence exists — a new failed run
// verdict, a route-written issue status transition, or an explicit escalation.
export const STRANDED_ARM_RATE_LIMIT_MS = 6 * 60 * 60 * 1000;
export const STRANDED_ARM_RATE_LIMIT_SKIP_REASON =
  "recent arm attempt inside rate-limit window without new evidence";

export type StrandedArmRateLimitDecision = { kind: "skip"; reason: string } | { kind: "proceed" };

export function decideStrandedArmRateLimit(input: {
  now: Date;
  lastAttemptAt: Date | null;
  hasNewEvidence: boolean;
}): StrandedArmRateLimitDecision {
  if (!input.lastAttemptAt) return { kind: "proceed" };
  if (input.now.getTime() - input.lastAttemptAt.getTime() >= STRANDED_ARM_RATE_LIMIT_MS) {
    return { kind: "proceed" };
  }
  if (input.hasNewEvidence) return { kind: "proceed" };
  return { kind: "skip", reason: STRANDED_ARM_RATE_LIMIT_SKIP_REASON };
}

function successfulRunHandoffRecoveryEvidence(
  latestRun: LatestIssueRun,
): SuccessfulRunHandoffRecoveryEvidence | null {
  if (!latestRun) return null;

  const context = parseObject(latestRun.contextSnapshot);
  const wakeReason = readNonEmptyString(context.wakeReason);
  const handoffReason = readNonEmptyString(context.handoffReason);
  const isSuccessfulRunHandoff =
    wakeReason === FINISH_SUCCESSFUL_RUN_HANDOFF_REASON ||
    handoffReason === SUCCESSFUL_RUN_MISSING_STATE_REASON ||
    asBoolean(context.handoffRequired, false) === true;
  if (!isSuccessfulRunHandoff) return null;

  const handoffAttempt = asNumber(context.handoffAttempt, 1);
  const maxHandoffAttempts = asNumber(
    context.maxHandoffAttempts,
    DEFAULT_MAX_SUCCESSFUL_RUN_HANDOFF_ATTEMPTS,
  );
  return {
    sourceRunId:
      readNonEmptyString(context.sourceRunId) ??
      readNonEmptyString(context.resumeFromRunId),
    correctiveRunId: latestRun.id,
    missingDisposition:
      readNonEmptyString(context.missingDisposition) ?? "clear_next_step",
    handoffAttempt,
    maxHandoffAttempts,
  };
}

function isExhaustedSuccessfulRunHandoff(latestRun: LatestIssueRun) {
  const evidence = successfulRunHandoffRecoveryEvidence(latestRun);
  if (!evidence) return null;
  if (evidence.handoffAttempt < evidence.maxHandoffAttempts)
    return { ...evidence, exhausted: false };
  return { ...evidence, exhausted: true };
}

function issueIdFromRunContext(contextSnapshot: unknown) {
  const context = parseObject(contextSnapshot);
  return (
    readNonEmptyString(context.issueId) ?? readNonEmptyString(context.taskId)
  );
}

function issueIdFromWakePayload(payload: unknown) {
  const parsed = parseObject(payload);
  const nestedContext = parseObject(parsed[DEFERRED_WAKE_CONTEXT_KEY]);
  return (
    readNonEmptyString(parsed.issueId) ??
    readNonEmptyString(nestedContext.issueId) ??
    readNonEmptyString(nestedContext.taskId)
  );
}

function issueUiLink(
  issue: { identifier: string | null; id: string },
  prefix: string,
) {
  const label = issue.identifier ?? issue.id;
  return `[${label}](/${prefix}/issues/${label})`;
}

function runUiLink(run: { id: string; agentId: string }, prefix: string) {
  return `[${run.id}](/${prefix}/agents/${run.agentId}/runs/${run.id})`;
}

function agentUiLink(
  agent: { id: string; name: string | null } | null,
  prefix: string,
) {
  if (!agent) return "unknown";
  return `[${agent.name ?? agent.id}](/${prefix}/agents/${agent.id})`;
}

function formatIssueLinksForComment(
  relations: Array<{ identifier?: string | null }>,
) {
  const identifiers = [
    ...new Set(
      relations
        .map((relation) => relation.identifier)
        .filter((identifier): identifier is string => Boolean(identifier)),
    ),
  ];
  if (identifiers.length === 0) return "another open issue";
  return identifiers
    .slice(0, 5)
    .map((identifier) => {
      const prefix = identifier.split("-")[0] || "PAP";
      return `[${identifier}](/${prefix}/issues/${identifier})`;
    })
    .join(", ");
}

function isStrandedIssueRecoveryIssue(
  issue: Pick<typeof issues.$inferSelect, "originKind">,
) {
  return isStrandedIssueRecoveryOriginKind(issue.originKind);
}

/**
 * True when the issue's latest run was cancelled by a board operator (the
 * board cancel route stamps the attribution; interrupt-by-comment uses the
 * operator_interrupted error code). While such a run is the latest activity
 * on an issue, recovery stands down entirely: the operator deliberately
 * stopped the agent, and re-waking it — or escalating "stranding" — would
 * fight the human. Any newer run or wake supersedes the exemption.
 */
function isOperatorCancelledRun(
  latestRun: LatestIssueRun,
  currentAgentId: string,
): boolean {
  if (
    latestRun?.agentId === currentAgentId &&
    [
      CHAT_CONTROL_RECOVERY_STOP_CODE,
      CHAT_CONTROL_RECOVERY_UNRESOLVED_CODE,
    ].includes(latestRun.errorCode ?? "")
  )
    return true;
  if (!latestRun || latestRun.status !== "cancelled") return false;
  if (latestRun.errorCode === "operator_interrupted") return true;
  const result = parseObject(latestRun.resultJson);
  return (
    result.cancelledByActorType === "user" ||
    result.cancelledByActorType === "board"
  );
}

function isUnsuccessfulTerminalIssueRun(latestRun: LatestIssueRun) {
  return Boolean(
    latestRun &&
    UNSUCCESSFUL_HEARTBEAT_RUN_TERMINAL_STATUSES.includes(
      latestRun.status as (typeof UNSUCCESSFUL_HEARTBEAT_RUN_TERMINAL_STATUSES)[number],
    ),
  );
}

function isSuccessfulInProgressContinuationRun(
  latestRun: LatestIssueRun,
): latestRun is SuccessfulLatestIssueRun {
  return latestRun?.status === "succeeded";
}

function isProductiveContinuationRun(latestRun: LatestIssueRun) {
  return (
    latestRun?.status === "succeeded" &&
    (latestRun.livenessState === "advanced" ||
      latestRun.livenessState === "completed" ||
      latestRun.livenessState === "blocked" ||
      latestRun.livenessState === "needs_followup")
  );
}

function isRepeatedProductiveContinuationRecovery(
  latestRun: SuccessfulLatestIssueRun,
) {
  const latestContext = parseObject(latestRun.contextSnapshot);
  return (
    readNonEmptyString(latestContext.retryReason) ===
      "issue_continuation_needed" &&
    readNonEmptyString(latestContext.source) ===
      "issue.productive_terminal_continuation_recovery" &&
    isProductiveContinuationRun(latestRun)
  );
}

export type ContinuationSeedCoverageDecision =
  | { kind: "proceed" }
  | {
      kind: "skip";
      reason: "future_monitor_next_check_at" | "liveness_fanout_opt_out";
    };

// NFM-5137: seed-time coverage check for the continuation enqueue sites. A
// future scheduled monitor check (issue.monitorNextCheckAt) or a liveness
// fan-out opt-out (issue.livenessFanoutOptOut) means the issue already has a
// live continuation path — seeding another continuation wake for such issues
// caused the NFM-5131 runaway continuation-storm. Scoped to continuation
// enqueue sites only: the todo assignment-dispatch branch stays untouched.
export function decideContinuationSeedCoverage(
  issue: Pick<typeof issues.$inferSelect, "monitorNextCheckAt" | "livenessFanoutOptOut">,
  now: Date,
): ContinuationSeedCoverageDecision {
  if (issue.monitorNextCheckAt != null && issue.monitorNextCheckAt.getTime() > now.getTime()) {
    return { kind: "skip", reason: "future_monitor_next_check_at" };
  }
  if (issue.livenessFanoutOptOut === true) {
    return { kind: "skip", reason: "liveness_fanout_opt_out" };
  }
  return { kind: "proceed" };
}

function parseLivenessIncidentKey(incidentKey: string | null | undefined) {
  if (!incidentKey) return null;
  return parseIssueGraphLivenessIncidentKey(incidentKey);
}

function livenessRecoveryLeafIssueId(finding: IssueLivenessFinding) {
  return finding.recoveryIssueId;
}

function livenessRecoveryLeafFingerprint(finding: IssueLivenessFinding) {
  return buildIssueGraphLivenessLeafKey({
    companyId: finding.companyId,
    state: finding.state,
    leafIssueId: livenessRecoveryLeafIssueId(finding),
  });
}

function livenessRecoveryLeafKey(companyId: string, state: string, leafIssueId: string) {
  return buildIssueGraphLivenessLeafKey({ companyId, state, leafIssueId });
}

function isUniqueLivenessRecoveryConflict(error: unknown) {
  if (!error || typeof error !== "object") return false;
  const maybe = error as { code?: string; constraint?: string; message?: string };
  return maybe.code === "23505" &&
    (
      maybe.constraint === "issues_active_liveness_recovery_incident_uq" ||
      maybe.constraint === "issues_active_liveness_recovery_leaf_uq" ||
      typeof maybe.message === "string" &&
        (
          maybe.message.includes("issues_active_liveness_recovery_incident_uq") ||
          maybe.message.includes("issues_active_liveness_recovery_leaf_uq")
        )
    );
}

function formatDependencyPath(finding: IssueLivenessFinding) {
  return finding.dependencyPath
    .map((entry) => entry.identifier ?? entry.issueId)
    .join(" -> ");
}

function buildLivenessEscalationDescription(finding: IssueLivenessFinding) {
  const source = finding.dependencyPath[0];
  const recovery = finding.dependencyPath.find((entry) => entry.issueId === finding.recoveryIssueId);
  const selectedOwner = finding.recommendedOwnerAgentId ?? "none";

  return [
    "Paperclip detected a harness-level issue graph liveness incident.",
    "",
    "## Source",
    "",
    `- Source issue: ${source?.identifier ?? source?.issueId ?? finding.issueId}`,
    `- Recovery target issue: ${recovery?.identifier ?? recovery?.issueId ?? finding.recoveryIssueId}`,
    `- Incident key: \`${finding.incidentKey}\``,
    `- Detected invariant: \`${finding.state}\``,
    `- Dependency path: ${formatDependencyPath(finding)}`,
    `- Reason: ${finding.reason}`,
    "",
    "## Ownership",
    "",
    `- Selected owner agent: \`${selectedOwner}\``,
    `- Candidate owner agents: ${finding.recommendedOwnerCandidateAgentIds.length > 0 ? finding.recommendedOwnerCandidateAgentIds.map((id) => `\`${id}\``).join(", ") : "none"}`,
    "",
    "## Next Action",
    "",
    finding.recommendedAction,
    "",
    "Resolve the blocked chain, then mark this escalation issue done so the original issue can resume when all blockers are cleared.",
  ].join("\n");
}

function buildLivenessOriginalIssueComment(finding: IssueLivenessFinding, escalation: typeof issues.$inferSelect) {
  return [
    "Paperclip detected a harness-level liveness incident in this issue's dependency graph.",
    "",
    `- Escalation issue: ${escalation.identifier ?? escalation.id}`,
    `- Incident key: \`${finding.incidentKey}\``,
    `- Finding: \`${finding.state}\``,
    `- Dependency path: ${formatDependencyPath(finding)}`,
    `- Reason: ${finding.reason}`,
    `- Manager action requested: ${finding.recommendedAction}`,
    "",
    "This issue now keeps its existing blockers and is also blocked by the escalation issue so dependency wakeups remain explicit.",
  ].join("\n");
}

export function recoveryService(
  db: Db,
  deps: {
    enqueueWakeup: RecoveryWakeup;
    scheduleRecoveryRetry?: (
      runId: string,
    ) => Promise<typeof heartbeatRuns.$inferSelect | null>;
    /** Settle retained explicit retry claims through the queue-first release policy. */
    settleExplicitContinuationRetry?: (run: typeof heartbeatRuns.$inferSelect) => Promise<void>;
    liveRunExecutions?: Readonly<{ has(id: string): boolean }>;
    beforeOrphanedRunTerminalWrite?: (runId: string) => Promise<void>;
    /**
     * NFM-6244: the current engine boot timestamp. A queued run created
     * before it has survived a boot without ever being dispatched — durable
     * death evidence for the queued-run backstop in the stale-lock sweep.
     * Absent or null disables that authority (fail closed), so request-scoped
     * recovery instances without a boot reference never terminalize queued
     * runs.
     */
    processBootAt?: Date | null;
    /**
     * Whether a failed or interrupted run has consumed every bounded
     * transient retry, so `scheduleRecoveryRetry` can no longer produce a
     * successor for it. Lets the sweeper tell "no retry because the budget
     * is spent" (escalate) from "no retry because something else owns the
     * run" (leave alone).
     */
    transientRetryBudgetSpent?: (
      run: typeof heartbeatRuns.$inferSelect,
    ) => boolean;
  },
) {
  const issuesSvc = issueService(db);
  const recoveryActionsSvc = issueRecoveryActionService(db);
  const treeControlSvc = issueTreeControlService(db);
  const budgets = budgetService(db);
  const instanceSettings = instanceSettingsService(db);
  const runLogStore = getRunLogStore();

  const getCurrentUserRedactionOptions = async () => ({
    enabled: (await instanceSettings.getGeneral()).censorUsernameInLogs,
  });
  let resolvedDependencyWakeBackstopCandidateCursor: string | null = null;

  async function getAgent(agentId: string) {
    return db
      .select()
      .from(agents)
      .where(eq(agents.id, agentId))
      .then((rows) => rows[0] ?? null);
  }

  async function isAgentInvokable(
    agent: typeof agents.$inferSelect | null | undefined,
  ) {
    return (await evaluateAgentInvokabilityFromDb(db, agent)).invokable;
  }

  async function getLatestIssueRun(
    companyId: string,
    issueId: string,
  ): Promise<LatestIssueRun> {
    return db
      .select({
        id: heartbeatRuns.id,
        agentId: heartbeatRuns.agentId,
        status: heartbeatRuns.status,
        error: heartbeatRuns.error,
        errorCode: heartbeatRuns.errorCode,
        contextSnapshot: heartbeatRuns.contextSnapshot,
        livenessState: heartbeatRuns.livenessState,
        resultJson: heartbeatRuns.resultJson,
        startedAt: heartbeatRuns.startedAt,
        createdAt: heartbeatRuns.createdAt,
      })
      .from(heartbeatRuns)
      .where(
        and(
          eq(heartbeatRuns.companyId, companyId),
          // NFM-6224 D3a: dual issue-bound run matching (issueBoundRunSql) —
          // the denormalized context_issue_id column is primary; the snapshot
          // fallback keeps pre-backfill rows visible (behavior otherwise
          // identical). Runs bound via the column with the snapshot key
          // unset were invisible here before (NFM-6222 D3a).
          issueBoundRunSql(issueId),
        ),
      )
      .orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id))
      .limit(1)
      .then((rows) => rows[0] ?? null);
  }

  async function getLatestIssueRunForAgent(
    companyId: string,
    issueId: string,
    agentId: string,
  ): Promise<LatestIssueRun> {
    return db
      .select({
        id: heartbeatRuns.id,
        agentId: heartbeatRuns.agentId,
        status: heartbeatRuns.status,
        error: heartbeatRuns.error,
        errorCode: heartbeatRuns.errorCode,
        contextSnapshot: heartbeatRuns.contextSnapshot,
        livenessState: heartbeatRuns.livenessState,
        resultJson: heartbeatRuns.resultJson,
        startedAt: heartbeatRuns.startedAt,
        createdAt: heartbeatRuns.createdAt,
      })
      .from(heartbeatRuns)
      .where(
        and(
          eq(heartbeatRuns.companyId, companyId),
          eq(heartbeatRuns.agentId, agentId),
          // NFM-6224 D3a: column-based issue matching (see getLatestIssueRun).
          issueBoundRunSql(issueId),
        ),
      )
      .orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id))
      .limit(1)
      .then((rows) => rows[0] ?? null);
  }

  async function summarizeRecentContinuationRetries(
    companyId: string,
    issueId: string,
    agentId: string,
    errorCodeToMatch: string | null,
    since: Date | null = null,
  ) {
    const rows = await db
      .select({
        id: heartbeatRuns.id,
        status: heartbeatRuns.status,
        errorCode: heartbeatRuns.errorCode,
        contextSnapshot: heartbeatRuns.contextSnapshot,
        finishedAt: heartbeatRuns.finishedAt,
      })
      .from(heartbeatRuns)
      .where(
        and(
          eq(heartbeatRuns.companyId, companyId),
          eq(heartbeatRuns.agentId, agentId),
          // NFM-6224 D3a: column-based issue matching (see getLatestIssueRun).
          issueBoundRunSql(issueId),
          ...(since
            ? [
                or(
                  gte(heartbeatRuns.createdAt, since),
                  gte(heartbeatRuns.finishedAt, since),
                ),
              ]
            : []),
        ),
      )
      .orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id))
      .limit(10);

    let consecutive = 0;
    let latestFinishedAt: Date | null = null;
    for (const row of rows) {
      const ctx = parseObject(row.contextSnapshot);
      const retryReason = readNonEmptyString(ctx.retryReason);
      if (retryReason !== "issue_continuation_needed") break;
      if (
        !UNSUCCESSFUL_HEARTBEAT_RUN_TERMINAL_STATUSES.includes(
          row.status as (typeof UNSUCCESSFUL_HEARTBEAT_RUN_TERMINAL_STATUSES)[number],
        )
      ) {
        break;
      }

      const rowErrorCode = readNonEmptyString(row.errorCode);
      if (errorCodeToMatch !== rowErrorCode) {
        break;
      }

      consecutive += 1;
      if (latestFinishedAt === null) latestFinishedAt = row.finishedAt ?? null;
    }
    return { consecutive, latestFinishedAt };
  }

  async function hasActiveExecutionPath(
    companyId: string,
    issueId: string,
    agentId?: string | null,
  ) {
    const [run, deferredWake, nativeRecovery] = await Promise.all([
      db
        .select({ id: heartbeatRuns.id })
        .from(heartbeatRuns)
        .where(
          and(
            eq(heartbeatRuns.companyId, companyId),
            inArray(heartbeatRuns.status, [
              ...EXECUTION_PATH_HEARTBEAT_RUN_STATUSES,
            ]),
            // NFM-6224 D3a: column-based issue matching (see getLatestIssueRun) —
            // the liveness guard must see in-flight runs bound via the column
            // (the 09:20:40Z re-block fired mid-flight on such a run).
            issueBoundRunSql(issueId),
            agentId ? eq(heartbeatRuns.agentId, agentId) : sql`true`,
          ),
        )
        .limit(1)
        .then((rows) => rows[0] ?? null),
      db
        .select({ id: agentWakeupRequests.id })
        .from(agentWakeupRequests)
        .where(
          and(
            eq(agentWakeupRequests.companyId, companyId),
            eq(agentWakeupRequests.status, "deferred_issue_execution"),
            sql`${agentWakeupRequests.payload} ->> 'issueId' = ${issueId}`,
            agentId ? eq(agentWakeupRequests.agentId, agentId) : sql`true`,
          ),
        )
        .limit(1)
        .then((rows) => rows[0] ?? null),
      db
        .select({ id: nativeRunFinalizations.runId })
        .from(nativeRunFinalizations)
        .innerJoin(
          heartbeatRuns,
          eq(heartbeatRuns.id, nativeRunFinalizations.runId),
        )
        .where(
          and(
            eq(nativeRunFinalizations.companyId, companyId),
            eq(nativeRunFinalizations.issueId, issueId),
            isNull(nativeRunFinalizations.resultId),
            agentId ? eq(heartbeatRuns.agentId, agentId) : sql`true`,
            or(
              inArray(nativeRunFinalizations.recoveryState, [
                "awaiting_evidence",
                "awaiting_runner_reattach",
                "resuming_session",
                "bootstrap_incomplete",
              ]),
              eq(nativeRunFinalizations.phase, "retryable_failure"),
            ),
          ),
        )
        .limit(1)
        .then((rows) => rows[0] ?? null),
    ]);

    return Boolean(run || deferredWake || nativeRecovery);
  }

  async function hasPendingWakeInteraction(companyId: string, issueId: string) {
    return db
      .select({ id: issueThreadInteractions.id })
      .from(issueThreadInteractions)
      .where(
        and(
          eq(issueThreadInteractions.companyId, companyId),
          eq(issueThreadInteractions.issueId, issueId),
          eq(issueThreadInteractions.status, "pending"),
          inArray(issueThreadInteractions.continuationPolicy, [
            "wake_assignee",
            "wake_assignee_on_accept",
          ]),
        ),
      )
      .limit(1)
      .then((rows) => Boolean(rows[0]));
  }

  /**
   * Pausing an agent does not turn an already committed passive response into
   * stranded work. This only preserves the exact current wait; it grants no
   * execution or presentation authority and does not repair historical state.
   * Keep it separate from the broader monitor/delegated/legacy wait predicate.
   */
  async function hasCurrentNativePassiveWait(
    issue: typeof issues.$inferSelect,
    latestRun: LatestIssueRun,
  ): Promise<boolean> {
    if (
      issue.status !== "in_progress" ||
      latestRun?.status !== "succeeded" ||
      latestRun.agentId !== issue.assigneeAgentId
    )
      return false;
    const binding = {
      companyId: issue.companyId,
      issueId: issue.id,
      runId: latestRun.id,
      agentId: latestRun.agentId,
    };
    const [receipt] = await db
      .select({
        run: heartbeatRuns,
        resultJson: nativeRunResults.resultJson,
        reason: statusDecisions.reasonCode,
      })
      .from(nativeRunFinalizations)
      .innerJoin(
        nativeRunResults,
        and(
          eq(nativeRunResults.id, nativeRunFinalizations.resultId),
          eq(nativeRunResults.companyId, nativeRunFinalizations.companyId),
          eq(nativeRunResults.issueId, nativeRunFinalizations.issueId),
          eq(nativeRunResults.runId, nativeRunFinalizations.runId),
          eq(nativeRunResults.schemaStatus, "accepted"),
        ),
      )
      .innerJoin(
        heartbeatRuns,
        and(
          eq(heartbeatRuns.id, nativeRunResults.runId),
          eq(heartbeatRuns.companyId, nativeRunResults.companyId),
          eq(heartbeatRuns.nativeIssueId, nativeRunResults.issueId),
          eq(
            heartbeatRuns.completionContractId,
            nativeRunResults.completionContractId,
          ),
          eq(heartbeatRuns.agentId, binding.agentId),
          eq(heartbeatRuns.runtimeMode, "native"),
          eq(heartbeatRuns.status, "succeeded"),
        ),
      )
      .innerJoin(
        statusDecisions,
        and(
          eq(statusDecisions.id, nativeRunFinalizations.decisionId),
          eq(statusDecisions.assessmentId, nativeRunFinalizations.assessmentId),
          eq(statusDecisions.companyId, binding.companyId),
          eq(statusDecisions.issueId, binding.issueId),
          eq(statusDecisions.runId, binding.runId),
          eq(statusDecisions.applicationState, "applied"),
          eq(statusDecisions.toStatus, "in_progress"),
          inArray(statusDecisions.reasonCode, [
            "board_response_waiting",
            "external_chat_response_waiting",
          ]),
        ),
      )
      .innerJoin(
        issues,
        and(
          eq(issues.id, binding.issueId),
          eq(issues.companyId, binding.companyId),
          eq(issues.assigneeAgentId, binding.agentId),
          eq(issues.status, "in_progress"),
          eq(issues.lastStatusDecisionId, statusDecisions.id),
          isNull(issues.hiddenAt),
          sql`coalesce(${issues.executionState}->>'status', '') <> 'pending'`,
        ),
      )
      .where(
        and(
          eq(nativeRunFinalizations.companyId, binding.companyId),
          eq(nativeRunFinalizations.issueId, binding.issueId),
          eq(nativeRunFinalizations.runId, binding.runId),
          eq(nativeRunFinalizations.phase, "committed"),
        ),
      )
      .limit(1);
    if (!receipt) return false;
    const envelope = parseObject(receipt.resultJson);
    const result = parseObject(envelope.result);
    const terminal = parseObject(envelope.terminal);
    const continuation = parseObject(result.continuation);
    if (
      result.schema !== "paperclip.run_result.v1" ||
      result.reportedWorkDisposition !== "yielded" ||
      continuation.kind !== "response_wake" ||
      !readNonEmptyString(continuation.idempotencyKey) ||
      terminal.runTerminalState !== "succeeded" ||
      terminal.turnTerminalState !== "completed" ||
      terminal.reportedWorkDisposition !== "yielded" ||
      !Array.isArray(result.attentionRequests) ||
      result.attentionRequests.length !== 0
    )
      return false;
    if (receipt.reason === "board_response_waiting") {
      return (
        (await hasCommittedNativeBoardResponseWait(db, binding)) &&
        (await readNativeBoardResponseWaitSource(db, binding)) !== null
      );
    }

    const context = parseObject(receipt.run.contextSnapshot);
    const ids = context.wakeCommentIds;
    if (
      !Array.isArray(ids) ||
      ids.length === 0 ||
      ids.length > 50 ||
      ids.some(
        (id) =>
          typeof id !== "string" ||
          !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(
            id,
          ),
      ) ||
      new Set(ids).size !== ids.length ||
      !receipt.run.startedAt
    )
      return false;
    const commentIds = ids as string[];
    const sources = await db
      .select({ id: issueComments.id })
      .from(issueComments)
      .where(
        and(
          eq(issueComments.companyId, binding.companyId),
          eq(issueComments.issueId, binding.issueId),
          inArray(issueComments.id, commentIds),
          isNull(issueComments.createdByRunId),
          isNull(issueComments.deletedAt),
          sql`${issueComments.updatedAt} = ${issueComments.createdAt}`,
          sql`${issueComments.createdAt} <= (select started_at from heartbeat_runs where id = ${binding.runId})`,
        ),
      );
    if (sources.length !== commentIds.length) return false;
    const [newer, pendingInteraction, pendingApproval] = await Promise.all([
      db
        .select({ id: issueComments.id })
        .from(issueComments)
        .where(
          and(
            eq(issueComments.companyId, binding.companyId),
            eq(issueComments.issueId, binding.issueId),
            eq(issueComments.authorType, "user"),
            isNull(issueComments.createdByRunId),
            isNull(issueComments.deletedAt),
            sql`(${issueComments.createdAt}, ${issueComments.id}) > (select created_at, id from issue_comments where id in (${sql.join(
              commentIds.map((id) => sql`${id}::uuid`),
              sql`, `,
            )}) order by created_at desc, id desc limit 1)`,
          ),
        )
        .limit(1),
      db
        .select({ id: issueThreadInteractions.id })
        .from(issueThreadInteractions)
        .where(
          and(
            eq(issueThreadInteractions.companyId, binding.companyId),
            eq(issueThreadInteractions.issueId, binding.issueId),
            eq(issueThreadInteractions.status, "pending"),
          ),
        )
        .limit(1),
      db
        .select({ id: approvals.id })
        .from(issueApprovals)
        .innerJoin(approvals, eq(approvals.id, issueApprovals.approvalId))
        .where(
          and(
            eq(issueApprovals.companyId, binding.companyId),
            eq(issueApprovals.issueId, binding.issueId),
            eq(approvals.companyId, binding.companyId),
            inArray(approvals.status, ["pending", "revision_requested"]),
          ),
        )
        .limit(1),
    ]);
    if (newer.length || pendingInteraction.length || pendingApproval.length)
      return false;
    try {
      await authorizeChatConversationForBoundRun(
        db,
        binding,
        receipt.run.contextSnapshot,
        "read",
      );
      return true;
    } catch (error) {
      if (
        error instanceof Error &&
        [
          "paperclip_runner_chat_attachment_binding_denied",
          "paperclip_runner_chat_attachment_destination_denied",
          "paperclip_runner_chat_attachment_principal_denied",
        ].includes(error.message)
      )
        return false;
      throw error;
    }
  }

  async function hasPersistedDurableWaitPath(
    issue: typeof issues.$inferSelect,
    latestRun: LatestIssueRun,
  ) {
    if (issue.monitorNextCheckAt) return true;
    if (
      issue.status === "in_progress" &&
      latestRun?.status === "succeeded" &&
      latestRun.agentId === issue.assigneeAgentId &&
      (await hasCommittedNativeBoardResponseWait(db, {
        companyId: issue.companyId,
        issueId: issue.id,
        runId: latestRun.id,
        agentId: latestRun.agentId,
      }))
    )
      return true;

    // A provider thread owns the next wake for a successful external-chat
    // turn. The Paperclip issue intentionally remains in progress so the next
    // message can reuse it; that idle state is not stranded execution. Keep
    // this scoped to the run that actually came from chat so an unrelated
    // board/internal run on the same issue retains normal recovery semantics.
    if (
      issue.status === "in_progress" &&
      latestRun?.status === "succeeded" &&
      isExternalChatPresentationContext(latestRun.contextSnapshot)
    ) {
      const activeConversation = await db
        .select({ id: chatConversations.id })
        .from(chatConversations)
        .where(
          and(
            eq(chatConversations.companyId, issue.companyId),
            eq(chatConversations.issueId, issue.id),
            inArray(chatConversations.state, ["active", "waiting"]),
          ),
        )
        .limit(1)
        .then((rows) => rows[0] ?? null);
      if (activeConversation) return true;
    }

    return db
      .select({ id: issueRelations.issueId })
      .from(issueRelations)
      .innerJoin(issues, eq(issueRelations.issueId, issues.id))
      .where(
        and(
          eq(issueRelations.companyId, issue.companyId),
          eq(issueRelations.relatedIssueId, issue.id),
          eq(issueRelations.type, "blocks"),
          eq(issues.companyId, issue.companyId),
          notInArray(issues.status, ["done", "cancelled"]),
          isNull(issues.hiddenAt),
        ),
      )
      .limit(1)
      .then((rows) => Boolean(rows[0]));
  }

  async function nativeBlockedUnblockAction(
    issue: typeof issues.$inferSelect,
    latestRun: LatestIssueRun,
    database: Db = db,
  ) {
    if (issue.status !== "in_progress" || latestRun?.status !== "succeeded")
      return null;
    // Consult the accepted, finalized result bound to this exact native run
    // and contract, not model-looking fields in a legacy adapter summary.
    const row = await database
      .select({
        resultJson: nativeRunResults.resultJson,
        resultId: nativeRunResults.id,
        resultSha256: nativeRunResults.canonicalSha256,
        contractId: nativeRunResults.completionContractId,
        decisionId: nativeRunFinalizations.decisionId,
        assessmentId: nativeRunFinalizations.assessmentId,
        finalizedAt: nativeRunFinalizations.updatedAt,
      })
      .from(nativeRunFinalizations)
      .innerJoin(
        nativeRunResults,
        and(
          eq(nativeRunResults.id, nativeRunFinalizations.resultId),
          eq(nativeRunResults.companyId, nativeRunFinalizations.companyId),
          eq(nativeRunResults.issueId, nativeRunFinalizations.issueId),
          eq(nativeRunResults.runId, nativeRunFinalizations.runId),
        ),
      )
      .innerJoin(
        heartbeatRuns,
        and(
          eq(heartbeatRuns.id, nativeRunResults.runId),
          eq(heartbeatRuns.companyId, nativeRunResults.companyId),
          eq(heartbeatRuns.nativeIssueId, nativeRunResults.issueId),
          eq(
            heartbeatRuns.completionContractId,
            nativeRunResults.completionContractId,
          ),
        ),
      )
      .where(
        and(
          eq(nativeRunFinalizations.companyId, issue.companyId),
          eq(nativeRunFinalizations.issueId, issue.id),
          eq(nativeRunFinalizations.runId, latestRun.id),
          eq(nativeRunFinalizations.phase, "committed"),
          eq(nativeRunResults.schemaStatus, "accepted"),
          eq(heartbeatRuns.runtimeMode, "native"),
          eq(heartbeatRuns.status, "succeeded"),
          eq(heartbeatRuns.agentId, latestRun.agentId),
        ),
      )
      .limit(1)
      .then((rows) => rows[0] ?? null);
    const envelope = parseObject(row?.resultJson);
    const result = parseObject(envelope.result);
    const terminal = parseObject(envelope.terminal);
    const blocker = parseObject(result.blocker);
    if (
      result.schema !== "paperclip.run_result.v1" ||
      result.reportedWorkDisposition !== "blocked" ||
      terminal.runTerminalState !== "succeeded" ||
      terminal.reportedWorkDisposition !== "blocked" ||
      !["current_track", "task_wide"].includes(String(blocker.scope))
    )
      return null;
    const action = readNonEmptyString(blocker.unblockAction);
    return row && action ? { ...row, action } : null;
  }

  async function repairNativeBlockedWait(
    issue: typeof issues.$inferSelect,
    latestRun: NonNullable<LatestIssueRun>,
    candidate: NonNullable<
      Awaited<ReturnType<typeof nativeBlockedUnblockAction>>
    >,
  ) {
    const publications: ActivityPublication[] = [];
    const postCommitActions: IssuePostCommitAction[] = [];
    const repaired = await db.transaction(async (tx) => {
      // Issue -> source evidence -> domain effects, matching ordinary comment
      // admission and wake/queue editing. No provider I/O occurs under this lock.
      const current = await tx
        .select()
        .from(issues)
        .where(
          and(eq(issues.companyId, issue.companyId), eq(issues.id, issue.id)),
        )
        .for("update")
        .limit(1)
        .then((rows) => rows[0] ?? null);
      if (
        !current ||
        current.status !== "in_progress" ||
        current.statusVersion !== issue.statusVersion ||
        current.lastStatusDecisionId !== issue.lastStatusDecisionId ||
        current.assigneeAgentId !== issue.assigneeAgentId ||
        current.assigneeUserId !== issue.assigneeUserId ||
        current.executionRunId !== issue.executionRunId ||
        current.checkoutRunId !== issue.checkoutRunId ||
        current.updatedAt.getTime() !== issue.updatedAt.getTime() ||
        current.hiddenAt ||
        current.lastStatusDecisionId !== candidate.decisionId
      )
        return false;

      const source = await tx
        .select()
        .from(heartbeatRuns)
        .where(
          and(
            eq(heartbeatRuns.companyId, issue.companyId),
            // NFM-6224 D3a: column-based issue matching (see getLatestIssueRun);
            // the id-identity check below still pins this to the latest run.
            issueBoundRunSql(issue.id),
          ),
        )
        .orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id))
        .limit(1)
        .then((rows) => rows[0] ?? null);
      if (
        !source ||
        source.id !== latestRun.id ||
        source.agentId !== current.assigneeAgentId ||
        source.status !== "succeeded" ||
        JSON.stringify(source.contextSnapshot) !==
          JSON.stringify(latestRun.contextSnapshot)
      )
        return false;
      const proof = await nativeBlockedUnblockAction(
        current,
        source,
        tx as unknown as Db,
      );
      if (
        !proof ||
        proof.resultId !== candidate.resultId ||
        proof.resultSha256 !== candidate.resultSha256 ||
        proof.contractId !== candidate.contractId ||
        proof.action !== candidate.action ||
        proof.decisionId !== candidate.decisionId ||
        proof.assessmentId !== candidate.assessmentId ||
        proof.finalizedAt.getTime() !== candidate.finalizedAt.getTime()
      )
        return false;

      if (proof.assessmentId) {
        const assessment = await tx
          .select({ triggerKind: workAssessments.triggerKind })
          .from(workAssessments)
          .where(
            and(
              eq(workAssessments.id, proof.assessmentId),
              eq(workAssessments.companyId, current.companyId),
              eq(workAssessments.issueId, current.id),
              eq(workAssessments.runId, source.id),
              eq(workAssessments.resultId, proof.resultId),
              eq(workAssessments.contractId, proof.contractId),
            ),
          )
          .limit(1)
          .then((rows) => rows[0] ?? null);
        // Attention routing can supersede this coordinator while retaining its
        // blocked result. Only the original result assessment permits repair;
        // a later independently authorized route remains handled but untouched.
        if (assessment?.triggerKind !== "native_result") return false;
      }

      const context = parseObject(source.contextSnapshot);
      const commentIds = [
        ...new Set(
          [
            readNonEmptyString(context.wakeCommentId),
            ...(Array.isArray(context.wakeCommentIds)
              ? context.wakeCommentIds.map(readNonEmptyString)
              : []),
          ].filter((id): id is string => id !== null),
        ),
      ];
      const comments = await tx
        .select()
        .from(issueComments)
        .where(
          and(
            eq(issueComments.companyId, current.companyId),
            eq(issueComments.issueId, current.id),
            or(
              commentIds.length
                ? inArray(issueComments.id, commentIds)
                : sql`false`,
              and(
                or(
                  isNull(issueComments.createdByRunId),
                  not(eq(issueComments.createdByRunId, source.id)),
                ),
                or(
                  gt(issueComments.createdAt, proof.finalizedAt),
                  gt(issueComments.updatedAt, proof.finalizedAt),
                ),
              ),
            ),
          ),
        );
      if (
        comments.some(
          (comment) =>
            !commentIds.includes(comment.id) ||
            comment.deletedAt ||
            comment.updatedAt > proof.finalizedAt,
        ) ||
        commentIds.some((id) => !comments.some((comment) => comment.id === id))
      )
        return false;
      const paths = await collectDispositionRepairSourceState(
        tx as unknown as Db,
        { issue: current },
      );
      if (paths.hasActiveExecutionPath || paths.hasDurableWaitingPath)
        return false;

      const updated = await issuesSvc.update(
        current.id,
        {
          status: "blocked",
          unblockDescriptor: { owner: "board", action: proof.action },
        },
        tx,
        publications,
        postCommitActions,
      );
      if (!updated) return false;
      await issuesSvc.addComment(
        current.id,
        `The native run reported a blocker. The original request and assignee are preserved; no automatic continuation was started.\n\nUnblock request: ${proof.action}`,
        {},
        {
          authorType: "system",
          presentation: compactRecoveryPresentation(
            "Waiting for the current request to be unblocked",
          ),
        },
        tx,
      );
      await logActivity(
        tx as unknown as Db,
        {
          companyId: current.companyId,
          actorType: "system",
          actorId: "recovery",
          action: "issue.updated",
          entityType: "issue",
          entityId: current.id,
          details: {
            source: "recovery.native_blocked_wait",
            status: "blocked",
            previousStatus: "in_progress",
            latestRunId: source.id,
            nativeResultId: proof.resultId,
            completionContractId: proof.contractId,
          },
        },
        publications,
      );
      return true;
    });
    if (repaired) {
      for (const publication of publications) publishActivity(publication);
      await executeIssuePostCommitActions(db, postCommitActions);
    }
    return repaired;
  }

  async function wasTodoHandedBackDuringOrAfterLatestRun(
    issue: typeof issues.$inferSelect,
    latestRun: LatestIssueRun,
  ) {
    if (issue.status !== "todo" || latestRun?.status !== "succeeded")
      return false;
    const runBeganAt = latestRun.startedAt ?? latestRun.createdAt;

    return db
      .select({ id: issueRecoveryActions.id })
      .from(issueRecoveryActions)
      .where(
        and(
          eq(issueRecoveryActions.companyId, issue.companyId),
          eq(issueRecoveryActions.sourceIssueId, issue.id),
          eq(issueRecoveryActions.status, "resolved"),
          eq(issueRecoveryActions.outcome, "handed_back"),
          gte(issueRecoveryActions.resolvedAt, runBeganAt),
        ),
      )
      .limit(1)
      .then((rows) => Boolean(rows[0]));
  }

  async function hasQueuedIssueWake(
    companyId: string,
    issueId: string,
    agentId?: string | null,
  ) {
    return db
      .select({ id: agentWakeupRequests.id })
      .from(agentWakeupRequests)
      .where(
        and(
          eq(agentWakeupRequests.companyId, companyId),
          eq(agentWakeupRequests.status, "queued"),
          sql`${agentWakeupRequests.payload} ->> 'issueId' = ${issueId}`,
          agentId ? eq(agentWakeupRequests.agentId, agentId) : sql`true`,
        ),
      )
      .limit(1)
      .then((rows) => Boolean(rows[0]));
  }

  async function getLatestAcceptedContinuationInteraction(
    companyId: string,
    issueId: string,
  ) {
    return db
      .select({
        id: issueThreadInteractions.id,
        kind: issueThreadInteractions.kind,
        status: issueThreadInteractions.status,
        continuationPolicy: issueThreadInteractions.continuationPolicy,
        sourceRunId: issueThreadInteractions.sourceRunId,
        resolvedAt: issueThreadInteractions.resolvedAt,
        updatedAt: issueThreadInteractions.updatedAt,
      })
      .from(issueThreadInteractions)
      .where(
        and(
          eq(issueThreadInteractions.companyId, companyId),
          eq(issueThreadInteractions.issueId, issueId),
          inArray(issueThreadInteractions.status, ["accepted", "answered"]),
          inArray(issueThreadInteractions.continuationPolicy, [
            "wake_assignee",
            "wake_assignee_on_accept",
          ]),
        ),
      )
      .orderBy(
        desc(
          sql`coalesce(${issueThreadInteractions.resolvedAt}, ${issueThreadInteractions.updatedAt})`,
        ),
        desc(issueThreadInteractions.id),
      )
      .limit(1)
      .then((rows) => rows[0] ?? null);
  }

  async function hasSuccessfulIssueRunSince(
    companyId: string,
    issueId: string,
    agentId: string,
    since: Date,
    interactionId?: string | null,
  ) {
    return db
      .select({ id: heartbeatRuns.id })
      .from(heartbeatRuns)
      .where(
        and(
          eq(heartbeatRuns.companyId, companyId),
          eq(heartbeatRuns.agentId, agentId),
          eq(heartbeatRuns.status, "succeeded"),
          // NFM-6224 D3a: column-based issue matching (see getLatestIssueRun);
          // the interactionId key is not denormalized, so it stays on the snapshot.
          issueBoundRunSql(issueId),
          interactionId
            ? sql`${heartbeatRuns.contextSnapshot} ->> 'interactionId' = ${interactionId}`
            : sql`true`,
          or(
            gte(heartbeatRuns.createdAt, since),
            gte(heartbeatRuns.finishedAt, since),
          ),
        ),
      )
      .limit(1)
      .then((rows) => Boolean(rows[0]));
  }

  async function getLatestIssueRunSince(
    companyId: string,
    issueId: string,
    agentId: string,
    since: Date,
  ): Promise<LatestIssueRun> {
    return db
      .select({
        id: heartbeatRuns.id,
        agentId: heartbeatRuns.agentId,
        status: heartbeatRuns.status,
        error: heartbeatRuns.error,
        errorCode: heartbeatRuns.errorCode,
        contextSnapshot: heartbeatRuns.contextSnapshot,
        livenessState: heartbeatRuns.livenessState,
        resultJson: heartbeatRuns.resultJson,
        startedAt: heartbeatRuns.startedAt,
        createdAt: heartbeatRuns.createdAt,
      })
      .from(heartbeatRuns)
      .where(
        and(
          eq(heartbeatRuns.companyId, companyId),
          eq(heartbeatRuns.agentId, agentId),
          // NFM-6224 D3a: column-based issue matching (see getLatestIssueRun).
          issueBoundRunSql(issueId),
          or(
            gte(heartbeatRuns.createdAt, since),
            gte(heartbeatRuns.finishedAt, since),
          ),
        ),
      )
      .orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id))
      .limit(1)
      .then((rows) => rows[0] ?? null);
  }

  // NFM-6224 D3b: has the one bounded re-check-driven continuation for this
  // terminal run already been enqueued? The recheck dispatch carries
  // `workspaceRecheckOfRunId` in its recovery context naming the terminal run
  // it was granted against; any issue-bound run carrying that marker (live or
  // terminal) means the second chance is spent.
  async function hasWorkspaceRecheckAttempt(
    companyId: string,
    issueId: string,
    terminalRunId: string,
  ) {
    const rows = await db
      .select({ id: heartbeatRuns.id })
      .from(heartbeatRuns)
      .where(
        and(
          eq(heartbeatRuns.companyId, companyId),
          issueBoundRunSql(issueId),
          sql`${heartbeatRuns.contextSnapshot} ->> 'workspaceRecheckOfRunId' = ${terminalRunId}`,
        ),
      )
      .limit(1);
    return rows.length > 0;
  }

  // NFM-6224 D3b: read-only availability probe for the issue's bound execution
  // workspace — the row must exist and not be archived. Mirrors the
  // `existingExecutionWorkspaceAvailable` semantics the dispatch path itself
  // uses (resolveExecutionWorkspaceReuseRequestForIssue); the heavy
  // restore/provision stays in the normal dispatch path
  // (ensurePersistedExecutionWorkspaceAvailable), which the recheck-driven
  // continuation run goes through like any fresh dispatch.
  async function isExecutionWorkspaceBindingAvailable(
    companyId: string,
    workspaceId: string | null | undefined,
  ) {
    const id = readNonEmptyString(workspaceId);
    if (!id) return false;
    const [row] = await db
      .select({ status: executionWorkspaces.status })
      .from(executionWorkspaces)
      .where(
        and(
          eq(executionWorkspaces.companyId, companyId),
          eq(executionWorkspaces.id, id),
        ),
      )
      .limit(1);
    return Boolean(row) && row!.status !== "archived";
  }

  // GGU-809: visible-progress signal for stranded-recovery escalation guard.
  // Returns true if the assignee posted a comment, OR any attachment was added
  // to the issue, within `windowMs`. Used to suppress false-positive recovery
  // issues for batch workflows that genuinely advance every heartbeat.
  async function hasRecentVisibleProgress(
    companyId: string,
    issueId: string,
    assigneeAgentId: string,
    windowMs: number,
  ) {
    const since = new Date(Date.now() - windowMs);
    const [comment, attachment] = await Promise.all([
      db
        .select({ id: issueComments.id })
        .from(issueComments)
        .where(
          and(
            eq(issueComments.companyId, companyId),
            eq(issueComments.issueId, issueId),
            eq(issueComments.authorAgentId, assigneeAgentId),
            gt(issueComments.createdAt, since),
          ),
        )
        .limit(1)
        .then((rows) => rows[0] ?? null),
      db
        .select({ id: issueAttachments.id })
        .from(issueAttachments)
        .where(
          and(
            eq(issueAttachments.companyId, companyId),
            eq(issueAttachments.issueId, issueId),
            gt(issueAttachments.createdAt, since),
          ),
        )
        .limit(1)
        .then((rows) => rows[0] ?? null),
    ]);
    return Boolean(comment || attachment);
  }

  async function enqueueStrandedIssueRecovery(input: {
    issueId: string;
    agentId: string;
    reason:
      | "issue_assignment_recovery"
      | "issue_continuation_needed"
      | typeof EXECUTION_REVIEW_PARTICIPANT_RECOVERY_REASON;
    retryReason:
      | "assignment_recovery"
      | "issue_continuation_needed"
      | typeof EXECUTION_REVIEW_PARTICIPANT_RECOVERY_REASON;
    source: string;
    retryOfRunId?: string | null;
    extraContext?: Record<string, unknown>;
    /**
     * Out-parameter: set `retryExhausted` when no successor was queued
     * because the failed predecessor has spent its bounded transient retry
     * budget. A null return without it means another authority owns the
     * run (native runtime, reconciliation) and the caller must leave it.
     */
    outcome?: { retryExhausted?: boolean };
  }) {
    if (input.retryOfRunId) {
      const [predecessor] = await db
        .select()
        .from(heartbeatRuns)
        .where(
          and(
            eq(heartbeatRuns.id, input.retryOfRunId),
            eq(heartbeatRuns.agentId, input.agentId),
          ),
        );
      if (
        predecessor &&
        ["failed", "timed_out", "interrupted", "cancelled"].includes(
          predecessor.status,
        )
      ) {
        // Failure recovery shares the durable incident budget and delay. It
        // cannot fall through into the productive-work continuation queue.
        if (predecessor.runtimeMode === "native") return null;
        if (await legacyExecutionNeedsReconciliationWithEvidence(db, predecessor)) {
          await terminalizeLegacyExecution({
            db,
            run: predecessor,
            status: predecessor.status,
          });
          return null;
        }
        if (deps.scheduleRecoveryRetry) {
          const retry = await deps.scheduleRecoveryRetry(predecessor.id);
          if (retry) return retry;
          // A spent budget is the one "no retry" the sweeper must not wait
          // out: nothing else will ever queue a successor for this run, so
          // it reports the exhaustion instead of leaving the issue with no
          // live path (2026-09-25: three deploy restarts in a row spent the
          // budget and the issue sat in_progress with no run, unescalated).
          if (input.outcome && deps.transientRetryBudgetSpent?.(predecessor)) {
            input.outcome.retryExhausted = true;
          }
          return null;
        }
        return null;
      }
    }
    if (
      input.retryOfRunId &&
      input.source === "issue.productive_terminal_continuation_recovery"
    ) {
      const [source] = await db
        .select({
          companyId: heartbeatRuns.companyId,
          agentId: heartbeatRuns.agentId,
        })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, input.retryOfRunId))
        .limit(1);
      if (
        !source ||
        (source.agentId === input.agentId &&
          (
            await readChatControlRecoveryStop(db, {
              ...source,
              issueId: input.issueId,
              sourceRunId: input.retryOfRunId,
            })
          ).kind !== "clear")
      )
        return null;
    }
    const queued = await deps.enqueueWakeup(input.agentId, {
      source: "automation",
      triggerDetail: "system",
      reason: input.reason,
      // The sweep can combine an old in-progress issue snapshot with a newer
      // successful run. Validate eligibility under the enqueue issue lock so
      // completion or reassignment cannot create a redundant continuation.
      ...(input.source === "issue.productive_terminal_continuation_recovery"
        ? {
            issueStateGuard: {
              statuses: ["in_progress"],
              assigneeAgentId: input.agentId,
            },
          }
        : {}),
      payload: withRecoveryContext(
        {
          issueId: input.issueId,
          ...(input.retryOfRunId ? { retryOfRunId: input.retryOfRunId } : {}),
          ...(input.extraContext ?? {}),
        },
        "normal_model",
      ),
      requestedByActorType: "system",
      requestedByActorId: null,
      contextSnapshot: withRecoveryContext(
        {
          issueId: input.issueId,
          taskId: input.issueId,
          wakeReason: input.reason,
          retryReason: input.retryReason,
          source: input.source,
          ...(input.retryOfRunId ? { retryOfRunId: input.retryOfRunId } : {}),
          ...(input.extraContext ?? {}),
        },
        "normal_model",
      ),
    });

    if (queued && input.retryOfRunId) {
      return db
        .update(heartbeatRuns)
        .set({
          retryOfRunId: input.retryOfRunId,
          updatedAt: new Date(),
        })
        .where(eq(heartbeatRuns.id, queued.id))
        .returning()
        .then((rows) => rows[0] ?? queued);
    }

    return queued;
  }

  async function enqueueInitialAssignedTodoDispatch(
    issue: typeof issues.$inferSelect,
    agentId: string,
  ) {
    return deps.enqueueWakeup(agentId, {
      source: "assignment",
      triggerDetail: "system",
      reason: "issue_assigned",
      payload: withRecoveryContext(
        {
          issueId: issue.id,
          mutation: "assigned_todo_liveness_dispatch",
        },
        "normal_model",
      ),
      requestedByActorType: "system",
      requestedByActorId: null,
      contextSnapshot: withRecoveryContext(
        {
          issueId: issue.id,
          taskId: issue.id,
          wakeReason: "issue_assigned",
          source: "issue.assigned_todo_liveness_dispatch",
        },
        "normal_model",
      ),
    });
  }

  // The onboarding first task (origin `onboarding_first_task`) is created with
  // its greeting pre-seeded and *no* assignment wake on purpose: the product
  // contract is that nothing runs until the user types. Until a user-authored
  // comment exists on it, the issue is intentionally idle rather than stranded.
  async function isOnboardingFirstTaskAwaitingUser(
    issue: typeof issues.$inferSelect,
  ) {
    if (issue.originKind !== ONBOARDING_FIRST_TASK_ORIGIN_KIND) return false;
    const userComment = await db
      .select({ id: issueComments.id })
      .from(issueComments)
      .where(
        and(
          eq(issueComments.companyId, issue.companyId),
          eq(issueComments.issueId, issue.id),
          or(
            eq(issueComments.authorType, "user"),
            and(
              isNull(issueComments.authorType),
              sql`${issueComments.authorUserId} is not null`,
            ),
          ),
        ),
      )
      .limit(1)
      .then((rows) => rows[0] ?? null);
    if (userComment !== null) return false;
    // Answering the seeded opening card ("interview me" / "I have a task in
    // mind") is the user's first input too, even though it is not a comment.
    const userResolvedInteraction = await db
      .select({ id: issueThreadInteractions.id })
      .from(issueThreadInteractions)
      .where(
        and(
          eq(issueThreadInteractions.companyId, issue.companyId),
          eq(issueThreadInteractions.issueId, issue.id),
          sql`${issueThreadInteractions.resolvedByUserId} is not null`,
        ),
      )
      .limit(1)
      .then((rows) => rows[0] ?? null);
    return userResolvedInteraction === null;
  }

  async function isInvocationBudgetBlocked(
    issue: typeof issues.$inferSelect,
    agentId: string,
  ) {
    const budgetBlock = await budgets.getInvocationBlock(
      issue.companyId,
      agentId,
      {
        issueId: issue.id,
        projectId: issue.projectId,
      },
    );
    return Boolean(budgetBlock);
  }

  async function reconcileUnassignedBlockingIssues() {
    const candidates = await db
      .select({
        id: issues.id,
        companyId: issues.companyId,
        identifier: issues.identifier,
        status: issues.status,
        createdByAgentId: issues.createdByAgentId,
      })
      .from(issueRelations)
      .innerJoin(issues, eq(issueRelations.issueId, issues.id))
      .where(
        and(
          eq(issueRelations.type, "blocks"),
          inArray(issues.status, ["todo", "blocked"]),
          isNull(issues.assigneeAgentId),
          isNull(issues.assigneeUserId),
          sql`${issues.createdByAgentId} is not null`,
          sql`exists (
            select 1
            from issues blocked_issue
            where blocked_issue.id = ${issueRelations.relatedIssueId}
              and blocked_issue.company_id = ${issues.companyId}
              and blocked_issue.status not in ('done', 'cancelled')
          )`,
        ),
      );

    let assigned = 0;
    let skipped = 0;
    const issueIds: string[] = [];
    const seen = new Set<string>();

    for (const candidate of candidates) {
      if (seen.has(candidate.id)) continue;
      seen.add(candidate.id);

      const creatorAgentId = candidate.createdByAgentId;
      if (!creatorAgentId) {
        skipped += 1;
        continue;
      }
      const creatorAgent = await getAgent(creatorAgentId);
      if (
        !creatorAgent ||
        creatorAgent.companyId !== candidate.companyId ||
        !(await isAgentInvokable(creatorAgent))
      ) {
        skipped += 1;
        continue;
      }

      const relations = await issuesSvc.getRelationSummaries(candidate.id);
      const blockingLinks = formatIssueLinksForComment(relations.blocks);
      const updated = await issuesSvc.update(candidate.id, {
        assigneeAgentId: creatorAgent.id,
        assigneeUserId: null,
      });
      if (!updated) {
        skipped += 1;
        continue;
      }

      await issuesSvc.addComment(
        candidate.id,
        [
          "## Assigned Orphan Blocker",
          "",
          `Paperclip found this issue is blocking ${blockingLinks} but had no assignee, so no heartbeat could pick it up.`,
          "",
          "- Assigned it back to the agent that created the blocker.",
          "- Next action: resolve this blocker or reassign it to the right owner.",
        ].join("\n"),
        {},
      );

      await logActivity(db, {
        companyId: candidate.companyId,
        actorType: "system",
        actorId: "system",
        agentId: null,
        runId: null,
        action: "issue.updated",
        entityType: "issue",
        entityId: candidate.id,
        details: {
          identifier: candidate.identifier,
          assigneeAgentId: creatorAgent.id,
          source: "recovery.reconcile_unassigned_blocking_issue",
        },
      });

      const queued = await deps.enqueueWakeup(creatorAgent.id, {
        source: "automation",
        triggerDetail: "system",
        reason: "issue_assigned",
        payload: withRecoveryContext(
          {
            issueId: candidate.id,
            mutation: "unassigned_blocker_recovery",
          },
          "normal_model",
        ),
        requestedByActorType: "system",
        requestedByActorId: null,
        contextSnapshot: withRecoveryContext(
          {
            issueId: candidate.id,
            taskId: candidate.id,
            wakeReason: "issue_assigned",
            source: "issue.unassigned_blocker_recovery",
          },
          "normal_model",
        ),
      });

      if (queued) {
        assigned += 1;
        issueIds.push(candidate.id);
      } else {
        skipped += 1;
      }
    }

    return { assigned, skipped, issueIds };
  }

  async function getCompanyIssuePrefix(companyId: string) {
    return db
      .select({ issuePrefix: companies.issuePrefix })
      .from(companies)
      .where(eq(companies.id, companyId))
      .then((rows) => rows[0]?.issuePrefix ?? "PAP");
  }

  function staleActiveRunOriginFingerprint(companyId: string, runId: string) {
    return `stale_active_run:${companyId}:${runId}`;
  }

  function isTerminalIssueStatus(status: string | null | undefined) {
    return status === "done" || status === "cancelled";
  }

  function isRecoveryOriginIssue(issue: typeof issues.$inferSelect) {
    return Object.values(RECOVERY_ORIGIN_KINDS).includes(
      issue.originKind as typeof RECOVERY_ORIGIN_KINDS[keyof typeof RECOVERY_ORIGIN_KINDS],
    );
  }

  function silenceStartedAtForRun(run: Pick<typeof heartbeatRuns.$inferSelect, "lastOutputAt" | "processStartedAt" | "startedAt" | "createdAt">) {
    return run.lastOutputAt ?? run.processStartedAt ?? run.startedAt ?? run.createdAt ?? null;
  }

  function silenceAgeMsForRun(run: Pick<typeof heartbeatRuns.$inferSelect, "lastOutputAt" | "processStartedAt" | "startedAt" | "createdAt">, now = new Date()) {
    const startedAt = silenceStartedAtForRun(run);
    return startedAt ? Math.max(0, now.getTime() - startedAt.getTime()) : null;
  }

  async function latestActiveOutputQuietUntilDecision(companyId: string, runId: string, now = new Date()) {
    const [row] = await db
      .select()
      .from(heartbeatRunWatchdogDecisions)
      .where(
        and(
          eq(heartbeatRunWatchdogDecisions.companyId, companyId),
          eq(heartbeatRunWatchdogDecisions.runId, runId),
          inArray(heartbeatRunWatchdogDecisions.decision, ["snooze", "continue"]),
          gt(heartbeatRunWatchdogDecisions.snoozedUntil, now),
        ),
      )
      .orderBy(desc(heartbeatRunWatchdogDecisions.createdAt))
      .limit(1);
    return row ?? null;
  }

  async function findOpenStaleRunEvaluation(companyId: string, runId: string) {
    const [row] = await db
      .select({
        id: issues.id,
        identifier: issues.identifier,
        status: issues.status,
        priority: issues.priority,
        assigneeAgentId: issues.assigneeAgentId,
        updatedAt: issues.updatedAt,
      })
      .from(issues)
      .where(
        and(
          eq(issues.companyId, companyId),
          eq(issues.originKind, STALE_ACTIVE_RUN_EVALUATION_ORIGIN_KIND),
          eq(issues.originId, runId),
          isNull(issues.hiddenAt),
          notInArray(issues.status, ["done", "cancelled"]),
        ),
      )
      .limit(1);
    return row ?? null;
  }

  // Returns a `done` stale-run evaluation issue for this run if one exists.
  // Used to detect when a reviewer closed an alert directly on the board without going through
  // the watchdog decision API — which would not leave a dismissed_false_positive decision record.
  //
  // Scoped to `done` only (not `cancelled`): cancellation is used by other system code paths
  // and does not imply a reviewer's "false positive" verdict. `done` is the explicit
  // board-close path used by reviewers acknowledging the alert. A cancelled evaluation is
  // allowed to re-fire on the next scan; if a reviewer wants permanent suppression they
  // should mark the alert done or record a watchdog decision.
  async function findClosedStaleRunEvaluation(companyId: string, runId: string) {
    const [row] = await db
      .select({ id: issues.id, identifier: issues.identifier, status: issues.status })
      .from(issues)
      .where(
        and(
          eq(issues.companyId, companyId),
          eq(issues.originKind, STALE_ACTIVE_RUN_EVALUATION_ORIGIN_KIND),
          eq(issues.originId, runId),
          isNull(issues.hiddenAt),
          eq(issues.status, "done"),
        ),
      )
      .orderBy(desc(issues.updatedAt))
      .limit(1);
    return row ?? null;
  }

  // Returns true when a reviewer has already dismissed this run's silence as a false positive.
  // Used to prevent re-filing after a deliberate close — while still allowing legitimate
  // re-arm after a "continue" decision's snooze window expires.
  async function hasDismissedFalsePositiveDecision(companyId: string, runId: string) {
    const [row] = await db
      .select({ id: heartbeatRunWatchdogDecisions.id })
      .from(heartbeatRunWatchdogDecisions)
      .where(
        and(
          eq(heartbeatRunWatchdogDecisions.companyId, companyId),
          eq(heartbeatRunWatchdogDecisions.runId, runId),
          eq(heartbeatRunWatchdogDecisions.decision, "dismissed_false_positive"),
        ),
      )
      .limit(1);
    return row != null;
  }

  const watchdog = createActiveRunWatchdog(db, {
    suspicionThresholdMs: ACTIVE_RUN_OUTPUT_SUSPICION_THRESHOLD_MS,
    criticalThresholdMs: ACTIVE_RUN_OUTPUT_CRITICAL_THRESHOLD_MS,
    continueRearmMs: ACTIVE_RUN_OUTPUT_CONTINUE_REARM_MS,
  });

  async function buildRunOutputSilence(
    run: Pick<
      typeof heartbeatRuns.$inferSelect,
      "id" | "companyId" | "status" | "lastOutputAt" | "lastOutputSeq" | "lastOutputStream" | "processStartedAt" | "startedAt" | "createdAt" | "outputChannelState"
    >,
    now = new Date(),
  ): Promise<RunOutputSilenceSummary> {
    const [quietUntilDecision, evaluation] = await Promise.all([
      latestActiveOutputQuietUntilDecision(run.companyId, run.id, now),
      findOpenStaleRunEvaluation(run.companyId, run.id),
    ]);
    const silenceStartedAt = silenceStartedAtForRun(run);
    const silenceAgeMs = run.status === "running" ? silenceAgeMsForRun(run, now) : null;
    const level = run.status !== "running"
      ? "not_applicable"
      : quietUntilDecision
        ? "snoozed"
        : // NFM-4784 remedy (b): a severed channel is not silence evidence —
          // classify observability_lost ahead of the silence thresholds.
          run.outputChannelState === "severed"
          ? "observability_lost"
          : (silenceAgeMs ?? 0) >= ACTIVE_RUN_OUTPUT_CRITICAL_THRESHOLD_MS
            ? "critical"
            : (silenceAgeMs ?? 0) >= ACTIVE_RUN_OUTPUT_SUSPICION_THRESHOLD_MS
              ? "suspicious"
              : "ok";
    return {
      lastOutputAt: run.lastOutputAt ?? null,
      lastOutputSeq: run.lastOutputSeq ?? 0,
      lastOutputStream: (run.lastOutputStream === "stdout" || run.lastOutputStream === "stderr")
        ? run.lastOutputStream
        : null,
      silenceStartedAt,
      silenceAgeMs,
      level,
      suspicionThresholdMs: ACTIVE_RUN_OUTPUT_SUSPICION_THRESHOLD_MS,
      criticalThresholdMs: ACTIVE_RUN_OUTPUT_CRITICAL_THRESHOLD_MS,
      snoozedUntil: quietUntilDecision?.snoozedUntil ?? null,
      evaluationIssueId: evaluation?.id ?? null,
      evaluationIssueIdentifier: evaluation?.identifier ?? null,
      evaluationIssueAssigneeAgentId: evaluation?.assigneeAgentId ?? null,
    };
  }

  function redactWatchdogEvidenceText(value: string, currentUserRedactionOptions: Awaited<ReturnType<typeof getCurrentUserRedactionOptions>>) {
    return redactSensitiveText(redactCurrentUserText(value, currentUserRedactionOptions));
  }

  function truncateEvidenceText(value: string, maxChars = 4000) {
    if (value.length <= maxChars) return value;
    return `${value.slice(value.length - maxChars)}\n[truncated earlier evidence]`;
  }

  async function readRunLogTailForEvidence(run: typeof heartbeatRuns.$inferSelect) {
    if (!run.logStore || !run.logRef || !run.logBytes) return "";
    try {
      const offset = Math.max(0, run.logBytes - ACTIVE_RUN_OUTPUT_EVIDENCE_TAIL_BYTES);
      const result = await runLogStore.read(
        { store: run.logStore as "local_file", logRef: run.logRef },
        { offset, limitBytes: ACTIVE_RUN_OUTPUT_EVIDENCE_TAIL_BYTES },
      );
      return result.content;
    } catch (err) {
      logger.warn({ err, runId: run.id }, "failed to read stale-run watchdog evidence tail");
      return "";
    }
  }

  async function resolveStaleRunSourceIssue(run: typeof heartbeatRuns.$inferSelect) {
    const issueId = issueIdFromRunContext(run.contextSnapshot);
    if (!issueId) return null;
    const [issue] = await db
      .select()
      .from(issues)
      .where(and(eq(issues.companyId, run.companyId), eq(issues.id, issueId), isNull(issues.hiddenAt)))
      .limit(1);
    return issue ?? null;
  }

  async function latestSameRunSourceTerminalEvidence(input: {
    run: typeof heartbeatRuns.$inferSelect;
    sourceIssue: typeof issues.$inferSelect;
    evidenceAfter: Date | null;
  }) {
    if (!isTerminalIssueStatus(input.sourceIssue.status)) return null;
    const after = input.evidenceAfter ?? input.run.startedAt ?? input.run.createdAt ?? null;
    const activityPredicates = [
      eq(activityLog.companyId, input.run.companyId),
      eq(activityLog.runId, input.run.id),
      eq(activityLog.action, "issue.updated"),
      eq(activityLog.entityType, "issue"),
      eq(activityLog.entityId, input.sourceIssue.id),
      sql`${activityLog.details} ->> 'status' = ${input.sourceIssue.status}`,
    ];
    if (after) {
      activityPredicates.push(gte(activityLog.createdAt, after));
    }

    const activity = await db
      .select({
        id: activityLog.id,
        createdAt: activityLog.createdAt,
        action: activityLog.action,
      })
      .from(activityLog)
      .where(and(...activityPredicates))
      .orderBy(desc(activityLog.createdAt))
      .limit(1)
      .then((rows) => rows[0] ?? null);

    if (activity) {
      return {
        kind: "activity" as const,
        id: activity.id,
        createdAt: activity.createdAt,
        action: activity.action,
      };
    }
    return null;
  }

  async function nextRunEventSeq(runId: string) {
    const [row] = await db
      .select({ maxSeq: sql<number | null>`max(${heartbeatRunEvents.seq})` })
      .from(heartbeatRunEvents)
      .where(eq(heartbeatRunEvents.runId, runId));
    return Number(row?.maxSeq ?? 0) + 1;
  }

  async function appendRecoveryRunEvent(
    run: typeof heartbeatRuns.$inferSelect,
    event: {
      level: "info" | "warn" | "error";
      message: string;
      payload?: Record<string, unknown>;
    },
  ) {
    await appendHeartbeatRunEvent(db, {
      companyId: run.companyId,
      runId: run.id,
      agentId: run.agentId,
      eventType: "lifecycle",
      stream: "system",
      level: event.level,
      message: event.message,
      payload: event.payload ?? null,
    });
  }

  async function finalizeAgentAfterSourceResolvedRun(
    run: typeof heartbeatRuns.$inferSelect,
    status: "succeeded" | "cancelled" | "observability_lost",
  ) {
    const [runningCountRow] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.agentId, run.agentId), eq(heartbeatRuns.status, "running")));
    const runningCount = Number(runningCountRow?.count ?? 0);
    const nextStatus = runningCount > 0 ? "running" : status === "succeeded" || status === "cancelled" ? "idle" : "error";
    // NFM-4784: observability_lost leaves the agent in error — operators must
    // verify the outcome via the session transcript before resuming work.
    const errorReason = status === "observability_lost" ? "observability_lost: run outcome unknown; verify via session transcript" : null;
    await db
      .update(agents)
      .set({
        status: nextStatus,
        errorReason,
        // NFM-6118: same error-entry stamp contract as heartbeat
        // finalizeAgentStatus — stamp on entering error, keep the original
        // stamp when already in error (CASE reads the pre-update row), clear
        // on leaving error, so the carrier watchdog's adapter-error surface
        // ages on a churn-immune clock.
        errorEnteredAt:
          nextStatus === "error"
            ? sql`case when ${agents.status} = 'error' then ${agents.errorEnteredAt} else ${new Date().toISOString()}::timestamptz end`
            : null,
        lastHeartbeatAt: new Date(),
        updatedAt: new Date(),
      })
      .where(and(eq(agents.id, run.agentId), notInArray(agents.status, ["paused", "terminated"])));
  }

  async function foldSourceResolvedStaleRun(input: {
    run: typeof heartbeatRuns.$inferSelect;
    runningAgent: typeof agents.$inferSelect;
    sourceIssue: typeof issues.$inferSelect;
    evidence: Awaited<ReturnType<typeof latestSameRunSourceTerminalEvidence>>;
    existingEvaluation: Awaited<ReturnType<typeof findOpenStaleRunEvaluation>>;
    silenceStartedAt: Date | null;
    silenceAgeMs: number | null;
    now: Date;
  }) {
    if (!input.evidence) return { kind: "skipped" as const };
    // NFM-4784 contract #5 (terminal honesty): a severed run never ends in a
    // synthetic success/failure — even when the source issue resolved. And the
    // safety invariant still holds: no destructive kill while the recorded
    // transcript shows the work may still be advancing.
    const channelSevered = input.run.outputChannelState === "severed";
    const transcript = await probeRunTranscriptLiveness({
      transcriptPath: input.run.transcriptPath ?? null,
      silenceStartedAt: input.silenceStartedAt,
      now: input.now,
    });
    const cleanup = channelSevered && transcript.status === "growing"
      ? {
        attempted: false,
        outcome: "skipped_transcript_growing",
        adapterType: input.runningAgent.adapterType,
      }
      : await cleanupSourceResolvedRunProcess({ run: input.run, runningAgent: input.runningAgent });
    const finalRunStatus = channelSevered
      ? "observability_lost" as const
      : input.sourceIssue.status === "cancelled"
        ? "cancelled" as const
        : "succeeded" as const;
    const resultJson = {
      ...parseObject(input.run.resultJson),
      sourceResolvedWatchdogFold: {
        sourceIssueId: input.sourceIssue.id,
        sourceIssueIdentifier: input.sourceIssue.identifier,
        sourceIssueStatus: input.sourceIssue.status,
        sameRunEvidenceKind: input.evidence.kind,
        sameRunEvidenceId: input.evidence.id,
        sameRunEvidenceAt: input.evidence.createdAt.toISOString(),
        silenceStartedAt: input.silenceStartedAt?.toISOString() ?? null,
        silenceAgeMs: input.silenceAgeMs,
        evaluationIssueId: input.existingEvaluation?.id ?? null,
        evaluationIssueIdentifier: input.existingEvaluation?.identifier ?? null,
        cleanup,
      },
    };
    const finalizedRun = await db.transaction(async (tx) => {
      const [updatedRun] = await tx
        .update(heartbeatRuns)
        .set({
          status: finalRunStatus,
          finishedAt: input.now,
          error: channelSevered
            ? "observability_lost: output channel severed before completion; source issue resolved — outcome unknown, verify via session transcript"
            : null,
          errorCode: channelSevered ? "observability_lost" : null,
          resultJson,
          updatedAt: input.now,
        })
        .where(and(eq(heartbeatRuns.id, input.run.id), eq(heartbeatRuns.companyId, input.run.companyId), eq(heartbeatRuns.status, "running")))
        .returning();
      if (!updatedRun) return null;

      if (input.run.wakeupRequestId) {
        await tx
          .update(agentWakeupRequests)
          .set({
            status: finalRunStatus === "succeeded" ? "completed" : finalRunStatus === "cancelled" ? "cancelled" : "failed",
            finishedAt: input.now,
            error: channelSevered
              ? "observability_lost: outcome unknown; output channel severed before completion"
              : null,
            updatedAt: input.now,
          })
          .where(and(eq(agentWakeupRequests.id, input.run.wakeupRequestId), eq(agentWakeupRequests.companyId, input.run.companyId)));
      }

      await tx
        .update(issues)
        .set({
          executionRunId: null,
          executionAgentNameKey: null,
          executionLockedAt: null,
          updatedAt: input.now,
        })
        .where(
          and(
            eq(issues.id, input.sourceIssue.id),
            eq(issues.companyId, input.run.companyId),
            eq(issues.executionRunId, input.run.id),
          ),
        );
      noteIssueListMutation(input.run.companyId); // NFM-5850 list-gating patch

      return updatedRun;
    });
    if (!finalizedRun) return { kind: "skipped" as const };

    if (input.existingEvaluation && !isTerminalIssueStatus(input.existingEvaluation.status)) {
      await issuesSvc.update(input.existingEvaluation.id, { status: "done" });
      await issuesSvc.addComment(input.existingEvaluation.id, [
        "Source-resolved watchdog fold.",
        "",
        `- Source issue: ${input.sourceIssue.identifier ?? input.sourceIssue.id}`,
        `- Run: \`${input.run.id}\``,
        `- Same-run evidence: \`${input.evidence.kind}:${input.evidence.id}\` at ${input.evidence.createdAt.toISOString()}`,
        "- Outcome: false positive; the source issue already reached a terminal disposition from this run.",
      ].join("\n"), { runId: input.run.id });
    }

    const activeRecoveryAction = await recoveryActionsSvc.getActiveForIssue(input.run.companyId, input.sourceIssue.id);
    if (activeRecoveryAction?.kind === "active_run_watchdog") {
      await recoveryActionsSvc.resolveActiveForIssue({
        companyId: input.run.companyId,
        sourceIssueId: input.sourceIssue.id,
        actionId: activeRecoveryAction.id,
        status: "resolved",
        outcome: "false_positive",
        resolutionNote: "Source issue reached a terminal disposition through durable same-run activity; watchdog folded as source-resolved.",
      });
    }

    const [decision] = await db
      .insert(heartbeatRunWatchdogDecisions)
      .values({
        companyId: input.run.companyId,
        runId: input.run.id,
        evaluationIssueId: input.existingEvaluation?.id ?? null,
        decision: "dismissed_false_positive",
        reason: "Source issue already reached a terminal disposition through durable same-run activity.",
        createdByRunId: input.run.id,
      })
      .returning();

    await appendRecoveryRunEvent(finalizedRun, {
      level: cleanup.outcome === "failed" ? "warn" : "info",
      message: "Source-resolved watchdog fold finalized stale active run",
      payload: resultJson.sourceResolvedWatchdogFold,
    });
    await logActivity(db, {
      companyId: input.run.companyId,
      actorType: "system",
      actorId: "system",
      agentId: input.run.agentId,
      runId: input.run.id,
      action: "heartbeat.output_stale_source_resolved",
      entityType: "heartbeat_run",
      entityId: input.run.id,
      details: {
        source: "recovery.scan_silent_active_runs",
        sourceIssueId: input.sourceIssue.id,
        sourceIssueIdentifier: input.sourceIssue.identifier,
        sourceIssueStatus: input.sourceIssue.status,
        evaluationIssueId: input.existingEvaluation?.id ?? null,
        watchdogDecisionId: decision.id,
        sameRunEvidenceKind: input.evidence.kind,
        sameRunEvidenceId: input.evidence.id,
        sameRunEvidenceAt: input.evidence.createdAt.toISOString(),
        cleanup,
      },
    });
    await finalizeAgentAfterSourceResolvedRun(finalizedRun, finalRunStatus);
    return { kind: "folded" as const, evaluationIssueId: input.existingEvaluation?.id ?? null };
  }

  async function resolveStaleRunOwnerAgentId(input: {
    run: typeof heartbeatRuns.$inferSelect;
    runningAgent: typeof agents.$inferSelect;
    sourceIssue: typeof issues.$inferSelect | null;
  }) {
    const candidateIds: string[] = [];
    if (input.sourceIssue?.assigneeAgentId) {
      const sourceAssignee = await getAgent(input.sourceIssue.assigneeAgentId);
      if (sourceAssignee?.reportsTo) candidateIds.push(sourceAssignee.reportsTo);
    }
    if (input.runningAgent.reportsTo) candidateIds.push(input.runningAgent.reportsTo);
    const roleCandidates = await db
      .select()
      .from(agents)
      .where(and(eq(agents.companyId, input.run.companyId), inArray(agents.role, ["cto", "ceo"])))
      .orderBy(sql`case when ${agents.role} = 'cto' then 0 else 1 end`, asc(agents.createdAt));
    candidateIds.push(...roleCandidates.map((agent) => agent.id));

    const seen = new Set<string>();
    for (const agentId of candidateIds) {
      if (seen.has(agentId)) continue;
      seen.add(agentId);
      const candidate = await getAgent(agentId);
      if (!candidate || candidate.companyId !== input.run.companyId) continue;
      const budgetBlock = await budgets.getInvocationBlock(input.run.companyId, candidate.id, {
        issueId: input.sourceIssue?.id ?? null,
        projectId: input.sourceIssue?.projectId ?? null,
      });
      if ((await isAgentInvokable(candidate)) && !budgetBlock) return candidate.id;
    }

    return null;
  }

  async function collectStaleRunEvidence(input: {
    run: typeof heartbeatRuns.$inferSelect;
    runningAgent: typeof agents.$inferSelect;
    sourceIssue: typeof issues.$inferSelect | null;
    prefix: string;
    now: Date;
  }) {
    const [tail, recentEvents, childIssues, blockers] = await Promise.all([
      readRunLogTailForEvidence(input.run),
      db
        .select({
          eventType: heartbeatRunEvents.eventType,
          level: heartbeatRunEvents.level,
          message: heartbeatRunEvents.message,
          createdAt: heartbeatRunEvents.createdAt,
        })
        .from(heartbeatRunEvents)
        .where(and(eq(heartbeatRunEvents.companyId, input.run.companyId), eq(heartbeatRunEvents.runId, input.run.id)))
        .orderBy(desc(heartbeatRunEvents.id))
        .limit(8),
      input.sourceIssue
        ? db
          .select({ id: issues.id, identifier: issues.identifier, title: issues.title, status: issues.status })
          .from(issues)
          .where(and(eq(issues.companyId, input.run.companyId), eq(issues.parentId, input.sourceIssue.id), isNull(issues.hiddenAt)))
          .orderBy(desc(issues.updatedAt))
          .limit(8)
        : Promise.resolve([]),
      input.sourceIssue
        ? db
          .select({ id: issues.id, identifier: issues.identifier, title: issues.title, status: issues.status })
          .from(issueRelations)
          .innerJoin(issues, eq(issueRelations.issueId, issues.id))
          .where(
            and(
              eq(issueRelations.companyId, input.run.companyId),
              eq(issueRelations.relatedIssueId, input.sourceIssue.id),
              eq(issueRelations.type, "blocks"),
            ),
          )
          .limit(8)
        : Promise.resolve([]),
    ]);
    const currentUserRedactionOptions = await getCurrentUserRedactionOptions();
    const safeTail = truncateEvidenceText(redactWatchdogEvidenceText(tail, currentUserRedactionOptions));
    const silenceAgeMs = silenceAgeMsForRun(input.run, input.now);
    return {
      safeTail,
      silenceAgeMs,
      recentEvents: recentEvents.reverse().map((event) => ({
        eventType: event.eventType,
        level: event.level,
        createdAt: event.createdAt.toISOString(),
        message: event.message ? truncateEvidenceText(redactWatchdogEvidenceText(event.message, currentUserRedactionOptions), 300) : null,
      })),
      childIssues,
      blockers,
    };
  }

  function buildStaleRunEvaluationDescription(input: {
    run: typeof heartbeatRuns.$inferSelect;
    runningAgent: typeof agents.$inferSelect;
    sourceIssue: typeof issues.$inferSelect | null;
    prefix: string;
    evidence: Awaited<ReturnType<typeof collectStaleRunEvidence>>;
    level: "suspicious" | "critical";
    now: Date;
  }) {
    const sourceIssue = input.sourceIssue
      ? issueUiLink({ identifier: input.sourceIssue.identifier, id: input.sourceIssue.id }, input.prefix)
      : "none";
    const recentEvents = input.evidence.recentEvents.length > 0
      ? input.evidence.recentEvents.map((event) =>
        `- ${event.createdAt} \`${event.eventType}\`${event.level ? ` ${event.level}` : ""}: ${event.message ?? "(no message)"}`,
      ).join("\n")
      : "- none";
    const childIssues = input.evidence.childIssues.length > 0
      ? input.evidence.childIssues.map((issue) =>
        `- ${issueUiLink({ identifier: issue.identifier, id: issue.id }, input.prefix)} \`${issue.status}\`: ${issue.title}`,
      ).join("\n")
      : "- none detected";
    const blockers = input.evidence.blockers.length > 0
      ? input.evidence.blockers.map((issue) =>
        `- ${issueUiLink({ identifier: issue.identifier, id: issue.id }, input.prefix)} \`${issue.status}\`: ${issue.title}`,
      ).join("\n")
      : "- none detected";
    return [
      `Paperclip detected ${input.level} output silence on an active heartbeat run.`,
      "",
      "## Run",
      "",
      `- Run: ${runUiLink(input.run, input.prefix)}`,
      `- Agent: ${input.runningAgent.name} (${input.runningAgent.adapterType})`,
      `- Invocation: ${input.run.invocationSource}${input.run.triggerDetail ? ` / ${input.run.triggerDetail}` : ""}`,
      `- Source issue: ${sourceIssue}`,
      `- Started at: ${input.run.startedAt?.toISOString() ?? "unknown"}`,
      `- Process started at: ${input.run.processStartedAt?.toISOString() ?? "unknown"}`,
      `- Last output at: ${input.run.lastOutputAt?.toISOString() ?? "none recorded"}`,
      `- Last output sequence: ${input.run.lastOutputSeq ?? 0}`,
      `- Silent for: ${formatDuration(input.evidence.silenceAgeMs)}`,
      `- Thresholds: suspicious after ${formatDuration(ACTIVE_RUN_OUTPUT_SUSPICION_THRESHOLD_MS)}, critical after ${formatDuration(ACTIVE_RUN_OUTPUT_CRITICAL_THRESHOLD_MS)}`,
      `- Process metadata: pid \`${input.run.processPid ?? "unknown"}\`, process group \`${input.run.processGroupId ?? "unknown"}\`, in-memory handle \`${runningProcesses.has(input.run.id) ? "yes" : "no"}\``,
      "",
      "## Last Output Excerpt",
      "",
      input.evidence.safeTail ? `\`\`\`text\n${input.evidence.safeTail}\n\`\`\`` : "_No run-log tail was available._",
      "",
      "## Recent Run Events",
      "",
      recentEvents,
      "",
      "## Related Work",
      "",
      "Active child issues:",
      childIssues,
      "",
      "Current source blockers:",
      blockers,
      "",
      "## Decision Checklist",
      "",
      "- Continue or snooze if the run is intentionally quiet.",
      "- Ask the run owner for context if work may be delegated outside the transcript.",
      "- Preserve artifacts, branch state, and useful output before cancellation.",
      "- Cancel or recover through the explicit run recovery controls when authorized.",
      "- Close this issue as a false positive only after recording the reason.",
    ].join("\n");
  }

  function isUniqueStaleRunEvaluationConflict(error: unknown) {
    const maybe = unwrapDatabaseConflictError(error);
    if (!maybe) return false;
    return maybe.code === "23505" &&
      (
        maybe.constraint === "issues_active_stale_run_evaluation_uq" ||
        maybe.constraint_name === "issues_active_stale_run_evaluation_uq" ||
        typeof maybe.message === "string" && maybe.message.includes("issues_active_stale_run_evaluation_uq")
      );
  }

  function isUniqueStrandedIssueRecoveryConflict(error: unknown) {
    const maybe = unwrapDatabaseConflictError(error);
    if (!maybe) return false;
    return maybe.code === "23505" &&
      (
        maybe.constraint === "issues_active_stranded_issue_recovery_uq" ||
        maybe.constraint_name === "issues_active_stranded_issue_recovery_uq" ||
        typeof maybe.message === "string" && maybe.message.includes("issues_active_stranded_issue_recovery_uq")
      );
  }

  async function ensureSourceIssueCommentedForStaleEvaluation(input: {
    sourceIssue: typeof issues.$inferSelect | null;
    evaluationIssue: { id: string; identifier: string | null };
    run: typeof heartbeatRuns.$inferSelect;
  }) {
    if (!input.sourceIssue || ["done", "cancelled"].includes(input.sourceIssue.status)) return false;
    // Idempotency guard: if we've already emitted the escalation comment for this
    // (sourceIssue, evaluationIssue) pair, skip. Without this, every subsequent scan
    // cycle while the evaluation issue is still open re-fires the comment and spams
    // the source-issue thread. The activity log row written below is the persistence
    // record we check against — a single row per pair is enough to suppress repeats
    // even after process restarts.
    const [priorEscalation] = await db
      .select({ id: activityLog.id })
      .from(activityLog)
      .where(
        and(
          eq(activityLog.companyId, input.sourceIssue.companyId),
          eq(activityLog.action, "heartbeat.output_stale_escalated"),
          eq(activityLog.entityType, "issue"),
          eq(activityLog.entityId, input.sourceIssue.id),
          sql`${activityLog.details} ->> 'evaluationIssueId' = ${input.evaluationIssue.id}`,
        ),
      )
      .limit(1);
    if (priorEscalation) return false;
    // Evaluation issues are observability-only — do NOT add them to blockedByIssueIds.
    // They are already parented under the source issue. Adding them as hard blockers
    // creates a self-amplifying loop: block → silence → new alert → block again.
    await issuesSvc.addComment(input.sourceIssue.id, [
      "Paperclip detected critical output silence on this issue's active run.",
      "",
      `- Evaluation issue: ${input.evaluationIssue.identifier ?? input.evaluationIssue.id}`,
      `- Run: \`${input.run.id}\``,
      "",
      "Review the evaluation issue above. The active run has not been cancelled.",
    ].join("\n"), { runId: input.run.id });
    await logActivity(db, {
      companyId: input.sourceIssue.companyId,
      actorType: "system",
      actorId: "system",
      agentId: null,
      runId: input.run.id,
      action: "heartbeat.output_stale_escalated",
      entityType: "issue",
      entityId: input.sourceIssue.id,
      details: {
        source: "recovery.scan_silent_active_runs",
        evaluationIssueId: input.evaluationIssue.id,
      },
    });
    return true;
  }

  async function createOrUpdateStaleRunEvaluation(input: {
    run: typeof heartbeatRuns.$inferSelect;
    now: Date;
  }) {
    const runningAgent = await getAgent(input.run.agentId);
    if (!runningAgent || runningAgent.companyId !== input.run.companyId) return { kind: "skipped" as const };
    const sourceIssue = await resolveStaleRunSourceIssue(input.run);
    const existing = await findOpenStaleRunEvaluation(input.run.companyId, input.run.id);
    if (sourceIssue && isRecoveryOriginIssue(sourceIssue)) {
      await logActivity(db, {
        companyId: input.run.companyId,
        actorType: "system",
        actorId: "system",
        agentId: input.run.agentId,
        runId: input.run.id,
        action: "heartbeat.output_stale_recovery_recursion_refused",
        entityType: "heartbeat_run",
        entityId: input.run.id,
        details: {
          source: "recovery.scan_silent_active_runs",
          sourceIssueId: sourceIssue.id,
          sourceIssueIdentifier: sourceIssue.identifier,
          sourceIssueOriginKind: sourceIssue.originKind,
          existingEvaluationIssueId: existing?.id ?? null,
        },
      });
      return { kind: "skipped" as const };
    }
    const silenceStartedAt = silenceStartedAtForRun(input.run);
    if (sourceIssue && isTerminalIssueStatus(sourceIssue.status)) {
      const terminalEvidence = await latestSameRunSourceTerminalEvidence({
        run: input.run,
        sourceIssue,
        evidenceAfter: silenceStartedAt,
      });
      if (terminalEvidence) {
        return foldSourceResolvedStaleRun({
          run: input.run,
          runningAgent,
          sourceIssue,
          evidence: terminalEvidence,
          existingEvaluation: existing,
          silenceStartedAt,
          silenceAgeMs: silenceAgeMsForRun(input.run, input.now),
          now: input.now,
        });
      }
    }

    // Idle output is expected when the source issue is blocked — skip ticket creation entirely.
    if (sourceIssue?.status === "blocked") return { kind: "skipped" as const };

    // Dedup: if a reviewer has dismissed this run's silence as a false positive, don't re-file.
    // A "continue" decision with a snooze window is allowed to re-arm normally — only an
    // explicit dismissed_false_positive blocks all further alerts for this run.
    if (await hasDismissedFalsePositiveDecision(input.run.companyId, input.run.id)) {
      return { kind: "skipped" as const };
    }

    // Dedup: if a prior evaluation issue for this run was closed `done` on the board
    // without going through the watchdog decision API, no dismissed_false_positive record exists
    // and the watchdog would re-fire every cycle. Auto-record the suppression now so future
    // cycles skip immediately via hasDismissedFalsePositiveDecision.
    //
    // Exception: if any watchdog decision exists (snooze/continue), a human explicitly opted
    // in to the watchdog lifecycle — honour that and allow re-arm as designed.
    //
    // Concurrency: the check-then-insert runs inside a transaction with a per-(company,run)
    // advisory lock so two overlapping scans cannot both observe `hasAnyDecision = false`
    // and both insert a dismissed_false_positive row. The table has no unique constraint
    // on (companyId, runId, decision), so the advisory lock is the serialization point.
    const closedEvaluation = await findClosedStaleRunEvaluation(input.run.companyId, input.run.id);
    if (closedEvaluation) {
      const autoDismissed = await db.transaction(async (tx) => {
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(hashtextextended(${`watchdog_dismiss:${input.run.companyId}:${input.run.id}`}, 0))`,
        );
        const hasAnyDecision = await tx
          .select({ id: heartbeatRunWatchdogDecisions.id })
          .from(heartbeatRunWatchdogDecisions)
          .where(
            and(
              eq(heartbeatRunWatchdogDecisions.companyId, input.run.companyId),
              eq(heartbeatRunWatchdogDecisions.runId, input.run.id),
            ),
          )
          .limit(1)
          .then((rows) => rows.length > 0);
        if (hasAnyDecision) return false;
        await tx.insert(heartbeatRunWatchdogDecisions).values({
          companyId: input.run.companyId,
          runId: input.run.id,
          evaluationIssueId: closedEvaluation.id,
          decision: "dismissed_false_positive",
          snoozedUntil: null,
          reason: `Auto-recorded: evaluation issue ${closedEvaluation.identifier} was closed as ${closedEvaluation.status} on the board without a watchdog decision.`,
          createdByAgentId: null,
          createdByUserId: null,
          createdByRunId: null,
        });
        return true;
      });
      if (autoDismissed) {
        return { kind: "skipped" as const };
      }
    }

    // NFM-4784 remedy (b): a severed output channel is not silence evidence.
    // Classify observability_lost — operator alert YES, destructive auto-action
    // NO — instead of the suspicious-silence path. The transcript probe is
    // mandatory here: it feeds the alert's verify-via-transcript instructions
    // (growing => alive-unobservable; static => stalled or finished).
    if (input.run.outputChannelState === "severed") {
      return createOrUpdateObservabilityLostEvaluation({
        run: input.run,
        runningAgent,
        sourceIssue,
        existing,
        silenceStartedAt,
        now: input.now,
      });
    }

    const prefix = await getCompanyIssuePrefix(input.run.companyId);
    const evidence = await collectStaleRunEvidence({
      run: input.run,
      runningAgent,
      sourceIssue,
      prefix,
      now: input.now,
    });
    const level = (evidence.silenceAgeMs ?? 0) >= ACTIVE_RUN_OUTPUT_CRITICAL_THRESHOLD_MS ? "critical" : "suspicious";
    if (existing) {
      if (level === "critical" && existing.priority !== "high") {
        await issuesSvc.update(existing.id, {
          priority: "high",
        });
        await issuesSvc.addComment(existing.id, [
          "Critical output silence threshold crossed.",
          "",
          `- Run: \`${input.run.id}\``,
          `- Silent for: ${formatDuration(evidence.silenceAgeMs)}`,
          `- Last output at: ${input.run.lastOutputAt?.toISOString() ?? "none recorded"}`,
        ].join("\n"), { runId: input.run.id });
        await ensureSourceIssueCommentedForStaleEvaluation({
          sourceIssue,
          evaluationIssue: existing,
          run: input.run,
        });
        return { kind: "escalated" as const, evaluationIssueId: existing.id };
      }
      if (level === "critical") {
        await ensureSourceIssueCommentedForStaleEvaluation({
          sourceIssue,
          evaluationIssue: existing,
          run: input.run,
        });
      }
      return { kind: "existing" as const, evaluationIssueId: existing.id };
    }

    const ownerAgentId = await resolveStaleRunOwnerAgentId({ run: input.run, runningAgent, sourceIssue });
    const description = buildStaleRunEvaluationDescription({
      run: input.run,
      runningAgent,
      sourceIssue,
      prefix,
      evidence,
      level,
      now: input.now,
    });
    let evaluation: Awaited<ReturnType<typeof issuesSvc.create>>;
    try {
      evaluation = await issuesSvc.create(input.run.companyId, {
        title: `Review silent active run for ${runningAgent.name}`,
        description,
        status: "todo",
        priority: level === "critical" ? "high" : "medium",
        parentId: sourceIssue && !["done", "cancelled"].includes(sourceIssue.status) ? sourceIssue.id : null,
        projectId: sourceIssue?.projectId ?? null,
        goalId: sourceIssue?.goalId ?? null,
        billingCode: sourceIssue?.billingCode ?? null,
        assigneeAgentId: ownerAgentId,
        assigneeAdapterOverrides: recoveryAssigneeAdapterOverrides("status_only"),
        originKind: STALE_ACTIVE_RUN_EVALUATION_ORIGIN_KIND,
        originId: input.run.id,
        originRunId: input.run.id,
        originFingerprint: staleActiveRunOriginFingerprint(input.run.companyId, input.run.id),
      });
    } catch (error) {
      if (!isUniqueStaleRunEvaluationConflict(error)) throw error;
      const raced = await findOpenStaleRunEvaluation(input.run.companyId, input.run.id);
      if (!raced) throw error;
      return { kind: "existing" as const, evaluationIssueId: raced.id };
    }

    await logActivity(db, {
      companyId: input.run.companyId,
      actorType: "system",
      actorId: "system",
      agentId: ownerAgentId,
      runId: input.run.id,
      action: "heartbeat.output_stale_detected",
      entityType: "issue",
      entityId: evaluation.id,
      details: {
        source: "recovery.scan_silent_active_runs",
        level,
        sourceIssueId: sourceIssue?.id ?? null,
        silenceAgeMs: evidence.silenceAgeMs,
        lastOutputAt: input.run.lastOutputAt?.toISOString() ?? null,
      },
    });
    if (level === "critical") {
      await ensureSourceIssueCommentedForStaleEvaluation({
        sourceIssue,
        evaluationIssue: evaluation,
        run: input.run,
      });
    }
    if (ownerAgentId) {
      await deps.enqueueWakeup(ownerAgentId, {
        source: "assignment",
        triggerDetail: "system",
        reason: "issue_assigned",
        payload: withRecoveryModelProfileHint({
          issueId: evaluation.id,
          staleRunId: input.run.id,
          sourceIssueId: sourceIssue?.id ?? null,
        }, "status_only"),
        requestedByActorType: "system",
        requestedByActorId: null,
        contextSnapshot: withRecoveryModelProfileHint({
          issueId: evaluation.id,
          taskId: evaluation.id,
          wakeReason: "issue_assigned",
          source: STALE_ACTIVE_RUN_EVALUATION_ORIGIN_KIND,
          staleRunId: input.run.id,
          sourceIssueId: sourceIssue?.id ?? null,
        }, "status_only"),
      });
    }
    return { kind: "created" as const, evaluationIssueId: evaluation.id };
  }

  // NFM-4784: idempotent activity record for transcript-growth withholds.
  // Logged once per distinct transcript observation (size/mtime pair) so a
  // long-lived growing run does not spam the activity log every scan cycle.
  // The observation is persisted WITHOUT bumping updatedAt — the run is still
  // a silent-active-run candidate and must keep scanning.
  async function maybeLogTranscriptGrowingWithheld(
    run: Pick<typeof heartbeatRuns.$inferSelect, "id" | "companyId" | "agentId" | "transcriptPath" | "transcriptStatJson">,
    transcript: RunTranscriptLiveness,
    now: Date,
  ) {
    const prev = parseObject(run.transcriptStatJson);
    const unchanged =
      prev.sizeBytes === transcript.sizeBytes && prev.mtimeMs === transcript.mtimeMs;
    await db
      .update(heartbeatRuns)
      .set({
        transcriptStatJson: {
          sizeBytes: transcript.sizeBytes,
          mtimeMs: transcript.mtimeMs,
          observedAt: now.toISOString(),
          status: "growing",
        },
      })
      .where(eq(heartbeatRuns.id, run.id));
    if (unchanged) return;
    await logActivity(db, {
      companyId: run.companyId,
      actorType: "system",
      actorId: "system",
      agentId: run.agentId,
      runId: run.id,
      action: "heartbeat.output_stale_withheld_transcript_growing",
      entityType: "heartbeat_run",
      entityId: run.id,
      details: {
        source: "recovery.scan_silent_active_runs",
        transcriptPath: transcript.path,
        transcriptSizeBytes: transcript.sizeBytes,
        transcriptMtimeMs: transcript.mtimeMs,
        silenceWithheldAt: now.toISOString(),
      },
    });
  }

  // NFM-4784 remedies (b)+(c): observability_lost evaluation for runs whose
  // output channel is severed. The operator alert still fires (someone must
  // verify the outcome via the session transcript), but it is framed as
  // outcome-unknown and explicitly forbids destructive auto-actions. Reuses the
  // same origin dedupe as the silence evaluation, so a run can never carry both
  // an observability_lost and a suspicious-silence alert simultaneously.
  async function createOrUpdateObservabilityLostEvaluation(input: {
    run: typeof heartbeatRuns.$inferSelect;
    runningAgent: typeof agents.$inferSelect;
    sourceIssue: typeof issues.$inferSelect | null;
    existing: Awaited<ReturnType<typeof findOpenStaleRunEvaluation>>;
    silenceStartedAt: Date | null;
    now: Date;
  }) {
    const transcript = await probeRunTranscriptLiveness({
      transcriptPath: input.run.transcriptPath ?? null,
      silenceStartedAt: input.silenceStartedAt,
      now: input.now,
    });
    if (input.existing) {
      return { kind: "observability_lost" as const, evaluationIssueId: input.existing.id };
    }

    const ownerAgentId = await resolveStaleRunOwnerAgentId({
      run: input.run,
      runningAgent: input.runningAgent,
      sourceIssue: input.sourceIssue,
    });
    const transcriptDetail = transcript.status === "growing"
      ? `Growing — last write at ${new Date(transcript.mtimeMs ?? 0).toISOString()} (${transcript.sizeBytes ?? 0} bytes) after the silence began. The agent is likely alive but unobservable through the output channel.`
      : transcript.status === "static"
        ? `Static — last write at ${new Date(transcript.mtimeMs ?? 0).toISOString()} (${transcript.sizeBytes ?? 0} bytes), predating the silence window. The agent may have stalled or finished unobserved.`
        : "Unavailable — no transcript was recorded on the run record, so secondary liveness could not be verified.";
    const description = [
      "Paperclip lost the output channel on an active heartbeat run (classification: `observability_lost`).",
      "",
      "The channel is severed, so output silence is NOT evidence about the work. The run outcome is unknown until verified against the agent session transcript.",
      "",
      "## Run",
      "",
      `- Run: \`${input.run.id}\``,
      `- Agent: ${input.runningAgent.name} (${input.runningAgent.adapterType})`,
      `- Source issue: ${input.sourceIssue ? `${input.sourceIssue.identifier ?? input.sourceIssue.id}` : "none"}`,
      `- Channel severed at: ${input.run.severedAt?.toISOString() ?? "unknown"}`,
      `- Severed reason: ${input.run.severedReason ?? "unknown"}`,
      `- Last output at: ${input.run.lastOutputAt?.toISOString() ?? "none recorded"} (sequence ${input.run.lastOutputSeq ?? 0})`,
      `- Transcript: ${transcript.path || "none recorded"}`,
      `- Transcript liveness: ${transcriptDetail}`,
      "",
      "## Required Operator Steps (non-destructive)",
      "",
      "1. Read the session transcript at the recorded path to establish what the run actually did.",
      "2. If the transcript shows completed work, reconcile the source issue by hand from that evidence.",
      "3. If the transcript shows in-progress work, decide whether to let it finish or stop it through the explicit run recovery controls.",
      "",
      "## Constraints",
      "",
      "- Do NOT cancel, kill, force-fail, or reassign the run from this alert alone.",
      "- Absence of telemetry is never sufficient evidence for a destructive action; destructive paths require positive death evidence (process gone AND transcript static).",
      "- This evaluation exists so a human verifies the outcome; closing it does not imply the run succeeded or failed.",
    ].join("\n");
    let evaluation: Awaited<ReturnType<typeof issuesSvc.create>>;
    try {
      evaluation = await issuesSvc.create(input.run.companyId, {
        title: `Observability lost on active run for ${input.runningAgent.name}`,
        description,
        status: "todo",
        priority: "high",
        parentId: input.sourceIssue && !["done", "cancelled"].includes(input.sourceIssue.status) ? input.sourceIssue.id : null,
        projectId: input.sourceIssue?.projectId ?? null,
        goalId: input.sourceIssue?.goalId ?? null,
        billingCode: input.sourceIssue?.billingCode ?? null,
        assigneeAgentId: ownerAgentId,
        assigneeAdapterOverrides: recoveryAssigneeAdapterOverrides("status_only"),
        originKind: STALE_ACTIVE_RUN_EVALUATION_ORIGIN_KIND,
        originId: input.run.id,
        originRunId: input.run.id,
        originFingerprint: staleActiveRunOriginFingerprint(input.run.companyId, input.run.id),
      });
    } catch (error) {
      if (!isUniqueStaleRunEvaluationConflict(error)) throw error;
      const raced = await findOpenStaleRunEvaluation(input.run.companyId, input.run.id);
      if (!raced) throw error;
      return { kind: "observability_lost" as const, evaluationIssueId: raced.id };
    }

    await logActivity(db, {
      companyId: input.run.companyId,
      actorType: "system",
      actorId: "system",
      agentId: ownerAgentId,
      runId: input.run.id,
      action: "heartbeat.run_observability_lost",
      entityType: "issue",
      entityId: evaluation.id,
      details: {
        source: "recovery.scan_silent_active_runs",
        classification: "observability_lost",
        sourceIssueId: input.sourceIssue?.id ?? null,
        severedAt: input.run.severedAt?.toISOString() ?? null,
        severedReason: input.run.severedReason ?? null,
        transcriptStatus: transcript.status,
        transcriptPath: transcript.path || null,
        lastOutputAt: input.run.lastOutputAt?.toISOString() ?? null,
      },
    });
    if (ownerAgentId) {
      await deps.enqueueWakeup(ownerAgentId, {
        source: "assignment",
        triggerDetail: "system",
        reason: "issue_assigned",
        payload: withRecoveryModelProfileHint({
          issueId: evaluation.id,
          staleRunId: input.run.id,
          sourceIssueId: input.sourceIssue?.id ?? null,
        }, "status_only"),
        requestedByActorType: "system",
        requestedByActorId: null,
        contextSnapshot: withRecoveryModelProfileHint({
          issueId: evaluation.id,
          taskId: evaluation.id,
          wakeReason: "issue_assigned",
          source: STALE_ACTIVE_RUN_EVALUATION_ORIGIN_KIND,
          staleRunId: input.run.id,
          sourceIssueId: input.sourceIssue?.id ?? null,
        }, "status_only"),
      });
    }
    return { kind: "observability_lost" as const, evaluationIssueId: evaluation.id };
  }

  async function hasOpenExecutingChildIssues(companyId: string, issueId: string) {
    const openChildren = await listOpenChildIssues(companyId, issueId);
    return hasExecutingChildIssue(openChildren, {
      isAgentInvokable: async (agentId) => {
        const agent = await getAgent(agentId);
        return Boolean(agent && agent.companyId === companyId && (await isAgentInvokable(agent)));
      },
      hasActiveExecutionPath: (childCompanyId, childIssueId) =>
        hasActiveExecutionPath(childCompanyId, childIssueId),
    });
  }

  async function listOpenChildIssues(companyId: string, parentId: string) {
    return db
      .select({
        id: issues.id,
        companyId: issues.companyId,
        identifier: issues.identifier,
        assigneeAgentId: issues.assigneeAgentId,
      })
      .from(issues)
      .where(buildOpenChildIssuesWhere(companyId, parentId));
  }

  async function cleanupSourceResolvedRunProcess(input: {
    run: typeof heartbeatRuns.$inferSelect;
    runningAgent: typeof agents.$inferSelect;
  }) {
    if (!SESSIONED_LOCAL_ADAPTERS.has(input.runningAgent.adapterType)) {
      return {
        attempted: false,
        outcome: "skipped_non_local_adapter",
        adapterType: input.runningAgent.adapterType,
      };
    }

    const running = runningProcesses.get(input.run.id);
    const pid = running?.child.pid ?? input.run.processPid ?? null;
    const processGroupId = running?.processGroupId ?? input.run.processGroupId ?? null;
    if (typeof pid !== "number" && typeof processGroupId !== "number") {
      return {
        attempted: false,
        outcome: "no_process_metadata",
        adapterType: input.runningAgent.adapterType,
      };
    }

    const wasAlive =
      (typeof pid === "number" && isPidAlive(pid)) ||
      (typeof processGroupId === "number" && isProcessGroupAlive(processGroupId));
    if (!wasAlive) {
      runningProcesses.delete(input.run.id);
      return {
        attempted: false,
        outcome: "not_running",
        adapterType: input.runningAgent.adapterType,
        pid,
        processGroupId,
      };
    }

    try {
      await terminateLocalService(
        {
          pid: typeof pid === "number" && Number.isInteger(pid) && pid > 0
            ? pid
            : (processGroupId ?? 0),
          processGroupId: typeof processGroupId === "number" && Number.isInteger(processGroupId) && processGroupId > 0
            ? processGroupId
            : null,
        },
        running ? { forceAfterMs: Math.max(1, running.graceSec) * 1000 } : undefined,
      );
      runningProcesses.delete(input.run.id);
      const stillAlive =
        (typeof pid === "number" && isPidAlive(pid)) ||
        (typeof processGroupId === "number" && isProcessGroupAlive(processGroupId));
      return {
        attempted: true,
        outcome: stillAlive ? "termination_sent_still_running" : "terminated",
        adapterType: input.runningAgent.adapterType,
        pid,
        processGroupId,
      };
    } catch (error) {
      return {
        attempted: true,
        outcome: "failed",
        adapterType: input.runningAgent.adapterType,
        pid,
        processGroupId,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async function scanSilentActiveRuns(opts?: {
    now?: Date;
    companyId?: string;
    issueCreatedAtGte?: Date | null;
  }) {
    const now = opts?.now ?? new Date();
    const suspicionBefore = new Date(now.getTime() - ACTIVE_RUN_OUTPUT_SUSPICION_THRESHOLD_MS);
    const candidates = await db
      .select()
      .from(heartbeatRuns)
      .where(
        and(
          opts?.companyId ? eq(heartbeatRuns.companyId, opts.companyId) : undefined,
          eq(heartbeatRuns.status, "running"),
          // Worktree run-execution activation cutoff (upstream 916): runs whose
          // issue was created before the cutoff keep legacy execution behavior.
          opts?.issueCreatedAtGte
            ? sql`coalesce(${heartbeatRuns.contextSnapshot} ->> 'issueId', ${heartbeatRuns.contextSnapshot} ->> 'taskId') is null or exists (
                select 1 from issues scan_issues
                where scan_issues.id = coalesce(${heartbeatRuns.contextSnapshot} ->> 'issueId', ${heartbeatRuns.contextSnapshot} ->> 'taskId')::uuid
                  and scan_issues.created_at >= ${opts.issueCreatedAtGte.toISOString()}::timestamptz
              )`
            : undefined,
          sql`coalesce(${heartbeatRuns.lastOutputAt}, ${heartbeatRuns.processStartedAt}, ${heartbeatRuns.startedAt}, ${heartbeatRuns.createdAt}) <= ${suspicionBefore.toISOString()}::timestamptz`,
        ),
      )
      .orderBy(asc(heartbeatRuns.createdAt))
      .limit(100);

    const result = {
      scanned: candidates.length,
      created: 0,
      existing: 0,
      escalated: 0,
      folded: 0,
      snoozed: 0,
      skipped: 0,
      // NFM-4784: severed-channel classifications and transcript-growth
      // withholds are tracked separately from suspicious-silence outcomes.
      observabilityLost: 0,
      withheldTranscriptGrowing: 0,
      evaluationIssueIds: [] as string[],
    };

    for (const run of candidates) {
      if (await latestActiveOutputQuietUntilDecision(run.companyId, run.id, now)) {
        result.snoozed += 1;
        continue;
      }
      // NFM-4784 contract #3: stat the run's session transcript before
      // alerting on any silent run. A growing transcript means the work is
      // alive but unobservable through the output channel — withhold the
      // suspicious-silence alert for this cycle. Severed runs skip the
      // withhold: their alert is observability_lost (already the downgrade)
      // and the transcript probe feeds its verify-via-transcript checklist.
      if (run.outputChannelState !== "severed") {
        const transcript = await probeRunTranscriptLiveness({
          transcriptPath: run.transcriptPath ?? null,
          silenceStartedAt: silenceStartedAtForRun(run),
          now,
        });
        if (transcript.status === "growing") {
          result.withheldTranscriptGrowing += 1;
          await maybeLogTranscriptGrowingWithheld(run, transcript, now);
          continue;
        }
      }
      const outcome = await createOrUpdateStaleRunEvaluation({ run, now });
      if (outcome.kind === "created") result.created += 1;
      else if (outcome.kind === "existing") result.existing += 1;
      else if (outcome.kind === "escalated") result.escalated += 1;
      else if (outcome.kind === "folded") result.folded += 1;
      else if (outcome.kind === "observability_lost") result.observabilityLost += 1;
      else result.skipped += 1;
      if ("evaluationIssueId" in outcome && outcome.evaluationIssueId) {
        result.evaluationIssueIds.push(outcome.evaluationIssueId);
      }
    }

    return result;
  }

  async function recordWatchdogDecision(input: {
    runId: string;
    actor: WatchdogDecisionActor;
    decision: "snooze" | "continue" | "dismissed_false_positive";
    evaluationIssueId?: string | null;
    reason?: string | null;
    snoozedUntil?: Date | null;
    createdByRunId?: string | null;
    now?: Date;
  }) {
    const [run] = await db
      .select({ companyId: heartbeatRuns.companyId })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, input.runId))
      .limit(1);
    if (!run) throw notFound("Heartbeat run not found");
    try {
      return await watchdog.recordWatchdogDecision({
        ...input,
        companyId: run.companyId,
      });
    } catch (error) {
      if (!(error instanceof WatchdogDecisionApplicationError)) throw error;
      if (
        error.code === "run_not_found" ||
        error.code === "evaluation_issue_not_found"
      ) {
        throw notFound(error.message);
      }
      throw forbidden(error.message);
    }
  }

  function isStrandedIssueRecoveryIssue(issue: typeof issues.$inferSelect) {
    return issue.originKind === STRANDED_ISSUE_RECOVERY_ORIGIN_KIND;
  }

  async function buildNestedStrandedRecoveryLine(
    issue: typeof issues.$inferSelect,
    prefix: string,
  ) {
    const sourceIssueId = readNonEmptyString(issue.originId);
    const sourceIssue = sourceIssueId
      ? await db
          .select({ id: issues.id, identifier: issues.identifier })
          .from(issues)
          .where(
            and(
              eq(issues.companyId, issue.companyId),
              eq(issues.id, sourceIssueId),
            ),
          )
          .then((rows) => rows[0] ?? null)
      : null;
    const sourceLine = sourceIssue
      ? `- Original source issue: ${issueUiLink(sourceIssue, prefix)}`
      : sourceIssueId
        ? `- Original source issue: \`${sourceIssueId}\``
        : "- Original source issue: unknown";

    return [
      "",
      "- Nested recovery: suppressed because this issue is already a `stranded_issue_recovery` issue.",
      sourceLine,
      "- Next action: the assigned recovery owner or board operator should fix the runtime/adapter problem, resolve or reassign the original source issue, then mark this recovery issue done or cancelled.",
    ].join("\n");
  }

  function resolveStrandedRecoveryRouting(input: {
    issue: typeof issues.$inferSelect;
    latestRun: LatestIssueRun;
  }) {
    const originalAgentId =
      input.issue.assigneeAgentId ?? input.latestRun?.agentId ?? null;
    return {
      returnOwnerAgentId: originalAgentId,
    };
  }

  function strandedRecoveryActionKind(cause: StrandedRecoveryCause) {
    return cause === SUCCESSFUL_RUN_MISSING_STATE_REASON
      ? ("missing_disposition" as const)
      : cause === "deliberate_wait_without_target"
        ? ("deliberate_wait_without_target" as const)
        : cause === "workspace_validation_failed"
          ? ("workspace_validation" as const)
          : cause === "configuration_incomplete"
            ? ("configuration_validation" as const)
            : ("stranded_assigned_issue" as const);
  }

  function strandedRecoveryActionFingerprint(input: {
    issue: typeof issues.$inferSelect;
    recoveryCause: StrandedRecoveryCause;
    latestRun: LatestIssueRun;
  }) {
    if (input.recoveryCause === "workspace_validation_failed") {
      const workspaceFingerprint = readWorkspaceValidationFingerprint(
        input.latestRun,
      );
      if (workspaceFingerprint) {
        return [
          "source_scoped_recovery",
          input.issue.companyId,
          input.issue.id,
          input.recoveryCause,
          workspaceFingerprint,
        ].join(":");
      }
    }
    // A configuration-incomplete failure that carries a stable identity (for
    // example an unresolved workspace base ref) dedupes per that identity, so a
    // different requested ref makes a new recovery action while the same ref
    // reuses one. Configuration gaps with no fingerprint fall back to the
    // issue-and-cause scope below.
    if (input.recoveryCause === "configuration_incomplete") {
      const configurationFingerprint = readConfigurationIncompleteFingerprint(
        input.latestRun,
      );
      if (configurationFingerprint) {
        return [
          "source_scoped_recovery",
          input.issue.companyId,
          input.issue.id,
          input.recoveryCause,
          configurationFingerprint,
        ].join(":");
      }
    }
    return [
      "source_scoped_recovery",
      input.issue.companyId,
      input.issue.id,
      input.recoveryCause,
    ].join(":");
  }

  function buildStrandedRecoveryActionEvidence(input: {
    issue: typeof issues.$inferSelect;
    latestRun: LatestIssueRun;
    previousStatus: StrandedPreviousStatus;
    recoveryCause: StrandedRecoveryCause;
    successfulRunHandoffEvidence?: SuccessfulRunHandoffRecoveryEvidence | null;
  }) {
    const context = parseObject(input.latestRun?.contextSnapshot);
    const workspaceValidation =
      input.recoveryCause === "workspace_validation_failed"
        ? readWorkspaceValidationPayload(input.latestRun)
        : null;
    return {
      sourceIssueId: input.issue.id,
      sourceIdentifier: input.issue.identifier,
      previousStatus: input.previousStatus,
      latestIssueStatus: input.issue.status,
      latestRunId: input.latestRun?.id ?? null,
      latestRunStatus: input.latestRun?.status ?? null,
      latestRunErrorCode: input.latestRun?.errorCode ?? null,
      retryReason: readNonEmptyString(context.retryReason) ?? null,
      recoveryCause: input.recoveryCause,
      sourceRunId: input.successfulRunHandoffEvidence?.sourceRunId ?? null,
      correctiveRunId:
        input.successfulRunHandoffEvidence?.correctiveRunId ?? null,
      missingDisposition:
        input.successfulRunHandoffEvidence?.missingDisposition ?? null,
      handoffAttempt:
        input.successfulRunHandoffEvidence?.handoffAttempt ?? null,
      maxHandoffAttempts:
        input.successfulRunHandoffEvidence?.maxHandoffAttempts ?? null,
      ...(workspaceValidation ? { workspaceValidation } : {}),
    };
  }

  async function ensureSourceScopedStrandedRecoveryAction(input: {
    issue: typeof issues.$inferSelect;
    latestRun: LatestIssueRun;
    previousStatus: StrandedPreviousStatus;
    recoveryCause?: StrandedRecoveryCause;
    successfulRunHandoffEvidence?: SuccessfulRunHandoffRecoveryEvidence | null;
  }) {
    const recoveryCause = resolveStrandedRecoveryCause(
      input.latestRun,
      input.recoveryCause,
    );
    const routing = resolveStrandedRecoveryRouting({
      issue: input.issue,
      latestRun: input.latestRun,
    });
    const isProviderQuotaWait = recoveryCause === "provider_quota";
    const now = new Date();
    const action = await recoveryActionsSvc.upsertSourceScoped({
      companyId: input.issue.companyId,
      sourceIssueId: input.issue.id,
      // A configuration-incomplete failure carries a per-identity fingerprint
      // (for example the unresolved workspace base ref). A different ref is a
      // distinct blocker, so it must get a new recovery action and notify the
      // operator, not overwrite the active action of the prior ref.
      supersedeOnIdentityChange: recoveryCause === "configuration_incomplete",
      preserveExistingOwner: true,
      kind: strandedRecoveryActionKind(recoveryCause),
      ownerType: isProviderQuotaWait ? "system" : "board",
      ownerAgentId: null,
      ownerUserId: null,
      previousOwnerAgentId: input.issue.assigneeAgentId,
      returnOwnerAgentId: routing.returnOwnerAgentId,
      cause: recoveryCause,
      fingerprint: strandedRecoveryActionFingerprint({
        issue: input.issue,
        recoveryCause,
        latestRun: input.latestRun,
      }),
      evidence: {
        ...buildStrandedRecoveryActionEvidence({
          issue: input.issue,
          latestRun: input.latestRun,
          previousStatus: input.previousStatus,
          recoveryCause,
          successfulRunHandoffEvidence: input.successfulRunHandoffEvidence,
        }),
        failureSummary:
          summarizeRunFailureForIssueComment(input.latestRun)?.trim() ?? null,
      },
      evidenceOnCreate: isProviderQuotaWait
        ? {}
        : { routingPolicy: STRANDED_BOARD_ESCALATION_POLICY },
      nextAction:
        recoveryCause === SUCCESSFUL_RUN_MISSING_STATE_REASON
          ? "Board operator: inspect the run evidence, then explicitly choose a valid issue disposition, retry the original owner, reassign, or intentionally resolve the task."
          : recoveryCause === "process_lost"
            ? "Board operator: inspect the retry history, then explicitly retry the original owner, reassign, or intentionally resolve the task."
            : recoveryCause === "provider_quota"
              ? "Wait for provider quota recovery, then retry the original assignee; do not wake a takeover owner."
              : recoveryCause === "codex_output_inactivity_monitor"
                ? "Board operator: inspect the inactivity evidence, then explicitly retry the original owner, reassign, or intentionally resolve the task."
                : recoveryCause === "workspace_validation_failed"
                  ? readWorkspaceValidationPayload(input.latestRun)?.reason ===
                    "git_worktree_branch_incoherence"
                    ? "Board operator: repair the source task git worktree branch incoherence or choose a new execution workspace, then explicitly retry or reassign."
                    : readWorkspaceValidationPayload(input.latestRun)
                          ?.reason ===
                        "git_worktree_base_materialization_failed"
                      ? "Board operator: repair the project workspace repository URL or clone access, or configure a local checkout cwd, then explicitly retry or reassign."
                      : "Board operator: repair the source task workspace link, project workspace cwd, or git checkout, then explicitly retry or reassign."
                  : recoveryCause === "configuration_incomplete"
                    ? readConfigurationIncompletePayload(input.latestRun)?.reason === "ai_connection_unavailable"
                      ? "Reconnect the selected AI account or choose an available connection, then continue the task."
                      : readConfigurationIncompletePayload(input.latestRun)
                        ?.reason === SANDBOX_PROVIDER_PLUGIN_NOT_READY_REASON
                      ? `Board operator: the sandbox provider plugin named in the run failure is not ready; ${sandboxProviderPluginRemedy(
                          readNonEmptyString(
                            readConfigurationIncompletePayload(input.latestRun)
                              ?.pluginStatus,
                          ) ?? "error",
                        )}, then explicitly retry the original owner or reassign.`
                      : "Board operator: bind the missing secret(s) named in the run failure, then explicitly retry the original owner or reassign."
                    : recoveryCause === "execution_review_participant_recovery"
                      ? "Board operator: repair the failed review participant path, restore a live reviewer, explicitly reassign, or record an intentional resolution."
                      : "Board operator: inspect the evidence, repair the runtime if appropriate, then explicitly retry the original owner, reassign, or intentionally resolve the task.",
      wakePolicy: isProviderQuotaWait
        ? {
            type: "monitor_only",
            reason: recoveryCause,
          }
        : {
            type: "board_escalation",
            reason: recoveryCause,
            preservesSourceAssignee: true,
          },
      monitorPolicy: isProviderQuotaWait
        ? { type: "wait_recovery", retryAgentId: routing.returnOwnerAgentId }
        : null,
      maxAttempts: null,
      lastAttemptAt: now,
    });

    return action;
  }

  function readProviderQuotaRetryAt(latestRun: LatestIssueRun, now: Date) {
    const result = parseObject(latestRun?.resultJson);
    const context = parseObject(latestRun?.contextSnapshot);
    const raw =
      result.providerQuotaRetryNotBefore ??
      result.retryNotBefore ??
      result.transientRetryNotBefore ??
      context.providerQuotaRetryNotBefore ??
      context.transientRetryNotBefore;
    if (
      typeof raw === "string" ||
      typeof raw === "number" ||
      raw instanceof Date
    ) {
      const parsed = new Date(raw);
      if (!Number.isNaN(parsed.getTime()) && parsed.getTime() > now.getTime())
        return parsed;
    }
    return new Date(now.getTime() + PROVIDER_QUOTA_RECOVERY_DEFAULT_BACKOFF_MS);
  }

  async function ensureProviderQuotaWaitRecoveryMonitor(input: {
    issue: typeof issues.$inferSelect;
    latestRun: LatestIssueRun;
    actionId: string;
    agentId: string;
  }) {
    const existing = await db
      .select()
      .from(heartbeatRuns)
      .where(
        and(
          eq(heartbeatRuns.companyId, input.issue.companyId),
          eq(heartbeatRuns.agentId, input.agentId),
          eq(heartbeatRuns.status, "scheduled_retry"),
          // NFM-6224 D3a: column-based issue matching (see getLatestIssueRun);
          // this writer sets both the snapshot key and the column, so the
          // dedup semantics are unchanged.
          issueBoundRunSql(input.issue.id),
        ),
      )
      .orderBy(desc(heartbeatRuns.scheduledRetryAt))
      .limit(1)
      .then((rows) => rows[0] ?? null);
    if (existing) return existing;

    const now = new Date();
    const retryAt = readProviderQuotaRetryAt(input.latestRun, now);
    return db.transaction(async (tx) => {
      const wakeup = await tx
        .insert(agentWakeupRequests)
        .values({
          companyId: input.issue.companyId,
          agentId: input.agentId,
          source: "automation",
          triggerDetail: "system",
          reason: "provider_quota_recovery",
          payload: withRecoveryContext(
            {
              issueId: input.issue.id,
              retryOfRunId: input.latestRun?.id ?? null,
              retryReason: "provider_quota_recovery",
              providerQuotaRetryNotBefore: retryAt.toISOString(),
            },
            "normal_model",
          ),
          status: "queued",
          requestedByActorType: "system",
          requestedByActorId: null,
          idempotencyKey: `provider_quota_recovery:${input.issue.id}:${retryAt.toISOString()}`,
          updatedAt: now,
        })
        .returning()
        .then((rows) => rows[0]!);
      const scheduledRun = await tx
        .insert(heartbeatRuns)
        .values({
          companyId: input.issue.companyId,
          agentId: input.agentId,
          invocationSource: "automation",
          triggerDetail: "system",
          status: "scheduled_retry",
          wakeupRequestId: wakeup.id,
          retryOfRunId: input.latestRun?.id ?? null,
          scheduledRetryAt: retryAt,
          scheduledRetryAttempt: 1,
          scheduledRetryReason: "provider_quota_recovery",
          contextSnapshot: withRecoveryContext(
            {
              issueId: input.issue.id,
              taskId: input.issue.id,
              wakeReason: "provider_quota_recovery",
              retryReason: "provider_quota_recovery",
              providerQuotaRetryNotBefore: retryAt.toISOString(),
            },
            "normal_model",
          ),
          // `withRecoveryContext` pins issueId/taskId to the recovered issue; mirror them
          // into the denormalized linkage columns without a second snapshot read.
          contextIssueId: input.issue.id,
          contextTaskId: input.issue.id,
          updatedAt: now,
        })
        .returning()
        .then((rows) => rows[0]!);
      await tx
        .update(agentWakeupRequests)
        .set({ runId: scheduledRun.id, updatedAt: now })
        .where(eq(agentWakeupRequests.id, wakeup.id));
      await tx
        .update(issueRecoveryActions)
        .set({
          monitorPolicy: {
            type: "wait_recovery",
            retryAgentId: input.agentId,
            scheduledRunId: scheduledRun.id,
            retryAt: retryAt.toISOString(),
          },
          timeoutAt: retryAt,
          updatedAt: now,
        })
        .where(eq(issueRecoveryActions.id, input.actionId));
      return scheduledRun;
    });
  }

  function buildRecoveryIssueInPlaceEscalationComment(input: {
    issue: typeof issues.$inferSelect;
    previousStatus: StrandedPreviousStatus;
    latestRun: LatestIssueRun;
    prefix: string;
  }) {
    const runLink = input.latestRun
      ? runUiLink(
          { id: input.latestRun.id, agentId: input.latestRun.agentId },
          input.prefix,
        )
      : "none";
    const retryReason =
      readNonEmptyString(
        parseObject(input.latestRun?.contextSnapshot)?.retryReason,
      ) ?? "none";
    const failureSummary = summarizeRunFailureForIssueComment(input.latestRun);

    return [
      "Paperclip stopped automatic stranded-work recovery for this recovery issue.",
      "",
      `- Recovery issue: ${issueUiLink({ identifier: input.issue.identifier, id: input.issue.id }, input.prefix)}`,
      `- Previous status: \`${input.previousStatus}\``,
      `- Latest run: ${runLink}`,
      `- Latest run status: \`${input.latestRun?.status ?? "unknown"}\``,
      `- Retry reason: \`${retryReason}\``,
      failureSummary
        ? `- Failure: ${failureSummary.trim()}`
        : "- Failure: none recorded",
      "- Guard: recovery issues do not create nested `stranded_issue_recovery` issues.",
      "",
      "Next action: the current recovery owner should inspect the failed run evidence, restore a live execution path or record the manual resolution, then move this recovery issue out of `blocked`.",
    ].join("\n");
  }

  async function escalateStrandedRecoveryIssueInPlace(input: {
    issue: typeof issues.$inferSelect;
    previousStatus: StrandedPreviousStatus;
    latestRun: LatestIssueRun;
  }) {
    const updated = await issuesSvc.update(input.issue.id, {
      status: "blocked",
    });
    if (!updated) return null;

    const prefix = await getCompanyIssuePrefix(input.issue.companyId);
    await issuesSvc.addComment(
      input.issue.id,
      buildRecoveryIssueInPlaceEscalationComment({
        issue: input.issue,
        previousStatus: input.previousStatus,
        latestRun: input.latestRun,
        prefix,
      }),
      {},
      {
        authorType: "system",
        presentation: compactRecoveryPresentation(
          "Recovery: recovery attempt failed — remains blocked",
        ),
        metadata: {
          version: 1,
          sourceRunId: input.latestRun?.id ?? null,
          sections: [
            {
              title: "Recovery",
              rows: [
                {
                  type: "key_value",
                  label: "Cause",
                  value: "recovery_issue_failed",
                },
                {
                  type: "key_value",
                  label: "Previous status",
                  value: input.previousStatus,
                },
                ...(input.latestRun
                  ? [
                      {
                        type: "run_link" as const,
                        label: "Latest run",
                        runId: input.latestRun.id,
                        title: input.latestRun.status,
                      },
                    ]
                  : []),
              ],
            },
          ],
        },
      },
    );

    await logActivity(db, {
      companyId: input.issue.companyId,
      actorType: "system",
      actorId: "system",
      agentId: null,
      runId: null,
      action: "issue.updated",
      entityType: "issue",
      entityId: input.issue.id,
      details: {
        identifier: input.issue.identifier,
        status: "blocked",
        previousStatus: input.previousStatus,
        source: "recovery.reconcile_stranded_recovery_issue",
        latestRunId: input.latestRun?.id ?? null,
        latestRunStatus: input.latestRun?.status ?? null,
        latestRunErrorCode: input.latestRun?.errorCode ?? null,
        originKind: input.issue.originKind,
        originId: input.issue.originId,
      },
    });

    return updated;
  }

  async function existingBlockerIssueIds(companyId: string, issueId: string) {
    return db
      .select({ blockerIssueId: issueRelations.issueId })
      .from(issueRelations)
      .where(
        and(
          eq(issueRelations.companyId, companyId),
          eq(issueRelations.relatedIssueId, issueId),
          eq(issueRelations.type, "blocks"),
        ),
      )
      .then((rows) => rows.map((row) => row.blockerIssueId));
  }

  async function existingUnresolvedBlockerIssues(
    companyId: string,
    issueId: string,
  ) {
    return db
      .select({ id: issueRelations.issueId, identifier: issues.identifier })
      .from(issueRelations)
      .innerJoin(
        issues,
        and(
          eq(issues.companyId, issueRelations.companyId),
          eq(issues.id, issueRelations.issueId),
        ),
      )
      .where(
        and(
          eq(issueRelations.companyId, companyId),
          eq(issueRelations.relatedIssueId, issueId),
          eq(issueRelations.type, "blocks"),
          notInArray(issues.status, ["done", "cancelled"]),
        ),
      );
  }

  async function existingUnresolvedBlockerIssueIds(
    companyId: string,
    issueId: string,
  ) {
    return existingUnresolvedBlockerIssues(companyId, issueId).then((rows) =>
      rows.map((row) => row.id),
    );
  }

  async function healthyOpenChildIssues(issue: typeof issues.$inferSelect, sameWorkspaceOnly = false) {
    if (sameWorkspaceOnly && !issue.projectWorkspaceId) return [];
    const childCandidates = await db
      .select()
      .from(issues)
      .where(
        and(
          eq(issues.companyId, issue.companyId),
          eq(issues.parentId, issue.id),
          ...(sameWorkspaceOnly ? [eq(issues.projectWorkspaceId, issue.projectWorkspaceId!)] : []),
          visibleIssueCondition(),
          notInArray(issues.status, ["done", "cancelled"]),
        ),
      );
    const openChildren = [] as Array<{ id: string; identifier: string | null }>;
    for (const child of childCandidates) {
      const childState = await collectDispositionRepairSourceState(db, {
        issue: child,
      });
      if (
        childState.hasActiveExecutionPath ||
        (!sameWorkspaceOnly && childState.hasDurableWaitingPath)
      ) {
        openChildren.push({ id: child.id, identifier: child.identifier });
      }
    }
    return openChildren;
  }

  async function resolveContinuationWaitingOnReview(issue: typeof issues.$inferSelect) {
    const existingBlockers = await existingUnresolvedBlockerIssues(issue.companyId, issue.id);
    const openChildren = await listOpenChildIssues(issue.companyId, issue.id);
    const blockedByIssueIds = [...new Set([...existingBlockers.map((row) => row.id), ...openChildren.map((row) => row.id)])];
    if (blockedByIssueIds.length === 0) return null;

    const updated = await issuesSvc.update(issue.id, {
      status: "blocked",
      blockedByIssueIds,
    });
    if (!updated) return null;

    const waitingOn = formatIssueLinksForComment([
      ...openChildren,
      ...existingBlockers,
    ]);
    await issuesSvc.addComment(
      issue.id,
      `This task is waiting on ${waitingOn} to finish. ` +
        "It will continue automatically when that work is done — there's nothing you need to do. " +
        "(It was paused because the latest run reported it was waiting for review/approval; " +
        "Paperclip turned that into a normal dependency wait instead of flagging it as stuck.)",
      {},
      {
        authorType: "system",
        presentation: compactRecoveryPresentation(
          "Recovery: waiting on dependencies — moved to blocked",
        ),
        metadata: {
          version: 1,
          sections: [
            {
              title: "Recovery",
              rows: [
                {
                  type: "key_value",
                  label: "Cause",
                  value: "continuation_waiting_on_review",
                },
                {
                  type: "key_value",
                  label: "Previous status",
                  value: issue.status,
                },
                {
                  type: "key_value",
                  label: "Blocking issues",
                  value: blockedByIssueIds.join(", ").slice(0, 2000),
                },
              ],
            },
          ],
        },
      },
    );
    await logActivity(db, {
      companyId: issue.companyId,
      actorType: "system",
      actorId: "system",
      agentId: null,
      runId: null,
      action: "issue.updated",
      entityType: "issue",
      entityId: issue.id,
      details: {
        identifier: issue.identifier,
        status: "blocked",
        previousStatus: issue.status,
        source: "recovery.reconcile_continuation_waiting_on_review",
        blockedByIssueIds,
      },
    });
    return updated;
  }

  function readDispositionRepairAttempt(latestRun: LatestIssueRun) {
    if (!latestRun) return null;
    const context = parseObject(latestRun.contextSnapshot);
    if (
      readNonEmptyString(context.retryReason) !==
      ISSUE_DISPOSITION_REPAIR_RETRY_REASON
    )
      return null;
    return {
      attempt: Math.max(
        1,
        Math.floor(asNumber(context.dispositionRepairAttempt, 1)),
      ),
      fingerprint: readNonEmptyString(context.dispositionRepairFingerprint),
    };
  }

  async function resolveDispositionRepairActionAsCovered(
    issue: typeof issues.$inferSelect,
    reason: string,
  ) {
    const active = await recoveryActionsSvc.getActiveForIssue(
      issue.companyId,
      issue.id,
    );
    if (!active || active.kind !== "deliberate_wait_without_target") return;
    await recoveryActionsSvc.resolveActiveForIssue({
      companyId: issue.companyId,
      sourceIssueId: issue.id,
      actionId: active.id,
      status: "resolved",
      outcome: "restored",
      resolutionNote: reason,
    });
    await logActivity(db, {
      companyId: issue.companyId,
      actorType: "system",
      actorId: "recovery",
      agentId: null,
      runId: null,
      action: "issue.disposition_repair_resolved",
      entityType: "issue_recovery_action",
      entityId: active.id,
      details: {
        sourceIssueId: issue.id,
        sourceIdentifier: issue.identifier,
        reason,
      },
    });
  }

  async function ensureDispositionRepairAction(input: {
    issue: typeof issues.$inferSelect;
    latestRun: LatestIssueRun;
    fingerprint: string;
    attemptCount: number;
    legacyEpisode?: LegacyDispositionEpisode;
  }) {
    let active = await recoveryActionsSvc.getActiveForIssue(
      input.issue.companyId,
      input.issue.id,
    );
    if (
      active &&
      (active.kind !== "deliberate_wait_without_target" ||
        active.fingerprint !== input.fingerprint)
    ) {
      await recoveryActionsSvc.resolveActiveForIssue({
        companyId: input.issue.companyId,
        sourceIssueId: input.issue.id,
        actionId: active.id,
        status: "cancelled",
        outcome: "cancelled",
        resolutionNote: "source_state_changed",
      });
      await logActivity(db, {
        companyId: input.issue.companyId,
        actorType: "system",
        actorId: "recovery",
        agentId: null,
        runId: input.latestRun?.id ?? null,
        action: "issue.disposition_repair_fingerprint_reset",
        entityType: "issue_recovery_action",
        entityId: active.id,
        details: {
          sourceIssueId: input.issue.id,
          previousFingerprint: active.fingerprint,
          nextFingerprint: input.fingerprint,
          terminalReason: "source_state_changed",
        },
      });
      active = null;
    }

    if (active && active.attemptCount >= input.attemptCount) return active;

    return recoveryActionsSvc.upsertSourceScoped({
      companyId: input.issue.companyId,
      sourceIssueId: input.issue.id,
      kind: "deliberate_wait_without_target",
      ownerType: "agent",
      ownerAgentId: input.issue.assigneeAgentId,
      previousOwnerAgentId: input.issue.assigneeAgentId,
      returnOwnerAgentId: input.issue.assigneeAgentId,
      cause: "deliberate_wait_without_target",
      fingerprint: input.fingerprint,
      evidence: {
        sourceIssueId: input.issue.id,
        sourceIdentifier: input.issue.identifier,
        latestRunId: input.latestRun?.id ?? null,
        latestRunStatus: input.latestRun?.status ?? null,
        latestRunErrorCode: input.latestRun?.errorCode ?? null,
        sourceStateFingerprint: input.fingerprint,
        terminalReason: null,
      },
      nextAction:
        "The original owner must replace the parked summary with a terminal, live, blocked, monitored, or typed waiting disposition.",
      wakePolicy: {
        type: "bounded_owner_disposition_repair",
        retryAgentId: input.issue.assigneeAgentId,
        attempt: input.attemptCount,
        maxAttempts: input.legacyEpisode?.maxAttempts ?? DISPOSITION_REPAIR_MAX_ATTEMPTS,
      },
      maxAttempts: input.legacyEpisode?.maxAttempts ?? DISPOSITION_REPAIR_MAX_ATTEMPTS,
      attemptCount: input.attemptCount,
      lastAttemptAt: new Date(),
    });
  }

  async function scheduleDispositionRepairAttempt(input: {
    issue: typeof issues.$inferSelect;
    latestRun: LatestIssueRun;
    action: Awaited<ReturnType<typeof ensureDispositionRepairAction>>;
    fingerprint: string;
    attempt: number;
    legacyEpisode?: LegacyDispositionEpisode;
  }) {
    const agentId = input.issue.assigneeAgentId;
    if (!agentId) return null;
    // Preserve the initiating identity on the durable row, including while a
    // delayed repair is waiting to dispatch. Never substitute the issue owner.
    const sourceRun = input.latestRun?.id ? await db.select()
      .from(heartbeatRuns).where(and(eq(heartbeatRuns.id, input.latestRun.id), eq(heartbeatRuns.companyId, input.issue.companyId)))
      .limit(1).then(rows => rows[0]) : null;
    const timing = dispositionRepairDelayMs(input.attempt, input.fingerprint);
    const now = new Date();
    const retryAt = new Date(now.getTime() + timing.delayMs);
    const idempotencyKey = `issue_disposition_repair:${input.issue.id}:${input.fingerprint}:${input.attempt}`;
    const context = withRecoveryContext(
      {
        issueId: input.issue.id,
        taskId: input.issue.id,
        wakeReason: ISSUE_DISPOSITION_REPAIR_RETRY_REASON,
        retryReason: ISSUE_DISPOSITION_REPAIR_RETRY_REASON,
        source: "issue.deliberate_wait_disposition_repair",
        executionRetryAccounting: executionRetryAccounting(sourceRun ?? {}),
        retryOfRunId: input.latestRun?.id ?? null,
        recoveryActionId: input.action.id,
        dispositionRepairFingerprint: input.fingerprint,
        dispositionRepairAttempt: input.attempt,
        dispositionRepairMaxAttempts: input.legacyEpisode?.maxAttempts ?? DISPOSITION_REPAIR_MAX_ATTEMPTS,
        ...(input.legacyEpisode ? {
          legacyDispositionEpisode: { ...input.legacyEpisode, attempt: input.attempt },
          dispositionRepairSourceRunId: input.latestRun?.id ?? null,
        } : {}),
        bypassContinuationSummaryPark: true,
        dispositionRepairInstruction:
          input.legacyEpisode ? LEGACY_DISPOSITION_REPAIR_INSTRUCTION : "Revalidate the issue and replace the invalid parked summary with a durable disposition. Continue productive work when appropriate.",
      },
      "normal_model",
    );

    const findScheduledRun = () =>
      db
        .select({ run: heartbeatRuns })
        .from(agentWakeupRequests)
        .innerJoin(
          heartbeatRuns,
          eq(heartbeatRuns.id, agentWakeupRequests.runId),
        )
        .where(
          and(
            eq(agentWakeupRequests.companyId, input.issue.companyId),
            eq(agentWakeupRequests.idempotencyKey, idempotencyKey),
            sql`${agentWakeupRequests.status} <> 'skipped'`,
          ),
        )
        .limit(1)
        .then((rows) => rows[0]?.run ?? null);

    let scheduledRun = await findScheduledRun();
    let created = false;
    if (!scheduledRun) {
      try {
        if (timing.delayMs === 0) {
          const enqueuedRun = await deps.enqueueWakeup(agentId, {
            source: "automation",
            triggerDetail: "system",
            reason: ISSUE_DISPOSITION_REPAIR_RETRY_REASON,
            idempotencyKey,
            payload: withRecoveryContext(
              {
                issueId: input.issue.id,
                retryOfRunId: input.latestRun?.id ?? null,
                recoveryActionId: input.action.id,
                dispositionRepairFingerprint: input.fingerprint,
                dispositionRepairAttempt: input.attempt,
                bypassContinuationSummaryPark: true,
              },
              "normal_model",
            ),
            requestedByActorType: "system",
            requestedByActorId: null,
            contextSnapshot: context,
            ...(input.legacyEpisode ? { issueStateGuard: { statuses: [input.issue.status], assigneeAgentId: agentId } } : {}),
          });
          scheduledRun = enqueuedRun ?? (await findScheduledRun());
          created = Boolean(enqueuedRun);
        } else {
          scheduledRun = await db.transaction(async (tx) => {
            const wakeup = await tx
              .insert(agentWakeupRequests)
              .values({
                companyId: input.issue.companyId,
                agentId,
                source: "automation",
                triggerDetail: "system",
                reason: ISSUE_DISPOSITION_REPAIR_RETRY_REASON,
                payload: withRecoveryContext(
                  {
                    issueId: input.issue.id,
                    retryOfRunId: input.latestRun?.id ?? null,
                    recoveryActionId: input.action.id,
                    dispositionRepairFingerprint: input.fingerprint,
                    dispositionRepairAttempt: input.attempt,
                    bypassContinuationSummaryPark: true,
                  },
                  "normal_model",
                ),
                status: "queued",
                requestedByActorType: "system",
                requestedByActorId: null,
                idempotencyKey,
                updatedAt: now,
              })
              .returning()
              .then((rows) => rows[0]!);
            const run = await tx
              .insert(heartbeatRuns)
              .values({
                companyId: input.issue.companyId,
                agentId,
                invocationSource: "automation",
                triggerDetail: "system",
                status: "scheduled_retry",
                wakeupRequestId: wakeup.id,
                retryOfRunId: input.latestRun?.id ?? null,
                scheduledRetryAt: retryAt,
                scheduledRetryAttempt: input.attempt,
                scheduledRetryReason: ISSUE_DISPOSITION_REPAIR_RETRY_REASON,
                responsibleUserId: sourceRun?.responsibleUserId ?? null,
                contextSnapshot: context,
                ...contextLinkageFromSnapshot(context),
                updatedAt: now,
              })
              .returning()
              .then((rows) => rows[0]!);
            await tx
              .update(agentWakeupRequests)
              .set({ runId: run.id, updatedAt: now })
              .where(eq(agentWakeupRequests.id, wakeup.id));
            return run;
          });
          created = true;
        }
      } catch (error) {
        if (!isUniqueViolation(error, DISPOSITION_REPAIR_IDEMPOTENCY_INDEX))
          throw error;
        const winningRun = await findScheduledRun();
        if (!winningRun) throw error;
        scheduledRun = winningRun;
      }
    }

    if (!scheduledRun) return null;

    await db
      .update(issueRecoveryActions)
      .set({
        attemptCount: input.attempt,
        wakePolicy: {
          type: "bounded_owner_disposition_repair",
          retryAgentId: agentId,
          attempt: input.attempt,
          maxAttempts: input.legacyEpisode?.maxAttempts ?? DISPOSITION_REPAIR_MAX_ATTEMPTS,
          baseBackoffMs: timing.baseDelayMs,
          jitterMs: timing.jitterMs,
          retryAt: retryAt.toISOString(),
          scheduledRunId: scheduledRun.id,
        },
        timeoutAt: retryAt,
        lastAttemptAt: now,
        updatedAt: now,
      })
      .where(
        and(
          eq(issueRecoveryActions.id, input.action.id),
          eq(issueRecoveryActions.companyId, input.issue.companyId),
          // A fast successor can reserve the next slot before enqueue returns.
          // An older scheduler must not rewind its ledger or resurrect a wait.
          eq(issueRecoveryActions.status, "active"),
          eq(issueRecoveryActions.ownerType, "agent"),
          eq(issueRecoveryActions.fingerprint, input.fingerprint),
          sql`${issueRecoveryActions.attemptCount} <= ${input.attempt}`,
        ),
      );

    if (created) {
      await logActivity(db, {
        companyId: input.issue.companyId,
        actorType: "system",
        actorId: "recovery",
        agentId: null,
        runId: input.latestRun?.id ?? null,
        action: "issue.disposition_repair_scheduled",
        entityType: "issue_recovery_action",
        entityId: input.action.id,
        details: {
          sourceIssueId: input.issue.id,
          sourceIdentifier: input.issue.identifier,
          ownerAgentId: agentId,
          sourceStateFingerprint: input.fingerprint,
          attempt: input.attempt,
          maxAttempts: input.legacyEpisode?.maxAttempts ?? DISPOSITION_REPAIR_MAX_ATTEMPTS,
          baseBackoffMs: timing.baseDelayMs,
          jitterMs: timing.jitterMs,
          retryAt: retryAt.toISOString(),
          scheduledRunId: scheduledRun.id,
        },
      });
    }

    return scheduledRun;
  }

  async function latestRecoveryActionRun(
    action: typeof issueRecoveryActions.$inferSelect,
  ) {
    return db
      .select()
      .from(heartbeatRuns)
      .where(
        and(
          eq(heartbeatRuns.companyId, action.companyId),
          sql`${heartbeatRuns.contextSnapshot} ->> 'recoveryActionId' = ${action.id}`,
        ),
      )
      .orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id))
      .limit(1)
      .then((rows) => rows[0] ?? null);
  }

  async function sourceHasNewPathOutsideRecoveryAction(
    action: typeof issueRecoveryActions.$inferSelect,
  ) {
    const [run, wake] = await Promise.all([
      db
        .select({ id: heartbeatRuns.id })
        .from(heartbeatRuns)
        .where(
          and(
            eq(heartbeatRuns.companyId, action.companyId),
            inArray(heartbeatRuns.status, [
              ...EXECUTION_PATH_HEARTBEAT_RUN_STATUSES,
            ]),
            sql`coalesce(${heartbeatRuns.contextSnapshot} ->> 'issueId', ${heartbeatRuns.contextSnapshot} ->> 'taskId') <> ''`,
            sql`coalesce(${heartbeatRuns.contextSnapshot} ->> 'recoveryActionId', '') <> ${action.id}`,
          ),
        )
        .limit(1)
        .then((rows) => rows[0] ?? null),
      db
        .select({ id: agentWakeupRequests.id })
        .from(agentWakeupRequests)
        .where(
          and(
            eq(agentWakeupRequests.companyId, action.companyId),
            inArray(agentWakeupRequests.status, [
              "queued",
              "claimed",
              "deferred_issue_execution",
            ]),
            sql`coalesce(${agentWakeupRequests.payload} ->> 'issueId', ${agentWakeupRequests.payload} ->> 'taskId') <> ''`,
            sql`coalesce(${agentWakeupRequests.payload} ->> 'recoveryActionId', '') <> ${action.id}`,
          ),
        )
        .limit(1)
        .then((rows) => rows[0] ?? null),
    ]);
    return Boolean(run || wake);
  }

  async function hasStrandedArmEvidenceSince(
    issue: Pick<typeof issues.$inferSelect, "id" | "companyId">,
    lastAttemptAt: Date | null,
  ): Promise<boolean> {
    if (!lastAttemptAt) return true;
    const [failedRun, statusTransition] = await Promise.all([
      db
        .select({ id: heartbeatRuns.id })
        .from(heartbeatRuns)
        .where(
          and(
            eq(heartbeatRuns.companyId, issue.companyId),
            or(
              ne(heartbeatRuns.status, "succeeded"),
              isNotNull(heartbeatRuns.errorCode),
            ),
            gt(heartbeatRuns.finishedAt, lastAttemptAt),
            sql`(${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${issue.id} or ${heartbeatRuns.contextSnapshot} ->> 'taskId' = ${issue.id})`,
          ),
        )
        .limit(1)
        .then((rows) => rows[0] ?? null),
      db
        .select({ id: activityLog.id })
        .from(activityLog)
        .where(
          and(
            eq(activityLog.companyId, issue.companyId),
            eq(activityLog.entityType, "issue"),
            eq(activityLog.entityId, issue.id),
            eq(activityLog.action, "issue.updated"),
            gt(activityLog.createdAt, lastAttemptAt),
            sql`${activityLog.details} -> '_previous' ->> 'status' is not null`,
          ),
        )
        .limit(1)
        .then((rows) => rows[0] ?? null),
    ]);
    return Boolean(failedRun || statusTransition);
  }

  async function reconcileActiveRecoveryActions() {
    const rows = await db
      .select({ action: issueRecoveryActions, issue: issues })
      .from(issueRecoveryActions)
      .innerJoin(
        issues,
        and(
          eq(issues.id, issueRecoveryActions.sourceIssueId),
          eq(issues.companyId, issueRecoveryActions.companyId),
        ),
      )
      .where(inArray(issueRecoveryActions.status, ["active", "escalated"]));

    const result = {
      requeued: 0,
      escalated: 0,
      resolved: 0,
      skipped: 0,
      issueIds: [] as string[],
    };
    for (const { action, issue } of rows) {
      const wakePolicy = parseObject(action.wakePolicy);
      const wakePolicyType = readNonEmptyString(wakePolicy.type);
      if (
        wakePolicyType !== "bounded_recovery_owner" &&
        wakePolicyType !== "bounded_owner_disposition_repair" &&
        action.ownerType !== "board"
      ) {
        continue;
      }

      if (issue.status === "done" || issue.status === "cancelled") {
        const resolved = await recoveryActionsSvc.resolveActiveForIssue({
          companyId: action.companyId,
          sourceIssueId: action.sourceIssueId,
          actionId: action.id,
          status: "resolved",
          outcome: "restored",
          resolutionNote: "source_terminal",
        });
        if (resolved) {
          result.resolved += 1;
          result.issueIds.push(issue.id);
        }
        continue;
      }

      // A queued comment or healthy child cannot establish what the stopped
      // provider already did. Only execution reconciliation can clear this hold.
      if (requiresExecutionReconciliation(action.cause)
        || isNativeWorkspaceExportRepairCause(action.cause)
        || action.cause === "native_workspace_sync_out_unsafe_archive") {
        // A queued wake or healthy child does not export this accepted result.
        // Only its native finalizer or an explicit board disposition can settle it.
        result.skipped += 1;
        continue;
      }

      const [sourceState, healthyChildren, hasNewSourcePath] =
        await Promise.all([
          collectDispositionRepairSourceState(db, { issue }),
          healthyOpenChildIssues(issue),
          sourceHasNewPathOutsideRecoveryAction(action),
        ]);
      const durablePathRestored =
        action.ownerType !== "board" && sourceState.hasDurableWaitingPath;
      if (
        durablePathRestored ||
        healthyChildren.length > 0 ||
        hasNewSourcePath
      ) {
        if (healthyChildren.length > 0 && !sourceState.hasDurableWaitingPath) {
          const blockerIds = await existingUnresolvedBlockerIssueIds(
            issue.companyId,
            issue.id,
          );
          await issuesSvc.update(issue.id, {
            status: "blocked",
            blockedByIssueIds: [
              ...new Set([
                ...blockerIds,
                ...healthyChildren.map((child) => child.id),
              ]),
            ],
          });
        }
        const resolved = await recoveryActionsSvc.resolveActiveForIssue({
          companyId: action.companyId,
          sourceIssueId: action.sourceIssueId,
          actionId: action.id,
          status: "resolved",
          outcome: "restored",
          resolutionNote: durablePathRestored
            ? `durable_path_restored:${sourceState.durablePathReason ?? "unknown"}`
            : healthyChildren.length > 0
              ? "durable_path_restored:healthy_child"
              : "new_source_execution_path",
        });
        if (resolved) {
          result.resolved += 1;
          result.issueIds.push(issue.id);
        }
        continue;
      }

      if (wakePolicyType === "bounded_owner_disposition_repair") {
        if (
          await isAutomaticRecoverySuppressedByPauseHold(
            db,
            issue.companyId,
            issue.id,
            treeControlSvc,
          )
        ) {
          result.skipped += 1;
          continue;
        }

        const latestRun = await latestRecoveryActionRun(action);
        const persistedAttempt = Math.max(
          action.attemptCount,
          Math.max(
            0,
            Math.floor(asNumber(wakePolicy.attempt, action.attemptCount)),
          ),
        );
        const outcome = await reconcileDispositionRepair(issue, latestRun, {
          historicalAttemptCount: persistedAttempt,
        });
        if (outcome === "queued") {
          result.requeued += 1;
          result.issueIds.push(issue.id);
        } else if (outcome === "escalated") {
          result.escalated += 1;
          result.issueIds.push(issue.id);
        } else {
          result.skipped += 1;
        }
        continue;
      }

      if (action.ownerType === "board") continue;

      // Legacy takeover actions remain readable and resolvable, but recovery no
      // longer schedules another agent-owned wake for them.
      result.skipped += 1;
    }
    return result;
  }

  async function escalateDispositionRepair(input: {
    issue: typeof issues.$inferSelect;
    latestRun: LatestIssueRun;
    fingerprint: string;
    attemptCount: number;
    terminalReason: string;
    legacyEpisode?: LegacyDispositionEpisode;
  }) {
    const action = await ensureDispositionRepairAction({
      issue: input.issue,
      latestRun: input.latestRun,
      fingerprint: input.fingerprint,
      attemptCount: input.attemptCount,
      legacyEpisode: input.legacyEpisode,
    });
    const now = new Date();
    await db
      .update(issueRecoveryActions)
      .set({
        status: "active",
        ownerType: "board",
        ownerAgentId: null,
        ownerUserId: null,
        maxAttempts: null,
        evidence: {
          ...action.evidence,
          latestRunId: input.latestRun?.id ?? null,
          latestRunStatus: input.latestRun?.status ?? null,
          latestRunErrorCode: input.latestRun?.errorCode ?? null,
          terminalReason: input.terminalReason,
          sourceAttemptCount: input.attemptCount,
          sourceMaxAttempts: input.legacyEpisode?.maxAttempts ?? DISPOSITION_REPAIR_MAX_ATTEMPTS,
          routingPolicy: STRANDED_BOARD_ESCALATION_POLICY,
        },
        nextAction:
          "Inspect the evidence and choose whether to repair, retry the original owner, explicitly reassign, or resolve the source issue.",
        wakePolicy: {
          type: "board_escalation",
          reason: input.terminalReason,
          preservesSourceAssignee: true,
        },
        timeoutAt: null,
        resolutionNote: input.terminalReason,
        updatedAt: now,
      })
      .where(
        and(
          eq(issueRecoveryActions.id, action.id),
          eq(issueRecoveryActions.companyId, input.issue.companyId),
        ),
      );

    const updated = await issuesSvc.update(input.issue.id, {
      status: "blocked",
    });
    if (!updated) return null;
    const sourceAssigneePreserved =
      updated.assigneeAgentId === input.issue.assigneeAgentId &&
      updated.assigneeUserId === input.issue.assigneeUserId;

    await issuesSvc.addComment(
      input.issue.id,
      [
        "Paperclip exhausted the bounded original-owner disposition repair without a durable source-state change.",
        "",
        `- Attempts: ${input.attemptCount}/${input.legacyEpisode?.maxAttempts ?? DISPOSITION_REPAIR_MAX_ATTEMPTS}`,
        `- Terminal reason: \`${input.terminalReason}\``,
        "- Recovery owner: board",
        "- Source ownership: unchanged; reassignment requires an explicit decision or a policy-defined serious failure.",
        "",
        "Next action: repair the liveness disposition or request an explicit source-owner decision.",
      ].join("\n"),
      {},
      {
        authorType: "system",
        presentation: compactRecoveryPresentation(
          "Agent needs attention",
        ),
        metadata: {
          ...recoveryNoticeMetadata({
            cause: "deliberate_wait_without_target",
            latestRun: input.latestRun,
            recoveryActionId: action.id,
            previousStatus: input.issue.status,
            recoveryOwner: null,
          }),
          recovery: {
            kind: "disposition_repair_escalated",
            actionId: action.id,
            attemptCount: input.attemptCount,
            maxAttempts: input.legacyEpisode?.maxAttempts ?? DISPOSITION_REPAIR_MAX_ATTEMPTS,
            reason: input.terminalReason,
            assigneeAgentId: input.issue.assigneeAgentId,
          },
        },
      },
    );

    await logActivity(db, {
      companyId: input.issue.companyId,
      actorType: "system",
      actorId: "recovery",
      agentId: null,
      runId: input.latestRun?.id ?? null,
      action: "issue.disposition_repair_escalated",
      entityType: "issue",
      entityId: input.issue.id,
      details: {
        identifier: input.issue.identifier,
        status: "blocked",
        previousStatus: input.issue.status,
        sourceStateFingerprint: input.fingerprint,
        attemptCount: input.attemptCount,
        maxAttempts: input.legacyEpisode?.maxAttempts ?? DISPOSITION_REPAIR_MAX_ATTEMPTS,
        terminalReason: input.terminalReason,
        recoveryActionId: action.id,
        recoveryOwnerAgentId: null,
        recoveryOwnerType: "board",
        routingPolicy: STRANDED_BOARD_ESCALATION_POLICY,
        sourceAssigneeBefore: {
          agentId: input.issue.assigneeAgentId,
          userId: input.issue.assigneeUserId,
        },
        sourceAssigneeAfter: {
          agentId: updated.assigneeAgentId,
          userId: updated.assigneeUserId,
        },
        sourceAssigneePreserved,
      },
    });
    if (!sourceAssigneePreserved) {
      logger.error(
        {
          issueId: input.issue.id,
          beforeAssigneeAgentId: input.issue.assigneeAgentId,
          afterAssigneeAgentId: updated.assigneeAgentId,
          beforeAssigneeUserId: input.issue.assigneeUserId,
          afterAssigneeUserId: updated.assigneeUserId,
        },
        "automatic disposition recovery observed a concurrent source-owner change",
      );
    }
    return updated;
  }

  async function decidePersistedLegacyContinuation(
    issue: typeof issues.$inferSelect,
    runId: string,
    state: Awaited<ReturnType<typeof collectDispositionRepairSourceState>>,
    episode: LegacyDispositionEpisode,
    dispatchRunId?: string,
  ) {
    const [run] = await db.select().from(heartbeatRuns).where(and(
      eq(heartbeatRuns.id, runId), eq(heartbeatRuns.companyId, issue.companyId),
    )).limit(1);
    if (!run) return { kind: "skip" as const, reason: "missing_run" };
    const context = parseObject(run.contextSnapshot);
    if ((readNonEmptyString(context.issueId) ?? readNonEmptyString(context.taskId)) !== issue.id) {
      return { kind: "skip" as const, reason: "invalid_issue_binding" };
    }
    const [agent, pause, budget, stop, active, routine, goal, latest, durableWait, workspaceChildren] = await Promise.all([
      getAgent(run.agentId),
      isAutomaticRecoverySuppressedByPauseHold(db, issue.companyId, issue.id, treeControlSvc),
      isInvocationBudgetBlocked(issue, run.agentId),
      readChatControlRecoveryStop(db, { companyId: issue.companyId, issueId: issue.id, agentId: run.agentId, sourceRunId: run.id }),
      recoveryActionsSvc.getActiveForIssue(issue.companyId, issue.id),
      db.select({ id: routines.id }).from(routines).where(and(eq(routines.companyId, issue.companyId), eq(routines.parentIssueId, issue.id), eq(routines.status, "active"))).limit(1),
      db.select({ status: agentTaskSessions.goalStatus }).from(agentTaskSessions).where(and(eq(agentTaskSessions.companyId, issue.companyId), eq(agentTaskSessions.agentId, run.agentId), eq(agentTaskSessions.taskKey, issue.id))).limit(1),
      getLatestIssueRun(issue.companyId, issue.id),
      hasPersistedDurableWaitPath(issue, run),
      parseObject(context.paperclipWorkspace).mode === "shared_workspace" ? healthyOpenChildIssues(issue, true) : Promise.resolve([]),
    ]);
    const ownsRepair = active?.kind === "deliberate_wait_without_target" && active.ownerType === "agent";
    return decideLegacyContinuation({
      run, issue, agent, episode,
      gates: {
        stopped: stop.kind !== "clear" || isOperatorCancelledRun(run, run.agentId),
        paused: pause, budgetBlocked: budget,
        pendingWait: state.hasDurableWaitingPath || durableWait || parseIssueExecutionState(issue.executionState)?.status === "pending" || Boolean(issue.monitorNextCheckAt),
        activeExecution: state.hasActiveExecutionPath || latest?.id !== (dispatchRunId ?? run.id),
        ownedLifecycle: run.issueCommentStatus === "retry_queued" || run.issueCommentStatus === "retry_exhausted" ||
          Boolean(readNonEmptyString(context.goalControlRequestId)) || context.resumeSessionGoalHeartbeat === true ||
          isPluginManagedIssueLifecycle(issue) || routine.length > 0 || workspaceChildren.length > 0 ||
          Boolean(goal[0]?.status && goal[0].status !== "complete") || Boolean(active && !ownsRepair),
        conversation: Boolean(issue.conversationAgentId) || isWaitingConversation(issue),
        agentInvokable: Boolean(agent && await isAgentInvokable(agent) && isHeartbeatWakeOnDemandEnabled(agent)),
      },
    });
  }

  async function legacyRepairDispatchBlock(runId: string): Promise<string | null> {
    const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId)).limit(1);
    const context = parseObject(run?.contextSnapshot);
    if (!run || !parseObject(context.legacyDispositionEpisode).id) return null;
    if (!["queued", "running", "scheduled_retry"].includes(run.status)) return "repair_not_active";
    const episode = legacyDispositionEpisode(run);
    // Infrastructure retries retain the successful disposition source even
    // though their immediate retryOfRunId points at a failed repair attempt.
    const sourceId = readNonEmptyString(context.dispositionRepairSourceRunId) ?? readNonEmptyString(context.retryOfRunId);
    const issueId = readNonEmptyString(context.issueId);
    if (!sourceId || !issueId || episode.attempt < 1 || episode.attempt > episode.maxAttempts) return "invalid_repair_binding";
    const [source] = await db.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.id, sourceId), eq(heartbeatRuns.companyId, run.companyId))).limit(1);
    if (!source || source.agentId !== run.agentId || legacyDispositionEpisode(source).id !== episode.id) return "invalid_repair_source";
    const [issue] = await db.select().from(issues).where(and(eq(issues.id, issueId), eq(issues.companyId, run.companyId))).limit(1);
    if (!issue) return "missing_issue";
    const state = await collectDispositionRepairSourceState(db, { issue, excludeRunId: run.id, excludeWakeupRequestId: run.wakeupRequestId ?? undefined });
    // This slot has already been reserved. Check admission for that slot rather
    // than allocating or charging another repair attempt during dispatch.
    const decision = await decidePersistedLegacyContinuation(issue, source.id, state, { ...episode, attempt: episode.attempt - 1 }, run.id);
    return decision.kind === "enqueue" ? null : decision.kind === "skip" ? decision.reason : "repair_exhausted";
  }

  async function reconcileLegacyContinuation(runId: string) {
    const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId)).limit(1);
    if (!run || run.runtimeMode === "native" || run.status !== "succeeded") return "skipped" as const;
    const context = parseObject(run.contextSnapshot);
    const issueId = readNonEmptyString(context.issueId) ?? readNonEmptyString(context.taskId);
    if (!issueId) return "skipped" as const;
    const [issue] = await db.select().from(issues).where(and(eq(issues.id, issueId), eq(issues.companyId, run.companyId))).limit(1);
    if (!issue) return "skipped" as const;
    return reconcileDispositionRepair(issue, run, { legacyEpisode: legacyDispositionEpisode(run) });
  }

  async function reconcileDispositionRepair(
    issue: typeof issues.$inferSelect,
    latestRun: LatestIssueRun,
    options: { historicalAttemptCount?: number; legacyEpisode?: LegacyDispositionEpisode } = {},
  ): Promise<"queued" | "escalated" | "covered" | "skipped"> {
    const current = await db
      .select()
      .from(issues)
      .where(
        and(eq(issues.companyId, issue.companyId), eq(issues.id, issue.id)),
      )
      .limit(1)
      .then((rows) => rows[0] ?? null);
    if (!current || current.status === "done" || current.status === "cancelled")
      return "skipped";

    const episode = options.legacyEpisode ?? (
      parseObject(parseObject(latestRun?.contextSnapshot).legacyDispositionEpisode).id && latestRun
        ? legacyDispositionEpisode(latestRun) : undefined
    );
    const maxAttempts = episode?.maxAttempts ?? DISPOSITION_REPAIR_MAX_ATTEMPTS;
    const dependencyWait = episode ? null : await resolveContinuationWaitingOnReview(current);
    if (dependencyWait) {
      await resolveDispositionRepairActionAsCovered(
        current,
        "dependency_wait_created",
      );
      return "covered";
    }

    const state = await collectDispositionRepairSourceState(db, {
      issue: current,
    });
    if (episode) {
      if (!latestRun) return "skipped";
      const decision = await decidePersistedLegacyContinuation(current, latestRun.id, state, episode);
      if (decision.kind === "skip") return "skipped";
      state.fingerprint = legacyDispositionFingerprint(current.companyId, current.id, latestRun.agentId, episode.id);
    }
    if (state.hasActiveExecutionPath) return "skipped";
    if (state.hasDurableWaitingPath) {
      await resolveDispositionRepairActionAsCovered(
        current,
        `durable_path_restored:${state.durablePathReason ?? "unknown"}`,
      );
      return "covered";
    }

    const ownerAgentId = current.assigneeAgentId;
    const ownerAgent = ownerAgentId ? await getAgent(ownerAgentId) : null;
    const ownerInvokable =
      ownerAgent && ownerAgent.companyId === current.companyId
        ? (await isAgentInvokable(ownerAgent)) &&
          isHeartbeatWakeOnDemandEnabled(ownerAgent)
        : false;
    const budgetBlocked = ownerAgentId
      ? await isInvocationBudgetBlocked(current, ownerAgentId)
      : true;
    const previousAttempt = readDispositionRepairAttempt(latestRun);
    const activeRepairAction = await recoveryActionsSvc.getActiveForIssue(
      current.companyId,
      current.id,
    );
    const runAttempt =
      previousAttempt?.fingerprint === state.fingerprint
        ? previousAttempt.attempt
        : 0;
    const persistedAttempt =
      activeRepairAction?.kind === "deliberate_wait_without_target" &&
      activeRepairAction.fingerprint === state.fingerprint
        ? activeRepairAction.attemptCount
        : 0;
    // Upgrade compatibility: pre-fingerprint continuation parks already spent
    // attempts against this unchanged source state. Seed the durable counter
    // from that consecutive legacy history instead of granting five fresh
    // attempts merely because the recovery-action row did not exist yet.
    const historicalAttempt = Math.min(
      maxAttempts,
      Math.max(episode?.attempt ?? 0, Math.floor(options.historicalAttemptCount ?? 0)),
    );
    // A source run owns one successor slot. Concurrent checks must not advance
    // the counter again after another checker reserved that same successor.
    if (episode && persistedAttempt > episode.attempt) return "skipped";
    const sameFingerprintAttempt = Math.max(
      runAttempt,
      persistedAttempt,
      historicalAttempt,
    );
    if (episode && (!ownerInvokable || budgetBlocked)) return "skipped";
    if (!ownerInvokable || budgetBlocked) {
      const escalated = await escalateDispositionRepair({
        issue: current,
        latestRun,
        fingerprint: state.fingerprint,
        attemptCount: sameFingerprintAttempt,
        terminalReason: !ownerInvokable
          ? "owner_not_invokable"
          : "owner_budget_blocked",
      });
      return escalated ? "escalated" : "skipped";
    }

    if (sameFingerprintAttempt >= maxAttempts) {
      const escalated = await escalateDispositionRepair({
        issue: current,
        latestRun,
        fingerprint: state.fingerprint,
        attemptCount: sameFingerprintAttempt,
        terminalReason: "unchanged_source_state_exhausted",
        legacyEpisode: episode,
      });
      return escalated ? "escalated" : "skipped";
    }

    const nextAttempt = sameFingerprintAttempt + 1;
    const action = await ensureDispositionRepairAction({
      issue: current,
      latestRun,
      fingerprint: state.fingerprint,
      attemptCount: sameFingerprintAttempt,
      legacyEpisode: episode,
    });
    const scheduled = await scheduleDispositionRepairAttempt({
      issue: current,
      latestRun,
      action,
      fingerprint: state.fingerprint,
      attempt: nextAttempt,
      legacyEpisode: episode,
    });
    if (!scheduled && episode) {
      // Admission can reject a stale snapshot under the issue lock. An empty
      // repair action must not subsequently cause escalation.
      await recoveryActionsSvc.resolveActiveForIssue({
        companyId: current.companyId, sourceIssueId: current.id, actionId: action.id,
        status: "cancelled", outcome: "cancelled", resolutionNote: "repair_admission_rejected",
      });
    }
    return scheduled ? "queued" : "skipped";
  }

  async function escalateStrandedAssignedIssue(input: {
    issue: typeof issues.$inferSelect;
    previousStatus: StrandedPreviousStatus;
    latestRun: LatestIssueRun;
    comment?: string;
    notice?: StrandedRecoveryNoticeSeed | null;
    recoveryCause?: StrandedRecoveryCause;
    successfulRunHandoffEvidence?: SuccessfulRunHandoffRecoveryEvidence | null;
    // NFM-4958 3 (c): explicit escalations bypass the arm rate limit.
    explicitEscalation?: boolean;
  }) {
    if (isStrandedIssueRecoveryIssue(input.issue)) {
      return escalateStrandedRecoveryIssueInPlace({
        issue: input.issue,
        previousStatus: input.previousStatus,
        latestRun: input.latestRun,
      });
    }

    const recoveryCause = resolveStrandedRecoveryCause(
      input.latestRun,
      input.recoveryCause,
    );
    // NFM-4958 3: rate-limit repeated arms. Inside the window, only new
    // evidence — a new failed run verdict, a route-written issue status
    // transition, or an explicit escalation — may arm again.
    if (!input.explicitEscalation) {
      const lastAction = await recoveryActionsSvc.getMostRecentForIssue(input.issue.companyId, input.issue.id);
      const lastAttemptAt = lastAction?.lastAttemptAt == null ? null : new Date(lastAction.lastAttemptAt);
      // A different incoming run is new evidence by itself: timestamp
      // comparison alone misses same-instant re-arms (frozen test clocks,
      // sub-second retry loops) and would wrongly suppress a genuine second arm.
      const lastEvidence = (lastAction?.evidence ?? {}) as Record<string, unknown>;
      const lastRunId = readNonEmptyString(lastEvidence.latestRunId);
      const incomingRunId = input.latestRun?.id ?? null;
      const isNewRun = incomingRunId != null && incomingRunId !== lastRunId;
      const armDecision = decideStrandedArmRateLimit({
        now: new Date(),
        lastAttemptAt,
        hasNewEvidence:
          isNewRun || (await hasStrandedArmEvidenceSince(input.issue, lastAttemptAt)),
      });
      if (armDecision.kind === "skip") {
        logger.info(
          {
            issueId: input.issue.id,
            identifier: input.issue.identifier,
            recoveryActionId: lastAction?.id ?? null,
            lastAttemptAt,
            reason: armDecision.reason,
          },
          "stranded recovery arm skipped: rate-limit window active without new evidence",
        );
        return null;
      }
    }

    const recoveryAction = await ensureSourceScopedStrandedRecoveryAction({
      issue: input.issue,
      previousStatus: input.previousStatus,
      latestRun: input.latestRun,
      recoveryCause,
      successfulRunHandoffEvidence: input.successfulRunHandoffEvidence,
    });
    const isProviderQuotaWait =
      recoveryCause === "provider_quota" &&
      !recoveryAction.ownerAgentId &&
      Boolean(recoveryAction.returnOwnerAgentId);
    if (isProviderQuotaWait && recoveryAction.returnOwnerAgentId) {
      await ensureProviderQuotaWaitRecoveryMonitor({
        issue: input.issue,
        latestRun: input.latestRun,
        actionId: recoveryAction.id,
        agentId: recoveryAction.returnOwnerAgentId,
      });
    }
    const blockerIds = await existingUnresolvedBlockerIssueIds(
      input.issue.companyId,
      input.issue.id,
    );
    const updated = await issuesSvc.update(input.issue.id, {
      status: "blocked",
      blockedByIssueIds: blockerIds,
    });
    if (!updated) return null;
    if (isProviderQuotaWait) return updated;
    const sourceAssigneePreserved =
      updated.assigneeAgentId === input.issue.assigneeAgentId &&
      updated.assigneeUserId === input.issue.assigneeUserId;

    const recoveryOwner = recoveryAction.ownerAgentId
      ? await getAgent(recoveryAction.ownerAgentId)
      : null;
    const sourceAssignee = input.issue.assigneeAgentId
      ? await getAgent(input.issue.assigneeAgentId)
      : null;
    let notice: SuccessfulRunHandoffNotice | null = null;
    if (
      input.recoveryCause === SUCCESSFUL_RUN_MISSING_STATE_REASON &&
      input.successfulRunHandoffEvidence
    ) {
      const [sourceRun] = input.successfulRunHandoffEvidence.sourceRunId
        ? await db
            .select({
              id: heartbeatRuns.id,
              status: heartbeatRuns.status,
              agentId: heartbeatRuns.agentId,
            })
            .from(heartbeatRuns)
            .where(
              and(
                eq(
                  heartbeatRuns.id,
                  input.successfulRunHandoffEvidence.sourceRunId,
                ),
                eq(heartbeatRuns.companyId, input.issue.companyId),
              ),
            )
            .limit(1)
        : [];
      notice = buildSuccessfulRunHandoffExhaustedNotice({
        issue: input.issue,
        sourceRun: sourceRun ?? null,
        correctiveRun: input.latestRun
          ? {
              id: input.latestRun.id,
              status: input.latestRun.status,
              agentId: input.latestRun.agentId,
            }
          : null,
        sourceAssignee,
        recoveryIssue: null,
        recoveryActionId: recoveryAction.id,
        recoveryOwner,
        latestIssueStatus: input.issue.status,
        latestHandoffRunStatus: input.latestRun?.status ?? "unknown",
        missingDisposition:
          input.successfulRunHandoffEvidence.missingDisposition,
      });
    }
    const escalationNotice = buildStrandedRecoveryEscalationNotice({
      seed: input.notice,
      fallbackBody: input.comment,
      recoveryCause,
      recoveryActionId: recoveryAction.id,
      recoveryOwner:
        recoveryAction.ownerAgentId && recoveryOwner
          ? { id: recoveryOwner.id, name: recoveryOwner.name }
          : null,
      sourceRun: input.latestRun
        ? {
            id: input.latestRun.id,
            agentId: input.latestRun.agentId,
            status: input.latestRun.status,
            errorCode: input.latestRun.errorCode,
            errorSummary: input.latestRun.error
              ? redactSensitiveText(input.latestRun.error)
              : null,
          }
        : null,
    });

    const shouldPostEscalationComment =
      recoveryAction.attemptCount === 1 ||
      input.recoveryCause === "workspace_validation_failed" ||
      input.recoveryCause === "configuration_incomplete";
    if (shouldPostEscalationComment) {
      const escalationCommentMarker = `Recovery action: \`${recoveryAction.id}\``;

      const hasEscalationComment = await db
        .select({
          id: issueComments.id,
          body: issueComments.body,
          metadata: issueComments.metadata,
        })
        .from(issueComments)
        .where(
          and(
            eq(issueComments.issueId, input.issue.id),
            eq(issueComments.authorType, "system"),
          ),
        )
        .orderBy(desc(issueComments.createdAt))
        .limit(50)
        .then((rows) =>
          rows.some(
            (row) =>
              noticeMetadataReferencesRecoveryAction(
                row.metadata,
                recoveryAction.id,
              ) || (row.body ?? "").includes(escalationCommentMarker),
          ),
        );

      if (!hasEscalationComment) {
        if (notice) {
          await issuesSvc.addComment(
            input.issue.id,
            notice.body,
            {},
            {
              authorType: "system",
              presentation: notice.presentation,
              metadata: notice.metadata,
            },
          );
        } else {
          await issuesSvc.addComment(
            input.issue.id,
            escalationNotice.body,
            {},
            {
              authorType: "system",
              presentation: escalationNotice.presentation,
              metadata: escalationNotice.metadata,
            },
          );
        }
      }
    }

    await logActivity(db, {
      companyId: input.issue.companyId,
      actorType: "system",
      actorId: "system",
      agentId: null,
      runId: null,
      action:
        input.recoveryCause === SUCCESSFUL_RUN_MISSING_STATE_REASON
          ? "issue.successful_run_handoff_escalated"
          : "issue.updated",
      entityType: "issue",
      entityId: input.issue.id,
      details: {
        identifier: input.issue.identifier,
        status: "blocked",
        previousStatus: input.previousStatus,
        source:
          input.recoveryCause === SUCCESSFUL_RUN_MISSING_STATE_REASON
            ? "recovery.reconcile_successful_run_handoff_missing_state"
            : input.recoveryCause === "workspace_validation_failed"
              ? "recovery.reconcile_workspace_validation_failed"
              : input.recoveryCause === "configuration_incomplete"
                ? "recovery.reconcile_configuration_incomplete"
                : input.recoveryCause ===
                    "execution_review_participant_recovery"
                  ? "recovery.reconcile_execution_review_participant"
                  : "recovery.reconcile_stranded_assigned_issue",
        recoveryCause: input.recoveryCause ?? "stranded_assigned_issue",
        latestRunId: input.latestRun?.id ?? null,
        latestRunStatus: input.latestRun?.status ?? null,
        latestRunErrorCode: input.latestRun?.errorCode ?? null,
        recoveryActionId: recoveryAction.id,
        recoveryOwnerType: recoveryAction.ownerType,
        recoveryOwnerAgentId: recoveryAction.ownerAgentId,
        previousOwnerAgentId: recoveryAction.previousOwnerAgentId,
        returnOwnerAgentId: recoveryAction.returnOwnerAgentId,
        routingPolicy:
          parseObject(recoveryAction.evidence).routingPolicy ?? null,
        sourceAssigneeBefore: {
          agentId: input.issue.assigneeAgentId,
          userId: input.issue.assigneeUserId,
        },
        sourceAssigneeAfter: {
          agentId: updated.assigneeAgentId,
          userId: updated.assigneeUserId,
        },
        sourceAssigneePreserved,
        blockerIssueIds: blockerIds,
      },
    });

    if (!sourceAssigneePreserved) {
      logger.error(
        {
          issueId: input.issue.id,
          beforeAssigneeAgentId: input.issue.assigneeAgentId,
          afterAssigneeAgentId: updated.assigneeAgentId,
          beforeAssigneeUserId: input.issue.assigneeUserId,
          afterAssigneeUserId: updated.assigneeUserId,
        },
        "automatic stranded recovery observed a concurrent source-owner change",
      );
    }

    return updated;
  }

  async function persistAdapterFailureRecoveryClassification(
    latestRun: NonNullable<LatestIssueRun>,
    classification: NonNullable<AdapterFailureRecoveryClassification>,
  ): Promise<NonNullable<LatestIssueRun>> {
    const classifiedRun = withAdapterFailureRecoveryClassification(
      latestRun,
      classification,
    );

    await db
      .update(heartbeatRuns)
      .set({
        errorCode: classifiedRun.errorCode,
        resultJson: parseObject(classifiedRun.resultJson),
        updatedAt: new Date(),
      })
      .where(eq(heartbeatRuns.id, latestRun.id));

    return classifiedRun;
  }

  function withAdapterFailureRecoveryClassification(
    latestRun: NonNullable<LatestIssueRun>,
    classification: NonNullable<AdapterFailureRecoveryClassification>,
  ): NonNullable<LatestIssueRun> {
    const resultJson = parseObject(latestRun.resultJson);
    const providerQuotaMetadata =
      classification.kind === "provider_quota"
        ? {
            errorFamily: "provider_quota",
            retryNotBefore: classification.retryAt.toISOString(),
            transientRetryNotBefore: classification.retryAt.toISOString(),
            providerQuotaRetryNotBefore: classification.retryAt.toISOString(),
          }
        : { errorFamily: "configuration_incomplete" };
    const errorCode = classification.kind;

    return {
      ...latestRun,
      errorCode,
      resultJson: {
        ...resultJson,
        ...providerQuotaMetadata,
        recoveryClassification: errorCode,
      },
    };
  }

  async function scheduleProviderQuotaRecoveryMonitor(input: {
    issue: typeof issues.$inferSelect;
    latestRun: NonNullable<LatestIssueRun>;
    classification: Extract<
      NonNullable<AdapterFailureRecoveryClassification>,
      { kind: "provider_quota" }
    >;
  }) {
    if (
      input.issue.status !== "in_progress" &&
      input.issue.status !== "in_review"
    )
      return null;

    const targetAgentId = getAdapterFailureRecoveryTargetAgentId(input.issue);
    if (!targetAgentId || input.latestRun.agentId !== targetAgentId)
      return null;

    const previousPolicy = normalizeIssueExecutionPolicy(
      input.issue.executionPolicy ?? null,
    );
    const retryTargetDescription =
      input.issue.status === "in_review"
        ? "the active review participant"
        : "the original assignee";
    const policy = {
      ...(previousPolicy ?? {
        mode: "normal" as const,
        commentRequired: true,
        stages: [],
      }),
      monitor: {
        nextCheckAt: input.classification.retryAt.toISOString(),
        notes: input.classification.parsedResetTime
          ? `Provider usage quota reached; retry ${retryTargetDescription} at the provider reset time.`
          : `Provider usage quota reached; retry ${retryTargetDescription} after the default recovery backoff.`,
        scheduledBy: "assignee" as const,
        kind: "external_service" as const,
        serviceName: PROVIDER_QUOTA_MONITOR_SERVICE_NAME,
        externalRef: input.latestRun.id,
        timeoutAt: null,
        maxAttempts: null,
        recoveryPolicy: "wake_owner" as const,
      },
    };
    const transition = applyIssueMonitorPolicyTransition({
      issue: input.issue,
      policy,
      previousPolicy,
      requestedStatus: input.issue.status,
      requestedAssigneePatch: {},
      actor: { agentId: null, userId: null },
      monitorExplicitlyUpdated: true,
    });
    const updated = await issuesSvc.update(input.issue.id, {
      ...transition.patch,
      executionPolicy: policy,
    });
    if (!updated) return null;

    await logActivity(db, {
      companyId: input.issue.companyId,
      actorType: "system",
      actorId: "recovery",
      agentId: null,
      runId: input.latestRun.id,
      action: "issue.monitor_scheduled",
      entityType: "issue",
      entityId: input.issue.id,
      details: {
        identifier: input.issue.identifier,
        source: "recovery.provider_quota",
        latestRunId: input.latestRun.id,
        errorCode: "provider_quota",
        nextCheckAt: input.classification.retryAt.toISOString(),
        parsedResetTime: input.classification.parsedResetTime,
        targetAgentId,
      },
    });

    return updated;
  }

  function getAdapterFailureRecoveryTargetAgentId(
    issue: typeof issues.$inferSelect,
  ) {
    if (issue.status !== "in_review") return issue.assigneeAgentId;

    const pendingExecutionState = parseIssueExecutionState(
      issue.executionState,
    );
    const participant =
      pendingExecutionState?.status === "pending"
        ? pendingExecutionState.currentParticipant
        : null;
    return participant?.type === "agent" ? participant.agentId : null;
  }

  function hasPendingProviderQuotaRecoveryMonitor(
    issue: typeof issues.$inferSelect,
    latestRun: LatestIssueRun,
    now: Date,
  ) {
    if (
      !latestRun ||
      !issue.monitorNextCheckAt ||
      issue.monitorNextCheckAt.getTime() <= now.getTime()
    )
      return false;
    const monitor = parseObject(parseObject(issue.executionPolicy).monitor);
    return (
      readNonEmptyString(monitor.serviceName) ===
        PROVIDER_QUOTA_MONITOR_SERVICE_NAME &&
      readNonEmptyString(monitor.externalRef) === latestRun.id
    );
  }

  async function reconcileStrandedAssignedIssues(opts?: {
    issueCreatedAtGte?: Date | null;
  }) {
    const candidates = await db
      .select()
      .from(issues)
      .where(
        and(
          isNull(issues.assigneeUserId),
          inArray(issues.status, ["todo", "in_progress", "in_review"]),
          or(
            sql`${issues.assigneeAgentId} is not null`,
            eq(issues.status, "in_review"),
          ),
          opts?.issueCreatedAtGte
            ? gte(issues.createdAt, opts.issueCreatedAtGte)
            : undefined,
          isNull(issues.hiddenAt),
          not(unadmittedChatWakeupCondition(issues.id, issues.companyId)),
        ),
      );

    const result = {
      assignmentDispatched: 0,
      dispatchRequeued: 0,
      continuationRequeued: 0,
      dispositionRepairRequeued: 0,
      continuationCovered: 0,
      productiveContinuationObserved: 0,
      successfulContinuationObserved: 0,
      orphanBlockersAssigned: 0,
      successfulRunHandoffEscalated: 0,
      successfulRunHandoffRetried: 0,
      reviewParticipantRequeued: 0,
      escalated: 0,
      waitingOnReviewResolved: 0,
      providerQuotaMonitored: 0,
      // NFM-6224 D3b: bounded second-chance continuations enqueued for a stale
      // setup_failed terminal whose workspace precondition has been repaired.
      workspaceRecheckEnqueued: 0,
      recentProgressExempted: 0,
      operatorCancelExempted: 0,
      onboardingFirstTaskExempted: 0,
      skipped: 0,
      issueIds: [] as string[],
    };

    const candidateIssueIds = candidates.map((issue) => issue.id);
    const unfinishedGoalBindings = new Set<string>();
    if (candidateIssueIds.length > 0) {
      const pausedGoals = await db
        .select({
          companyId: agentTaskSessions.companyId,
          agentId: agentTaskSessions.agentId,
          taskKey: agentTaskSessions.taskKey,
        })
        .from(agentTaskSessions)
        .where(
          and(
            inArray(agentTaskSessions.taskKey, candidateIssueIds),
            sql`${agentTaskSessions.goalStatus} is not null`,
            sql`${agentTaskSessions.goalStatus} <> 'complete'`,
          ),
        );
      for (const goal of pausedGoals) {
        unfinishedGoalBindings.add(
          `${goal.companyId}:${goal.taskKey}:${goal.agentId}`,
        );
      }
    }

    for (const issue of candidates) {
      if (issue.originKind === "chat_channel") {
        await settleSlackConversation(db, issue.companyId, issue.id);
        const [current] = await db.select({ externalConversationState: externalConversationStateSql() })
          .from(issues).where(and(eq(issues.companyId, issue.companyId), eq(issues.id, issue.id)));
        if (current?.externalConversationState === "waiting") { result.skipped += 1; continue; }
      }
      if (issue.conversationAgentId) {
        const lastRun = await getLatestIssueRun(issue.companyId, issue.id);
        if (lastRun?.status === "succeeded") {
          if (await settleConversationTurn(db, (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, lastRun.id)))[0]!)) {
            const [current] = await db.select().from(issues).where(eq(issues.id, issue.id));
            if (current) Object.assign(issue, current);
          }
        }
        if (!(await instanceSettingsService(db).getExperimental()).enableAgentChat) { result.skipped += 1; continue; }
        {
          await deliverConversationComments(db, issue, deps.enqueueWakeup);
        }
      }
      if (isWaitingConversation(issue)) { result.skipped += 1; continue; }
      const executionState = issue.status === "in_review"
        ? parseIssueExecutionState(issue.executionState)
        : null;
      const pendingExecutionState = executionState?.status === "pending" ? executionState : null;
      const currentParticipant = pendingExecutionState
        ? pendingExecutionState.currentParticipant
        : null;
      const participantAgentId =
        currentParticipant?.type === "agent"
          ? currentParticipant.agentId
          : null;
      const agentId =
        issue.status === "in_review" && participantAgentId
          ? participantAgentId
          : issue.assigneeAgentId;
      if (!agentId) {
        result.skipped += 1;
        continue;
      }

      // An unfinished durable session goal owns its continuation lifecycle.
      // A paused goal waits for explicit resume; an active goal is handled by
      // dedicated goal recovery. Generic stranded-work recovery would race
      // either authority and can replace the provider session owning the goal.
      if (
        unfinishedGoalBindings.has(`${issue.companyId}:${issue.id}:${agentId}`)
      ) {
        result.skipped += 1;
        continue;
      }

      let latestRun = await getLatestIssueRun(issue.companyId, issue.id);
      // A native chat can finish between the earlier settlement read and this
      // fresh run read, before its response is materialized. Its trusted
      // finalizer owns that settlement; generic productive-work recovery must
      // not invent another conversation turn during the publication window.
      if (
        issue.conversationAgentId &&
        latestRun?.status === "succeeded" &&
        parseObject(latestRun.resultJson).finalizationReasonCode === "conversation_turn_finished"
      ) {
        result.skipped += 1;
        continue;
      }

      if (latestRun?.status === "succeeded" && issue.status !== "in_review") {
        const [source] = await db.select({ runtimeMode: heartbeatRuns.runtimeMode }).from(heartbeatRuns).where(eq(heartbeatRuns.id, latestRun.id)).limit(1);
        if (source?.runtimeMode !== "native") {
          const outcome = await reconcileLegacyContinuation(latestRun.id);
          if (outcome === "queued") {
            result.continuationRequeued += 1;
            result.dispositionRepairRequeued += 1;
            result.issueIds.push(issue.id);
          } else if (outcome === "escalated") {
            result.escalated += 1;
            result.issueIds.push(issue.id);
          } else result.skipped += 1;
          continue;
        }
      }

      const agent = await getAgent(agentId);
      const agentInvokable =
        agent && agent.companyId === issue.companyId
          ? await isAgentInvokable(agent)
          : false;
      if (
        agent?.status === "paused" &&
        agent.companyId === issue.companyId &&
        (await hasCurrentNativePassiveWait(issue, latestRun))
      ) {
        result.skipped += 1;
        continue;
      }
      if (issue.status !== "in_review" && !agentInvokable) {
        const classification = classifyContinuationFailure(latestRun);
        if (
          classification.kind === "deliberate_wait_without_target" ||
          readDispositionRepairAttempt(latestRun)
        ) {
          const outcome = await reconcileDispositionRepair(issue, latestRun);
          if (outcome === "escalated") {
            result.escalated += 1;
            result.issueIds.push(issue.id);
          } else {
            result.skipped += 1;
          }
        } else {
          const updated = await escalateStrandedAssignedIssue({
            issue,
            previousStatus: issue.status as StrandedPreviousStatus,
            latestRun,
            comment:
              "Paperclip cannot safely continue automatic recovery because the original assignee is not invokable. " +
              "The source assignment is unchanged and the board must choose the next action.",
          });
          if (updated) {
            result.escalated += 1;
            result.issueIds.push(issue.id);
          } else {
            result.skipped += 1;
          }
        }
        continue;
      }

      if (
        await hasActiveExecutionPath(
          issue.companyId,
          issue.id,
          issue.status === "in_review" ? agentId : null,
        )
      ) {
        result.skipped += 1;
        continue;
      }

      if (await hasPendingWakeInteraction(issue.companyId, issue.id)) {
        result.skipped += 1;
        continue;
      }

      // A board-owned recovery action is already the durable, human-owned
      // continuation path. Generic stranded-work recovery must not race that
      // authority by launching another provider turn (most importantly after
      // bounded native-session recovery has reached terminal exhaustion).
      const activeRecoveryAction = await recoveryActionsSvc.getActiveForIssue(
        issue.companyId,
        issue.id,
      );
      if (
        activeRecoveryAction?.ownerType === "board" &&
        // NFM-4958 (fork): a new run verdict inside an exhausted
        // successful-run handoff chain is re-arm evidence for the recovery
        // owner — the handoff escalation below owns it, not this gate.
        !isExhaustedSuccessfulRunHandoff(latestRun)
      ) {
        result.skipped += 1;
        continue;
      }

      if (
        await isAutomaticRecoverySuppressedByPauseHold(
          db,
          issue.companyId,
          issue.id,
          treeControlSvc,
        )
      ) {
        result.skipped += 1;
        continue;
      }

      const participantLatestRunForRecovery =
        issue.status === "in_review" && participantAgentId
          ? await getLatestIssueRunForAgent(
              issue.companyId,
              issue.id,
              participantAgentId,
            )
          : null;
      const executionRecoverySource =
        issue.status === "in_review"
          ? participantLatestRunForRecovery
          : latestRun;
      if (
        executionRecoverySource?.agentId === agentId &&
        (
          await readChatControlRecoveryStop(db, {
            companyId: issue.companyId,
            issueId: issue.id,
            agentId,
            sourceRunId: executionRecoverySource.id,
          })
        ).kind !== "clear"
      ) {
        result.skipped += 1;
        continue;
      }
      if (isOperatorCancelledRun(executionRecoverySource, agentId)) {
        result.operatorCancelExempted += 1;
        continue;
      }
      if (
        executionRecoverySource &&
        executionRecoverySource.agentId === agentId &&
        ["failed", "timed_out", "interrupted", "cancelled"].includes(
          executionRecoverySource.status,
        )
      ) {
        const [source] = await db
          .select()
          .from(heartbeatRuns)
          .where(
            and(
              eq(heartbeatRuns.companyId, issue.companyId),
              eq(heartbeatRuns.id, executionRecoverySource.id),
            ),
          );
        if (
          source &&
          // NFM-4958 (fork): a failed corrective run inside an exhausted
          // successful-run handoff chain is re-arm evidence for the recovery
          // owner, not generic legacy reconciliation — the handoff block
          // below owns it.
          !isExhaustedSuccessfulRunHandoff(source) &&
          (await legacyExecutionNeedsReconciliationWithEvidence(db, source))
        ) {
          await terminalizeLegacyExecution({
            db,
            run: source,
            status: source.status,
            fromStatuses: [source.status],
          });
          result.escalated += 1;
          result.issueIds.push(issue.id);
          continue;
        }
      }
      if (await isInvocationBudgetBlocked(issue, agentId)) {
        const classification = classifyContinuationFailure(latestRun);
        if (
          classification.kind === "deliberate_wait_without_target" ||
          readDispositionRepairAttempt(latestRun)
        ) {
          const outcome = await reconcileDispositionRepair(issue, latestRun);
          if (outcome === "escalated") {
            result.escalated += 1;
            result.issueIds.push(issue.id);
          } else {
            result.skipped += 1;
          }
        } else {
          const updated = await escalateStrandedAssignedIssue({
            issue,
            previousStatus: issue.status as StrandedPreviousStatus,
            latestRun,
            recoveryCause:
              issue.status === "in_review"
                ? EXECUTION_REVIEW_PARTICIPANT_RECOVERY_REASON
                : undefined,
            comment:
              "Paperclip cannot safely continue automatic recovery because the original recovery target is over budget. " +
              "The source assignment is unchanged and the board must choose the next action.",
          });
          if (updated) {
            result.escalated += 1;
            result.issueIds.push(issue.id);
          } else {
            result.skipped += 1;
          }
        }
        continue;
      }
      const nativeUnblockAction = await nativeBlockedUnblockAction(
        issue,
        latestRun,
      );
      if (nativeUnblockAction) {
        // Older native finalizers left current-track blockers in_progress.
        // A successful provider turn is not permission to discard its pending
        // Board request and recover the original task title as a new objective.
        const updated =
          latestRun &&
          (await repairNativeBlockedWait(
            issue,
            latestRun,
            nativeUnblockAction,
          ));
        if (updated) {
          result.escalated += 1;
          result.issueIds.push(issue.id);
        } else {
          result.skipped += 1;
        }
        continue;
      }
      if (
        latestRun?.status === "succeeded" &&
        (await hasPersistedDurableWaitPath(issue, latestRun))
      ) {
        result.skipped += 1;
        continue;
      }
      const recoveryNow = new Date();
      const providerQuotaMonitorRun =
        issue.status === "in_review"
          ? participantLatestRunForRecovery
          : latestRun;
      if (
        hasPendingProviderQuotaRecoveryMonitor(
          issue,
          providerQuotaMonitorRun,
          recoveryNow,
        )
      ) {
        result.skipped += 1;
        continue;
      }
      if (
        isStrandedIssueRecoveryIssue(issue) &&
        isUnsuccessfulTerminalIssueRun(latestRun)
      ) {
        const updated = await escalateStrandedRecoveryIssueInPlace({
          issue,
          previousStatus: issue.status as StrandedPreviousStatus,
          latestRun,
        });
        if (updated) {
          result.escalated += 1;
          result.issueIds.push(issue.id);
        } else {
          result.skipped += 1;
        }
        continue;
      }

      const adapterFailureClassification =
        issue.status !== "in_review" &&
        latestRun &&
        isUnsuccessfulTerminalIssueRun(latestRun)
          ? classifyAdapterFailureForRecovery(latestRun, recoveryNow)
          : null;
      if (latestRun && adapterFailureClassification) {
        const targetAgentId = getAdapterFailureRecoveryTargetAgentId(issue);
        if (!targetAgentId || latestRun.agentId !== targetAgentId) {
          result.skipped += 1;
          continue;
        }

        if (adapterFailureClassification.kind === "provider_quota") {
          const monitored = await scheduleProviderQuotaRecoveryMonitor({
            issue,
            latestRun,
            classification: adapterFailureClassification,
          });
          if (monitored) {
            latestRun = await persistAdapterFailureRecoveryClassification(
              latestRun,
              adapterFailureClassification,
            );
            result.providerQuotaMonitored += 1;
            result.issueIds.push(issue.id);
            continue;
          }
          result.skipped += 1;
          continue;
        } else {
          const updated = await escalateStrandedAssignedIssue({
            issue,
            previousStatus: issue.status as StrandedPreviousStatus,
            latestRun,
            recoveryCause: "configuration_incomplete",
            comment:
              "Paperclip classified the latest adapter failure as `configuration_incomplete`. " +
              "Moving the issue to `blocked` with the configuration fix recorded instead of creating a recovery takeover.",
          });
          if (updated) {
            latestRun = await persistAdapterFailureRecoveryClassification(
              latestRun,
              adapterFailureClassification,
            );
            result.escalated += 1;
            result.issueIds.push(issue.id);
          } else {
            result.skipped += 1;
          }
          continue;
        }
      }

      const acceptedContinuationInteraction =
        await getLatestAcceptedContinuationInteraction(
          issue.companyId,
          issue.id,
        );
      const acceptedInteractionResolvedAt = acceptedContinuationInteraction
        ? (acceptedContinuationInteraction.resolvedAt ??
          acceptedContinuationInteraction.updatedAt)
        : null;
      if (
        acceptedContinuationInteraction &&
        acceptedInteractionResolvedAt &&
        !pendingExecutionState
      ) {
        const legacyReviewParkAttempts =
          await summarizeRecentContinuationRetries(
            issue.companyId,
            issue.id,
            agentId,
            CONTINUATION_WAITING_ON_REVIEW_ERROR_CODE,
            acceptedInteractionResolvedAt,
          );
        const successfulRunSinceResolution = await hasSuccessfulIssueRunSince(
          issue.companyId,
          issue.id,
          agentId,
          acceptedInteractionResolvedAt,
          acceptedContinuationInteraction.id,
        );

        if (!successfulRunSinceResolution) {
          if (!agentInvokable) {
            result.skipped += 1;
            continue;
          }

          if (await hasQueuedIssueWake(issue.companyId, issue.id, agentId)) {
            result.skipped += 1;
            continue;
          }

          if (await isInvocationBudgetBlocked(issue, agentId)) {
            result.skipped += 1;
            continue;
          }

          const latestPostResolutionRun = await getLatestIssueRunSince(
            issue.companyId,
            issue.id,
            agentId,
            acceptedInteractionResolvedAt,
          );
          if (
            classifyContinuationFailure(latestPostResolutionRun).kind ===
            "deliberate_wait_without_target"
          ) {
            const resolved = await resolveContinuationWaitingOnReview(issue);
            if (resolved) {
              result.waitingOnReviewResolved += 1;
              result.issueIds.push(issue.id);
              continue;
            }
            const outcome = await reconcileDispositionRepair(
              issue,
              latestPostResolutionRun,
              {
                historicalAttemptCount: legacyReviewParkAttempts.consecutive,
              },
            );
            if (outcome === "queued") {
              result.continuationRequeued += 1;
              result.dispositionRepairRequeued += 1;
              result.issueIds.push(issue.id);
            } else if (outcome === "escalated") {
              result.escalated += 1;
              result.issueIds.push(issue.id);
            } else {
              result.skipped += 1;
            }
            continue;
          }
          const { consecutive } = legacyReviewParkAttempts;
          if (
            consecutive >= INTERACTION_CONTINUATION_REQUEUE_MAX_ATTEMPTS &&
            latestPostResolutionRun
          ) {
            const resolved = await resolveContinuationWaitingOnReview(issue);
            if (resolved) {
              result.waitingOnReviewResolved += 1;
              result.issueIds.push(issue.id);
              continue;
            }

            const updated = await escalateStrandedAssignedIssue({
              issue,
              previousStatus: issue.status as StrandedPreviousStatus,
              latestRun: latestPostResolutionRun,
              comment:
                `Paperclip stopped requeueing accepted interaction \`${acceptedContinuationInteraction.id}\` after ` +
                `${consecutive} consecutive continuation wakes were cancelled while waiting on review. ` +
                "Moving the issue to `blocked` so the missing execution path is visible for intervention.",
            });
            if (updated) {
              result.escalated += 1;
              result.issueIds.push(issue.id);
            } else {
              result.skipped += 1;
            }
            continue;
          }

          const queued = await enqueueStrandedIssueRecovery({
            issueId: issue.id,
            agentId,
            reason: "issue_continuation_needed",
            retryReason: "issue_continuation_needed",
            source: "issue.interaction_continuation_recovery",
            retryOfRunId:
              latestPostResolutionRun?.id ??
              acceptedContinuationInteraction.sourceRunId ??
              latestRun?.id ??
              null,
            extraContext: {
              mutation: "interaction",
              interactionId: acceptedContinuationInteraction.id,
              interactionKind: acceptedContinuationInteraction.kind,
              interactionStatus: acceptedContinuationInteraction.status,
              interactionContinuationPolicy:
                acceptedContinuationInteraction.continuationPolicy,
              interactionResolvedAt:
                acceptedInteractionResolvedAt.toISOString(),
            },
          });
          if (queued) {
            result.continuationRequeued += 1;
            result.issueIds.push(issue.id);
          } else {
            result.skipped += 1;
          }
          continue;
        }
      }

      if (issue.status === "in_review") {
        if (!participantAgentId || !pendingExecutionState) {
          result.skipped += 1;
          continue;
        }
        const participantLatestRun = participantLatestRunForRecovery;

        if (
          !participantLatestRun ||
          !isTerminalIssueRun(participantLatestRun)
        ) {
          if (!agentInvokable) {
            const updated = await escalateStrandedAssignedIssue({
              issue,
              previousStatus: "in_review",
              latestRun: participantLatestRun,
              notice: buildExecutionReviewParticipantUnavailableNoticeSeed(),
              recoveryCause: EXECUTION_REVIEW_PARTICIPANT_RECOVERY_REASON,
            });
            if (updated) {
              result.escalated += 1;
              result.issueIds.push(issue.id);
            } else {
              result.skipped += 1;
            }
          } else {
            result.skipped += 1;
          }
          continue;
        }

        const participantAdapterFailureClassification =
          isUnsuccessfulTerminalIssueRun(participantLatestRun)
            ? classifyAdapterFailureForRecovery(
                participantLatestRun,
                recoveryNow,
              )
            : null;
        if (
          participantAdapterFailureClassification?.kind === "provider_quota"
        ) {
          const monitored = await scheduleProviderQuotaRecoveryMonitor({
            issue,
            latestRun: participantLatestRun,
            classification: participantAdapterFailureClassification,
          });
          if (monitored) {
            latestRun = await persistAdapterFailureRecoveryClassification(
              participantLatestRun,
              participantAdapterFailureClassification,
            );
            result.providerQuotaMonitored += 1;
            result.issueIds.push(issue.id);
          } else {
            result.skipped += 1;
          }
          continue;
        }
        if (
          participantAdapterFailureClassification?.kind ===
          "configuration_incomplete"
        ) {
          const updated = await escalateStrandedAssignedIssue({
            issue,
            previousStatus: "in_review",
            latestRun: participantLatestRun,
            recoveryCause: "configuration_incomplete",
            comment:
              "Paperclip classified the active review participant's latest adapter failure as " +
              "`configuration_incomplete`. Moving the issue to `blocked` with the configuration fix " +
              "recorded instead of repeatedly requeueing the reviewer.",
          });
          if (updated) {
            latestRun = await persistAdapterFailureRecoveryClassification(
              participantLatestRun,
              participantAdapterFailureClassification,
            );
            result.escalated += 1;
            result.issueIds.push(issue.id);
          } else {
            result.skipped += 1;
          }
          continue;
        }

        if (!agentInvokable) {
          const updated = await escalateStrandedAssignedIssue({
            issue,
            previousStatus: "in_review",
            latestRun: participantLatestRun,
            notice: buildExecutionReviewParticipantUnavailableNoticeSeed(),
            recoveryCause: EXECUTION_REVIEW_PARTICIPANT_RECOVERY_REASON,
          });
          if (updated) {
            result.escalated += 1;
            result.issueIds.push(issue.id);
          } else {
            result.skipped += 1;
          }
          continue;
        }

        if (
          didAutomaticRecoveryFail(
            participantLatestRun,
            EXECUTION_REVIEW_PARTICIPANT_RECOVERY_REASON,
          )
        ) {
          const updated = await escalateStrandedAssignedIssue({
            issue,
            previousStatus: "in_review",
            latestRun: participantLatestRun,
            notice: buildExecutionReviewParticipantRecoveryNoticeSeed(),
            recoveryCause: EXECUTION_REVIEW_PARTICIPANT_RECOVERY_REASON,
          });
          if (updated) {
            result.escalated += 1;
            result.issueIds.push(issue.id);
          } else {
            result.skipped += 1;
          }
          continue;
        }

        if (
          await hasQueuedIssueWake(
            issue.companyId,
            issue.id,
            participantAgentId,
          )
        ) {
          result.skipped += 1;
          continue;
        }

        if (await isInvocationBudgetBlocked(issue, participantAgentId)) {
          result.skipped += 1;
          continue;
        }

        const reviewOutcome: { retryExhausted?: boolean } = {};
        const queued = await enqueueStrandedIssueRecovery({
          issueId: issue.id,
          agentId: participantAgentId,
          reason: EXECUTION_REVIEW_PARTICIPANT_RECOVERY_REASON,
          retryReason: EXECUTION_REVIEW_PARTICIPANT_RECOVERY_REASON,
          source: "issue.execution_review_recovery",
          retryOfRunId: participantLatestRun.id,
          extraContext: {
            currentStageId: pendingExecutionState.currentStageId ?? null,
            currentStageType: pendingExecutionState.currentStageType ?? null,
            reviewRecoveryInstruction:
              "The previous reviewer run ended while this execution-review stage was still pending. Submit the review decision now, or mark the issue blocked with the exact unblock action.",
          },
          outcome: reviewOutcome,
        });
        if (queued) {
          result.reviewParticipantRequeued += 1;
          result.issueIds.push(issue.id);
        } else if (
          reviewOutcome.retryExhausted &&
          !(await hasActiveExecutionPath(issue.companyId, issue.id, null))
        ) {
          // Same exhaustion as the other lanes: the reviewer run's bounded
          // retries are spent, so escalate as the review-recovery failure it
          // is instead of skipping on every sweep with no live path. The
          // live-path re-read guards the write against a run or wake that
          // started after the loop's check — for ANY agent, not only the
          // participant: `blocked` is issue-wide, so another agent still
          // working the issue must never be blocked under.
          const updated = await escalateStrandedAssignedIssue({
            issue,
            previousStatus: "in_review",
            latestRun: participantLatestRun,
            notice: buildExecutionReviewParticipantRecoveryNoticeSeed(),
            recoveryCause: EXECUTION_REVIEW_PARTICIPANT_RECOVERY_REASON,
          });
          if (updated) {
            result.escalated += 1;
            result.issueIds.push(issue.id);
          } else {
            result.skipped += 1;
          }
        } else {
          result.skipped += 1;
        }
        continue;
      }

      if (issue.status === "todo") {
        if (!latestRun) {
          // The onboarding first task is deliberately created without a wake:
          // nothing runs and no token is spent until the user types. It is not
          // stranded work, so liveness dispatch must leave it alone until a
          // user comment exists (that comment wakes the assignee through the
          // normal comment path, and only then may recovery treat a lost wake
          // as stranded).
          if (await isOnboardingFirstTaskAwaitingUser(issue)) {
            result.onboardingFirstTaskExempted += 1;
            continue;
          }

          if (await hasQueuedIssueWake(issue.companyId, issue.id)) {
            result.skipped += 1;
            continue;
          }

          if (await isInvocationBudgetBlocked(issue, agentId)) {
            result.skipped += 1;
            continue;
          }

          const queued = await enqueueInitialAssignedTodoDispatch(
            issue,
            agentId,
          );
          if (queued) {
            result.assignmentDispatched += 1;
            result.issueIds.push(issue.id);
          } else {
            result.skipped += 1;
          }
          continue;
        }

        if (
          latestRun.status === "succeeded" &&
          !(await wasTodoHandedBackDuringOrAfterLatestRun(issue, latestRun))
        ) {
          result.skipped += 1;
          continue;
        }

        if (didAutomaticRecoveryFail(latestRun, "assignment_recovery")) {
          const updated = await escalateStrandedAssignedIssue({
            issue,
            previousStatus: "todo",
            latestRun,
            notice: {
              body:
                "Paperclip automatically retried dispatch for this assigned `todo` issue after a lost wake/run, " +
                "but it still has no live execution path. " +
                "Moving it to `blocked` so it is visible for intervention.",
              title: "No live execution path",
              tone: "danger",
            },
          });
          if (updated) {
            result.escalated += 1;
            result.issueIds.push(issue.id);
          } else {
            result.skipped += 1;
          }
          continue;
        }

        if (await isInvocationBudgetBlocked(issue, agentId)) {
          result.skipped += 1;
          continue;
        }

        const dispatchOutcome: { retryExhausted?: boolean } = {};
        const queued = await enqueueStrandedIssueRecovery({
          issueId: issue.id,
          agentId,
          reason: "issue_assignment_recovery",
          retryReason: "assignment_recovery",
          source: "issue.assignment_recovery",
          retryOfRunId: latestRun.id,
          outcome: dispatchOutcome,
        });
        if (queued) {
          result.dispatchRequeued += 1;
          result.issueIds.push(issue.id);
        } else if (
          dispatchOutcome.retryExhausted &&
          !(await hasActiveExecutionPath(issue.companyId, issue.id, null))
        ) {
          // Same exhaustion as the in_progress lane: the lost dispatch's
          // bounded retries are spent, so escalate instead of skipping on
          // every sweep with no live path. The live-path re-read guards the
          // `blocked` write against a run or wake that started after the
          // loop's check.
          const updated = await escalateStrandedAssignedIssue({
            issue,
            previousStatus: "todo",
            latestRun,
            notice: {
              body:
                "Paperclip automatically retried dispatch for this assigned `todo` issue after a lost wake/run, " +
                "but the bounded retry budget is spent and it still has no live execution path. " +
                "Moving it to `blocked` so it is visible for intervention.",
              title: "No live execution path",
              tone: "danger",
            },
          });
          if (updated) {
            result.escalated += 1;
            result.issueIds.push(issue.id);
          } else {
            result.skipped += 1;
          }
        } else {
          result.skipped += 1;
        }
        continue;
      }

      if (!latestRun && !issue.checkoutRunId && !issue.executionRunId) {
        result.skipped += 1;
        continue;
      }
      if (readDispositionRepairAttempt(latestRun)) {
        const outcome = await reconcileDispositionRepair(issue, latestRun);
        if (outcome === "queued") {
          result.continuationRequeued += 1;
          result.dispositionRepairRequeued += 1;
          result.issueIds.push(issue.id);
        } else if (outcome === "escalated") {
          result.escalated += 1;
          result.issueIds.push(issue.id);
        } else {
          result.skipped += 1;
        }
        continue;
      }
      const handoffEvidence = isExhaustedSuccessfulRunHandoff(latestRun);
      if (handoffEvidence) {
        if (isPluginManagedIssueLifecycle(issue)) {
          result.skipped += 1;
          continue;
        }
        if (!handoffEvidence.exhausted) {
          result.skipped += 1;
          continue;
        }

        // An interrupted corrective run is not evidence that the agent could
        // not choose a disposition: a graceful server shutdown (a deploy
        // restart, a lost process) ended the attempt before the agent
        // finished. The attempt cap counts attempts the agent got to finish,
        // so give the interrupted run the same bounded transient retry any
        // interrupted run gets — the retry keeps the handoff context, so it
        // is still the corrective run — and escalate only once that retry
        // budget is spent or a finished attempt still leaves no disposition.
        // Native-runtime corrective runs have no process-loss retry lane
        // (a graceful shutdown suspends their controller for reattach
        // instead of interrupting them; other native interruptions are
        // reconciled by their own finalizer), so the recovery enqueue
        // returns null for them and they escalate exactly as before.
        if (latestRun?.status === "interrupted") {
          if (await isInvocationBudgetBlocked(issue, agentId)) {
            result.skipped += 1;
            continue;
          }
          const retried = await enqueueStrandedIssueRecovery({
            issueId: issue.id,
            agentId,
            reason: "issue_continuation_needed",
            retryReason: "issue_continuation_needed",
            source: "issue.successful_run_handoff_interrupted_retry",
            retryOfRunId: latestRun.id,
          });
          if (retried) {
            result.successfulRunHandoffRetried += 1;
            result.issueIds.push(issue.id);
            continue;
          }
        }

        // NFM-4279 Layer 2: re-check for a now-valid disposition before
        // escalating. Open executing children mean delegation is still in
        // flight — escalating here re-creates the escalate/unblock loop.
        // NFM-4958 Point B: a corrective run that ended by reasserting
        // in_progress recorded a liveness assertion — skip escalation.
        // NFM-4965: the discharge shape is broader on this corrective-run
        // finish path — a comment-sourced write that did not transition
        // status (e.g. a discharge comment whose field PATCH applied nothing)
        // is also a liveness assertion, not missing state.
        const disposition = decideExhaustedHandoffDisposition({
          hasOpenExecutingChildren: await hasOpenExecutingChildIssues(issue.companyId, issue.id),
          correctiveRunAssertedLiveness: latestRun
            ? await runEndedWithCorrectiveRunDischarge(db, {
              companyId: issue.companyId,
              issueId: issue.id,
              runId: latestRun.id,
            })
            : false,
        });
        if (disposition.kind === "skip") {
          logger.info(
            {
              issueId: issue.id,
              identifier: issue.identifier,
              runId: latestRun?.id ?? null,
              reason: disposition.reason,
            },
            "exhausted successful-run handoff escalation skipped: valid disposition or liveness assertion",
          );
          result.skipped += 1;
          continue;
        }

        const updated = await escalateStrandedAssignedIssue({
          issue,
          previousStatus: "in_progress",
          latestRun,
          recoveryCause: SUCCESSFUL_RUN_MISSING_STATE_REASON,
          successfulRunHandoffEvidence: handoffEvidence,
        });
        if (updated) {
          result.successfulRunHandoffEscalated += 1;
          result.issueIds.push(issue.id);
        } else {
          result.skipped += 1;
        }
        continue;
      }
      if (isSuccessfulInProgressContinuationRun(latestRun)) {
        const successfulRun = latestRun;

        // A child with a live or durable waiting path must get a chance to use
        // the shared workspace. Repeated automatic parent continuations can
        // otherwise reacquire it before the child's resource retry is due.
        // This only gates recovery; explicit messages still follow admission.
        const workspace = parseObject(parseObject(successfulRun.contextSnapshot).paperclipWorkspace);
        if (workspace.mode === "shared_workspace" && (await healthyOpenChildIssues(issue, true)).length > 0) {
          result.productiveContinuationObserved += 1;
          result.skipped += 1;
          continue;
        }

        if (!isProductiveContinuationRun(successfulRun)) {
          result.successfulContinuationObserved += 1;
          result.skipped += 1;
          continue;
        }

        if (isRepeatedProductiveContinuationRecovery(successfulRun)) {
          // GGU-809: skip escalation if the assignee has shown visible progress
          // (comment or attachment) within the exemption window. Falling
          // through here lets the normal continuation-retry path enqueue the
          // next wake, which is the correct behaviour for batch workflows.
          const exempted = await hasRecentVisibleProgress(
            issue.companyId,
            issue.id,
            agentId,
            STRANDED_RECENT_PROGRESS_EXEMPTION_MS,
          );
          if (!exempted) {
            const updated = await escalateStrandedAssignedIssue({
              issue,
              previousStatus: "in_progress",
              latestRun: successfulRun,
              comment:
                "Paperclip automatically retried continuation for this assigned `in_progress` issue and the retry " +
                "made progress, but it still has no live execution path. Moving it to `blocked` so it is visible for intervention.",
            });
            if (updated) {
              result.escalated += 1;
              result.issueIds.push(issue.id);
            } else {
              result.skipped += 1;
            }
            continue;
          }
          result.recentProgressExempted += 1;
        }

        if (await isInvocationBudgetBlocked(issue, agentId)) {
          result.skipped += 1;
          continue;
        }

        // NFM-5137: a future scheduled monitor or a liveness fan-out opt-out
        // already covers this issue — do not seed another continuation wake.
        const coverage = decideContinuationSeedCoverage(issue, new Date());
        if (coverage.kind === "skip") {
          logger.info(
            {
              issueId: issue.id,
              identifier: issue.identifier,
              reason: coverage.reason,
              monitorNextCheckAt: issue.monitorNextCheckAt?.toISOString() ?? null,
              livenessFanoutOptOut: issue.livenessFanoutOptOut ?? null,
            },
            "continuation seed skipped: issue already covered by a live path (issue.productive_terminal_continuation_recovery)",
          );
          result.skipped += 1;
          result.continuationCovered += 1;
          continue;
        }

        const queued = await enqueueStrandedIssueRecovery({
          issueId: issue.id,
          agentId,
          reason: "issue_continuation_needed",
          retryReason: "issue_continuation_needed",
          source: "issue.productive_terminal_continuation_recovery",
          retryOfRunId: successfulRun.id,
        });
        if (queued) {
          result.continuationRequeued += 1;
          result.issueIds.push(issue.id);
        } else {
          result.skipped += 1;
        }
        continue;
      }
      if (isUnsuccessfulTerminalIssueRun(latestRun)) {
        const classification = classifyContinuationFailure(latestRun);

        if (
          classification.errorCode === CONTINUATION_WAITING_ON_REVIEW_ERROR_CODE
        ) {
          const resolved = await resolveContinuationWaitingOnReview(issue);
          if (resolved) {
            result.waitingOnReviewResolved += 1;
            result.issueIds.push(issue.id);
            continue;
          }

          const outcome = await reconcileDispositionRepair(issue, latestRun);
          if (outcome === "queued") {
            result.continuationRequeued += 1;
            result.dispositionRepairRequeued += 1;
            result.issueIds.push(issue.id);
          } else if (outcome === "escalated") {
            result.escalated += 1;
            result.issueIds.push(issue.id);
          } else {
            result.skipped += 1;
          }
          continue;
        }

        if (classification.kind === "non_retryable") {
          // NFM-6224 D3b.1 (hard stop): never escalate/re-block while an
          // execution path bound to the issue exists — the 09:20:40Z re-block
          // fired mid-flight on a live column-bound run (NFM-6222 D3b(c)).
          // Column-based matching per D3a makes this guard see such runs.
          if (await hasActiveExecutionPath(issue.companyId, issue.id, null)) {
            result.skipped += 1;
            continue;
          }

          // NFM-6224 D3b.2: before re-blocking on a stale setup_failed
          // terminal, re-validate the workspace precondition and grant exactly
          // ONE bounded continuation dispatch if it has been repaired. Every
          // other shape, a spent re-check budget, or a still-unavailable
          // workspace fails closed to the ordinary re-block below; the
          // classification table is untouched (setup_failed stays
          // non-retryable).
          if (latestRun && classification.errorCode === "setup_failed") {
            const latestRunContext = parseObject(latestRun.contextSnapshot);
            const recheckAttemptSpent =
              readNonEmptyString(latestRunContext.workspaceRecheckOfRunId) !== null ||
              (await hasWorkspaceRecheckAttempt(issue.companyId, issue.id, latestRun.id));
            const recheckDecision = decideSetupFailedWorkspaceRecheck({
              errorCode: classification.errorCode,
              runError: latestRun.error ?? null,
              boundWorkspaceId: issue.executionWorkspaceId ?? null,
              recheckAttemptSpent,
              workspaceAvailable: await isExecutionWorkspaceBindingAvailable(
                issue.companyId,
                issue.executionWorkspaceId,
              ),
            });
            if (recheckDecision.kind === "enqueue_recheck") {
              const queued = await enqueueStrandedIssueRecovery({
                issueId: issue.id,
                agentId,
                reason: "issue_continuation_needed",
                retryReason: "issue_continuation_needed",
                source: "issue.setup_failed_workspace_recheck",
                // Bounded by the marker: this names the terminal run the
                // second chance was granted against. If the recheck run fails
                // again with the same shape, its own marker puts it back on
                // the fail-closed re-block path — no infinite loops.
                extraContext: { workspaceRecheckOfRunId: latestRun.id },
              });
              if (queued) {
                result.workspaceRecheckEnqueued += 1;
                result.issueIds.push(issue.id);
                continue;
              }
              // Enqueue refused (another authority owns the wake) — fall
              // through to the fail-closed re-block.
            }
          }

          const updated = await escalateStrandedAssignedIssue({
            issue,
            previousStatus: "in_progress",
            latestRun,
            notice: {
              body:
                "Paperclip detected a non-retryable failure on this issue's continuation run " +
                `(\`${classification.errorCode}\`). Skipping automatic retries and moving it to \`blocked\` ` +
                "so it is visible for intervention.",
              title: "Continuation failed",
              tone: "danger",
            },
          });
          if (updated) {
            result.escalated += 1;
            result.issueIds.push(issue.id);
          } else {
            result.skipped += 1;
          }
          continue;
        }

        if (didAutomaticRecoveryFail(latestRun, "issue_continuation_needed")) {
          const { consecutive, latestFinishedAt } =
            await summarizeRecentContinuationRetries(
              issue.companyId,
              issue.id,
              agentId,
              classification.errorCode,
            );
          if (consecutive >= classification.maxAttempts) {
            const attemptCopy =
              consecutive <= 1 ? "" : ` (${consecutive}× attempts)`;
            const updated = await escalateStrandedAssignedIssue({
              issue,
              previousStatus: "in_progress",
              latestRun,
              notice: {
                body:
                  "Paperclip automatically retried continuation for this assigned `in_progress` issue after its live " +
                  `execution disappeared, but it still has no live execution path${attemptCopy}. ` +
                  "Moving it to `blocked` so it is visible for intervention.",
                title: "No live execution path",
                tone: "danger",
              },
            });
            if (updated) {
              result.escalated += 1;
              result.issueIds.push(issue.id);
            } else {
              result.skipped += 1;
            }
            continue;
          }

          if (classification.baseBackoffMs > 0 && latestFinishedAt) {
            const elapsed = Date.now() - latestFinishedAt.getTime();
            const requiredDelay =
              classification.baseBackoffMs *
              Math.pow(2, Math.max(0, consecutive - 1));
            if (elapsed < requiredDelay) {
              result.skipped += 1;
              continue;
            }
          }
        }
      }

      if (await isInvocationBudgetBlocked(issue, agentId)) {
        result.skipped += 1;
        continue;
      }

      const recoveryOutcome: { retryExhausted?: boolean } = {};
      // NFM-5137: a future scheduled monitor or a liveness fan-out opt-out
      // already covers this issue — do not seed another continuation wake.
      const coverage = decideContinuationSeedCoverage(issue, new Date());
      if (coverage.kind === "skip") {
        logger.info(
          {
            issueId: issue.id,
            identifier: issue.identifier,
            reason: coverage.reason,
            monitorNextCheckAt: issue.monitorNextCheckAt?.toISOString() ?? null,
            livenessFanoutOptOut: issue.livenessFanoutOptOut ?? null,
          },
          "continuation seed skipped: issue already covered by a live path (issue.continuation_recovery)",
        );
        result.skipped += 1;
        result.continuationCovered += 1;
        continue;
      }

      const queued = await enqueueStrandedIssueRecovery({
        issueId: issue.id,
        agentId,
        reason: "issue_continuation_needed",
        retryReason: "issue_continuation_needed",
        source: "issue.continuation_recovery",
        retryOfRunId: latestRun?.id ?? issue.checkoutRunId ?? null,
        outcome: recoveryOutcome,
      });
      if (queued) {
        result.continuationRequeued += 1;
        result.issueIds.push(issue.id);
      } else if (
        recoveryOutcome.retryExhausted &&
        !(await hasActiveExecutionPath(issue.companyId, issue.id, null))
      ) {
        // The failed run's bounded transient retries are all spent, so no
        // successor will ever be queued for it. Escalate rather than skip
        // on every sweep forever: the issue would otherwise stay
        // `in_progress` with no run and no path until a person noticed.
        // The live-path re-read guards the `blocked` write against a run or
        // wake that started after the loop's check.
        const updated = await escalateStrandedAssignedIssue({
          issue,
          previousStatus: "in_progress",
          latestRun,
          notice: {
            body:
              "Paperclip retried this issue's run after it ended without finishing, but the bounded retry budget " +
              "is spent and it still has no live execution path. " +
              "Moving it to `blocked` so it is visible for intervention.",
            title: "No live execution path",
            tone: "danger",
          },
        });
        if (updated) {
          result.escalated += 1;
          result.issueIds.push(issue.id);
        } else {
          result.skipped += 1;
        }
      } else {
        result.skipped += 1;
      }
    }

    const orphanBlockerRecovery = await reconcileUnassignedBlockingIssues();
    result.orphanBlockersAssigned = orphanBlockerRecovery.assigned;
    result.skipped += orphanBlockerRecovery.skipped;
    result.issueIds.push(...orphanBlockerRecovery.issueIds);

    const activeRecovery = await reconcileActiveRecoveryActions();
    result.continuationRequeued += activeRecovery.requeued;
    result.escalated += activeRecovery.escalated;
    result.skipped += activeRecovery.skipped;
    result.issueIds.push(...activeRecovery.issueIds);
    result.issueIds = [...new Set(result.issueIds)];

    return result;
  }

  async function collectIssueGraphLivenessFindings() {
    const issueRowsPromise = Promise.resolve(db
      .select({
        id: issues.id,
        companyId: issues.companyId,
        identifier: issues.identifier,
        title: issues.title,
        status: issues.status,
        projectId: issues.projectId,
        goalId: issues.goalId,
        parentId: issues.parentId,
        assigneeAgentId: issues.assigneeAgentId,
        assigneeUserId: issues.assigneeUserId,
        createdByAgentId: issues.createdByAgentId,
        createdByUserId: issues.createdByUserId,
        executionPolicy: issues.executionPolicy,
        executionState: issues.executionState,
        monitorNextCheckAt: issues.monitorNextCheckAt,
        monitorAttemptCount: issues.monitorAttemptCount,
        livenessFanoutOptOut: issues.livenessFanoutOptOut,
      })
      .from(issues)
      .where(
        and(
          isNull(issues.hiddenAt),
          notInArray(issues.originKind, [RECOVERY_ORIGIN_KINDS.issueGraphLivenessEscalation]),
        ),
      ));

    const [
      issueRows,
      relationRows,
      agentRows,
      activeRunRows,
      activeIssueRunRows,
      wakeRows,
      interactionRows,
      approvalRows,
      recoveryIssueRows,
      recoveryActionRows,
    ] = await Promise.all([
      issueRowsPromise,
      db
        .select({
          companyId: issueRelations.companyId,
          blockerIssueId: issueRelations.issueId,
          blockedIssueId: issueRelations.relatedIssueId,
        })
        .from(issueRelations)
        .where(eq(issueRelations.type, "blocks")),
      db
        .select({
          id: agents.id,
          companyId: agents.companyId,
          name: agents.name,
          role: agents.role,
          title: agents.title,
          status: agents.status,
          reportsTo: agents.reportsTo,
        })
        .from(agents),
      db
        .select({
          companyId: heartbeatRuns.companyId,
          agentId: heartbeatRuns.agentId,
          status: heartbeatRuns.status,
          contextSnapshot: heartbeatRuns.contextSnapshot,
        })
        .from(heartbeatRuns)
        .where(inArray(heartbeatRuns.status, [...EXECUTION_PATH_HEARTBEAT_RUN_STATUSES])),
      db
        .select({
          companyId: issues.companyId,
          agentId: heartbeatRuns.agentId,
          status: heartbeatRuns.status,
          issueId: issues.id,
        })
        .from(issues)
        .innerJoin(heartbeatRuns, eq(issues.executionRunId, heartbeatRuns.id))
        .where(
          and(
            isNull(issues.hiddenAt),
            notInArray(issues.originKind, [RECOVERY_ORIGIN_KINDS.issueGraphLivenessEscalation]),
            inArray(heartbeatRuns.status, [...EXECUTION_PATH_HEARTBEAT_RUN_STATUSES]),
          ),
        ),
      db
        .select({
          companyId: agentWakeupRequests.companyId,
          agentId: agentWakeupRequests.agentId,
          status: agentWakeupRequests.status,
          payload: agentWakeupRequests.payload,
        })
        .from(agentWakeupRequests)
        .where(inArray(agentWakeupRequests.status, ["queued", "deferred_issue_execution"])),
      db
        .select({
          companyId: issueThreadInteractions.companyId,
          issueId: issueThreadInteractions.issueId,
          status: issueThreadInteractions.status,
        })
        .from(issueThreadInteractions)
        .where(eq(issueThreadInteractions.status, "pending")),
      db
        .select({
          companyId: issueApprovals.companyId,
          issueId: issueApprovals.issueId,
          status: approvals.status,
        })
        .from(issueApprovals)
        .innerJoin(approvals, eq(issueApprovals.approvalId, approvals.id))
        .where(inArray(approvals.status, ["pending", "revision_requested"])),
      db
        .select({
          companyId: issues.companyId,
          id: issues.id,
          status: issues.status,
          originKind: issues.originKind,
          originId: issues.originId,
        })
        .from(issues)
        .where(
          and(
            isNull(issues.hiddenAt),
            inArray(issues.originKind, [
              STRANDED_ISSUE_RECOVERY_ORIGIN_KIND,
              RECOVERY_ORIGIN_KINDS.issueGraphLivenessEscalation,
            ]),
            notInArray(issues.status, ["done", "cancelled"]),
          ),
        ),
      issueRowsPromise.then((rows) => {
        const issueIdsUnderAnalysis = rows.map((row) => row.id);
        return issueIdsUnderAnalysis.length === 0
          ? []
          : db
            .select({
              companyId: issueRecoveryActions.companyId,
              issueId: issueRecoveryActions.sourceIssueId,
              status: issueRecoveryActions.status,
            })
            .from(issueRecoveryActions)
            .where(
              and(
                inArray(issueRecoveryActions.status, ["active", "escalated"]),
                inArray(issueRecoveryActions.sourceIssueId, issueIdsUnderAnalysis),
              ),
            );
      }),
    ]);

    const openRecoveryIssues = recoveryIssueRows.flatMap((row) => {
      if (row.originKind === RECOVERY_ORIGIN_KINDS.issueGraphLivenessEscalation) {
        const parsed = parseIssueGraphLivenessIncidentKey(row.originId);
        if (!parsed || parsed.companyId !== row.companyId) return [];
        return [
          {
            companyId: row.companyId,
            issueId: parsed.issueId,
            status: row.status,
          },
          {
            companyId: row.companyId,
            issueId: parsed.leafIssueId,
            status: row.status,
          },
        ];
      }

      const issueId = readNonEmptyString(row.originId);
      if (!issueId) return [];
      return [{
        companyId: row.companyId,
        issueId,
        status: row.status,
      }];
    });

    return classifyIssueGraphLiveness({
      issues: issueRows,
      relations: relationRows,
      agents: agentRows,
      activeRuns: activeRunRows.map((row) => ({
        companyId: row.companyId,
        agentId: row.agentId,
        status: row.status,
        issueId: issueIdFromRunContext(row.contextSnapshot),
      })).concat(activeIssueRunRows.map((row) => ({
        companyId: row.companyId,
        agentId: row.agentId,
        status: row.status,
        issueId: row.issueId,
      }))),
      queuedWakeRequests: wakeRows.map((row) => ({
        companyId: row.companyId,
        agentId: row.agentId,
        status: row.status,
        issueId: issueIdFromWakePayload(row.payload),
      })),
      pendingInteractions: interactionRows,
      pendingApprovals: approvalRows,
      openRecoveryIssues: openRecoveryIssues.concat(recoveryActionRows),
      now: new Date(),
    });
  }

  async function findOpenLivenessEscalation(companyId: string, incidentKey: string) {
    return db
      .select()
      .from(issues)
      .where(
        and(
          eq(issues.companyId, companyId),
          eq(issues.originKind, RECOVERY_ORIGIN_KINDS.issueGraphLivenessEscalation),
          eq(issues.originId, incidentKey),
          isNull(issues.hiddenAt),
          notInArray(issues.status, ["done", "cancelled"]),
        ),
      )
      .limit(1)
      .then((rows) => rows[0] ?? null);
  }

  async function findOpenLivenessRecoveryIssueForLeaf(finding: IssueLivenessFinding) {
    const byFingerprint = await db
      .select()
      .from(issues)
      .where(
        and(
          eq(issues.companyId, finding.companyId),
          eq(issues.originKind, RECOVERY_ORIGIN_KINDS.issueGraphLivenessEscalation),
          eq(issues.originFingerprint, livenessRecoveryLeafFingerprint(finding)),
          isNull(issues.hiddenAt),
          notInArray(issues.status, ["done", "cancelled"]),
        ),
      )
      .limit(1)
      .then((rows) => rows[0] ?? null);
    if (byFingerprint) return byFingerprint;

    const leafIssueId = livenessRecoveryLeafIssueId(finding);
    const openRecoveries = await db
      .select()
      .from(issues)
      .where(
        and(
          eq(issues.companyId, finding.companyId),
          eq(issues.originKind, RECOVERY_ORIGIN_KINDS.issueGraphLivenessEscalation),
          isNull(issues.hiddenAt),
          notInArray(issues.status, ["done", "cancelled"]),
        ),
      );
    return openRecoveries.find((row) => {
      const parsed = parseLivenessIncidentKey(row.originId);
      return parsed?.state === finding.state && parsed.leafIssueId === leafIssueId;
    }) ?? null;
  }

  async function removeRecoveryBlockerFromSource(recovery: typeof issues.$inferSelect) {
    const parsed = parseLivenessIncidentKey(recovery.originId);
    if (!parsed) return false;
    const sourceIssue = await db
      .select()
      .from(issues)
      .where(and(eq(issues.companyId, recovery.companyId), eq(issues.id, parsed.issueId)))
      .then((rows) => rows[0] ?? null);
    if (!sourceIssue) return false;

    const blockerIds = await existingBlockerIssueIds(sourceIssue.companyId, sourceIssue.id);
    if (!blockerIds.includes(recovery.id)) return false;
    await issuesSvc.update(sourceIssue.id, {
      blockedByIssueIds: blockerIds.filter((blockerId) => blockerId !== recovery.id),
    });
    return true;
  }

  async function hasActiveRunForIssueId(companyId: string, issueId: string) {
    const [contextRun, issueRun] = await Promise.all([
      db
        .select({ id: heartbeatRuns.id })
        .from(heartbeatRuns)
        .where(
          and(
            eq(heartbeatRuns.companyId, companyId),
            inArray(heartbeatRuns.status, [...EXECUTION_PATH_HEARTBEAT_RUN_STATUSES]),
            sql`(${heartbeatRuns.contextSnapshot}->>'issueId' = ${issueId}
              OR ${heartbeatRuns.contextSnapshot}->>'taskId' = ${issueId})`,
          ),
        )
        .limit(1)
        .then((rows) => rows[0] ?? null),
      db
        .select({ id: heartbeatRuns.id })
        .from(issues)
        .innerJoin(heartbeatRuns, eq(issues.executionRunId, heartbeatRuns.id))
        .where(
          and(
            eq(issues.companyId, companyId),
            eq(issues.id, issueId),
            inArray(heartbeatRuns.status, [...EXECUTION_PATH_HEARTBEAT_RUN_STATUSES]),
          ),
        )
        .limit(1)
        .then((rows) => rows[0] ?? null),
    ]);
    return Boolean(contextRun || issueRun);
  }

async function retireObsoleteLivenessRecoveryIssues(findings: IssueLivenessFinding[]) {
    const currentIncidentKeys = new Set(findings.map((finding) => finding.incidentKey));
    const currentLeafKeys = new Set(
      findings.map((finding) =>
        livenessRecoveryLeafKey(
          finding.companyId,
          finding.state,
          livenessRecoveryLeafIssueId(finding),
        ),
      ),
    );
    const openRecoveries = await db
      .select()
      .from(issues)
      .where(
        and(
          eq(issues.originKind, RECOVERY_ORIGIN_KINDS.issueGraphLivenessEscalation),
          isNull(issues.hiddenAt),
          notInArray(issues.status, ["done", "cancelled"]),
        ),
      );
    const result = {
      retired: 0,
      activeSkipped: 0,
      blockerRelationsRemoved: 0,
      retiredIssueIds: [] as string[],
    };

    for (const recovery of openRecoveries) {
      if (recovery.originId && currentIncidentKeys.has(recovery.originId)) continue;
      const parsed = parseLivenessIncidentKey(recovery.originId);
      if (!parsed) continue;
      if (
        currentLeafKeys.has(
          livenessRecoveryLeafKey(parsed.companyId, parsed.state, parsed.leafIssueId),
        )
      ) {
        continue;
      }
      const sourceIssue = await db
        .select({
          id: issues.id,
          status: issues.status,
        })
        .from(issues)
        .where(and(eq(issues.companyId, parsed.companyId), eq(issues.id, parsed.issueId)))
        .then((rows) => rows[0] ?? null);
      if (sourceIssue && !["done", "cancelled"].includes(sourceIssue.status)) {
        const blockerIds = await existingBlockerIssueIds(parsed.companyId, sourceIssue.id);
        if (blockerIds.includes(recovery.id)) {
          result.activeSkipped += 1;
          continue;
        }
      }
      if (await removeRecoveryBlockerFromSource(recovery)) {
        result.blockerRelationsRemoved += 1;
      }
      if (await hasActiveRunForIssueId(recovery.companyId, recovery.id)) {
        result.activeSkipped += 1;
        continue;
      }
      await issuesSvc.update(recovery.id, { status: "cancelled" });
      result.retired += 1;
      result.retiredIssueIds.push(recovery.id);
    }

    return result;
  }

  async function reconcileResolvedDependencyWakeBackstop(
    opts?: ResolvedDependencyWakeBackstopOptions,
  ) {
    const result = {
      checked: 0,
      healed: 0,
      existingWakeSkipped: 0,
      livePathSkipped: 0,
      interactionSkipped: 0,
      pauseHoldSkipped: 0,
      notReadySkipped: 0,
      candidateLimitSkipped: 0,
      deferredOrFailed: 0,
      enqueueFailed: 0,
      issueIds: [] as string[],
    };

    const source = opts?.source ?? "issue_graph_liveness.backstop";
    const requestedByActorId =
      source === "workspace.finalize"
        ? "heartbeat_finalize"
        : "issue_graph_liveness_backstop";
    const payloadBackstop =
      source === "workspace.finalize"
        ? "workspace_finalize_reconciliation"
        : "issue_graph_liveness_reconciliation";
    const useCursor = !opts?.blockerIssueId;

    const queryCandidates = (afterIssueId: string | null) => {
      const filters = [
        eq(issues.status, "blocked"),
        isNull(issues.conversationAgentId),
        visibleIssueCondition(),
        sql`${issues.assigneeAgentId} is not null`,
      ];
      if (opts?.companyId) filters.push(eq(issues.companyId, opts.companyId));
      if (afterIssueId) filters.push(gt(issues.id, afterIssueId));

      if (opts?.blockerIssueId) {
        filters.push(
          eq(issueRelations.companyId, issues.companyId),
          eq(issueRelations.type, "blocks"),
          eq(issueRelations.issueId, opts.blockerIssueId),
          eq(issueRelations.relatedIssueId, issues.id),
        );
        return db
          .select({
            id: issues.id,
            companyId: issues.companyId,
            identifier: issues.identifier,
            assigneeAgentId: issues.assigneeAgentId,
            blockedTransitionAt: issues.blockedTransitionAt,
            totalCount: sql<number>`count(*) over()::int`,
          })
          .from(issueRelations)
          .innerJoin(issues, eq(issueRelations.relatedIssueId, issues.id))
          .where(and(...filters))
          .orderBy(asc(issues.id))
          .limit(RESOLVED_DEPENDENCY_WAKE_BACKSTOP_CANDIDATE_LIMIT);
      }

      return db
        .select({
          id: issues.id,
          companyId: issues.companyId,
          identifier: issues.identifier,
          assigneeAgentId: issues.assigneeAgentId,
          blockedTransitionAt: issues.blockedTransitionAt,
          totalCount: sql<number>`count(*) over()::int`,
        })
        .from(issues)
        .where(and(...filters))
        .orderBy(asc(issues.id))
        .limit(RESOLVED_DEPENDENCY_WAKE_BACKSTOP_CANDIDATE_LIMIT);
    };

    let candidateRows = await queryCandidates(
      useCursor ? resolvedDependencyWakeBackstopCandidateCursor : null,
    );
    if (
      useCursor &&
      candidateRows.length === 0 &&
      resolvedDependencyWakeBackstopCandidateCursor
    ) {
      resolvedDependencyWakeBackstopCandidateCursor = null;
      candidateRows = await queryCandidates(null);
    }
    const totalCandidateCount = candidateRows[0]?.totalCount ?? 0;
    const candidates = candidateRows.map(
      ({ totalCount: _totalCount, ...candidate }) => candidate,
    );
    result.checked = candidates.length;
    result.candidateLimitSkipped = Math.max(
      0,
      totalCandidateCount - candidates.length,
    );
    const lastCandidate = candidates[candidates.length - 1] ?? null;
    if (useCursor) {
      resolvedDependencyWakeBackstopCandidateCursor =
        result.candidateLimitSkipped > 0 && lastCandidate
          ? lastCandidate.id
          : null;
    }
    if (result.candidateLimitSkipped > 0) {
      logger.warn(
        {
          processed: candidates.length,
          skipped: result.candidateLimitSkipped,
          limit: RESOLVED_DEPENDENCY_WAKE_BACKSTOP_CANDIDATE_LIMIT,
          nextCursor: useCursor
            ? resolvedDependencyWakeBackstopCandidateCursor
            : null,
          source,
          blockerIssueId: opts?.blockerIssueId ?? null,
        },
        "issue graph liveness backstop deferred resolved dependency wake candidates past page limit",
      );
    }

    const candidatesByCompany = new Map<string, typeof candidates>();
    for (const candidate of candidates) {
      const companyCandidates =
        candidatesByCompany.get(candidate.companyId) ?? [];
      companyCandidates.push(candidate);
      candidatesByCompany.set(candidate.companyId, companyCandidates);
    }

    for (const [
      companyId,
      companyCandidates,
    ] of candidatesByCompany.entries()) {
      const readinessMap = await issuesSvc.listDependencyReadiness(
        companyId,
        companyCandidates.map((candidate) => candidate.id),
      );

      for (const candidate of companyCandidates) {
        const agentId = candidate.assigneeAgentId;
        if (!agentId) continue;

        const readiness = readinessMap.get(candidate.id);
        const resolvedBlockerIssueId = readiness?.blockerIssueIds[0] ?? null;
        if (
          !readiness ||
          !readiness.isDependencyReady ||
          readiness.blockerIssueIds.length === 0 ||
          !resolvedBlockerIssueId
        ) {
          result.notReadySkipped += 1;
          continue;
        }

        // Level-triggered dedup: key on the full blocker set (the current ready
        // state), not on any single resolved edge. An older completed per-edge
        // wake for an earlier partial resolution has a different key, so it does
        // not suppress this wake. The shared helper still suppresses a duplicate
        // wake for the SAME ready state, which bounds reconciliation.
        const idempotencyKey = buildIssueBlockersResolvedWakeStateKey({
          dependentIssueId: candidate.id,
          blockerIssueIds: readiness.blockerIssueIds,
          blockedTransitionAt: candidate.blockedTransitionAt,
        });
        const existingWake =
          await findExistingIssueBlockersResolvedWakeForReadyState(db, {
            companyId,
            dependentIssueId: candidate.id,
            blockerIssueIds: readiness.blockerIssueIds,
            blockedTransitionAt: candidate.blockedTransitionAt,
          });
        if (existingWake) {
          result.existingWakeSkipped += 1;
          continue;
        }

        if (
          (await hasActiveExecutionPath(companyId, candidate.id, agentId)) ||
          (await hasQueuedIssueWake(companyId, candidate.id, agentId))
        ) {
          result.livePathSkipped += 1;
          continue;
        }

        if (await hasPendingWakeInteraction(companyId, candidate.id)) {
          result.interactionSkipped += 1;
          continue;
        }

        if (
          await isAutomaticRecoverySuppressedByPauseHold(
            db,
            companyId,
            candidate.id,
            treeControlSvc,
          )
        ) {
          result.pauseHoldSkipped += 1;
          continue;
        }

        try {
          const wake = await deps.enqueueWakeup(agentId, {
            source: "automation",
            triggerDetail: "system",
            reason: ISSUE_BLOCKERS_RESOLVED_WAKE_REASON,
            payload: {
              issueId: candidate.id,
              resolvedBlockerIssueId,
              blockerIssueIds: readiness.blockerIssueIds,
              backstop: payloadBackstop,
            },
            idempotencyKey,
            requestedByActorType: "system",
            requestedByActorId,
            contextSnapshot: {
              issueId: candidate.id,
              taskId: candidate.id,
              wakeReason: ISSUE_BLOCKERS_RESOLVED_WAKE_REASON,
              source,
              resolvedBlockerIssueId,
              blockerIssueIds: readiness.blockerIssueIds,
            },
          });
          if (!wake) {
            // enqueueWakeup returns null for normal deferred/skipped paths
            // such as disabled wake-on-demand or concurrency gating. That is
            // not an enqueue error, but the backstop still did not heal now.
            result.deferredOrFailed += 1;
            continue;
          }

          result.healed += 1;
          result.issueIds.push(candidate.id);

          await logActivity(db, {
            companyId,
            actorType: "system",
            actorId: "issue_graph_liveness_backstop",
            agentId,
            runId: opts?.runId ?? null,
            action: "issue.blockers_resolved_wake_emitted",
            entityType: "issue",
            entityId: candidate.id,
            details: {
              source,
              wakeupRunId: wake.id,
              idempotencyKey,
              resolvedBlockerIssueId,
              blockerIssueIds: readiness.blockerIssueIds,
            },
          });
        } catch (err) {
          result.deferredOrFailed += 1;
          result.enqueueFailed += 1;
          logger.warn(
            { err, issueId: candidate.id, agentId, idempotencyKey, source },
            "failed to enqueue dependency wake from issue graph liveness backstop",
          );
        }
      }
    }

    if (result.healed > 0) {
      logger.warn(
        {
          healed: result.healed,
          issueIds: result.issueIds,
          source,
          blockerIssueId: opts?.blockerIssueId ?? null,
        },
        "issue graph liveness backstop healed resolved blocked dependency wakes",
      );
    }

    return result;
  }

  async function retireDoneLivenessRecoveryBlockers() {
    const closedRecoveries = await db
      .select()
      .from(issues)
      .where(
        and(
          eq(issues.originKind, RECOVERY_ORIGIN_KINDS.issueGraphLivenessEscalation),
          isNull(issues.hiddenAt),
          inArray(issues.status, ["done", "cancelled"]),
        ),
      );

    let blockerRelationsRemoved = 0;
    for (const recovery of closedRecoveries) {
      if (await removeRecoveryBlockerFromSource(recovery)) {
        blockerRelationsRemoved += 1;
      }
    }

    return { blockerRelationsRemoved };
  }


  function normalizeIssueGraphLivenessAutoRecoveryLookbackHours(raw: unknown) {
    const numeric = Math.floor(asNumber(raw, DEFAULT_ISSUE_GRAPH_LIVENESS_AUTO_RECOVERY_LOOKBACK_HOURS));
    return Math.min(
      MAX_ISSUE_GRAPH_LIVENESS_AUTO_RECOVERY_LOOKBACK_HOURS,
      Math.max(MIN_ISSUE_GRAPH_LIVENESS_AUTO_RECOVERY_LOOKBACK_HOURS, numeric),
    );
  }

  function livenessDependencyIssueKey(companyId: string, issueId: string) {
    return `${companyId}:${issueId}`;
  }

  async function loadLivenessDependencyUpdatedAtByIssue(findings: IssueLivenessFinding[]) {
    const issueIds = [
      ...new Set(
        findings.flatMap((finding) => finding.dependencyPath.map((entry) => entry.issueId)),
      ),
    ];
    if (issueIds.length === 0) return new Map<string, Date>();
    const rows = await db
      .select({ id: issues.id, companyId: issues.companyId, updatedAt: issues.updatedAt })
      .from(issues)
      .where(inArray(issues.id, issueIds));
    return new Map(rows.map((row) => [
      livenessDependencyIssueKey(row.companyId, row.id),
      row.updatedAt,
    ]));
  }

  function latestDependencyUpdatedAtForLivenessFinding(
    finding: IssueLivenessFinding,
    updatedAtByIssueKey: Map<string, Date>,
  ) {
    const dependencyIssueIds = [...new Set(finding.dependencyPath.map((entry) => entry.issueId))];
    if (dependencyIssueIds.length === 0) return null;
    const timestamps = dependencyIssueIds.map((issueId) =>
      updatedAtByIssueKey.get(livenessDependencyIssueKey(finding.companyId, issueId)) ?? null
    );
    if (timestamps.some((timestamp) => !timestamp)) return null;
    const [firstTimestamp, ...remainingTimestamps] = timestamps as Date[];
    return remainingTimestamps.reduce((latest, updatedAt) =>
      updatedAt > latest ? updatedAt : latest,
    firstTimestamp!);
  }

  function isLivenessFindingInsideAutoRecoveryLookback(
    finding: IssueLivenessFinding,
    cutoff: Date,
    updatedAtByIssueKey: Map<string, Date>,
  ) {
    const latestUpdatedAt = latestDependencyUpdatedAtForLivenessFinding(finding, updatedAtByIssueKey);
    return Boolean(latestUpdatedAt && latestUpdatedAt >= cutoff);
  }

  async function buildIssueGraphLivenessAutoRecoveryPreview(
    opts?: { lookbackHours?: number; now?: Date },
  ): Promise<IssueGraphLivenessAutoRecoveryPreview> {
    const now = opts?.now ?? new Date();
    const lookbackHours = normalizeIssueGraphLivenessAutoRecoveryLookbackHours(opts?.lookbackHours);
    const cutoff = new Date(now.getTime() - lookbackHours * 60 * 60 * 1000);
    const findings = await collectIssueGraphLivenessFindings();
    const updatedAtByIssueKey = await loadLivenessDependencyUpdatedAtByIssue(findings);
    const issueIds = [...new Set(findings.map((finding) => finding.recoveryIssueId))];
    const recoveryRows = issueIds.length > 0
      ? await db
        .select({ id: issues.id, identifier: issues.identifier, title: issues.title })
        .from(issues)
        .where(inArray(issues.id, issueIds))
      : [];
    const recoveryById = new Map(recoveryRows.map((row) => [row.id, row]));
    const items: IssueGraphLivenessAutoRecoveryPreviewItem[] = [];
    let skippedOutsideLookback = 0;

    for (const finding of findings) {
      const latestDependencyUpdatedAt = latestDependencyUpdatedAtForLivenessFinding(
        finding,
        updatedAtByIssueKey,
      );
      if (!latestDependencyUpdatedAt || latestDependencyUpdatedAt < cutoff) {
        skippedOutsideLookback += 1;
        continue;
      }
      const recoveryIssue = recoveryById.get(finding.recoveryIssueId);
      items.push({
        issueId: finding.issueId,
        identifier: finding.identifier,
        title: finding.dependencyPath[0]?.title ?? finding.identifier ?? finding.issueId,
        state: finding.state,
        severity: finding.severity,
        reason: finding.reason,
        recoveryIssueId: finding.recoveryIssueId,
        recoveryIdentifier: recoveryIssue?.identifier ?? null,
        recoveryTitle: recoveryIssue?.title ?? null,
        recommendedOwnerAgentId: finding.recommendedOwnerAgentId,
        incidentKey: finding.incidentKey,
        latestDependencyUpdatedAt: latestDependencyUpdatedAt.toISOString(),
        dependencyPath: finding.dependencyPath,
      });
    }

    return {
      lookbackHours,
      cutoff: cutoff.toISOString(),
      generatedAt: now.toISOString(),
      findings: findings.length,
      recoverableFindings: items.length,
      skippedOutsideLookback,
      items,
    };
  }

  async function resolveEscalationOwnerAgentId(
    finding: IssueLivenessFinding,
    issue: typeof issues.$inferSelect,
  ) {
    const detailedCandidates = finding.recommendedOwnerCandidates.length > 0
      ? finding.recommendedOwnerCandidates
      : finding.recommendedOwnerCandidateAgentIds.map((agentId) => ({
        agentId,
        reason: "ordered_invokable_fallback" as const,
        sourceIssueId: finding.recoveryIssueId,
      }));
    const seenCandidates = new Set<string>();
    const candidates = detailedCandidates.filter((candidate) => {
      if (seenCandidates.has(candidate.agentId)) return false;
      seenCandidates.add(candidate.agentId);
      return true;
    });
    const budgetBlockedCandidateAgentIds: string[] = [];

    for (const candidate of candidates) {
      const budgetBlock = await budgets.getInvocationBlock(issue.companyId, candidate.agentId, {
        issueId: issue.id,
        projectId: issue.projectId,
      });
      if (!budgetBlock) {
        return {
          agentId: candidate.agentId,
          reason: candidate.reason,
          sourceIssueId: candidate.sourceIssueId,
          candidateAgentIds: candidates.map((entry) => entry.agentId),
          candidateReasons: candidates.map((entry) => ({
            agentId: entry.agentId,
            reason: entry.reason,
            sourceIssueId: entry.sourceIssueId,
          })),
          budgetBlockedCandidateAgentIds,
        };
      }
      budgetBlockedCandidateAgentIds.push(candidate.agentId);
    }

    return null;
  }

  function shouldReuseRecoveryExecutionWorkspace(input: {
    finding: IssueLivenessFinding;
    recoveryIssue: typeof issues.$inferSelect;
    ownerAgentId: string;
  }) {
    if (input.finding.recoveryIssueId === input.finding.issueId) return false;
    return input.recoveryIssue.assigneeAgentId === input.ownerAgentId;
  }

  async function ensureIssueBlockedByEscalation(input: {
    issue: typeof issues.$inferSelect;
    escalationIssueId: string;
    finding: IssueLivenessFinding;
    runId?: string | null;
  }) {
    const blockerIds = await existingBlockerIssueIds(input.issue.companyId, input.issue.id);
    const nextBlockerIds = [...new Set([...blockerIds, input.escalationIssueId])];
    const isAlreadyBlockedByEscalation = blockerIds.includes(input.escalationIssueId);
    const isAlreadyBlocked = input.issue.status === "blocked";
    if (isAlreadyBlockedByEscalation && isAlreadyBlocked) {
      return input.issue;
    }

    const update: Partial<typeof issues.$inferInsert> & { blockedByIssueIds: string[] } = {
      blockedByIssueIds: nextBlockerIds,
    };
    if (!isAlreadyBlocked) {
      update.status = "blocked";
    }

    const updated = await issuesSvc.update(input.issue.id, update);
    if (!updated) return null;

    await logActivity(db, {
      companyId: input.issue.companyId,
      actorType: "system",
      actorId: "system",
      agentId: null,
      runId: input.runId ?? null,
      action: "issue.blockers.updated",
      entityType: "issue",
      entityId: input.issue.id,
      details: {
        source: "recovery.reconcile_issue_graph_liveness",
        incidentKey: input.finding.incidentKey,
        findingState: input.finding.state,
        blockerIssueIds: nextBlockerIds,
        escalationIssueId: input.escalationIssueId,
        status: update.status ?? input.issue.status,
        previousStatus: input.issue.status,
      },
    });

    return updated;
  }

  type IssueGraphLivenessEscalationOutcome =
    | { kind: "skipped"; reason?: "pause_hold" | "paused_source_assignee" | "rearm_cooldown" }
    | { kind: "existing"; escalationIssueId: string }
    | { kind: "created"; escalationIssueId: string }
    | { kind: "reopened"; escalationIssueId: string };

  // NFM-4798 (B): mirror of the open-escalation lookups restricted to `done`.
  // Only `done` (an owner's explicit closure) is re-armable — `cancelled` is
  // what the retire sweeper uses for obsolete recoveries, and re-opening those
  // would fight it.
  async function findClosedLivenessEscalationForRearm(
    companyId: string,
    incidentKey: string,
    finding: IssueLivenessFinding,
  ) {
    const byIncidentKey = await db
      .select()
      .from(issues)
      .where(
        and(
          eq(issues.companyId, companyId),
          eq(issues.originKind, RECOVERY_ORIGIN_KINDS.issueGraphLivenessEscalation),
          eq(issues.originId, incidentKey),
          eq(issues.status, "done"),
          isNull(issues.hiddenAt),
        ),
      )
      .orderBy(desc(issues.updatedAt))
      .limit(1)
      .then((rows) => rows[0] ?? null);
    if (byIncidentKey) return byIncidentKey;

    return db
      .select()
      .from(issues)
      .where(
        and(
          eq(issues.companyId, companyId),
          eq(issues.originKind, RECOVERY_ORIGIN_KINDS.issueGraphLivenessEscalation),
          eq(issues.originFingerprint, livenessRecoveryLeafFingerprint(finding)),
          eq(issues.status, "done"),
          isNull(issues.hiddenAt),
        ),
      )
      .orderBy(desc(issues.updatedAt))
      .limit(1)
      .then((rows) => rows[0] ?? null);
  }

  async function createIssueGraphLivenessEscalation(input: {
    finding: IssueLivenessFinding;
    runId?: string | null;
  }): Promise<IssueGraphLivenessEscalationOutcome> {
    const issue = await db
      .select()
      .from(issues)
      .where(eq(issues.id, input.finding.issueId))
      .then((rows) => rows[0] ?? null);
    if (!issue || issue.companyId !== input.finding.companyId) return { kind: "skipped" as const };
    if (await isAutomaticRecoverySuppressedByPauseHold(db, issue.companyId, issue.id, treeControlSvc)) {
      return { kind: "skipped" as const, reason: "pause_hold" as const };
    }

    const recoveryIssue = await db
      .select()
      .from(issues)
      .where(and(eq(issues.id, input.finding.recoveryIssueId), eq(issues.companyId, issue.companyId)))
      .then((rows) => rows[0] ?? null);
    if (!recoveryIssue) return { kind: "skipped" as const };

    const existing =
      await findOpenLivenessEscalation(issue.companyId, input.finding.incidentKey) ??
      await findOpenLivenessRecoveryIssueForLeaf(input.finding);
    if (existing) {
      await ensureIssueBlockedByEscalation({
        issue,
        escalationIssueId: existing.id,
        finding: input.finding,
        runId: input.runId ?? null,
      });
      return { kind: "existing" as const, escalationIssueId: existing.id };
    }

    // NFM-4798 (A): a paused source-issue owner cannot clear the invariant, and
    // the agent auth boundary means no other agent can patch the source issue
    // either. Arming here would only mint wake-and-discharge cycles; the next
    // scan re-arms once the owner unpauses (their resumed activity refreshes
    // the dependency updatedAt values the lookback gate reads).
    const sourceAssignee = issue.assigneeAgentId ? await getAgent(issue.assigneeAgentId) : null;
    if (sourceAssignee?.status === "paused") {
      logger.info(
        {
          incidentKey: input.finding.incidentKey,
          findingState: input.finding.state,
          sourceIssueId: issue.id,
          sourceAssigneeAgentId: issue.assigneeAgentId,
        },
        "liveness escalation suppressed: source issue assignee is paused",
      );
      return { kind: "skipped", reason: "paused_source_assignee" };
    }

    // NFM-4798 (B): bound same-invariant re-fires to a single escalation issue.
    // If the invariant still holds after an owner closed the previous
    // escalation `done`, stay quiet for the cooldown window, then re-arm that
    // same issue instead of minting a new one.
    const closedEscalation = await findClosedLivenessEscalationForRearm(
      issue.companyId,
      input.finding.incidentKey,
      input.finding,
    );
    if (closedEscalation) {
      const closedForMs = Date.now() - closedEscalation.updatedAt.getTime();
      if (closedForMs < LIVENESS_ESCALATION_REARM_COOLDOWN_MS) {
        return { kind: "skipped", reason: "rearm_cooldown" };
      }

      let reopened: typeof issues.$inferSelect | null;
      try {
        reopened = await issuesSvc.update(closedEscalation.id, { status: "todo" });
      } catch (error) {
        if (!isUniqueLivenessRecoveryConflict(error)) throw error;
        const raced =
          await findOpenLivenessEscalation(issue.companyId, input.finding.incidentKey) ??
          await findOpenLivenessRecoveryIssueForLeaf(input.finding);
        if (!raced) throw error;
        return { kind: "existing", escalationIssueId: raced.id };
      }
      if (reopened) {
        await ensureIssueBlockedByEscalation({
          issue,
          escalationIssueId: reopened.id,
          finding: input.finding,
          runId: input.runId ?? null,
        });

        await issuesSvc.addComment(
          reopened.id,
          [
            "Paperclip re-armed this liveness escalation because the detected invariant is still present after this issue was closed as `done`.",
            "",
            `- Incident key: \`${input.finding.incidentKey}\``,
            `- Finding: \`${input.finding.state}\``,
            `- Reason: ${input.finding.reason}`,
            "",
            "No new escalation issue was created (NFM-4798). The previous closure did not clear the invariant: remove the offending blocker from the source issue's blocker list, or record an intentional manual resolution and keep this issue open until the graph is clean.",
          ].join("\n"),
          { runId: input.runId ?? null },
        );

        await logActivity(db, {
          companyId: issue.companyId,
          actorType: "system",
          actorId: "system",
          agentId: reopened.assigneeAgentId,
          runId: input.runId ?? null,
          action: "issue.harness_liveness_escalation_rearmed",
          entityType: "issue",
          entityId: reopened.id,
          details: {
            source: "recovery.reconcile_issue_graph_liveness",
            incidentKey: input.finding.incidentKey,
            findingState: input.finding.state,
            sourceIssueId: issue.id,
            escalationIssueId: reopened.id,
            closedForMs,
          },
        });

        logger.warn({
          incidentKey: input.finding.incidentKey,
          findingState: input.finding.state,
          sourceIssueId: issue.id,
          escalationIssueId: reopened.id,
          closedForMs,
        }, "re-armed closed liveness escalation instead of creating a new issue");

        // Deliberately no enqueueWakeup here: the reopened issue is `todo` with
        // an assignee, so the stranded-issue reconcile dispatch owns waking its
        // owner (with its budget/invokability guards) instead of this scan.
        return { kind: "reopened", escalationIssueId: reopened.id };
      }
      // The closed escalation changed underneath us (concurrent status flip);
      // fall through to the normal create path.
    }

    const ownerSelection = await resolveEscalationOwnerAgentId(input.finding, recoveryIssue);
    if (!ownerSelection) return { kind: "skipped" as const };
    const reuseRecoveryExecutionWorkspace = shouldReuseRecoveryExecutionWorkspace({
      finding: input.finding,
      recoveryIssue,
      ownerAgentId: ownerSelection.agentId,
    });

    let escalation: Awaited<ReturnType<typeof issuesSvc.create>>;
    try {
      escalation = await issuesSvc.create(issue.companyId, {
        title: `Unblock liveness incident for ${issue.identifier ?? issue.id}`,
        description: buildLivenessEscalationDescription(input.finding),
        status: "todo",
        priority: "high",
        parentId: recoveryIssue.id,
        projectId: recoveryIssue.projectId,
        goalId: recoveryIssue.goalId,
        assigneeAgentId: ownerSelection.agentId,
        assigneeAdapterOverrides: recoveryAssigneeAdapterOverrides("status_only"),
        originKind: RECOVERY_ORIGIN_KINDS.issueGraphLivenessEscalation,
        originId: input.finding.incidentKey,
        originFingerprint: livenessRecoveryLeafFingerprint(input.finding),
        billingCode: recoveryIssue.billingCode,
        ...(reuseRecoveryExecutionWorkspace
          ? { inheritExecutionWorkspaceFromIssueId: recoveryIssue.id }
          : {
            executionWorkspaceId: null,
            executionWorkspacePreference: null,
            executionWorkspaceSettings: null,
          }),
      });
    } catch (error) {
      if (!isUniqueLivenessRecoveryConflict(error)) throw error;
      const raced =
        await findOpenLivenessEscalation(issue.companyId, input.finding.incidentKey) ??
        await findOpenLivenessRecoveryIssueForLeaf(input.finding);
      if (!raced) throw error;
      await ensureIssueBlockedByEscalation({
        issue,
        escalationIssueId: raced.id,
        finding: input.finding,
        runId: input.runId ?? null,
      });
      return { kind: "existing" as const, escalationIssueId: raced.id };
    }

    await ensureIssueBlockedByEscalation({
      issue,
      escalationIssueId: escalation.id,
      finding: input.finding,
      runId: input.runId ?? null,
    });

    await issuesSvc.addComment(
      issue.id,
      buildLivenessOriginalIssueComment(input.finding, escalation),
      { runId: input.runId ?? null },
    );

    await logActivity(db, {
      companyId: issue.companyId,
      actorType: "system",
      actorId: "system",
      agentId: ownerSelection.agentId,
      runId: input.runId ?? null,
      action: "issue.harness_liveness_escalation_created",
      entityType: "issue",
      entityId: escalation.id,
      details: {
        source: "recovery.reconcile_issue_graph_liveness",
        incidentKey: input.finding.incidentKey,
        findingState: input.finding.state,
        sourceIssueId: issue.id,
        sourceIdentifier: issue.identifier,
        recoveryIssueId: recoveryIssue.id,
        recoveryIdentifier: recoveryIssue.identifier,
        escalationIssueId: escalation.id,
        escalationIdentifier: escalation.identifier,
        dependencyPath: input.finding.dependencyPath,
        ownerSelection: {
          selectedAgentId: ownerSelection.agentId,
          selectedReason: ownerSelection.reason,
          selectedSourceIssueId: ownerSelection.sourceIssueId,
          candidateAgentIds: ownerSelection.candidateAgentIds,
          candidateReasons: ownerSelection.candidateReasons,
          budgetBlockedCandidateAgentIds: ownerSelection.budgetBlockedCandidateAgentIds,
        },
        workspaceSelection: {
          reuseRecoveryExecutionWorkspace,
          inheritedExecutionWorkspaceFromIssueId: reuseRecoveryExecutionWorkspace ? recoveryIssue.id : null,
          projectWorkspaceSourceIssueId: recoveryIssue.id,
        },
      },
    });

    const wake = await deps.enqueueWakeup(ownerSelection.agentId, {
      source: "assignment",
      triggerDetail: "system",
      reason: "issue_assigned",
      payload: withRecoveryModelProfileHint({
        issueId: escalation.id,
        sourceIssueId: issue.id,
        recoveryIssueId: recoveryIssue.id,
        incidentKey: input.finding.incidentKey,
      }, "status_only"),
      requestedByActorType: "system",
      requestedByActorId: null,
      contextSnapshot: withRecoveryModelProfileHint({
        issueId: escalation.id,
        taskId: escalation.id,
        wakeReason: "issue_assigned",
        source: RECOVERY_ORIGIN_KINDS.issueGraphLivenessEscalation,
        sourceIssueId: issue.id,
        recoveryIssueId: recoveryIssue.id,
        incidentKey: input.finding.incidentKey,
      }, "status_only"),
    });

    logger.warn({
      incidentKey: input.finding.incidentKey,
      findingState: input.finding.state,
      sourceIssueId: issue.id,
      recoveryIssueId: recoveryIssue.id,
      escalationIssueId: escalation.id,
      ownerAgentId: ownerSelection.agentId,
      ownerSelectionReason: ownerSelection.reason,
      wakeupRunId: wake?.id ?? null,
    }, "created issue graph liveness escalation");

    return { kind: "created" as const, escalationIssueId: escalation.id };
  }

  async function reconcileIssueGraphLiveness(opts?: {
    runId?: string | null;
    force?: boolean;
    lookbackHours?: number;
  }) {
    const findings = await collectIssueGraphLivenessFindings();
    const experimentalSettings = await instanceSettings.getExperimental();
    const autoRecoveryEnabled = asBoolean(
      experimentalSettings.enableIssueGraphLivenessAutoRecovery,
      true,
    ) || opts?.force === true;
    const lookbackHours = normalizeIssueGraphLivenessAutoRecoveryLookbackHours(
      opts?.lookbackHours ?? experimentalSettings.issueGraphLivenessAutoRecoveryLookbackHours,
    );
    const now = new Date();
    const cutoff = new Date(now.getTime() - lookbackHours * 60 * 60 * 1000);
    const obsoleteRecoveryCleanup = await retireObsoleteLivenessRecoveryIssues(findings);
    const doneRecoveryBlockerCleanup = await retireDoneLivenessRecoveryBlockers();
    const updatedAtByIssueKey = await loadLivenessDependencyUpdatedAtByIssue(findings);
    const result = {
      findings: findings.length,
      autoRecoveryEnabled,
      lookbackHours,
      cutoff: cutoff.toISOString(),
      escalationsCreated: 0,
      existingEscalations: 0,
      reopenedEscalations: 0,
      skipped: 0,
      skippedAutoRecoveryDisabled: 0,
      skippedOutsideLookback: 0,
      skippedPausedSourceOwner: 0,
      skippedRearmCooldown: 0,
      obsoleteRecoveriesRetired: obsoleteRecoveryCleanup.retired,
      obsoleteRecoveriesActiveSkipped: obsoleteRecoveryCleanup.activeSkipped,
      obsoleteRecoveryBlockerRelationsRemoved: obsoleteRecoveryCleanup.blockerRelationsRemoved,
      doneRecoveryBlockerRelationsRemoved: doneRecoveryBlockerCleanup.blockerRelationsRemoved,
      issueIds: [] as string[],
      escalationIssueIds: [] as string[],
      retiredRecoveryIssueIds: obsoleteRecoveryCleanup.retiredIssueIds,
    };

    if (!autoRecoveryEnabled) {
      result.skippedAutoRecoveryDisabled = findings.length;
      return result;
    }

    for (const finding of findings) {
      if (!isLivenessFindingInsideAutoRecoveryLookback(finding, cutoff, updatedAtByIssueKey)) {
        result.skippedOutsideLookback += 1;
        result.skipped += 1;
        continue;
      }
      const escalation = await createIssueGraphLivenessEscalation({
        finding,
        runId: opts?.runId ?? null,
      });
      if (escalation.kind === "created") {
        result.escalationsCreated += 1;
        result.issueIds.push(finding.issueId);
        result.escalationIssueIds.push(escalation.escalationIssueId);
      } else if (escalation.kind === "existing") {
        result.existingEscalations += 1;
        result.issueIds.push(finding.issueId);
        result.escalationIssueIds.push(escalation.escalationIssueId);
      } else if (escalation.kind === "reopened") {
        result.reopenedEscalations += 1;
        result.issueIds.push(finding.issueId);
        result.escalationIssueIds.push(escalation.escalationIssueId);
      } else {
        result.skipped += 1;
        if (escalation.reason === "paused_source_assignee") result.skippedPausedSourceOwner += 1;
        if (escalation.reason === "rearm_cooldown") result.skippedRearmCooldown += 1;
      }
    }

    return result;
  }

  function readRecoveryTimerIntervalMs(raw: unknown, fallback: number) {
    return Math.max(1, Math.floor(asNumber(raw, fallback)));
  }

  // Backstop reconciler: terminalizes a "running" run that can no longer reach a
  // terminal status on its own. The run finalizer writes the terminal status in
  // a step that is separate from the agent status=done PATCH. When the teardown
  // stops between the two steps, heartbeat_runs.status stays "running" forever.
  // The UI reads liveness from that row, so the task shows "Live" forever. This
  // function forces the run to a terminal status and records a run event, so the
  // state is auditable. It never overwrites a status that another path already
  // made terminal.
  //
  // A live controller lease owns execution and finalization across server
  // processes. Only after that ownership ends can either authority below
  // terminalize the run:
  //
  // - Issue-terminal authority: the run's issue already reached a terminal
  //   status (done or cancelled), but the run row is still "running". A healthy
  //   run always terminalizes its own row before or just after the issue reaches
  //   a terminal status, so a lasting "running" row under a terminal issue is
  //   orphaned. This authority does not depend on process death. It is the only
  //   authority that catches the reuse-lease path: the release stops the sandbox
  //   but keeps the server process alive, so the in-memory handle and the
  //   recorded pid can both persist.
  // - Process-death authority: the run has no in-memory handle and its recorded
  //   process and process group are both gone. This catches a hard server crash
  //   that skipped the graceful teardown, even when the issue is not terminal.
  async function terminalizeOrphanedRunningRun(
    run: typeof heartbeatRuns.$inferSelect,
    options?: {
      // The terminal run status implied by a referencing issue. The caller
      // passes it when it already knows the issue that holds the run in a lock
      // column. It maps issue "done" to "succeeded" and issue "cancelled" to
      // "cancelled". A null value means the referencing issue is not terminal.
      referencingIssueTerminalStatus?: "succeeded" | "cancelled" | null;
      // True when an active (non-terminal) issue still holds this run in a lock
      // column. The run is live for that active issue, so the caller forbids the
      // issue-terminal authority. This flag also suppresses the context-snapshot
      // fallback below. Without it, a terminal issue named in the run context
      // snapshot would still terminalize the shared run and defeat the guard.
      runReferencedByActiveIssue?: boolean;
    },
  ): Promise<{ terminalized: boolean; status: string }> {
    // Act only on a run in "running" status. A "queued" run has no process yet,
    // and a "scheduled_retry" run has no process on purpose because it waits to
    // retry. Neither is orphaned, so this function must not terminalize them.
    if (run.status !== "running")
      return { terminalized: false, status: run.status };
    // Authentication failure does not prove the retained provider stopped.
    // PID observations and task status edits cannot resolve its ownership.
    if (isNativeRunnerOwnershipHeld(run))
      return { terminalized: false, status: run.status };

    // Another controller may own a sandbox run whose PID has no meaning on
    // this host. Its live lease owns both execution and finalization, even if
    // the issue is already terminal or this process has no in-memory handle.
    if (await hasLiveLegacyController(db, run))
      return { terminalized: false, status: run.status };

    const pid = run.processPid ?? null;
    const processGroupId = run.processGroupId ?? null;

    // Issue-terminal authority. When the run's issue is terminal, the run row is
    // orphaned regardless of process or handle state. Prefer the referencing
    // issue status that the caller passed, because a lock column is the direct
    // link from the stuck "Live" issue to this run. Fall back to the issue id in
    // the run context snapshot when the caller passed nothing. Skip the fallback
    // when an active issue still references the run. The run is live for that
    // active issue, so a terminal issue named in the context snapshot must not
    // terminalize it.
    const runContext = parseObject(run.contextSnapshot);
    const isTerminalSessionGoalControl =
      runContext.resumeIntent === true &&
      readNonEmptyString(runContext.goalControlRequestId) !== null;
    let issueTerminalStatus: "succeeded" | "cancelled" | null =
      isTerminalSessionGoalControl
        ? null
        : (options?.referencingIssueTerminalStatus ?? null);
    const issueId = issueIdFromRunContext(run.contextSnapshot);
    if (
      !isTerminalSessionGoalControl &&
      !issueTerminalStatus &&
      !options?.runReferencedByActiveIssue &&
      issueId
    ) {
      const issueStatus = await db
        .select({ status: issues.status })
        .from(issues)
        .where(eq(issues.id, issueId))
        .then((rows) => rows[0]?.status ?? null);
      if (issueStatus === "done") issueTerminalStatus = "succeeded";
      else if (issueStatus === "cancelled") issueTerminalStatus = "cancelled";
    }

    // Process-death authority. The run is live while either its adapter process
    // or the enclosing heartbeat execution/finalization still owns it. Check
    // that full in-process lifecycle first, then the recorded pid and process
    // group. Require recorded process metadata, so this authority never fires
    // on a run that has not yet stored its pid.
    let processGone = false;
    const hasLiveExecution =
      deps.liveRunExecutions?.has(run.id) ?? runningProcesses.has(run.id);
    if (!hasLiveExecution) {
      if (typeof pid === "number" || typeof processGroupId === "number") {
        const processAlive =
          (typeof pid === "number" && isPidAlive(pid)) ||
          (typeof processGroupId === "number" &&
            isProcessGroupAlive(processGroupId));
        processGone = !processAlive;
      }
    }

    // Neither authority applies. The run is still live, so leave it alone.
    if (!issueTerminalStatus && !processGone) {
      return { terminalized: false, status: run.status };
    }

    const authority = issueTerminalStatus ? "issue_terminal" : "process_gone";
    const terminalStatus = issueTerminalStatus ?? "interrupted";
    const errorCode = issueTerminalStatus
      ? "orphaned_running_run_issue_terminal"
      : "orphaned_running_run";
    const message =
      authority === "issue_terminal"
        ? "run terminalized by recovery backstop: issue reached a terminal status while heartbeat_runs.status stayed live"
        : "run terminalized by recovery backstop: process and sandbox gone while heartbeat_runs.status stayed live";

    await deps.beforeOrphanedRunTerminalWrite?.(run.id);
    const now = new Date();
    const updated = await db
      .update(heartbeatRuns)
      .set({
        status: terminalStatus,
        finishedAt: run.finishedAt ?? now,
        error: run.error ?? (terminalStatus === "interrupted" ? message : null),
        errorCode:
          run.errorCode ??
          (terminalStatus === "interrupted" ? errorCode : null),
        updatedAt: now,
      })
      .where(
        and(
          eq(heartbeatRuns.id, run.id),
          eq(heartbeatRuns.status, "running"),
          eq(heartbeatRuns.runtimeMode, run.runtimeMode),
          nativeRunnerOwnershipNotHeldCondition(),
          // Provider exit is expected while the native coordinator resumes a
          // session or copies its completed workspace back. The coordinator
          // owns those retries, including expired leases and future attempts.
          // Check at the write so a newly recorded result cannot be orphaned
          // using the earlier liveness snapshot. Terminal issue status remains
          // the stronger authority.
          !issueTerminalStatus && run.runtimeMode === "native"
            ? notExists(db.select({ runId: nativeRunFinalizations.runId })
                .from(nativeRunFinalizations).where(and(
                  eq(nativeRunFinalizations.runId, heartbeatRuns.id),
                  eq(nativeRunFinalizations.companyId, heartbeatRuns.companyId),
                  or(
                    and(
                      isNotNull(nativeRunFinalizations.resultId),
                      inArray(nativeRunFinalizations.phase, [
                        "observed", "workspace_finalizing", "ready_for_assessment",
                        "arbitrating", "retryable_failure",
                      ]),
                    ),
                    and(
                      isNull(nativeRunFinalizations.resultId),
                      or(
                        eq(nativeRunFinalizations.phase, "retryable_failure"),
                        and(eq(nativeRunFinalizations.phase, "observed"), gt(nativeRunFinalizations.attempt, 0)),
                      ),
                    ),
                  ),
                )))
            : undefined,
          // Recheck ownership in the write: a controller can renew or claim
          // the run after the liveness read. An old snapshot cannot end a new
          // controller's run, even if that controller's lease later expires.
          run.runtimeMode === "legacy"
            ? and(
                run.controllerBootId
                  ? eq(heartbeatRuns.controllerBootId, run.controllerBootId)
                  : isNull(heartbeatRuns.controllerBootId),
                or(
                  isNull(heartbeatRuns.controllerBootId),
                  sql`${heartbeatRuns.controllerLeaseExpiresAt} <= clock_timestamp()`,
                ),
              )
            : undefined,
        ),
      )
      .returning()
      .then((rows) => rows[0] ?? null);
    if (!updated) {
      // Another path finalized the run between the read and this write. Keep
      // that terminal outcome authoritative.
      const [current] = await db
        .select({ status: heartbeatRuns.status })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, run.id));
      return { terminalized: false, status: current?.status ?? run.status };
    }

    // Telemetry is best-effort background work; it must not delay clearing
    // the stale lock below, so fire it and do not await it.
    void emitAgentTaskRun(db, updated);
    runningProcesses.delete(run.id);
    // The run update above already committed the terminal status. The audit
    // event is best-effort: if the insert fails, the caller must still treat
    // the run as terminalized and clear the lock in the same sweep. So catch
    // the failure, log it, and continue. A thrown error here would abort the
    // sweep and leave the stale lock in place.
    try {
      await appendRecoveryRunEvent(updated, {
        level: "warn",
        message,
        payload: {
          source: "recovery.sweep_stale_issue_locks",
          authority,
          previousStatus: run.status,
          terminalStatus,
          ...(issueId ? { issueId } : {}),
          pid,
          processGroupId,
        },
      });
    } catch (error) {
      logger.error(
        { err: error, runId: run.id, previousStatus: run.status },
        "failed to append recovery run event after terminalizing orphaned run; run stays terminal and the sweep clears the lock",
      );
    }
    logger.warn(
      {
        runId: run.id,
        authority,
        previousStatus: run.status,
        terminalStatus,
        issueId,
        pid,
        processGroupId,
      },
      "terminalized orphaned running heartbeat run in stale-lock sweep",
    );
    return { terminalized: true, status: updated.status };
  }

  // NFM-6244 queued-run backstop. A run can die in "queued" — armed but never
  // dispatched, for example when an engine outage stops the process between
  // the arming write and the dispatch. Every reap path keys on a "running" or
  // terminal row, so a queued zombie holding an issue lock column blocks that
  // issue forever, and an engine restart does not clear it (the startup reap
  // uses the same criteria). Durable death evidence for a queued run: it
  // never started, recorded no process or controller boot, and no pending
  // wake entry can still dispatch it (NFM-5747 exactly-once). The pre-boot
  // age requirement bounds the authority to runs that survived a boot without
  // ever being dispatched; a queued run created after boot is a fresh queue
  // entry the dispatcher may still claim. Like the running-run backstop
  // above, it only acts on runs the sweep reached through an issue lock
  // column — never on a global scan of queued runs.
  async function terminalizeOrphanedQueuedRun(
    run: typeof heartbeatRuns.$inferSelect,
  ): Promise<{ terminalized: boolean; status: string }> {
    if (run.status !== "queued")
      return { terminalized: false, status: run.status };
    const processBootAt = deps.processBootAt ?? null;
    // Fail closed: without a boot reference the pre-boot death evidence is
    // unverifiable, so this authority must not fire.
    if (!processBootAt) return { terminalized: false, status: run.status };
    const hasDispatchEvidence =
      run.startedAt !== null ||
      run.processPid !== null ||
      run.processGroupId !== null ||
      run.controllerBootId !== null;
    if (hasDispatchEvidence) return { terminalized: false, status: run.status };
    if (!(run.createdAt < processBootAt))
      return { terminalized: false, status: run.status };
    // A pending wake row whose runId points at this run can still dispatch
    // it. Check the same pending set the wake-queue recovery consults.
    const pendingWake = await db
      .select({ id: agentWakeupRequests.id })
      .from(agentWakeupRequests)
      .where(
        and(
          eq(agentWakeupRequests.runId, run.id),
          inArray(agentWakeupRequests.status, [
            "queued",
            "claimed",
            "deferred_issue_execution",
          ]),
        ),
      )
      .limit(1);
    if (pendingWake.length > 0)
      return { terminalized: false, status: run.status };

    const message =
      "run terminalized by recovery backstop: queued run predates the current engine boot and was never dispatched";
    await deps.beforeOrphanedRunTerminalWrite?.(run.id);
    const now = new Date();
    // Compare-and-set the full death evidence: a dispatch that starts between
    // the read above and this write records startedAt or a pid, and this
    // write must lose to it.
    const updated = await db
      .update(heartbeatRuns)
      .set({
        status: "interrupted",
        finishedAt: run.finishedAt ?? now,
        error: run.error ?? message,
        errorCode: run.errorCode ?? "orphaned_queued_run",
        updatedAt: now,
      })
      .where(
        and(
          eq(heartbeatRuns.id, run.id),
          eq(heartbeatRuns.status, "queued"),
          isNull(heartbeatRuns.startedAt),
          isNull(heartbeatRuns.processPid),
          isNull(heartbeatRuns.processGroupId),
          isNull(heartbeatRuns.controllerBootId),
          lt(heartbeatRuns.createdAt, processBootAt),
        ),
      )
      .returning()
      .then((rows) => rows[0] ?? null);
    if (!updated) {
      // Another path dispatched or finalized the run between the read and
      // this write. Keep that outcome authoritative.
      const [current] = await db
        .select({ status: heartbeatRuns.status })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, run.id));
      return { terminalized: false, status: current?.status ?? run.status };
    }

    // Telemetry is best-effort background work; it must not delay clearing
    // the stale lock below, so fire it and do not await it.
    void emitAgentTaskRun(db, updated);
    // Same best-effort audit contract as the running-run backstop: the run
    // update already committed the terminal status, so an audit failure must
    // not abort the sweep before it clears the lock.
    try {
      await appendRecoveryRunEvent(updated, {
        level: "warn",
        message,
        payload: {
          source: "recovery.sweep_stale_issue_locks",
          authority: "queued_run_pre_boot",
          previousStatus: run.status,
          terminalStatus: "interrupted",
          createdAt: run.createdAt.toISOString(),
          processBootAt: processBootAt.toISOString(),
        },
      });
    } catch (error) {
      logger.error(
        { err: error, runId: run.id, previousStatus: run.status },
        "failed to append recovery run event after terminalizing orphaned queued run; run stays terminal and the sweep clears the lock",
      );
    }
    logger.warn(
      {
        runId: run.id,
        authority: "queued_run_pre_boot",
        previousStatus: run.status,
        terminalStatus: "interrupted",
      },
      "terminalized orphaned queued heartbeat run in stale-lock sweep",
    );
    return { terminalized: true, status: updated.status };
  }

  // Backstop sweeper: clears stale lock columns on issues whose checkoutRunId
  // or executionRunId points at a heartbeat_runs row that is either missing or
  // in a terminal status. Provides self-heal for stale locks that fell outside
  // releaseIssueExecutionAndPromote / clearCheckoutRunIfTerminal / adoption.
  // Before it evaluates cleanability, it terminalizes any referenced run that
  // still claims to be live but can no longer reach a terminal status on its
  // own — a stuck "running" run (process death or terminal issue) and, since
  // NFM-6244, a pre-boot queued zombie that was never dispatched — so neither
  // can block the sweep. Idempotent and safe: clears at most one row's worth
  // of lock columns per candidate.
  async function sweepStaleIssueLocks() {
    const result = {
      cleared: 0,
      issueIds: [] as string[],
      terminalizedRunIds: [] as string[],
    };

    const candidates = await db
      .select({
        id: issues.id,
        companyId: issues.companyId,
        status: issues.status,
        checkoutRunId: issues.checkoutRunId,
        executionRunId: issues.executionRunId,
      })
      .from(issues)
      .where(
        sql`(${issues.checkoutRunId} is not null or ${issues.executionRunId} is not null)`,
      );

    const referencedRunIds = [
      ...new Set(
        candidates
          .flatMap((issue) => [issue.checkoutRunId, issue.executionRunId])
          .filter((id): id is string => !!id),
      ),
    ];
    const runRows =
      referencedRunIds.length > 0
        ? await db
            .select()
            .from(heartbeatRuns)
            .where(inArray(heartbeatRuns.id, referencedRunIds))
        : [];
    const runStatusById = new Map<string, string>();
    for (const row of runRows) runStatusById.set(row.id, row.status);
    const runById = new Map(runRows.map(row => [row.id, row]));

    // Collect the runs that a non-terminal issue still references. Such a run is
    // the live run of an active issue. A different, terminal issue can also hold
    // the same run id in a stale lock column. The terminal reference alone must
    // not terminalize a run that an active issue still owns, so exclude these
    // runs from the issue-terminal authority below.
    const runIdsReferencedByActiveIssue = new Set<string>();
    for (const issue of candidates) {
      if (issue.status === "done" || issue.status === "cancelled") continue;
      for (const runId of [issue.checkoutRunId, issue.executionRunId]) {
        if (runId) runIdsReferencedByActiveIssue.add(runId);
      }
    }

    // Map each referenced run to the terminal run status implied by its
    // referencing issue. When a terminal issue still holds the run in a lock
    // column, that run is orphaned: the issue is the stuck "Live" task the UI
    // shows. A "done" issue implies "succeeded"; a "cancelled" issue implies
    // "cancelled". Skip a run that an active issue also references, because that
    // run is still live for the active issue.
    const issueTerminalStatusByRunId = new Map<
      string,
      "succeeded" | "cancelled"
    >();
    for (const issue of candidates) {
      const implied =
        issue.status === "done"
          ? "succeeded"
          : issue.status === "cancelled"
            ? "cancelled"
            : null;
      if (!implied) continue;
      for (const runId of [issue.checkoutRunId, issue.executionRunId]) {
        if (runId && !runIdsReferencedByActiveIssue.has(runId)) {
          issueTerminalStatusByRunId.set(runId, implied);
        }
      }
    }

    // Pre-pass: terminalize any referenced run that still claims to be live but
    // can no longer reach a terminal status on its own. This lets the sweep
    // clear the lock in the same pass instead of waiting for the run to reach a
    // terminal status by another route. Queued rows route to the NFM-6244
    // queued-run authority; every other status routes to the running-run
    // backstop, which keeps skipping non-running rows itself.
    for (const row of runRows) {
      const outcome =
        row.status === "queued"
          ? await terminalizeOrphanedQueuedRun(row)
          : await terminalizeOrphanedRunningRun(row, {
              referencingIssueTerminalStatus:
                issueTerminalStatusByRunId.get(row.id) ?? null,
              runReferencedByActiveIssue: runIdsReferencedByActiveIssue.has(row.id),
            });
      runStatusById.set(row.id, outcome.status);
      if (outcome.terminalized) result.terminalizedRunIds.push(row.id);
    }

    const isCleanable = (runId: string | null) => {
      if (!runId) return true;
      const status = runStatusById.get(runId);
      if (!status) return true; // missing run row → no real claim
      return TERMINAL_HEARTBEAT_RUN_STATUSES.has(status);
    };

    for (const issue of candidates) {
      const originalOwner = issue.executionRunId ? runById.get(issue.executionRunId) : undefined;
      // The pre-pass can lose its terminal write to the executor and observe a
      // newer terminal status. Do not test claim ownership using the old status.
      const owner = originalOwner ? { ...originalOwner,
        status: runStatusById.get(originalOwner.id) ?? originalOwner.status } : undefined;
      if (owner && isExplicitContinuationRetryClaim(issue, owner)) {
        // A terminal row can still own cleanup and a pending bounded retry.
        // Re-enter the same policy rather than erasing its exact-owner proof.
        // That policy handles pending cleanup, newer input, and final denial.
        await deps.settleExplicitContinuationRetry?.(owner);
        continue;
      }
      if (
        !isCleanable(issue.checkoutRunId) ||
        !isCleanable(issue.executionRunId)
      ) {
        continue;
      }

      const updated = await db
        .update(issues)
        .set({
          checkoutRunId: null,
          executionRunId: null,
          executionAgentNameKey: null,
          executionLockedAt: null,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(issues.id, issue.id),
            issue.checkoutRunId
              ? eq(issues.checkoutRunId, issue.checkoutRunId)
              : isNull(issues.checkoutRunId),
            issue.executionRunId
              ? eq(issues.executionRunId, issue.executionRunId)
              : isNull(issues.executionRunId),
          ),
        )
        .returning({ id: issues.id })
        .then((rows) => rows[0] ?? null);
      noteIssueListMutation(issue.companyId); // NFM-5850 list-gating patch

      if (!updated) continue;

      result.cleared += 1;
      result.issueIds.push(updated.id);

      await logActivity(db, {
        companyId: issue.companyId,
        actorType: "system",
        actorId: "system",
        agentId: null,
        runId: null,
        action: "issue.stale_lock_cleared",
        entityType: "issue",
        entityId: updated.id,
        details: {
          source: "recovery.sweep_stale_issue_locks",
          clearedCheckoutRunId: issue.checkoutRunId,
          clearedExecutionRunId: issue.executionRunId,
          referencedRunStatuses: Object.fromEntries(runStatusById),
        },
      });
    }

    if (result.cleared > 0 || result.terminalizedRunIds.length > 0) {
      logger.warn(
        {
          cleared: result.cleared,
          issueIds: result.issueIds,
          terminalizedRunIds: result.terminalizedRunIds,
        },
        "swept stale issue lock columns",
      );
    }

    return result;
  }

  /**
   * ADR-009 §4.3 (NFM-3584 + NFM-3585) — Daily 06:00 UTC reconciliation routine.
   *
   * Sibling A (NFM-3584, master): scans every `issueRelations(type='blocks')`
   * row, looks up the referenced `issues.status`, and DELETEs the relation if
   * the blocker is in a terminal state (`done` or `cancelled`). Idempotent: a
   * second pass in the same window touches nothing because the terminal-blocker
   * rows are already gone.
   *
   * Sibling B (NFM-3585, this extension): for each dependent whose terminal
   * blockers were just removed AND whose remaining-blocker count drops to zero
   * AND whose status is currently `blocked`, auto-transition the dependent to:
   *   - `in_progress` if it has an active `checkoutRunId` (preserve lease); or
   *   - `todo`      otherwise.
   *
   * After the status transition commits, emit a Paperclip heartbeat wake to
   * the dependent's `assigneeAgentId` via the existing `enqueueWakeup`
   * primitive (DI'd via `recoveryService(db, { enqueueWakeup })`). The wake is
   * intentionally NOT fired inside the transaction: the wake primitive writes
   * to multiple tables and reads agent / budget state, so we defer emission to
   * after the transaction commits.
   *
   * Conditional (all four required by NFM-3585 AC):
   *   1. `blocked` + no checkoutRunId                  → `todo`,      wake
   *   2. `blocked` + active checkoutRunId              → `in_progress`, wake
   *   3. other live blockers remain (`after != []`)    → no transition, no wake
   *   4. dependent.status != `blocked`                 → no transition, no wake
   *
   * Idempotence: a second pass in the same window is a no-op — the terminal
   * relations are already gone (Sibling A guard), so `bucket.relationIds` is
   * empty and the inner loop skips every bucket. Re-running against an
   * already-cleared tree never double-wakes because `enqueueWakeup` itself is
   * an idempotent primitive keyed on
   * `adr-009:§4.3-b:<dependentId>:<sortedClearedBlockerIds>`.
   *
   * Gated by the `adr009ReconciliationHookEnabled` experimental flag (shared
   * with §4.1 / NFM-3571). When OFF, returns immediately with
   * `skippedFlagOff: true` and zero DB writes.
   */
  async function reconcileBlockedByIssueIds(): Promise<{
    skippedFlagOff: boolean;
    dependentsScanned: number;
    dependentsUpdated: number;
    dependentsTransitioned: number;
    blockerRelationsRemoved: number;
    removedByStatus: { done: number; cancelled: number };
    flaggedCompanyIds: string[];
    statusTransitions: Array<{
      dependentId: string;
      closingIssueIds: string[];
      fromStatus: "blocked";
      toStatus: "todo" | "in_progress";
      assigneeAgentId: string | null;
      ts: Date;
    }>;
    wakesFired: number;
    dependentsAudited: number;
  }> {
    const experimental = await instanceSettings.getExperimental();
    if (!experimental.adr009ReconciliationHookEnabled) {
      return {
        skippedFlagOff: true,
        dependentsScanned: 0,
        dependentsUpdated: 0,
        dependentsTransitioned: 0,
        dependentsAudited: 0,
        blockerRelationsRemoved: 0,
        removedByStatus: { done: 0, cancelled: 0 },
        flaggedCompanyIds: [],
        statusTransitions: [],
        wakesFired: 0,
      };
    }

    // One query: every blocker relation + the status of the blocker.
    const rows = await db
      .select({
        relationId: issueRelations.id,
        companyId: issueRelations.companyId,
        dependentIssueId: issueRelations.relatedIssueId,
        blockerIssueId: issueRelations.issueId,
        blockerStatus: issues.status,
      })
      .from(issueRelations)
      .innerJoin(issues, eq(issueRelations.issueId, issues.id))
      .where(eq(issueRelations.type, "blocks"));

    // Group relation IDs by (companyId, dependentIssueId) so we can compute
    // `after` and skip dependents whose set hasn't changed. Also retain the
    // list of cleared blocker IDs per dependent so §4.3-b can:
    //   - record them in the audit (Sibling C consumer),
    //   - fold them into the wake `idempotencyKey`.
    const grouped = new Map<
      string,
      {
        companyId: string;
        dependentId: string;
        relationIds: string[];
        clearedBlockerIssueIds: string[];
        clearedBlockerStatuses: string[];
        allBlockerIssueIds: string[];
      }
    >();
    for (const row of rows) {
      const key = `${row.companyId}::${row.dependentIssueId}`;
      let bucket = grouped.get(key);
      if (!bucket) {
        bucket = {
          companyId: row.companyId,
          dependentId: row.dependentIssueId,
          relationIds: [],
          clearedBlockerIssueIds: [],
          clearedBlockerStatuses: [],
          allBlockerIssueIds: [],
        };
        grouped.set(key, bucket);
      }
      bucket.allBlockerIssueIds.push(row.blockerIssueId);
      if (row.blockerStatus === "done" || row.blockerStatus === "cancelled") {
        bucket.relationIds.push(row.relationId);
        bucket.clearedBlockerIssueIds.push(row.blockerIssueId);
        bucket.clearedBlockerStatuses.push(row.blockerStatus);
      }
    }

    const relationIdsToDelete: string[] = [];
    const removedByStatus = { done: 0, cancelled: 0 };
    const flaggedCompanyIds = new Set<string>();
    let dependentsUpdated = 0;

    for (const bucket of grouped.values()) {
      if (bucket.relationIds.length === 0) continue; // idempotence: after === before
      dependentsUpdated += 1;
      flaggedCompanyIds.add(bucket.companyId);
      for (const status of bucket.clearedBlockerStatuses) {
        if (status === "done") removedByStatus.done += 1;
        else if (status === "cancelled") removedByStatus.cancelled += 1;
      }
      relationIdsToDelete.push(...bucket.relationIds);
    }

    if (relationIdsToDelete.length === 0) {
      return {
        skippedFlagOff: false,
        dependentsScanned: grouped.size,
        dependentsUpdated: 0,
        dependentsTransitioned: 0,
        blockerRelationsRemoved: 0,
        removedByStatus: { done: 0, cancelled: 0 },
        flaggedCompanyIds: [],
        statusTransitions: [],
        wakesFired: 0,
        dependentsAudited: 0,
      };
    }

    // §4.3-b: delete terminal relations AND auto-transition dependents whose
    // blocker set is now empty, atomically. The wake emission is deferred to
    // after the transaction commits because `enqueueWakeup` is non-transactional
    // and reads agent / budget state.
    type ReconciledTransition = {
      dependentId: string;
      companyId: string;
      closingIssueIds: string[];
      fromStatus: "blocked";
      toStatus: "todo" | "in_progress";
      assigneeAgentId: string | null;
      ts: Date;
    };

    const transitions: ReconciledTransition[] = [];

    await db.transaction(async (tx) => {
      await tx
        .delete(issueRelations)
        .where(inArray(issueRelations.id, relationIdsToDelete));

      // For each dependent we just unblocked, decide whether to auto-transition.
      const candidates: Array<{
        companyId: string;
        dependentId: string;
        clearedBlockerIssueIds: string[];
      }> = [];
      for (const bucket of grouped.values()) {
        if (bucket.relationIds.length === 0) continue; // already cleared
        candidates.push({
          companyId: bucket.companyId,
          dependentId: bucket.dependentId,
          clearedBlockerIssueIds: bucket.clearedBlockerIssueIds,
        });
      }

      if (candidates.length === 0) return;

      // One round-trip: count remaining blockers for every candidate.
      const candidateIds = candidates.map((c) => c.dependentId);
      const remainingRows = await tx
        .select({
          relatedIssueId: issueRelations.relatedIssueId,
          count: sql<number>`count(*)::int`,
        })
        .from(issueRelations)
        .where(
          and(
            eq(issueRelations.type, "blocks"),
            inArray(issueRelations.relatedIssueId, candidateIds),
          ),
        )
        .groupBy(issueRelations.relatedIssueId);

      const remainingByDependent = new Map<string, number>();
      for (const row of remainingRows) {
        remainingByDependent.set(row.relatedIssueId, Number(row.count));
      }

      // One round-trip: read every candidate dependent's current state.
      const dependentStates = await tx
        .select({
          id: issues.id,
          companyId: issues.companyId,
          status: issues.status,
          assigneeAgentId: issues.assigneeAgentId,
          checkoutRunId: issues.checkoutRunId,
        })
        .from(issues)
        .where(inArray(issues.id, candidateIds));

      const stateByDependent = new Map<
        string,
        {
          id: string;
          companyId: string;
          status: string;
          assigneeAgentId: string | null;
          checkoutRunId: string | null;
        }
      >();
      for (const dep of dependentStates) {
        stateByDependent.set(dep.id, dep);
      }

      const now = new Date();
      for (const candidate of candidates) {
        const dep = stateByDependent.get(candidate.dependentId);
        if (!dep) continue;

        // Branch 4: dependent status is not `blocked` → no transition, no wake.
        if (dep.status !== "blocked") continue;

        // Branch 3: other live blockers remain (`after != []`) → no transition,
        // no wake. The terminal relation was still removed by the DELETE above.
        const remaining = remainingByDependent.get(candidate.dependentId) ?? 0;
        if (remaining > 0) continue;

        // Branch 1 + 2: status is `blocked` AND remaining blockers == 0.
        const nextStatus: "todo" | "in_progress" = dep.checkoutRunId
          ? "in_progress"
          : "todo";

        const updatePatch: Record<string, unknown> = {
          status: nextStatus,
          updatedAt: now,
        };
        if (nextStatus === "in_progress" && dep.checkoutRunId) {
          updatePatch.startedAt = now;
        }

        await tx
          .update(issues)
          .set(updatePatch)
          .where(
            and(eq(issues.id, dep.id), eq(issues.companyId, dep.companyId)),
          );
        noteIssueListMutation(dep.companyId); // NFM-5850 list-gating patch

        transitions.push({
          dependentId: dep.id,
          companyId: dep.companyId,
          closingIssueIds: candidate.clearedBlockerIssueIds.slice().sort(),
          fromStatus: "blocked",
          toStatus: nextStatus,
          assigneeAgentId: dep.assigneeAgentId,
          ts: now,
        });
      }

      // §4.3-c: emit audit log entries for every dependent that had
      // blockers cleared. One entry per dependent, shape-compatible with
      // §4.1's audit (NFM-3571).
      const allIdsToResolve = new Set<string>();
      for (const bucket of grouped.values()) {
        if (bucket.relationIds.length === 0) continue;
        allIdsToResolve.add(bucket.dependentId);
        for (const id of bucket.clearedBlockerIssueIds) {
          allIdsToResolve.add(id);
        }
      }
      if (allIdsToResolve.size > 0) {
        const resolvedIdentifiers = await tx
          .select({ id: issues.id, identifier: issues.identifier })
          .from(issues)
          .where(inArray(issues.id, [...allIdsToResolve]));
        const idToIdent = new Map<string, string>();
        for (const r of resolvedIdentifiers) {
          idToIdent.set(r.id, r.identifier ?? "unknown");
        }

        for (const bucket of grouped.values()) {
          if (bucket.relationIds.length === 0) continue;
          const beforeIds = bucket.allBlockerIssueIds;
          const afterIds = beforeIds.filter(
            (id) => !bucket.clearedBlockerIssueIds.includes(id),
          );
          const transition = transitions.find(
            (t) => t.dependentId === bucket.dependentId,
          );
          const firstCleared = bucket.clearedBlockerIssueIds[0];
          await emitReconciliationAudit(tx, {
            companyId: bucket.companyId,
            agentId: null,
            runId: null,
            closingIssue: {
              id: firstCleared,
              identifier: idToIdent.get(firstCleared) ?? "unknown",
              status: "done",
            },
            dependent: {
              id: bucket.dependentId,
              identifier:
                idToIdent.get(bucket.dependentId) ?? "unknown",
            },
            before: { blockedByIssueIds: beforeIds },
            after: { blockedByIssueIds: afterIds },
            statusTransition: transition
              ? { from: transition.fromStatus, to: transition.toStatus }
              : null,
            wakeFired: false, // wakes are post-commit
            clearedBlockers: bucket.clearedBlockerIssueIds.map((id, i) => ({
              id,
              identifier: idToIdent.get(id) ?? "unknown",
              status: bucket.clearedBlockerStatuses[i] ?? "done",
            })),
          });
        }
      }
    });

    logger.info(
      {
        dependentsUpdated,
        dependentsTransitioned: transitions.length,
        blockerRelationsRemoved: relationIdsToDelete.length,
        removedByStatus,
        flaggedCompanyIds: [...flaggedCompanyIds],
      },
      "adr009 §4.3 reconcileBlockedByIssueIds: pruned terminal blockers + auto-transitioned dependents",
    );

    // Post-commit: emit Paperclip heartbeat wakes to the assignees whose
    // dependents were just transitioned out of `blocked`. Each wake carries an
    // idempotencyKey derived from the (dependent, sorted-cleared-blocker)
    // tuple so re-running the routine in the same window does not double-wake.
    let wakesFired = 0;
    for (const transition of transitions) {
      if (!transition.assigneeAgentId) continue; // no agent to wake
      const sortedBlockers = transition.closingIssueIds.join(",");
      const idempotencyKey = `adr-009:§4.3-b:${transition.dependentId}:${sortedBlockers}`;
      try {
        await deps.enqueueWakeup(transition.assigneeAgentId, {
          source: "automation",
          triggerDetail: "system",
          reason: "adr-009-blocker-cleared-daily-reconcile",
          payload: {
            issueId: transition.dependentId,
            trigger: "adr-009-§4.3-b",
            fromStatus: transition.fromStatus,
            toStatus: transition.toStatus,
            clearedBlockerIssueIds: transition.closingIssueIds,
          },
          idempotencyKey,
          requestedByActorType: "system",
          requestedByActorId: "adr-009-reconciliation",
          contextSnapshot: {
            issueId: transition.dependentId,
            taskId: transition.dependentId,
            wakeReason: "adr-009-blocker-cleared-daily-reconcile",
            source: "adr-009-§4.3-daily-reconcile",
            fromStatus: transition.fromStatus,
            toStatus: transition.toStatus,
            clearedBlockerIssueIds: transition.closingIssueIds,
          },
        });
        wakesFired += 1;
      } catch (err) {
        // Wake emission is best-effort: a wake failure must NEVER roll back
        // the already-committed status transition. Log the error and continue.
        logger.error(
          {
            dependentId: transition.dependentId,
            assigneeAgentId: transition.assigneeAgentId,
            closingIssueIds: transition.closingIssueIds,
            err,
          },
          "adr009 §4.3-b enqueueWakeup failed for dependent",
        );
      }
    }

    return {
      skippedFlagOff: false,
      dependentsScanned: grouped.size,
      dependentsUpdated,
      dependentsTransitioned: transitions.length,
      blockerRelationsRemoved: relationIdsToDelete.length,
      removedByStatus,
      flaggedCompanyIds: [...flaggedCompanyIds],
      statusTransitions: transitions.map((t) => ({
        dependentId: t.dependentId,
        closingIssueIds: t.closingIssueIds,
        fromStatus: t.fromStatus,
        toStatus: t.toStatus,
        assigneeAgentId: t.assigneeAgentId,
        ts: t.ts,
      })),
      wakesFired,
      dependentsAudited: dependentsUpdated,
    };
  }

  return {
    buildRunOutputSilence,
    escalateStrandedRecoveryIssueInPlace,
    escalateStrandedAssignedIssue,
    recordWatchdogDecision,
    scanSilentActiveRuns,
    reconcileStrandedAssignedIssues,
    reconcileLegacyContinuation,
    legacyRepairDispatchBlock,
    sweepStaleIssueLocks,
    reconcileResolvedDependencyWakeBackstop,
    buildIssueGraphLivenessAutoRecoveryPreview,
    reconcileIssueGraphLiveness,
    reconcileBlockedByIssueIds,
    listOpenChildIssues,
    hasOpenExecutingChildIssues,
  };
}
