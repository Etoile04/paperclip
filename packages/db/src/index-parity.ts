import { createHash } from "node:crypto";
import { execFile as execFileCallback } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import postgres from "postgres";
import { INDEX_PARITY_BASELINE } from "./index-parity-baseline.js";

const execFile = promisify(execFileCallback);

/**
 * Migration/index parity: compares the indexes a migration chain defines
 * against what the live database actually has. Born from NFM-6196: an
 * upstream migration's index silently missing from this instance was paid
 * as a per-request seq scan (NFM-6188/NFM-6195 incident class). Drizzle's
 * hash-based journal reconciliation cannot see schema-object drift because
 * re-authored chains re-hash cleanly, so the comparison has to happen at
 * the schema-object level, read-only, against the catalog.
 */

export type IndexParityRule =
  | "true-missing-index"
  | "inapplicable-index"
  | "live-only-index"
  | "upstream-only-index";

export type ChainIndexDef = {
  readonly name: string;
  readonly table: string;
  readonly unique: boolean;
  /** Index access method ("btree" when the DDL omits USING). */
  readonly method: string;
  /** Normalized column expression (whitespace-free, lowercased, unquoted). */
  readonly body: string;
  /** Migration file the definition came from. */
  readonly source: string;
};

export type LiveIndexState = {
  readonly name: string;
  readonly table: string;
  /** pg_class.relkind of the indexed table ("r" heap, "p" partitioned). */
  readonly relkind: string;
  readonly unique: boolean;
  /** Index access method from pg_get_indexdef ("btree"/"gin"/...). */
  readonly method: string;
  readonly body: string;
};

export type LiveCatalogState = {
  readonly indexes: ReadonlyMap<string, LiveIndexState>;
  readonly tables: ReadonlySet<string>;
  readonly constraintOwnedIndexes: ReadonlySet<string>;
};

export type IndexParityFinding = {
  readonly id: string;
  readonly rule: IndexParityRule;
  /** Chain/upstream migration file, or "live" for live-only findings. */
  readonly source: string;
  readonly table: string;
  readonly index: string;
};

export type IndexParityClassification = {
  readonly chainIndexCount: number;
  readonly liveIndexCount: number;
  readonly tableCount: number;
  readonly equivalentCount: number;
  readonly trueMissing: readonly IndexParityFinding[];
  readonly inapplicable: readonly IndexParityFinding[];
  readonly liveOnly: readonly IndexParityFinding[];
  readonly upstreamOnly: readonly IndexParityFinding[];
  readonly upstreamIndexCount: number;
  readonly upstreamCoveredByChain: number;
  readonly upstreamCoveredByLive: number;
  readonly upstreamInapplicableCount: number;
};

export type IndexParityBaselineEntry = {
  readonly id: string;
  readonly rule: IndexParityRule;
  readonly source: string;
  readonly table: string;
  readonly index: string;
  readonly reason: string;
};

export type IndexParityAnalysis = {
  readonly classification: IndexParityClassification;
  readonly baselineFindings: readonly IndexParityFinding[];
  readonly actionableTrueMissing: readonly IndexParityFinding[];
  readonly actionableLiveOnly: readonly IndexParityFinding[];
  readonly actionableUpstreamOnly: readonly IndexParityFinding[];
  readonly staleBaselineIds: readonly string[];
  /** True when no actionable true-missing findings remain. */
  readonly ok: boolean;
};

export type UpstreamProvenance = {
  readonly ref: string | null;
  readonly tipCommit: string | null;
  readonly tipDate: string | null;
};

const UPSTREAM_MIGRATIONS_DIR = "packages/db/src/migrations";

