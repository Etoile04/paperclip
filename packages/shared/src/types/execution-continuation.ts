/**
 * One digest line for a comment excluded from the verbatim wake tail
 * (summarized_history coverage). The full body stays one API fetch away via
 * `GET /api/issues/{issueId}/comments?after=summaryThroughCommentId&order=asc`.
 */
export interface ExecutionContinuationHistoryDigestEntry {
  id: string;
  authorType: string;
  authorId: string | null;
  createdByRunId?: string | null;
  createdAt: string;
  deleted: boolean;
  /** First 220 characters of the body, or "[deleted]"; omitted once the digest budget is spent. */
  excerpt?: string;
}

/** Server-authored context. Each message retains its author and trust boundary. */
export interface ExecutionContinuationEnvelope {
  version: 1;
  companyId: string;
  issueId: string;
  trigger: {
    reason: string;
    interactionId: string | null;
    sourceRunId: string | null;
  };
  originCommentIds: string[];
  objective: string;
  objectiveSource?: {
    kind: "comment" | "description" | "title";
    id: string;
    revision: string | null;
  };
  messages: Array<{
    id: string;
    authorType: string;
    authorId: string | null;
    /** Run-authored Local CLI comments retain user attribution but are not human direction. */
    createdByRunId?: string | null;
    body: string;
    createdAt: string;
    updatedAt: string;
    deleted: boolean;
    sourceTrust: unknown;
  }>;
  /** Only direct human resolutions, projected from server-owned resolver columns. */
  humanResponses?: Array<{
    id: string;
    kind: string;
    status: string;
    resolvedByUserId: string;
    resolvedAt: string;
    result: unknown;
  }>;
  interactionOutcomes: Array<{
    id: string;
    kind: string;
    status: string;
    result: unknown;
  }>;
  /** Only valid when resuming the provider session associated with this run. */
  resumeDelta?: {
    baseRunId: string;
    messages: ExecutionContinuationEnvelope["messages"];
  };
  recoveryOutcomes?: Array<{ recoveryActionId: string; decision: unknown }>;
  completedWork: string | null;
  /** Start a new turn from history; never replay prior tool calls automatically. */
  interruptedRunId?: string;
  /** Completed mutations are context, never instructions to replay them. */
  completedActions?: Array<{
    runId: string;
    receiptId: string;
    operationId: string;
    result: unknown;
  }>;
  unresolvedInteractionIds: string[];
  /**
   * Deterministic digest of every comment excluded from the verbatim `messages`
   * tail. Ordered oldest to newest. Present under summarized_history and
   * tail_bounded coverage; the tail budgets bound the serialized envelope size.
   */
  historyDigest?: ExecutionContinuationHistoryDigestEntry[];
  coverage: {
    /**
     * full_task_history: every comment verbatim. tail_bounded: verbatim tail
     * capped by message count below the summarization trigger (NFM-6234).
     * summarized_history: verbatim tail plus digest past the 6174 trigger
     * budgets. task_history_delta: resume delta over an already-delivered
     * snapshot.
     */
    kind:
      | "full_task_history"
      | "task_history_delta"
      | "summarized_history"
      | "tail_bounded";
    baseRunId?: string;
    throughCommentId: string | null;
    summaryThroughCommentId: string | null;
  };
}
