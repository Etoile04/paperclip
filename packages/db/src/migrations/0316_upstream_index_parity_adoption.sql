-- NFM-6199: adopt nine of the 37 upstream index-parity candidates from the
-- NFM-6196 audit (2026-12-15 adjudication comment, 9 ADOPT / 28 BY-DESIGN) —
-- the hot-path set with a proven fork query shape. Each statement is copied
-- BYTE-VERBATIM from upstream master (paperclipai/paperclip; raw files
-- re-fetched 2026-12-15): 0533, 0486, 0457, 0456 (heartbeat_runs), 0524
-- (issue_comments + issues), 0541/0517 (issues), 0312 (cost_events).
-- The single declared transformation: " CONCURRENTLY" stripped from the eight
-- statements that carry it (drizzle applies chain migrations inside a
-- transaction, where CONCURRENTLY is unsupported); the 0312 statement is
-- upstream-plain and is copied with no transformation at all. IF NOT EXISTS
-- is upstream-native in all nine (not a fork addition), and every
-- table-qualified WHERE ref, explicit DESC NULLS FIRST, and upstream
-- parenthesization are preserved exactly as upstream wrote them. The fork
-- schema already matches upstream here: heartbeat_runs stores the run context
-- in "context_snapshot" in BOTH trees (fork
-- packages/db/src/schema/heartbeat_runs.ts == upstream 0533/0456/0541 column
-- name) — there is no column rename to declare.
-- The affected live instance received these exact indexes out-of-band via
-- CREATE INDEX CONCURRENTLY on 2026-12-15 (all nine indisvalid, EXPLAIN-
-- verified on the 0533 shape). The 28 BY-DESIGN candidates are recorded on
-- NFM-6199 (no matching query shape / redundant with a fork index / table
-- empty or tiny).
CREATE INDEX IF NOT EXISTS "heartbeat_runs_company_context_issue_created_idx" ON "heartbeat_runs" USING btree ("company_id",(coalesce("context_snapshot"->>'issueId', "context_snapshot"->>'taskId')),"created_at" DESC NULLS FIRST,"id" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "heartbeat_runs_company_finished_idx" ON "heartbeat_runs" USING btree ("company_id","finished_at" DESC NULLS LAST) WHERE "heartbeat_runs"."finished_at" is not null;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "heartbeat_runs_company_native_session_idx" ON "heartbeat_runs" USING btree ("company_id","native_session_id") WHERE "heartbeat_runs"."native_session_id" is not null;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "heartbeat_runs_company_wake_comment_idx" ON "heartbeat_runs" USING btree ("company_id",("context_snapshot"->>'wakeCommentId'));--> statement-breakpoint
-- paperclip:migration-safety-ignore large-create-index-not-concurrently: fork chain migrations apply in-txn via drizzle (CONCURRENTLY unsupported inside a transaction); the affected live instance already carries this exact index from the out-of-band CONCURRENTLY build on 2026-12-15 (NFM-6199)
CREATE INDEX IF NOT EXISTS "issue_comments_company_agent_author_idx" ON "issue_comments" USING btree ("company_id","author_agent_id","issue_id") WHERE "issue_comments"."author_agent_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "issues_company_agent_creator_idx" ON "issues" USING btree ("company_id","created_by_agent_id","id") WHERE "issues"."created_by_agent_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "issues_company_checkout_run_idx" ON "issues" USING btree ("company_id","checkout_run_id") WHERE "issues"."checkout_run_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "issues_company_execution_run_idx" ON "issues" USING btree ("company_id","execution_run_id") WHERE "issues"."execution_run_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "cost_events_company_project_occurred_idx" ON "cost_events" USING btree ("company_id","project_id","occurred_at");--> statement-breakpoint