const CHAIN_INDEX_RE =
  /CREATE\s+(UNIQUE\s+)?INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+NOT\s+EXISTS\s+)?["`]?([a-zA-Z0-9_]+)["`]?\s+ON\s+(?:ONLY\s+)?["`]?(?:public\.)?["`]?([a-zA-Z0-9_]+)["`]?\s*(?:USING\s+([a-zA-Z]+)\s*)?\(/gi;

const LIVE_INDEXDEF_RE =
  /^CREATE\s+(UNIQUE\s+)?INDEX\s+"?([a-zA-Z0-9_]+)"?\s+ON\s+(?:ONLY\s+)?(?:public\.)?"?([a-zA-Z0-9_]+)"?\s+USING\s+(\w+)\s+\(([\s\S]*)\)\s*(?:NULLS\s+NOT\s+DISTINCT)?\s*(?:WHERE\s+([\s\S]*))?$/i;

const POSTGRES_IDENTIFIER_LIMIT = 63;

export function normalizeIndexBody(value: string): string {
  return value
    .replace(/--[^\n]*/g, " ")
    .replace(/\s+/g, "")
    .toLowerCase()
    .replaceAll('"', "")
    .replaceAll("`", "");
}

function stripLineComments(sql: string): string {
  return sql
    .split("\n")
    .map((line) => (line.trimStart().startsWith("--") ? "" : line))
    .join("\n");
}

/**
 * Captures the balanced-paren column list starting at `openParen` (the
 * index of the opening paren). Plain first-paren regexes truncate on
 * expression indexes such as `coalesce("a"::text, nullif("b"->>'x', ''))`.
 */
function captureBalancedParenBody(sql: string, openParen: number): string | null {
  let depth = 0;
  for (let index = openParen; index < sql.length; index += 1) {
    const char = sql[index];
    if (char === "(") depth += 1;
    if (char === ")") {
      depth -= 1;
      if (depth === 0) return sql.slice(openParen + 1, index);
    }
  }
  return null;
}

export function parseIndexDefinitions(sql: string, source: string): Map<string, ChainIndexDef> {
  const text = stripLineComments(sql);
  const found = new Map<string, ChainIndexDef>();
  for (const match of text.matchAll(CHAIN_INDEX_RE)) {
    const unique = Boolean(match[1]);
    const name = match[2];
    const table = match[3];
    const method = (match[4] ?? "btree").toLowerCase();
    const body = captureBalancedParenBody(text, match.index + match[0].length - 1);
    if (!name || !table || body === null) continue;
    found.set(name, { name, table, unique, method, body: normalizeIndexBody(body), source });
  }
  return found;
}

/** Parses a `pg_get_indexdef` rendering into its access method and body columns, if recognized. */
export function parseLiveIndexDefinition(definition: string): {
  readonly name: string;
  readonly table: string;
  readonly unique: boolean;
  readonly method: string;
  readonly body: string;
} | null {
  const match = LIVE_INDEXDEF_RE.exec(definition);
  const rawBody = match?.[5];
  if (!match || rawBody === undefined) return null;
  const predicateSplit = rawBody.lastIndexOf(") WHERE (");
  const body = predicateSplit === -1 ? rawBody : rawBody.slice(0, predicateSplit);
  return {
    name: match[2],
    table: match[3],
    unique: Boolean(match[1]),
    method: (match[4] ?? "btree").toLowerCase(),
    body: normalizeIndexBody(body),
  };
}

export async function collectChainIndexes(chainDir: string): Promise<Map<string, ChainIndexDef>> {
  const entries = (await readdir(chainDir)).filter((entry) => entry.endsWith(".sql")).sort();
  const chain = new Map<string, ChainIndexDef>();
  for (const entry of entries) {
    const sql = await readFile(`${chainDir}/${entry}`, "utf8");
    for (const [name, def] of parseIndexDefinitions(sql, entry)) {
      chain.set(name, def);
    }
  }
  return chain;
}

async function listUpstreamMigrationFiles(repoRoot: string, ref: string): Promise<string[]> {
  const { stdout } = await execFile("git", [
    "-C",
    repoRoot,
    "ls-tree",
    "--name-only",
    ref,
    "--",
    `${UPSTREAM_MIGRATIONS_DIR}/`,
  ]);
  return stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.endsWith(".sql"))
    .sort();
}

