import { and, desc, eq, gt, gte, inArray, ne } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { activityLog } from "@paperclipai/db";
import { logger } from "../middleware/logger.js";

/**
 * The standard agent heartbeat disposition is release (assignee -> null) then a
 * repair PATCH restoring the same assignee. That restore would otherwise trip
 * the `issue_assigned` wakeup on the update route and re-wake the very run that
 * just finished — a structurally self-sustaining loop that taxes every
 * `in_progress` disposition (NFM-5940). This predicate recognizes that exact
 * shape so the route can skip the wakeup, while every genuine assignment still
 * wakes.
 */

/**
 * Only consulted when the restore carries no run identity, so the anchor can be
 * matched on the bounded disposition-scale window instead of an exact run.
 * Dispositions complete in seconds; agents may interleave other writes before
 * the repair PATCH, so keep a generous ceiling rather than a tight one.
 */
const SELF_RESTORE_LOOKBACK_MS = 10 * 60 * 1000;

/** Activity kinds that move ownership or execution of an issue. Any of these
 * by a different actor between the release and the restore means the assignment
 * is not a self-restore anymore. */
const OWNERSHIP_ACTIVITY_ACTIONS = [
  "issue.checked_out",
  "issue.updated",
  "issue.released",
];

/** Cap on candidate release activities scanned for a same-run match. */
const RELEASE_CANDIDATE_LIMIT = 10;

export interface DispositionAssigneeSelfRestoreInput {
  companyId: string;
  issueId: string;
  /** The assignee the PATCH is restoring. */
  assigneeAgentId: string;
  actorType: string;
  actorId: string;
  actorAgentId: string | null;
  actorRunId: string | null;
}

export async function isDispositionAssigneeSelfRestore(
  db: Db,
  input: DispositionAssigneeSelfRestoreInput,
): Promise<boolean> {
  // (a) Only an agent restoring itself qualifies; board/user assignment of the
  // same agent is a human signal and must keep waking.
  if (input.actorType !== "agent" || input.actorAgentId !== input.assigneeAgentId) {
    return false;
  }

  let releases: Array<{ id: string; runId: string | null; createdAt: Date }>;
  try {
    releases = await db
      .select({
        id: activityLog.id,
        runId: activityLog.runId,
        createdAt: activityLog.createdAt,
      })
      .from(activityLog)
      .where(
        and(
          eq(activityLog.companyId, input.companyId),
          eq(activityLog.entityType, "issue"),
          eq(activityLog.entityId, input.issueId),
          eq(activityLog.action, "issue.released"),
          eq(activityLog.agentId, input.assigneeAgentId),
          gte(activityLog.createdAt, new Date(Date.now() - SELF_RESTORE_LOOKBACK_MS)),
        ),
      )
      .orderBy(desc(activityLog.createdAt))
      .limit(RELEASE_CANDIDATE_LIMIT);
  } catch (err) {
    logger.warn(
      { err, issueId: input.issueId },
      "self-restore release lookup failed; treating assignment as genuine wake",
    );
    return false;
  }
  if (releases.length === 0) return false;

  // (b) Exact same-run identity wins. A restore that carries a run id must
  // match a release from that very run — a different run re-claiming the issue
  // is an orphan self-claim and keeps waking. Only agents without run identity
  // fall back to the bounded window.
  const anchor = input.actorRunId
    ? releases.find((release) => release.runId === input.actorRunId)
    : releases[0];
  if (!anchor) return false;

  // (c) No intervening ownership/assignment event by a different actor between
  // the release and the restore; same-actor writes in between are the
  // disposition's own work.
  try {
    const intervening = await db
      .select({ id: activityLog.id })
      .from(activityLog)
      .where(
        and(
          eq(activityLog.companyId, input.companyId),
          eq(activityLog.entityType, "issue"),
          eq(activityLog.entityId, input.issueId),
          gt(activityLog.createdAt, anchor.createdAt),
          inArray(activityLog.action, OWNERSHIP_ACTIVITY_ACTIONS),
          ne(activityLog.actorId, input.actorId),
        ),
      )
      .limit(1);
    return intervening.length === 0;
  } catch (err) {
    logger.warn(
      { err, issueId: input.issueId },
      "self-restore intervening lookup failed; treating assignment as genuine wake",
    );
    return false;
  }
}
