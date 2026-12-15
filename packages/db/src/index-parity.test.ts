import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  analyzeIndexParity,
  classifyIndexParity,
  decideIndexParityGateOutcome,
  defaultRepoRoot,
  formatIndexParityReport,
  indexParityFindingId,
  loadUpstreamChain,
  normalizeIndexBody,
  parseIndexDefinitions,
  parseLiveIndexDefinition,
  redactConnectionString,
  repoRootFromModuleUrl,
  resolveIndexParityGateMode,
  runIndexParityGate,
  type ChainIndexDef,
  type IndexParityBaselineEntry,
  type LiveCatalogState,
  type UpstreamChain,
} from "./index-parity.js";
import { INDEX_PARITY_BASELINE, INDEX_PARITY_BASELINE_REVIEWED } from "./index-parity-baseline.js";

function chainFromSql(sql: string, source = "0100_fixture.sql"): Map<string, ChainIndexDef> {
  return parseIndexDefinitions(sql, source);
}

function upstreamFromSql(sql: string): UpstreamChain {
  return {
    indexes: parseIndexDefinitions(sql, "0900_upstream_fixture.sql"),
    provenance: { ref: null, tipCommit: null, tipDate: null },
  };
}

function liveState(
  indexes: readonly {
    name: string;
    table: string;
    body: string;
    unique?: boolean;
    method?: string;
    relkind?: string;
    constraintOwned?: boolean;
  }[],
  tables: readonly string[] = [],
): LiveCatalogState {
  return {
    indexes: new Map(
      indexes.map((index) => [
        index.name,
        {
          name: index.name,
          table: index.table,
          relkind: index.relkind ?? "r",
          unique: index.unique ?? false,
          method: index.method ?? "btree",
          body: normalizeIndexBody(index.body),
        },
      ]),
    ),
    tables: new Set(tables),
    constraintOwnedIndexes: new Set(
      indexes.filter((index) => index.constraintOwned).map((index) => index.name),
    ),
  };
}

describe("index definition parsing", () => {
  it("parses plain, unique, concurrently, if-not-exists, and only variants", () => {
    const chain = chainFromSql(`
      CREATE INDEX "a_idx" ON "a" USING btree ("x");--> statement-breakpoint
      CREATE UNIQUE INDEX "a_uq" ON "a" USING btree ("y");--> statement-breakpoint
      CREATE INDEX CONCURRENTLY IF NOT EXISTS "a_c" ON "a" USING btree ("z");--> statement-breakpoint
      CREATE UNIQUE INDEX "a_only" ON ONLY "a" USING btree ("w");
    `);
    expect(chain.size).toBe(4);
    expect(chain.get("a_uq")?.unique).toBe(true);
    expect(chain.get("a_c")?.unique).toBe(false);
    expect(chain.get("a_only")?.body).toBe("w");
  });

  it("keeps full expression bodies across nested parens and newlines", () => {
    const chain = chainFromSql(`
      CREATE INDEX CONCURRENTLY IF NOT EXISTS "origin_idx" ON "heartbeat_runs" USING btree ("company_id",coalesce(
        "native_issue_id"::text,
        nullif("context_snapshot"->>'issueId', ''),
        nullif("context_snapshot"->>'taskId', '')
      ));
    `);
    const def = chain.get("origin_idx");
    expect(def).toBeDefined();
    expect(def?.body).toContain("coalesce(native_issue_id::text");
    expect(def?.body).toContain("nullif(context_snapshot->>'taskid','')");
  });

  it("ignores commented-out DDL", () => {
    const chain = chainFromSql(`
      -- CREATE INDEX "ghost_idx" ON "a" USING btree ("x");
      CREATE INDEX "real_idx" ON "a" USING btree ("x");
    `);
    expect(chain.has("ghost_idx")).toBe(false);
    expect(chain.has("real_idx")).toBe(true);
  });

  it("parses pg_get_indexdef renderings including ON ONLY and NULLS NOT DISTINCT", () => {
    const parsed = parseLiveIndexDefinition(
      'CREATE UNIQUE INDEX plugin_entities_external_idx ON public.plugin_entities USING btree (company_id, plugin_id, entity_type, external_id) NULLS NOT DISTINCT',
    );
    expect(parsed?.name).toBe("plugin_entities_external_idx");
    expect(parsed?.table).toBe("plugin_entities");
    expect(parsed?.unique).toBe(true);
    expect(parsed?.body).toBe("company_id,plugin_id,entity_type,external_id");

    const parent = parseLiveIndexDefinition(
      'CREATE INDEX partition_parent_idx ON ONLY public.heartbeat_run_events USING btree (company_id, created_at)',
    );
    expect(parent?.table).toBe("heartbeat_run_events");
    expect(parent?.body).toBe("company_id,created_at");
  });

  it("splits the partial-index predicate out of the body", () => {
    const parsed = parseLiveIndexDefinition(
      "CREATE UNIQUE INDEX active_uq ON public.items USING btree (company_id, kind) WHERE (status = ANY (ARRAY['open'::text]))",
    );
    expect(parsed?.body).toBe("company_id,kind");
  });

  it("normalizes quoting, casing, and whitespace on both sides", () => {
    expect(normalizeIndexBody('  "Company_Id", coalesce( "A"::text, \'\' )  ')).toBe(
      "company_id,coalesce(a::text,'')",
    );
  });
});