async function upstreamTip(repoRoot: string, ref: string): Promise<UpstreamProvenance> {
  try {
    const { stdout } = await execFile("git", [
      "-C",
      repoRoot,
      "log",
      "-1",
      "--format=%H%n%cI",
      ref,
    ]);
    const [commit, date] = stdout.trim().split("\n");
    return { ref, tipCommit: commit ?? null, tipDate: date ?? null };
  } catch {
    return { ref, tipCommit: null, tipDate: null };
  }
}

export type UpstreamChain = {
  readonly indexes: ReadonlyMap<string, ChainIndexDef>;
  readonly provenance: UpstreamProvenance;
};

/**
 * Reads an upstream migration chain from a local git ref (e.g. the
 * paperclipai/paperclip master ref in the fork checkout, or a pinned
 * snapshot sha). Read-only git access; network is never touched.
 */
export async function collectUpstreamIndexesFromGitRef(
  repoRoot: string,
  ref: string,
): Promise<UpstreamChain> {
  const files = await listUpstreamMigrationFiles(repoRoot, ref);
  const indexes = new Map<string, ChainIndexDef>();
  const concurrency = 8;
  for (let start = 0; start < files.length; start += concurrency) {
    const batch = files.slice(start, start + concurrency);
    const contents = await Promise.all(
      batch.map(async (file) => {
        const { stdout } = await execFile("git", [
          "-C",
          repoRoot,
          "show",
          `${ref}:${file}`,
        ]);
        return { file, stdout };
      }),
    );
    for (const { file, stdout } of contents) {
      const source = file.split("/").pop() ?? file;
      for (const [name, def] of parseIndexDefinitions(stdout, source)) {
        indexes.set(name, def);
      }
    }
  }
  return { indexes, provenance: await upstreamTip(repoRoot, ref) };
}

/** Parses an upstream chain already materialized as a directory of .sql files. */
export async function collectUpstreamIndexesFromDir(dir: string): Promise<UpstreamChain> {
  return {
    indexes: await collectChainIndexes(dir),
    provenance: { ref: null, tipCommit: null, tipDate: null },
  };
}

export async function collectLiveCatalogState(
  connectionString: string,
): Promise<LiveCatalogState> {
  const sql = postgres(connectionString, { max: 1, onnotice: () => {} });
  try {
    const indexRows = await sql.unsafe<{
      index_name: string;
      table_name: string;
      relkind: string;
      definition: string;
    }[]>(
      `SELECT i.relname AS index_name, t.relname AS table_name, t.relkind, pg_get_indexdef(idx.indexrelid) AS definition
       FROM pg_index idx
       JOIN pg_class i ON i.oid = idx.indexrelid
       JOIN pg_class t ON t.oid = idx.indrelid
       JOIN pg_namespace n ON n.oid = t.relnamespace
       WHERE n.nspname = 'public' AND t.relkind IN ('r', 'p')
       ORDER BY t.relname, i.relname`,
    );
    const tableRows = await sql.unsafe<{ tablename: string }[]>(
      `SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`,
    );
    const constraintRows = await sql.unsafe<{ index_name: string }[]>(
      `SELECT i.relname AS index_name
       FROM pg_constraint c
       JOIN pg_class i ON i.oid = c.conindid
       JOIN pg_namespace n ON n.oid = c.connamespace
       WHERE n.nspname = 'public'`,
    );

    const indexes = new Map<string, LiveIndexState>();
    for (const row of indexRows) {
      const parsed = parseLiveIndexDefinition(row.definition);
      if (!parsed) continue;
      indexes.set(row.index_name, {
        name: row.index_name,
        table: row.table_name,
        relkind: row.relkind,
        unique: parsed.unique,
        method: parsed.method,
        body: parsed.body,
      });
    }
    return {
      indexes,
      tables: new Set(tableRows.map((row) => row.tablename)),
      constraintOwnedIndexes: new Set(constraintRows.map((row) => row.index_name)),
    };
  } finally {
    await sql.end();
  }
}

