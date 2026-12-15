import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it, afterEach } from "vitest";
import postgres from "postgres";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./test-embedded-postgres.js";

const cleanups: Array<() => Promise<void>> = [];
const support = await getEmbeddedPostgresTestSupport();
const d = support.supported ? describe : describe.skip;

const ADOPTED_INDEXES: Array<{ index: string; table: string }> = [
  { index: "heartbeat_runs_company_context_issue_created_idx", table: "heartbeat_runs" },
  { index: "heartbeat_runs_company_finished_idx", table: "heartbeat_runs" },
  { index: "heartbeat_runs_company_native_session_idx", table: "heartbeat_runs" },
  { index: "heartbeat_runs_company_wake_comment_idx", table: "heartbeat_runs" },
  { index: "issue_comments_company_agent_author_idx", table: "issue_comments" },
  { index: "issues_company_agent_creator_idx", table: "issues" },
  { index: "issues_company_checkout_run_idx", table: "issues" },
  { index: "issues_company_execution_run_idx", table: "issues" },
  { index: "cost_events_company_project_occurred_idx", table: "cost_events" },
];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

d("upstream index parity adoption migration", () => {
  it("applies full migration chain and creates the nine adopted upstream indexes", async () => {
    const dbh = await startEmbeddedPostgresTestDatabase("pap6199-idx-");
    cleanups.push(() => dbh.cleanup());
    const sql = postgres(dbh.connectionString, { max: 1 });
    cleanups.push(async () => {
      await sql.end();
    });

    const idx = await sql`SELECT indexname FROM pg_indexes`;
    const names = idx.map((r) => r.indexname as string);
    for (const { index } of ADOPTED_INDEXES) {
      expect(names).toContain(index);
    }

    // The chat-channel context lookups resolve a run by the exact upstream
    // legacy-precedence coalesce (server/src/services/chat-channels.ts and
    // connection-intent-delivery.ts): coalesce(context_snapshot->>'issueId',
    // context_snapshot->>'taskId') = $2 — upstream master's migration 0533.
    // Fork 0209 only indexed the single-key twins and the NFM-6197 origin
    // index covers the native-first nullif expression, so without this index
    // the planner falls back to a Seq Scan of heartbeat_runs that detoasts
    // every run snapshot for the company (NFM-6199: 60k runs / ~3.4 GB TOAST).
    await sql.unsafe("SET enable_seqscan = off");
    const plan = await sql.unsafe(
      "EXPLAIN SELECT heartbeat_runs.id::text FROM heartbeat_runs WHERE company_id = '00000000-0000-0000-0000-000000000001' AND coalesce(context_snapshot->>'issueId', context_snapshot->>'taskId') = '00000000-0000-0000-0000-000000000002' ORDER BY created_at DESC LIMIT 20",
    );
    const planText = plan.map((r) => Object.values(r)[0]).join("\n");
    expect(planText).toContain("heartbeat_runs_company_context_issue_created_idx");

    // Idempotency: re-running the migration statements against an already
    // migrated database must be a no-op, not an error.
    const migrationSql = await readFile(
      fileURLToPath(
        new URL(
          "./migrations/0316_upstream_index_parity_adoption.sql",
          import.meta.url,
        ),
      ),
      "utf8",
    );
    const statements = migrationSql
      .split("--> statement-breakpoint")
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    expect(statements.length).toBe(9);
    for (const statement of statements) {
      await sql.unsafe(statement);
    }
  }, 240_000);
});