describe("index parity classification", () => {
  it("classifies exact-name, truncated-name, and same-body equivalents", () => {
    const longName = "very_long_index_name_that_exceeds_the_pg_identifier_limit_of_63_chars_xx";
    const classification = classifyIndexParity({
      chain: chainFromSql(`
        CREATE INDEX "exact_idx" ON "items" USING btree ("a");--> statement-breakpoint
        CREATE INDEX "${longName}" ON "items" USING btree ("b");--> statement-breakpoint
        CREATE INDEX "renamed_shape" ON "items" USING btree ("c","d");
      `),
      live: liveState(
        [
          { name: "exact_idx", table: "items", body: "a" },
          { name: longName.slice(0, 63), table: "items", body: "b" },
          { name: "live_side_name", table: "items", body: "c, d" },
        ],
        ["items"],
      ),
    });
    expect(classification.equivalentCount).toBe(3);
    expect(classification.trueMissing).toHaveLength(0);
    expect(classification.liveOnly).toHaveLength(0);
  });

  it("flags true-missing only on existing tables and inapplicable on absent ones", () => {
    const classification = classifyIndexParity({
      chain: chainFromSql(`
        CREATE INDEX "missing_idx" ON "items" USING btree ("a");--> statement-breakpoint
        CREATE INDEX "future_idx" ON "not_yet_built" USING btree ("a");
      `),
      live: liveState([{ name: "items_pkey", table: "items", body: "id", unique: true, constraintOwned: true }], ["items"]),
    });
    expect(classification.trueMissing.map((finding) => finding.index)).toEqual(["missing_idx"]);
    expect(classification.inapplicable.map((finding) => finding.index)).toEqual(["future_idx"]);
  });

  it("excludes constraint-owned, pkey, chain-named, and body-equivalent indexes from live-only", () => {
    const classification = classifyIndexParity({
      chain: chainFromSql(`CREATE INDEX "chain_named_idx" ON "items" USING btree ("a");`),
      live: liveState(
        [
          { name: "items_pkey", table: "items", body: "id", unique: true, constraintOwned: false },
          { name: "items_company_id_uq", table: "items", body: "company_id, id", unique: true, constraintOwned: true },
          { name: "chain_named_idx", table: "items", body: "a" },
          { name: "body_twin_idx", table: "items", body: "a" },
          { name: "orphan_idx", table: "items", body: "q" },
          { name: "partition_local_idx", table: "events_2026_06", body: "run_id", relkind: "r" },
        ],
        ["items", "events_2026_06"],
      ),
    });
    expect(classification.liveOnly.map((finding) => finding.index)).toEqual([
      "orphan_idx",
      "partition_local_idx",
    ]);
  });

  it("detects the upstream-only signature: upstream index on an existing table absent from chain and live", () => {
    const classification = classifyIndexParity({
      chain: chainFromSql(`CREATE INDEX "adopted_idx" ON "heartbeat_runs" USING btree ("company_id");`),
      upstream: upstreamFromSql(`
        CREATE INDEX "adopted_idx" ON "heartbeat_runs" USING btree ("company_id");--> statement-breakpoint
        CREATE INDEX "upstream_only_idx" ON "heartbeat_runs" USING btree ("company_id",coalesce("native_issue_id"::text,nullif("context_snapshot"->>'issueId','')));--> statement-breakpoint
        CREATE INDEX "future_table_idx" ON "not_yet_built" USING btree ("x");--> statement-breakpoint
        CREATE INDEX "live_covered_idx" ON "items" USING btree ("a");
      `),
      live: liveState([{ name: "items_a_idx", table: "items", body: "a" }], [
        "heartbeat_runs",
        "items",
      ]),
    });
    expect(classification.upstreamOnly.map((finding) => finding.index)).toEqual([
      "upstream_only_idx",
    ]);
    expect(classification.upstreamCoveredByChain).toBe(1);
    expect(classification.upstreamCoveredByLive).toBe(1);
    expect(classification.upstreamInapplicableCount).toBe(1);
  });
});