/** Shape identity includes the access method: a chain btree and a live gin index with the same column body are different shapes. */
function shapeKey(table: string, unique: boolean, method: string, body: string): string {
  return `${table}\0${unique}\0${method}\0${body}`;
}

function buildShapeLookup(defs: Iterable<ChainIndexDef>): Set<string> {
  const lookup = new Set<string>();
  for (const def of defs) lookup.add(shapeKey(def.table, def.unique, def.method, def.body));
  return lookup;
}

type NameLookup = ReadonlyMap<string, { readonly table: string }>;

function buildNameLookup(defs: Iterable<ChainIndexDef>): NameLookup {
  const lookup = new Map<string, { table: string }>();
  for (const def of defs) lookup.set(def.name, { table: def.table });
  return lookup;
}

function hasEquivalent(
  def: ChainIndexDef,
  names: NameLookup,
  shapes: ReadonlySet<string>,
): boolean {
  if (names.has(def.name) || names.has(def.name.slice(0, POSTGRES_IDENTIFIER_LIMIT))) {
    return true;
  }
  return shapes.has(shapeKey(def.table, def.unique, def.method, def.body));
}

export function classifyIndexParity(input: {
  chain: ReadonlyMap<string, ChainIndexDef>;
  upstream?: UpstreamChain | null;
  live: LiveCatalogState;
}): IndexParityClassification {
  const { chain, upstream, live } = input;

  const chainNames = buildNameLookup(chain.values());
  const chainShapes = buildShapeLookup(chain.values());
  const liveNames = buildNameLookup(
    [...live.indexes.values()].map((index) => ({
      name: index.name,
      table: index.table,
      unique: index.unique,
      method: index.method,
      body: index.body,
      source: "live",
    })),
  );
  const liveShapes = buildShapeLookup(
    [...live.indexes.values()].map((index) => ({
      name: index.name,
      table: index.table,
      unique: index.unique,
      method: index.method,
      body: index.body,
      source: "live",
    })),
  );

  const trueMissing: IndexParityFinding[] = [];
  const inapplicable: IndexParityFinding[] = [];
  let equivalentCount = 0;

  for (const def of chain.values()) {
    if (hasEquivalent(def, liveNames, liveShapes)) {
      equivalentCount += 1;
      continue;
    }
    const finding: IndexParityFinding = {
      id: indexParityFindingId("true-missing-index", def.source, def.table, def.name),
      rule: "true-missing-index",
      source: def.source,
      table: def.table,
      index: def.name,
    };
    if (live.tables.has(def.table)) {
      trueMissing.push(finding);
    } else {
      inapplicable.push(finding);
    }
  }

  const liveOnly: IndexParityFinding[] = [];
  for (const index of live.indexes.values()) {
    if (
      chainNames.has(index.name) ||
      chainNames.has(index.name.slice(0, POSTGRES_IDENTIFIER_LIMIT))
    ) {
      continue;
    }
    if (live.constraintOwnedIndexes.has(index.name) || index.name.endsWith("_pkey")) {
      continue;
    }
    if (chainShapes.has(shapeKey(index.table, index.unique, index.method, index.body))) {
      continue;
    }
    liveOnly.push({
      id: indexParityFindingId("live-only-index", "live", index.table, index.name),
      rule: "live-only-index",
      source: "live",
      table: index.table,
      index: index.name,
    });
  }

  const upstreamOnly: IndexParityFinding[] = [];
  let upstreamCoveredByChain = 0;
  let upstreamCoveredByLive = 0;
  let upstreamInapplicableCount = 0;
  if (upstream) {
    for (const def of upstream.indexes.values()) {
      if (hasEquivalent(def, chainNames, chainShapes)) {
        upstreamCoveredByChain += 1;
        continue;
      }
      if (hasEquivalent(def, liveNames, liveShapes)) {
        upstreamCoveredByLive += 1;
        continue;
      }
      if (!live.tables.has(def.table)) {
        upstreamInapplicableCount += 1;
        continue;
      }
      upstreamOnly.push({
        id: indexParityFindingId("upstream-only-index", def.source, def.table, def.name),
        rule: "upstream-only-index",
        source: def.source,
        table: def.table,
        index: def.name,
      });
    }
  }

  return {
    chainIndexCount: chain.size,
    liveIndexCount: live.indexes.size,
    tableCount: live.tables.size,
    equivalentCount,
    trueMissing,
    inapplicable,
    liveOnly,
    upstreamOnly,
    upstreamIndexCount: upstream?.indexes.size ?? 0,
    upstreamCoveredByChain,
    upstreamCoveredByLive,
    upstreamInapplicableCount,
  };
}

