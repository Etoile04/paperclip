-- NFM-6197: the createdFromIssueId-filtered issue-list query resolves origin
-- runs with the exact native/legacy precedence (server/src/services/
-- issue-creation-origin.ts):
--   coalesce(native_issue_id::text,
--            nullif(context_snapshot->>'issueId', ''),
--            nullif(context_snapshot->>'taskId', ''),
--            nullif(context_snapshot->>'taskKey', ''))
--   IN (source.id::text, source.identifier)
-- Without an index on this expression the planner falls back to a Parallel
-- Seq Scan of heartbeat_runs that detoasts every run snapshot for the company
-- (60k runs / ~3.3 GB TOAST on the affected instance = 2.2-4.1 s per
-- execution, size-independent). Mirrors upstream master's migration 0345
-- (e9b6c4d44) statement 2 byte-for-byte modulo CONCURRENTLY — drizzle applies
-- in-txn. The affected live instance received this exact index out-of-band
-- via CREATE INDEX CONCURRENTLY on 2026-12-15. Statement 1 of 0345 is fork
-- 0314 (PR #57).
CREATE INDEX IF NOT EXISTS "heartbeat_runs_company_origin_issue_idx" ON "heartbeat_runs" USING btree ("company_id",coalesce(
        "native_issue_id"::text,
        nullif("context_snapshot"->>'issueId', ''),
        nullif("context_snapshot"->>'taskId', ''),
        nullif("context_snapshot"->>'taskKey', '')
      ));--> statement-breakpoint