describe("baseline matching", () => {
  const baseline: readonly IndexParityBaselineEntry[] = [
    {
      id: indexParityFindingId("true-missing-index", "0100_fixture.sql", "items", "missing_idx"),
      rule: "true-missing-index",
      source: "0100_fixture.sql",
      table: "items",
      index: "missing_idx",
      reason: "by-design fixture",
    },
  ];

  it("splits findings into baseline-covered and actionable and gates the verdict on true-missing only", () => {
    const classification = classifyIndexParity({
      chain: chainFromSql(`
        CREATE INDEX "missing_idx" ON "items" USING btree ("a");--> statement-breakpoint
        CREATE INDEX "missing2_idx" ON "items" USING btree ("b");
      `),
      upstream: upstreamFromSql(`CREATE INDEX "up_only_idx" ON "items" USING btree ("z");`),
      live: liveState([{ name: "orphan_idx", table: "items", body: "q" }], ["items"]),
    });
    const analysis = analyzeIndexParity({ classification, baseline });
    expect(analysis.actionableTrueMissing.map((finding) => finding.index)).toEqual([
      "missing2_idx",
    ]);
    expect(analysis.baselineFindings.map((finding) => finding.index)).toEqual(["missing_idx"]);
    expect(analysis.actionableLiveOnly.map((finding) => finding.index)).toEqual(["orphan_idx"]);
    expect(analysis.actionableUpstreamOnly.map((finding) => finding.index)).toEqual([
      "up_only_idx",
    ]);
    expect(analysis.ok).toBe(false);
  });

  it("stays ok when only live-only and upstream-only findings are actionable", () => {
    const classification = classifyIndexParity({
      chain: chainFromSql(`CREATE INDEX "present_idx" ON "items" USING btree ("a");`),
      live: liveState([{ name: "present_idx", table: "items", body: "a" }, { name: "orphan_idx", table: "items", body: "q" }], ["items"]),
    });
    const analysis = analyzeIndexParity({ classification, baseline: [] });
    expect(analysis.ok).toBe(true);
    expect(analysis.actionableLiveOnly.map((finding) => finding.index)).toEqual(["orphan_idx"]);
  });

  it("reports stale baseline ids that the chains no longer produce", () => {
    const classification = classifyIndexParity({
      chain: chainFromSql(`CREATE INDEX "missing_idx" ON "items" USING btree ("a");`),
      live: liveState([], ["items"]),
    });
    const extendedBaseline: readonly IndexParityBaselineEntry[] = [
        ...baseline,
        {
          id: indexParityFindingId("live-only-index", "live", "items", "gone_orphan_idx"),
          rule: "live-only-index",
          source: "live",
          table: "items",
          index: "gone_orphan_idx",
          reason: "stale fixture",
        },
      ];
    const analysis = analyzeIndexParity({
      classification,
      baseline: extendedBaseline,
    });
    expect(analysis.staleBaselineIds).toEqual([
      indexParityFindingId("live-only-index", "live", "items", "gone_orphan_idx"),
    ]);
  });
});

describe("finding identity", () => {
  it("derives stable 16-hex ids that change with any field", () => {
    const base = indexParityFindingId("true-missing-index", "0100.sql", "items", "a_idx");
    expect(base).toMatch(/^[0-9a-f]{16}$/);
    expect(indexParityFindingId("true-missing-index", "0100.sql", "items", "a_idx")).toBe(base);
    expect(indexParityFindingId("true-missing-index", "0101.sql", "items", "a_idx")).not.toBe(base);
    expect(indexParityFindingId("true-missing-index", "0100.sql", "other", "a_idx")).not.toBe(base);
    expect(indexParityFindingId("live-only-index", "live", "items", "a_idx")).not.toBe(base);
  });
});

