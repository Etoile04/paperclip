import { applyPendingMigrations, inspectMigrations } from "./client.js";
import { resolveIndexParityGateMode, runIndexParityGate } from "./index-parity.js";
import { resolveMigrationConnection } from "./migration-runtime.js";

async function main(): Promise<void> {
  const resolved = await resolveMigrationConnection();

  console.log(`Migrating database via ${resolved.source}`);

  try {
    const before = await inspectMigrations(resolved.connectionString);
    if (before.status === "upToDate") {
      console.log("No pending migrations");
      return;
    }

    console.log(`Applying ${before.pendingMigrations.length} pending migration(s)...`);
    await applyPendingMigrations(resolved.connectionString);

    const after = await inspectMigrations(resolved.connectionString);
    if (after.status !== "upToDate") {
      throw new Error(`Migrations incomplete: ${after.pendingMigrations.join(", ")}`);
    }
    console.log("Migrations complete");

    // Dev/manual path: report parity findings without failing the migrate.
    // The enforcement point is the server boot gate (see doc/DATABASE.md).
    const envMode = resolveIndexParityGateMode(process.env.PAPERCLIP_INDEX_PARITY_GATE);
    const parity = await runIndexParityGate({
      connectionString: resolved.connectionString,
      mode: envMode === "off" ? "off" : "warn",
      logger: {
        info: (message) => console.log(message),
        warn: (message) => console.warn(message),
        error: (message) => console.error(message),
      },
    });
    if (!parity.ok) {
      console.error("Index parity findings detected after migrate (see report above).");
    }
  } finally {
    await resolved.stop();
  }
}

await main();
