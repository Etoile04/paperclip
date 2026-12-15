export {
  createDb,
  withDedicatedDbConnection,
  closeRegisteredClients,
  getPostgresDataDirectory,
  ensurePostgresDatabase,
  resetPostgresDatabase,
  inspectMigrations,
  applyPendingMigrations,
  reconcilePendingMigrationHistory,
  type MigrationState,
  type MigrationHistoryReconcileResult,
  migratePostgresIfEmpty,
  type MigrationBootstrapResult,
  type Db,
} from "./client.js";
export {
  analyzeIndexParity,
  classifyIndexParity,
  collectChainIndexes,
  collectLiveCatalogState,
  collectUpstreamIndexesFromDir,
  collectUpstreamIndexesFromGitRef,
  decideIndexParityGateOutcome,
  defaultRepoRoot,
  formatIndexParityReport,
  indexParityFindingId,
  loadUpstreamChain,
  normalizeIndexBody,
  parseIndexDefinitions,
  parseLiveIndexDefinition,
  redactConnectionString,
  resolveIndexParityGateMode,
  runIndexParityGate,
  type ChainIndexDef,
  type IndexParityAnalysis,
  type IndexParityBaselineEntry,
  type IndexParityClassification,
  type IndexParityFinding,
  type IndexParityGateDecision,
  type IndexParityGateMode,
  type IndexParityGateOptions,
  type IndexParityGateResult,
  type LiveCatalogState,
  type UpstreamChain,
  type UpstreamChainLoad,
} from "./index-parity.js";
export {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  type EmbeddedPostgresTestDatabase,
  type EmbeddedPostgresTestSupport,
} from "./test-embedded-postgres.js";
export {
  runDatabaseBackup,
  runDatabaseRestore,
  formatDatabaseBackupResult,
  type BackupRetentionPolicy,
  type RunDatabaseBackupOptions,
  type RunDatabaseBackupResult,
  type RunDatabaseRestoreOptions,
} from "./backup-lib.js";
export {
  createEmbeddedPostgresLogBuffer,
  formatEmbeddedPostgresError,
} from "./embedded-postgres-error.js";
export {
  ensureLinuxSharedLibraryAliases,
  prepareEmbeddedPostgresNativeRuntime,
} from "./embedded-postgres-native.js";
export { loadWithoutEmbeddedPostgresExitHooks } from "./embedded-postgres-lifecycle.js";
export {
  contextLinkageFromSnapshot,
  type HeartbeatRunContextLinkage,
} from "./heartbeat-run-context-linkage.js";
export { issueRelations } from "./schema/issue_relations.js";
export { issueReferenceMentions } from "./schema/issue_reference_mentions.js";
export * from "./schema/index.js";