export function indexParityFindingId(
  rule: IndexParityRule,
  source: string,
  table: string,
  index: string,
): string {
  return createHash("sha256")
    .update(`${rule}\0${source}\0${table}\0${index}`)
    .digest("hex")
    .slice(0, 16);
}

function matchBaseline(
  findings: readonly IndexParityFinding[],
  baselineIds: ReadonlySet<string>,
): { readonly matched: readonly IndexParityFinding[]; readonly actionable: readonly IndexParityFinding[] } {
  const matched: IndexParityFinding[] = [];
  const actionable: IndexParityFinding[] = [];
  for (const finding of findings) {
    if (baselineIds.has(finding.id)) {
      matched.push(finding);
    } else {
      actionable.push(finding);
    }
  }
  return { matched, actionable };
}

export function analyzeIndexParity(input: {
  classification: IndexParityClassification;
  baseline: readonly IndexParityBaselineEntry[];
}): IndexParityAnalysis {
  const baselineIds = new Set(input.baseline.map((entry) => entry.id));
  const trueMissing = matchBaseline(input.classification.trueMissing, baselineIds);
  const liveOnly = matchBaseline(input.classification.liveOnly, baselineIds);
  const upstreamOnly = matchBaseline(input.classification.upstreamOnly, baselineIds);

  const seenFindingIds = new Set([
    ...trueMissing.matched.map((finding) => finding.id),
    ...liveOnly.matched.map((finding) => finding.id),
    ...upstreamOnly.matched.map((finding) => finding.id),
  ]);
  const staleBaselineIds = [...baselineIds].filter((id) => !seenFindingIds.has(id));

  return {
    classification: input.classification,
    baselineFindings: [...trueMissing.matched, ...liveOnly.matched, ...upstreamOnly.matched],
    actionableTrueMissing: trueMissing.actionable,
    actionableLiveOnly: liveOnly.actionable,
    actionableUpstreamOnly: upstreamOnly.actionable,
    staleBaselineIds,
    ok: trueMissing.actionable.length === 0,
  };
}

const REPORT_LIST_LIMIT = 15;

function formatFindingList(
  lines: string[],
  findings: readonly IndexParityFinding[],
  label: string,
): void {
  lines.push(`${label}: ${findings.length}`);
  for (const finding of findings.slice(0, REPORT_LIST_LIMIT)) {
    lines.push(`  ${finding.table}.${finding.index}  (source: ${finding.source})`);
  }
  if (findings.length > REPORT_LIST_LIMIT) {
    lines.push(`  ... and ${findings.length - REPORT_LIST_LIMIT} more`);
  }
}

