import { getTableConfig } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import { agents } from "./schema/agents.js";

// NFM-6118: the carrier watchdog's adapter-error silence surface ages on
// `error_entered_at` (churn-immune), coalescing to `updated_at` for legacy
// rows. The column must be nullable and timezone-aware.
describe("agents error_entered_at schema", () => {
  it("carries a nullable timestamptz error_entered_at column", () => {
    const columns = getTableConfig(agents).columns;
    const column = columns.find((candidate) => candidate.name === "error_entered_at");
    expect(column).toBeDefined();
    expect(column!.columnType).toBe("PgTimestamp");
    expect(column!.notNull).toBe(false);
  });

  it("leaves updated_at untouched as the row-touch clock", () => {
    const names = getTableConfig(agents).columns.map((column) => column.name);
    expect(names).toContain("updated_at");
    expect(names).toContain("error_entered_at");
  });
});
