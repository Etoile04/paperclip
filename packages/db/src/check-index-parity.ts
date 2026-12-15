import { fileURLToPath } from "node:url";
import {
  analyzeIndexParity,
  classifyIndexParity,
  collectChainIndexes,
  collectLiveCatalogState,
  collectUpstreamIndexesFromDir,
  collectUpstreamIndexesFromGitRef,
  formatIndexParityReport,
  redactConnectionString,
  type IndexParityBaselineEntry,
  type UpstreamChain,
} from "./index-parity.js";
import { INDEX_PARITY_BASELINE } from "./index-parity-baseline.js";
import { resolveMigrationConnection } from "./migration-runtime.js";

function usage(): string {
  return [
    "Usage: tsx src/check-index-parity.ts [options]",
    "",
    "Read-only migration/index parity check: chain + upstream vs live database.",
    "Exit codes: 0 = no actionable true-missing findings, 1 = actionable",
    "true-missing findings, 2 = usage/connection error.",
    "",
    "Options:",
    "  --chain-dir PATH       Migration chain directory (default: src/migrations)",
    "  --upstream-ref GITREF  Upstream chain git ref (default: upstream/master)",
    "  --upstream-dir PATH    Upstream chain materialized as a directory (overrides ref)",
    "  --repo PATH            Git repo root for --upstream-ref (default: this repo)",
    "  --database-url URL     Live database URL (default: resolved embedded/DATABASE_URL)",
    "  --json                 Print the report as JSON",
    "  --write-baseline       Print the current classification as baseline-entry JSON",
    "  -h, --help             Show this help",
  ].join("\n");
}

type CliArgs = {
  chainDir: string;
  upstreamRef: string | null;
  upstreamDir: string | null;
  repoRoot: string;
  databaseUrl: string | null;
  json: boolean;
  writeBaseline: boolean;
};

function parseArgs(argv: readonly string[]): CliArgs | null {
  const args: CliArgs = {
    chainDir: fileURLToPath(new URL("./migrations", import.meta.url)),
    upstreamRef: process.env.PAPERCLIP_INDEX_PARITY_UPSTREAM_REF ?? "upstream/master",
    upstreamDir: null,
    repoRoot: fileURLToPath(new URL("../../../", import.meta.url)),
    databaseUrl: null,
    json: false,
    writeBaseline: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const value = argv[index + 1];
    switch (arg) {
      case "--chain-dir":
      case "--upstream-ref":
      case "--upstream-dir":
      case "--repo":
      case "--database-url": {
        if (value === undefined) return null;
        if (arg === "--chain-dir") args.chainDir = value;
        if (arg === "--upstream-ref") args.upstreamRef = value;
        if (arg === "--upstream-dir") args.upstreamDir = value;
        if (arg === "--repo") args.repoRoot = value;
        if (arg === "--database-url") args.databaseUrl = value;
        index += 1;
        break;
      }
      case "--json":
        args.json = true;
        break;
      case "--write-baseline":
        args.writeBaseline = true;
        break;
      default:
        return null;
    }
  }
  return args;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(usage());
    return;
  }
  const args = parseArgs(argv);
  if (!args) {
    console.error(usage());
    process.exitCode = 2;
    return;
  }

  const resolved = args.databaseUrl
    ? { connectionString: args.databaseUrl, stop: async () => {} }
    : await resolveMigrationConnection();
  console.error(`Parity check against ${redactConnectionString(resolved.connectionString)}`);

  try {
    const chain = await collectChainIndexes(args.chainDir);
    const live = await collectLiveCatalogState(resolved.connectionString);

    let upstream: UpstreamChain | null = null;
    let upstreamUnavailable: string | null = null;
    try {
      upstream = args.upstreamDir
        ? await collectUpstreamIndexesFromDir(args.upstreamDir)
        : args.upstreamRef
          ? await collectUpstreamIndexesFromGitRef(args.repoRoot, args.upstreamRef)
          : null;
    } catch (error) {
      upstreamUnavailable = error instanceof Error ? error.message : String(error);
    }

    const analysis = analyzeIndexParity({
      classification: classifyIndexParity({ chain, upstream, live }),
      baseline: INDEX_PARITY_BASELINE,
    });

    if (args.writeBaseline) {
      const entries: IndexParityBaselineEntry[] = [
        ...analysis.actionableTrueMissing,
        ...analysis.actionableLiveOnly,
        ...analysis.actionableUpstreamOnly,
      ].map((finding) => ({
        ...finding,
        reason: "TODO: review and describe this divergence before adding to the baseline",
      }));
      console.log(
        JSON.stringify(
          {
            generatedFrom: {
              chainDir: args.chainDir,
              upstreamRef: args.upstreamDir ? null : args.upstreamRef,
              upstreamDir: args.upstreamDir,
              connectionString: redactConnectionString(resolved.connectionString),
            },
            entries,
          },
          null,
          2,
        ),
      );
      return;
    }

    if (args.json) {
      console.log(
        JSON.stringify(
          {
            ok: analysis.ok,
            actionableTrueMissing: analysis.actionableTrueMissing,
            actionableLiveOnly: analysis.actionableLiveOnly,
            actionableUpstreamOnly: analysis.actionableUpstreamOnly,
            baselineFindings: analysis.baselineFindings.length,
            staleBaselineIds: analysis.staleBaselineIds,
            classification: {
              chainIndexCount: analysis.classification.chainIndexCount,
              liveIndexCount: analysis.classification.liveIndexCount,
              equivalentCount: analysis.classification.equivalentCount,
              inapplicableCount: analysis.classification.inapplicable.length,
              upstreamIndexCount: analysis.classification.upstreamIndexCount,
              upstreamCoveredByChain: analysis.classification.upstreamCoveredByChain,
              upstreamCoveredByLive: analysis.classification.upstreamCoveredByLive,
              upstreamInapplicableCount: analysis.classification.upstreamInapplicableCount,
            },
          },
          null,
          2,
        ),
      );
      return;
    }

    console.log(formatIndexParityReport(analysis, upstream?.provenance ?? null, upstreamUnavailable));
    process.exitCode = analysis.ok ? 0 : 1;
  } finally {
    await resolved.stop();
  }
}

const invokedDirectly = process.argv[1]?.endsWith("check-index-parity.ts") ?? false;
if (invokedDirectly) {
  await main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
  });
}