export function formatIndexParityReport(
  analysis: IndexParityAnalysis,
  upstream?: UpstreamProvenance | null,
  upstreamUnavailable?: string | null,
): string {
  const { classification } = analysis;
  const lines: string[] = [];
  lines.push(
    `chain: ${classification.chainIndexCount} index defs | live: ${classification.liveIndexCount} indexes on ${classification.tableCount} tables | equivalent: ${classification.equivalentCount}`,
  );
  if (upstream?.ref || upstream?.tipCommit) {
    lines.push(
      `upstream: ${upstream.tipCommit?.slice(0, 12) ?? "unknown"}${upstream.tipDate ? ` (${upstream.tipDate.slice(0, 10)})` : ""} — ${classification.upstreamIndexCount} index defs, ${classification.upstreamCoveredByChain} covered by chain, ${classification.upstreamCoveredByLive} covered by live`,
    );
  } else if (upstreamUnavailable) {
    lines.push(`upstream: UNAVAILABLE (${upstreamUnavailable}) — upstream-only class skipped this run`);
  }
  formatFindingList(lines, analysis.actionableTrueMissing, "TRUE-MISSING on existing tables (hazard class)");
  formatFindingList(lines, analysis.actionableLiveOnly, "LIVE-ONLY not in baseline (no chain source, not constraint-backed)");
  formatFindingList(lines, analysis.actionableUpstreamOnly, "UPSTREAM-ONLY on existing tables (warn class — neither chain nor live has it)");
  formatFindingList(lines, classification.inapplicable, "INAPPLICABLE (table absent from this DB)");
  lines.push(`baseline-covered findings: ${analysis.baselineFindings.length}`);
  if (analysis.staleBaselineIds.length > 0) {
    lines.push(
      `stale baseline ids (no longer produced by the chains — refresh the baseline): ${analysis.staleBaselineIds.length}`,
    );
  }
  lines.push(analysis.ok ? "verdict: OK (no actionable true-missing findings)" : "verdict: FAIL (actionable true-missing findings)");
  return lines.join("\n");
}

export type IndexParityGateMode = "off" | "warn" | "fail";

export function resolveIndexParityGateMode(value: string | undefined): IndexParityGateMode {
  if (value === "off" || value === "warn" || value === "fail") return value;
  return "fail";
}

export type IndexParityGateLogger = {
  readonly info: (message: string) => void;
  readonly warn: (message: string) => void;
  readonly error: (message: string) => void;
};

export type IndexParityGateResult = {
  readonly skipped: boolean;
  readonly ok: boolean;
  readonly report: string | null;
};

export type IndexParityGateDecision = {
  /** True when the gate must throw so an upgrade cannot proceed silently. */
  readonly shouldThrow: boolean;
  /** True when findings are reported as warnings rather than failures. */
  readonly downgradeToWarning: boolean;
};

/**
 * Pure mode+verdict decision for the gate. In "fail" mode an actionable
 * true-missing finding throws; "warn" downgrades every finding class to a
 * logged warning; "off" never reaches this decision (the runner skips first).
 */
export function decideIndexParityGateOutcome(
  mode: Exclude<IndexParityGateMode, "off">,
  analysisOk: boolean,
): IndexParityGateDecision {
  return {
    shouldThrow: mode === "fail" && !analysisOk,
    downgradeToWarning: mode === "warn",
  };
}

export type IndexParityGateOptions = {
  readonly mode?: IndexParityGateMode;
  readonly logger?: IndexParityGateLogger;
  readonly chainDir?: string;
  readonly upstreamRef?: string | null;
  readonly upstreamDir?: string | null;
  readonly repoRoot?: string;
  readonly connectionString: string;
};

function defaultChainDir(): string {
  return fileURLToPath(new URL("./migrations", import.meta.url));
}

/** Resolves the repo root from a module URL at <root>/packages/db/src/*.ts or <root>/packages/db/dist/*.js. */
export function repoRootFromModuleUrl(moduleUrl: string): string {
  return fileURLToPath(new URL("../../../", moduleUrl));
}

/** packages/db/src/index-parity.ts → repo root. Three levels up from src/ (db/ → packages/ → repo); the compiled dist layout sits in packages/db/dist and the same arithmetic lands on the repo root. */
export function defaultRepoRoot(): string {
  return repoRootFromModuleUrl(import.meta.url);
}

/** Masks the password in a postgres connection string so it can be logged or embedded in generated output. */
export function redactConnectionString(connectionString: string): string {
  try {
    const url = new URL(connectionString);
    if (!url.password) return connectionString;
    url.password = "***";
    return url.toString();
  } catch {
    // Unparseable DSN: never echo credential-bearing input into logs.
    return "[redacted connection string]";
  }
}

export type UpstreamChainLoad = {
  readonly upstream: UpstreamChain | null;
  /** Set when the upstream reference could not be read (unfetched ref, missing repo): the gate degrades to chain+live coverage and the report says so. */
  readonly upstreamUnavailable: string | null;
};