describe("shipped baseline integrity", () => {
  it("is dated and every entry id re-derives from its fields", () => {
    expect(INDEX_PARITY_BASELINE_REVIEWED).toBe("2026-12-15");
    const seen = new Set<string>();
    for (const entry of INDEX_PARITY_BASELINE) {
      expect(entry.id).toBe(
        indexParityFindingId(entry.rule, entry.source, entry.table, entry.index),
      );
      expect(seen.has(entry.id)).toBe(false);
      seen.add(entry.id);
      expect(entry.reason.length).toBeGreaterThan(20);
    }
  });

  it("pins the reviewed counts: 22 true-missing and 50 live-only", () => {
    const counts = INDEX_PARITY_BASELINE.reduce<Record<string, number>>((acc, entry) => {
      acc[entry.rule] = (acc[entry.rule] ?? 0) + 1;
      return acc;
    }, {});
    expect(counts["true-missing-index"]).toBe(22);
    expect(counts["live-only-index"]).toBe(50);
  });
});

describe("report formatting", () => {
  it("renders counts, findings, and the verdict line", () => {
    const classification = classifyIndexParity({
      chain: chainFromSql(`CREATE INDEX "missing_idx" ON "items" USING btree ("a");`),
      live: liveState([{ name: "items_pkey", table: "items", body: "id", unique: true }], ["items"]),
    });
    const report = formatIndexParityReport(
      analyzeIndexParity({ classification, baseline: [] }),
    );
    expect(report).toContain("TRUE-MISSING on existing tables (hazard class): 1");
    expect(report).toContain("items.missing_idx");
    expect(report).toContain("verdict: FAIL");
  });

  it("truncates long finding lists", () => {
    const many = Array.from({ length: 20 }, (_, index) => ({
      name: `orphan_${index}_idx`,
      table: "items",
      body: `col_${index}`,
    }));
    const classification = classifyIndexParity({
      chain: chainFromSql(`CREATE INDEX "present_idx" ON "items" USING btree ("a");`),
      live: liveState(
        [ { name: "present_idx", table: "items", body: "a" }, ...many ],
        ["items"],
      ),
    });
    const report = formatIndexParityReport(
      analyzeIndexParity({ classification, baseline: [] }),
    );
    expect(report).toContain("... and 5 more");
    expect(report).toContain("verdict: OK");
  });
});

describe("index access method", () => {
  it("parses USING from chain definitions and defaults plain DDL to btree", () => {
    const chain = chainFromSql(`
      CREATE INDEX "plain_idx" ON "a" ("x");--> statement-breakpoint
      CREATE INDEX "gin_idx" ON "a" USING gin ("y");--> statement-breakpoint
      CREATE UNIQUE INDEX "gist_uq" ON "a" USING gist ("z");--> statement-breakpoint
    `);
    expect(chain.get("plain_idx")?.method).toBe("btree");
    expect(chain.get("gin_idx")?.method).toBe("gin");
    expect(chain.get("gist_uq")?.method).toBe("gist");
  });

  it("parses the access method from pg_get_indexdef renderings", () => {
    const parsed = parseLiveIndexDefinition(
      "CREATE INDEX search_idx ON public.items USING gin (title gin_trgm_ops)",
    );
    expect(parsed?.method).toBe("gin");
  });

  it("treats differing methods as different shapes even with identical bodies", () => {
    const classification = classifyIndexParity({
      chain: chainFromSql(`
        CREATE INDEX "items_body_idx" ON "items" ("a");--> statement-breakpoint
        CREATE INDEX "items_search_idx" ON "items" USING gin ("b");
      `),
      live: liveState(
        [
          { name: "live_gin_twin", table: "items", body: "a", method: "gin" },
          { name: "items_search_idx", table: "items", body: "b", method: "gin" },
        ],
        ["items"],
      ),
    });
    expect(classification.trueMissing.map((finding) => finding.index)).toEqual(["items_body_idx"]);
    expect(classification.liveOnly.map((finding) => finding.index)).toEqual(["live_gin_twin"]);
    expect(classification.equivalentCount).toBe(1);
  });
});

