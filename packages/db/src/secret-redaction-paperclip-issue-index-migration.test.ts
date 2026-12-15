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
    //
    // "Real row counts" is load-bearing. On an empty table every company-leading
    // btree ties in cost, and the planner settles for a plain company_id scan
    // with the whole OR demoted to a filter — 0316's upstream index-parity batch
    // widened that tie group and flipped the choice away from the expression
    // indexes (NFM-6205). That filtered scan visits every run of the company, so
    // it is exactly the detoast-class plan this migration exists to prevent.
    // Seed a skewed workload and ANALYZE so the BitmapOr of the two branch
    // indexes is the strictly cheaper plan, then require both names: each OR
    // branch must stay indexable, or the lookup degenerates again at scale.
    await sql`INSERT INTO companies (id, name, issue_prefix) VALUES ('00000000-0000-0000-0000-000000000001', 'Secret redaction planner', 'SRP')`;
    await sql`INSERT INTO agents (id, company_id, name, role, adapter_type) VALUES ('00000000-0000-0000-0000-000000000042', '00000000-0000-0000-0000-000000000001', 'Redaction planner', 'engineer', 'codex_local')`;
    await sql`INSERT INTO heartbeat_runs (company_id, agent_id, status, context_snapshot)
      SELECT '00000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000042', 'succeeded',
        jsonb_build_object('issueId', 'noise-' || g, 'paperclipIssue', jsonb_build_object('id', 'noise-' || g))
      FROM generate_series(1, 994) AS g`;
    await sql`INSERT INTO heartbeat_runs (company_id, agent_id, status, context_snapshot) VALUES
      ('00000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000042', 'succeeded', jsonb_build_object('issueId', 'x')),
      ('00000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000042', 'succeeded', jsonb_build_object('issueId', 'x')),
      ('00000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000042', 'succeeded', jsonb_build_object('issueId', 'x')),
      ('00000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000042', 'succeeded', jsonb_build_object('paperclipIssue', jsonb_build_object('id', 'x'))),
      ('00000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000042', 'succeeded', jsonb_build_object('paperclipIssue', jsonb_build_object('id', 'x'))),
      ('00000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000042', 'succeeded', jsonb_build_object('paperclipIssue', jsonb_build_object('id', 'x')))`;
    await sql.unsafe("ANALYZE heartbeat_runs");

    await sql.unsafe("SET enable_seqscan = off");
    const plan = await sql.unsafe(
      "EXPLAIN SELECT jsonb_build_object('paperclipSecretRedactions', context_snapshot -> 'paperclipSecretRedactions') FROM heartbeat_runs WHERE company_id = '00000000-0000-0000-0000-000000000001' AND (context_snapshot ->> 'issueId' = 'x' OR context_snapshot -> 'paperclipIssue' ->> 'id' = 'x')",
    );
    const planText = plan.map((r) => Object.values(r)[0]).join("\n");
    // Branch one (issueId) is served by the 0209 sibling expression index;
    // branch two (paperclipIssue.id) by the 0314 migration under test.
    expect(planText).toContain("heartbeat_runs_company_ctx_issue_created_idx");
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
