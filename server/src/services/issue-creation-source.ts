import { and, asc, eq, inArray, isNotNull, or } from "drizzle-orm";
import { activityLog, heartbeatRuns, issues, type Db } from "@paperclipai/db";
import { isUuidLike } from "@paperclipai/shared";

/** The entries the server writes when a card is created, under another or at the top. */
const CREATION_ACTIONS = ["issue.created", "issue.child_created"];

/** Cards are looked up this many at a time, so one statement stays within the bind limit. */
const LOOKUP_CHUNK_SIZE = 500;

function chunks<T>(values: readonly T[]): T[][] {
  const out: T[][] = [];
  for (let at = 0; at < values.length; at += LOOKUP_CHUNK_SIZE) {
    out.push(values.slice(at, at + LOOKUP_CHUNK_SIZE));
  }
  return out;
}

/** A JSON value as the `->>` operator reads it; a missing or empty one counts as nothing. */
function jsonText(value: unknown): string | null {
  if (value === null || value === undefined || value === "") return null;
  return typeof value === "string" ? value : JSON.stringify(value);
}

/**
 * The one card a run was working on, as text: the run's own issue, else the
 * issue of its context snapshot, else the task id or key it was woken for. This
 * is the key `createdFromIssueCondition` compares in SQL, read one run at a
 * time; `issue-created-from-routes.test.ts` holds both to the same cards.
 */
function originatingRunIssueKey(run: {
  nativeIssueId: string | null;
  contextSnapshot: Record<string, unknown> | null;
}): string | null {
  const snapshot = run.contextSnapshot ?? {};
  return (
    run.nativeIssueId ??
    jsonText(snapshot.issueId) ??
    jsonText(snapshot.taskId) ??
    jsonText(snapshot.taskKey)
  );
}

/**
 * For each of `rows`, the card it was created from: the card the run that made
 * it was working on. A card counts as made by a run by the rule of
 * `createdFromIssueCondition` — its own origin run, or else the run on its
 * creation entry, for cards from before origin runs were stamped — so the cards
 * listed under a task as created from it are the cards this names for it. A
 * card with more than one creation entry goes by the oldest. Only cards made
 * from another card of the same company get an entry.
 */
export async function creationSourceMapForIssues(
  db: Db,
  companyId: string,
  rows: ReadonlyArray<{ id: string; originRunId: string | null }>,
): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  if (rows.length === 0) return map;

  // The run that made each card.
  const runOf = new Map<string, string>();
  const unstamped: string[] = [];
  for (const row of rows) {
    if (row.originRunId) runOf.set(row.id, row.originRunId);
    else unstamped.push(row.id);
  }
  for (const ids of chunks(unstamped)) {
    const entries = await db
      .selectDistinctOn([activityLog.entityId], {
        issueId: activityLog.entityId,
        runId: activityLog.runId,
      })
      .from(activityLog)
      .where(
        and(
          eq(activityLog.companyId, companyId),
          eq(activityLog.entityType, "issue"),
          inArray(activityLog.action, CREATION_ACTIONS),
          isNotNull(activityLog.runId),
          inArray(activityLog.entityId, ids),
        ),
      )
      .orderBy(activityLog.entityId, asc(activityLog.createdAt));
    for (const entry of entries) {
      if (entry.runId !== null && !runOf.has(entry.issueId)) runOf.set(entry.issueId, entry.runId);
    }
  }

  // The card each of those runs was working on, as the key that names it.
  const keyOf = new Map<string, string | null>();
  for (const runIds of chunks([...new Set(runOf.values())])) {
    const runs = await db
      .select({
        id: heartbeatRuns.id,
        nativeIssueId: heartbeatRuns.nativeIssueId,
        contextSnapshot: heartbeatRuns.contextSnapshot,
      })
      .from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.companyId, companyId), inArray(heartbeatRuns.id, runIds)));
    for (const run of runs) keyOf.set(run.id, originatingRunIssueKey(run));
  }

  // The card each key names: a card's id, or its identifier.
  const sourceOfKey = new Map<string, string>();
  const keys = [...new Set([...keyOf.values()].filter((key): key is string => key !== null))];
  for (const chunk of chunks(keys)) {
    const ids = chunk.filter(isUuidLike);
    const found = await db
      .select({ id: issues.id, identifier: issues.identifier })
      .from(issues)
      .where(
        and(
          eq(issues.companyId, companyId),
          or(
            ids.length > 0 ? inArray(issues.id, ids) : undefined,
            inArray(issues.identifier, chunk),
          ),
        ),
      );
    for (const card of found) {
      sourceOfKey.set(card.id, card.id);
      if (card.identifier !== null) sourceOfKey.set(card.identifier, card.id);
    }
  }

  for (const [issueId, runId] of runOf) {
    const key = keyOf.get(runId);
    const sourceId = key === undefined || key === null ? undefined : sourceOfKey.get(key);
    if (sourceId !== undefined && sourceId !== issueId) map.set(issueId, sourceId);
  }
  return map;
}