/**
 * Loads the upstream reference — snapshot dir when given, else a local git
 * ref (default upstream/master). Never touches the network. A failure
 * degrades to chain+live coverage instead of failing the gate: upstream
 * coverage is advisory (the UPSTREAM-ONLY class is a warn class).
 */
export async function loadUpstreamChain(options: {
  readonly upstreamDir?: string | null;
  readonly upstreamRef?: string | null;
  readonly repoRoot?: string;
}): Promise<UpstreamChainLoad> {
  try {
    if (options.upstreamDir) {
      return {
        upstream: await collectUpstreamIndexesFromDir(options.upstreamDir),
        upstreamUnavailable: null,
      };
    }
    const upstreamRef =
      options.upstreamRef ?? process.env.PAPERCLIP_INDEX_PARITY_UPSTREAM_REF ?? "upstream/master";
    if (upstreamRef) {
      const repoRoot = options.repoRoot ?? defaultRepoRoot();
      return {
        upstream: await collectUpstreamIndexesFromGitRef(repoRoot, upstreamRef),
        upstreamUnavailable: null,
      };
    }
    return { upstream: null, upstreamUnavailable: null };
  } catch (error) {
    return {
      upstream: null,
      upstreamUnavailable: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Post-migrate parity gate. Read-only against the database (catalog SELECTs
 * only). In "fail" mode (the default) an unbaselined true-missing finding
 * throws so an upgrade cannot proceed silently against a drifted schema.
 */
export async function runIndexParityGate(
  options: IndexParityGateOptions,
): Promise<IndexParityGateResult> {
  const logger = options.logger;
  const mode = options.mode ?? resolveIndexParityGateMode(process.env.PAPERCLIP_INDEX_PARITY_GATE);
  if (mode === "off") {
    logger?.info("Index parity gate disabled (PAPERCLIP_INDEX_PARITY_GATE=off)");
    return { skipped: true, ok: true, report: null };
  }

  const chain = await collectChainIndexes(options.chainDir ?? defaultChainDir());
  const live = await collectLiveCatalogState(options.connectionString);
  const { upstream, upstreamUnavailable } = await loadUpstreamChain({
    upstreamDir: options.upstreamDir ?? null,
    upstreamRef: options.upstreamRef ?? null,
    repoRoot: options.repoRoot,
  });

  const analysis = analyzeIndexParity({ classification: classifyIndexParity({ chain, upstream, live }), baseline: INDEX_PARITY_BASELINE });
  const report = formatIndexParityReport(analysis, upstream?.provenance ?? null, upstreamUnavailable);

  if (analysis.ok && analysis.actionableUpstreamOnly.length === 0) {
    logger?.info(`Index parity gate passed: ${report.split("\n")[0]}`);
  } else if (analysis.ok) {
    logger?.warn(`Index parity gate warnings (upstream-only):\n${report}`);
  } else {
    logger?.error(`Index parity gate findings:\n${report}`);
  }

  const decision = decideIndexParityGateOutcome(mode, analysis.ok);
  if (decision.shouldThrow) {
    const summary = analysis.actionableTrueMissing
      .slice(0, 8)
      .map((finding) => `${finding.table}.${finding.index} (defined in ${finding.source})`)
      .join("; ");
    const suffix =
      analysis.actionableTrueMissing.length > 8
        ? `; and ${analysis.actionableTrueMissing.length - 8} more`
        : "";
    throw new Error(
      `Index parity gate failed: ${analysis.actionableTrueMissing.length} chain index(es) missing from existing tables: ${summary}${suffix}. ` +
        "The database schema does not match the migration chain this build ships. " +
        "Either fix the drift (create the missing indexes) or review and extend the baseline (packages/db/src/index-parity-baseline.ts). " +
        "Set PAPERCLIP_INDEX_PARITY_GATE=warn to downgrade this to a warning.",
    );
  }

  return { skipped: false, ok: analysis.ok, report };
}
