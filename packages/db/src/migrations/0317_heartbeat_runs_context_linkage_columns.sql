-- NFM-6200: denormalized heartbeat_runs run-context linkage columns.
--
-- Hot readers (attention feed newer-run scan, issue run-history filter)
-- extracted `context_snapshot ->> 'issueId' / 'taskId'` per row. The snapshot
-- is a large TOASTed jsonb, so each matched row paid a full detoast: on the
-- affected instance a single feed build seq-scanned 55k rows / ~3.4 GB with
-- ~1M buffer touches = 12-41 s per execution, ~2 executions per minute
-- (EXPLAIN ANALYZE baseline 2026-12-15). Plain columns make the same reads
-- detoast-free (floor measured at ~14 ms for the full window scan).
--
-- Columns are raw mirrors of the snapshot's top-level `issueId` / `taskId`
-- (empty strings preserved; null only when the key is absent). The write path
-- maintains them on every insert and snapshot-object update; this migration
-- backfills the pre-existing rows in the deploy window. The backfill is
-- idempotent (the IS DISTINCT FROM guard makes re-apply a no-op) and is a
-- correctness twin of packages/db/src/heartbeat-run-context-linkage.ts.
-- Known divergence (documented, unreachable via TS-typed writers today): the
-- SQL `->>` operator stringifies non-string JSON scalars (42 -> '42') while
-- the JS helper nulls them, and a null sibling key can then fall through in
-- the old JS readers where the helper returns null; legacy rows with
-- non-string linkage keys would normalize on the next re-apply.
-- No index is added here: the hot queries are plain-column scans/aggregations
-- and existing indexes already cover the point-lookup shapes.
--
-- Nullable ADD COLUMN is a catalog-only change (no table rewrite).
ALTER TABLE "heartbeat_runs" ADD COLUMN "context_issue_id" text;--> statement-breakpoint
ALTER TABLE "heartbeat_runs" ADD COLUMN "context_task_id" text;--> statement-breakpoint
-- paperclip:migration-safety-ignore full-table-mutation-large-table: one-time deploy-window backfill of the just-added columns; measured 60.7k rows / 74.8 s live on the affected instance under concurrent load (planning estimate was 20-40 s on an idle instance), idempotent no-op on re-apply, write path maintains all future rows.
UPDATE "heartbeat_runs"
SET "context_issue_id" = "context_snapshot" ->> 'issueId',
    "context_task_id" = "context_snapshot" ->> 'taskId'
WHERE "context_snapshot" IS NOT NULL
  AND ("context_issue_id" IS DISTINCT FROM ("context_snapshot" ->> 'issueId')
    OR "context_task_id" IS DISTINCT FROM ("context_snapshot" ->> 'taskId'));--> statement-breakpoint
