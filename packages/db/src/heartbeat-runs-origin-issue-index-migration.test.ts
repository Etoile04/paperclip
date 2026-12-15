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

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

d("heartbeat runs origin-issue expression index migration", () => {
  it("applies full migration chain and uses the new index", async () => {
    const dbh = await startEmbeddedPostgresTestDatabase("pap6197-idx-");
    cleanups.push(() => dbh.cleanup());
    const sql = postgres(dbh.connectionString, { max: 1 });
    cleanups.push(async () => {
      await sql.end();
    });

    const idx = await sql`SELECT indexname FROM pg_indexes WHERE tablename = 'heartbeat_runs'`;
    const names = idx.map((r) => r.indexname as string);
    expect(names).toContain("heartbeat_runs_company_origin_issue_idx");

    // The createdFromIssueId-filtered issue-list query resolves origin runs
    // with the exact native/legacy precedence: coalesce(native_issue_id::text,
    // nullif(context_snapshot->>'issueId',''), nullif(context_snapshot->>'taskId',''),
    // nullif(context_snapshot->>'taskKey','')) IN (source.id::text,
    // source.identifier) — server/src/services/issue-creation-origin.ts. Without
    // an index on this expression the planner falls back to a Parallel Seq Scan
    // of heartbeat_runs that detoasts every run snapshot for the company
    // (NFM-6197: 60k runs / ~3.3 GB TOAST = 2.2-4.1 s per execution,
    // size-independent). The index matches upstream master's migration 0345
    // (e9b6c4d44) statement 2 byte-for-byte modulo CONCURRENTLY.
    await sql.unsafe("SET enable_seqscan = off");
    const plan = await sql.unsafe(
      "EXPLAIN SELECT heartbeat_runs.id::text FROM heartbeat_runs WHERE company_id = '00000000-0000-0000-0000-000000000001' AND coalesce(native_issue_id::text, nullif(context_snapshot->>'issueId', ''), nullif(context_snapshot->>'taskId', ''), nullif(context_snapshot->>'taskKey', '')) IN ('00000000-0000-0000-0000-000000000002', 'SOME-IDENTIFIER')",
    );
    const planText = plan.map((r) => Object.values(r)[0]).join("\n");
    expect(planText).toContain("heartbeat_runs_company_origin_issue_idx");

    // Idempotency: re-running the migration statements against an already
    // migrated database must be a no-op, not an error.
    const migrationSql = await readFile(
      fileURLToPath(
        new URL(
          "./migrations/0315_heartbeat_runs_company_origin_issue_index.sql",
          import.meta.url,
        ),
      ),
      "utf8",
    );
    const statements = migrationSql
      .split("--> statement-breakpoint")
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    expect(statements.length).toBeGreaterThan(0);
    for (const statement of statements) {
      await sql.unsafe(statement);
    }
  }, 240_000);
});
