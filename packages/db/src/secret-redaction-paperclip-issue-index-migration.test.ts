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

d("secret redaction paperclipIssue expression index migration", () => {
  it("applies full migration chain and uses the new index", async () => {
    const dbh = await startEmbeddedPostgresTestDatabase("pap16575-idx-");
    cleanups.push(() => dbh.cleanup());
    const sql = postgres(dbh.connectionString, { max: 1 });
    cleanups.push(async () => { await sql.end(); });

    const idx = await sql`SELECT indexname FROM pg_indexes WHERE tablename = 'heartbeat_runs'`;
    const names = idx.map((r) => r.indexname as string);
    expect(names).toContain("heartbeat_runs_company_ctx_paperclip_issue_created_idx");

    // The per-issue secret-redaction registry lookup (valuesForIssue) ORs two
    // JSONB branches: context_snapshot ->> 'issueId' and context_snapshot ->
    // 'paperclipIssue' ->> 'id'. 0209 indexed only the first, so the whole OR
    // degenerated to a full seq scan of heartbeat_runs that detoasts every run
    // snapshot for the company (NFM-6195: 60k runs / ~3.3 GB TOAST = a fixed
    // ~12 s paid by every comments-touching route, size-independent). With both
    // expression indexes present the planner BitmapOrs at real row counts.
    await sql.unsafe("SET enable_seqscan = off");
    const plan = await sql.unsafe(
      "EXPLAIN SELECT jsonb_build_object('paperclipSecretRedactions', context_snapshot -> 'paperclipSecretRedactions') FROM heartbeat_runs WHERE company_id = '00000000-0000-0000-0000-000000000001' AND (context_snapshot ->> 'issueId' = 'x' OR context_snapshot -> 'paperclipIssue' ->> 'id' = 'x')",
    );
    const planText = plan.map((r) => Object.values(r)[0]).join("\n");
    expect(planText).toContain("heartbeat_runs_company_ctx_paperclip_issue_created_idx");

    // Idempotency: re-running the migration statements against an already
    // migrated database must be a no-op, not an error.
    const migrationSql = await readFile(
      fileURLToPath(
        new URL(
          "./migrations/0314_heartbeat_runs_secret_redaction_issue_index.sql",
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