describe("gate mode resolution", () => {
  it("defaults to fail when unset or unrecognized (fail-closed)", () => {
    expect(resolveIndexParityGateMode(undefined)).toBe("fail");
    expect(resolveIndexParityGateMode("")).toBe("fail");
    expect(resolveIndexParityGateMode("sometimes")).toBe("fail");
  });

  it("honors explicit modes", () => {
    expect(resolveIndexParityGateMode("off")).toBe("off");
    expect(resolveIndexParityGateMode("warn")).toBe("warn");
    expect(resolveIndexParityGateMode("fail")).toBe("fail");
  });
});

describe("gate outcome decision", () => {
  it("throws in fail mode on actionable findings and passes when clean", () => {
    expect(decideIndexParityGateOutcome("fail", false)).toEqual({
      shouldThrow: true,
      downgradeToWarning: false,
    });
    expect(decideIndexParityGateOutcome("fail", true)).toEqual({
      shouldThrow: false,
      downgradeToWarning: false,
    });
  });

  it("never throws in warn mode", () => {
    expect(decideIndexParityGateOutcome("warn", false)).toEqual({
      shouldThrow: false,
      downgradeToWarning: true,
    });
    expect(decideIndexParityGateOutcome("warn", true)).toEqual({
      shouldThrow: false,
      downgradeToWarning: true,
    });
  });
});

describe("gate runner", () => {
  it("skips entirely in off mode without touching the database", async () => {
    const calls: { level: string; message: string }[] = [];
    const logger = {
      info: (message: string) => calls.push({ level: "info", message }),
      warn: (message: string) => calls.push({ level: "warn", message }),
      error: (message: string) => calls.push({ level: "error", message }),
    };
    const result = await runIndexParityGate({
      mode: "off",
      logger,
      // Refused port: this resolves only because "off" returns before any DB dial.
      connectionString: "postgresql://gate-canary:canary@127.0.0.1:1/none",
    });
    expect(result).toEqual({ skipped: true, ok: true, report: null });
    expect(calls).toEqual([
      { level: "info", message: "Index parity gate disabled (PAPERCLIP_INDEX_PARITY_GATE=off)" },
    ]);
  });
});

describe("upstream loading", () => {
  it("degrades to unavailable when the repo cannot serve the ref", async () => {
    const scratch = await mkdtemp(join(tmpdir(), "parity-gate-test-"));
    try {
      const load = await loadUpstreamChain({ upstreamRef: "upstream/master", repoRoot: scratch });
      expect(load.upstream).toBeNull();
      expect(load.upstreamUnavailable).toBeTruthy();
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });

  it("returns no upstream and no error when the ref is explicitly disabled", async () => {
    const load = await loadUpstreamChain({ upstreamRef: "" });
    expect(load).toEqual({ upstream: null, upstreamUnavailable: null });
  });

  it("parses an upstream snapshot directory", async () => {
    const scratch = await mkdtemp(join(tmpdir(), "parity-gate-test-"));
    try {
      await writeFile(
        join(scratch, "0900_upstream.sql"),
        'CREATE INDEX "up_idx" ON "upstream_table" USING btree ("x");\n',
      );
      const load = await loadUpstreamChain({ upstreamDir: scratch });
      expect(load.upstreamUnavailable).toBeNull();
      expect(load.upstream?.indexes.get("up_idx")?.method).toBe("btree");
      expect(load.upstream?.provenance.ref).toBeNull();
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });
});

describe("repo root default", () => {
  it("resolves three levels to the repo root for both src and dist module layouts", () => {
    expect(repoRootFromModuleUrl("file:///repo/packages/db/src/index-parity.ts")).toBe("/repo/");
    expect(repoRootFromModuleUrl("file:///repo/packages/db/dist/index-parity.js")).toBe("/repo/");
  });

  it("resolves inside this repo (packages/db is a child of the default root)", () => {
    expect(existsSync(join(defaultRepoRoot(), "packages", "db", "package.json"))).toBe(true);
  });
});

describe("connection string redaction", () => {
  it("masks the password while keeping the routing parts", () => {
    expect(redactConnectionString("postgresql://user:secretpw@db.example.com:5432/app")).toBe(
      "postgresql://user:***@db.example.com:5432/app",
    );
  });

  it("leaves credential-free connection strings untouched", () => {
    expect(redactConnectionString("postgresql://db.example.com:5432/app")).toBe(
      "postgresql://db.example.com:5432/app",
    );
  });

  it("never echoes unparseable input", () => {
    expect(redactConnectionString("not a connection string")).toBe("[redacted connection string]");
  });
});
