// NFM-6200: denormalized heartbeat_runs linkage keys.
//
// `context_snapshot` is a large TOASTed jsonb. Any SQL reference to even one
// key (`context_snapshot ->> 'issueId'`) forces Postgres to detoast the whole
// document per row, which made the attention feed's newer-run scan and the
// issue run-history filter pay seconds-class latency once the run table grew
// into the tens of thousands of rows. `context_issue_id` / `context_task_id`
// are raw column mirrors of the snapshot's top-level `issueId` / `taskId`:
// maintained by every snapshot write path plus a boot backfill for rows that
// predate the columns.
//
// Semantics contract (must match the historical JS readers, e.g. attention's
// `readRunIssueId`): the raw string is preserved verbatim — an empty string is
// NOT nulled, because `'' ?? taskId` in the old reader also kept `''`. Null
// means the key was absent (or not a string). Non-string values become null,
// matching the old `typeof value === "string"` guard.

export type HeartbeatRunContextLinkage = {
  contextIssueId: string | null;
  contextTaskId: string | null;
};

function readRawContextKey(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

export function contextLinkageFromSnapshot(
  snapshot: Record<string, unknown> | null | undefined,
): HeartbeatRunContextLinkage {
  return {
    contextIssueId: readRawContextKey(snapshot?.issueId),
    contextTaskId: readRawContextKey(snapshot?.taskId),
  };
}
