import type { Goal, Issue, Project } from "@paperclipai/shared";

/**
 * Goal progress — what the goal page's Progress tab is derived from.
 *
 * A goal owns no cards of its own: it links to sub-goals and projects, and cards
 * reach it through either. `buildGoalProgressTree` takes the organization's
 * cards, decides which belong to the goal, nests them the way cards derive from
 * one another, and rolls leaf counts up through every container. The rest reads
 * timestamps off those leaves (tempo, burn-up), narrows the tree (filters), or
 * looks at it from one of its nodes (deep trees). Pure functions only; nothing
 * here fetches or stores.
 *
 * Counting rules, so every number on the tab agrees:
 *   - A card belongs to the goal when its goalId is the goal or one of its
 *     sub-goals, when it sits in a project linked to them, or when the chain of
 *     cards it hangs under reaches such a card.
 *   - A card hangs under the card it was created from — the card the run that
 *     made it was working on — and under its parent only when no run created it
 *     from a card. Derivation comes first: a fix filed under an epic but made
 *     while working on another card belongs with that other card.
 *   - Only leaves count. A card with children is a container: it rolls up its
 *     leaves and adds nothing of its own.
 *   - "done" means status "done". A cancelled leaf leaves the denominator.
 */

export type GoalProgressStatus = Issue["status"];

/** Which of the host's own signals says a human is the next actor. */
export type GoalProgressAttention = "none" | "blocked_attention" | "stalled_review";

type GoalProgressIssueFields = Pick<
  Issue,
  | "id"
  | "identifier"
  | "title"
  | "status"
  | "parentId"
  | "goalId"
  | "projectId"
  | "createdAt"
  | "startedAt"
  | "completedAt"
  | "cancelledAt"
  | "updatedAt"
  | "blockerAttention"
  | "reviewAttention"
>;

type AsArrived<T> = T extends Date ? Date | string : T;

/**
 * The slice of an issue the progress view reads. Timestamps are typed as they
 * arrive: the shared types say Date, but a JSON response hands over strings.
 */
export type GoalProgressIssueInput = {
  [K in keyof GoalProgressIssueFields]: AsArrived<GoalProgressIssueFields[K]>;
} & {
  /** The server adds it to the list only when asked for (`includeCreationSource`). */
  createdFromIssueId?: string | null;
};

export interface GoalProgressCard {
  id: string;
  /** The issue's key (NFM-12), or null when it has none. */
  identifier: string | null;
  title: string;
  status: GoalProgressStatus;
  /** The link as stored; the tree decides which links it honours. */
  parentId: string | null;
  /** The card the run that made this one was working on, where there was one; null otherwise. */
  createdFromId: string | null;
  /** Epoch ms. */
  createdAt: number;
  startedAt: number | null;
  completedAt: number | null;
  cancelledAt: number | null;
  updatedAt: number | null;
  attention: GoalProgressAttention;
  /** A blocked card whose blockers are being worked reads as in queue, as elsewhere in the app. */
  glyphStatus: GoalProgressStatus | "in_queue";
}

/** Counts of the leaf cards under a point. Containers carry counts, never add their own status. */
export interface GoalProgressTally {
  backlog: number;
  todo: number;
  in_progress: number;
  in_review: number;
  blocked: number;
  done: number;
  cancelled: number;
  /** Leaves where the host's signals say a human is the next actor. */
  needsYou: number;
}

export interface GoalProgressNode {
  card: GoalProgressCard;
  children: GoalProgressNode[];
  tally: GoalProgressTally;
}

export interface GoalProgressTree {
  roots: GoalProgressNode[];
  /** Every card in the tree, containers included, oldest first. */
  cards: GoalProgressCard[];
  /** The cards that count: every node without children, depth-first. */
  leaves: GoalProgressCard[];
  tally: GoalProgressTally;
  /** Leaves that reach the goal through a goal link vs. through a linked project. */
  viaGoal: number;
  viaProject: number;
}

/** Display order for bars and legends: finished work first, then live work, then waiting. */
export const GOAL_PROGRESS_STATUSES: readonly GoalProgressStatus[] = [
  "done",
  "in_progress",
  "in_review",
  "todo",
  "backlog",
  "blocked",
  "cancelled",
];

export function emptyGoalProgressTally(): GoalProgressTally {
  return {
    backlog: 0,
    todo: 0,
    in_progress: 0,
    in_review: 0,
    blocked: 0,
    done: 0,
    cancelled: 0,
    needsYou: 0,
  };
}

/** Adds `add` into `into`. */
function accumulate(into: GoalProgressTally, add: GoalProgressTally): void {
  for (const status of GOAL_PROGRESS_STATUSES) into[status] += add[status];
  into.needsYou += add.needsYou;
}

function tallyOfLeaf(card: GoalProgressCard): GoalProgressTally {
  const tally = emptyGoalProgressTally();
  tally[card.status] = 1;
  if (card.attention !== "none") tally.needsYou = 1;
  return tally;
}

export function isOpenGoalProgress(status: GoalProgressStatus): boolean {
  return status !== "done" && status !== "cancelled";
}

/** Leaves that still count as open work. */
export function openGoalProgress(tally: GoalProgressTally): number {
  return tally.backlog + tally.todo + tally.in_progress + tally.in_review + tally.blocked;
}

/** Leaves in the denominator of a completion rate: cancelled cards leave it. */
export function totalGoalProgress(tally: GoalProgressTally): number {
  return GOAL_PROGRESS_STATUSES.reduce((n, status) => n + tally[status], 0) - tally.cancelled;
}

/** Completion rate in whole percent; null when there is nothing to measure. */
export function donePercentGoalProgress(tally: GoalProgressTally): number | null {
  const total = totalGoalProgress(tally);
  return total === 0 ? null : Math.round((tally.done / total) * 100);
}

function toMs(value: Date | string | null | undefined): number | null {
  if (value === null || value === undefined || value === "") return null;
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

export function toGoalProgressCard(issue: GoalProgressIssueInput): GoalProgressCard {
  // The server's own "blocked" attention view counts both states as needing a
  // human: a blocker that is waiting on nobody, and a chain that has stalled.
  const blockedState = issue.status === "blocked" ? issue.blockerAttention?.state : undefined;
  const reviewStalled = issue.status === "in_review" && issue.reviewAttention?.state === "stalled";
  return {
    id: issue.id,
    identifier: issue.identifier,
    title: issue.title,
    status: issue.status,
    parentId: issue.parentId,
    createdFromId: issue.createdFromIssueId ?? null,
    createdAt: toMs(issue.createdAt) ?? 0,
    startedAt: toMs(issue.startedAt),
    completedAt: toMs(issue.completedAt),
    cancelledAt: toMs(issue.cancelledAt),
    updatedAt: toMs(issue.updatedAt),
    attention:
      blockedState === "needs_attention" || blockedState === "stalled"
        ? "blocked_attention"
        : reviewStalled
          ? "stalled_review"
          : "none",
    glyphStatus:
      issue.status === "blocked" && issue.blockerAttention?.state === "covered"
        ? "in_queue"
        : issue.status,
  };
}

/** What to call a card: its key, or a short id when it has none. */
export function goalProgressLabel(card: Pick<GoalProgressCard, "id" | "identifier">): string {
  return card.identifier ?? card.id.slice(0, 8);
}

function compareGoalProgressCards(a: GoalProgressCard, b: GoalProgressCard): number {
  return (
    a.createdAt - b.createdAt ||
    goalProgressLabel(a).localeCompare(goalProgressLabel(b), undefined, { numeric: true }) ||
    a.id.localeCompare(b.id)
  );
}

function push(map: Map<string, string[]>, key: string, value: string): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

export function buildGoalProgressTree(
  goal: Pick<Goal, "id">,
  allGoals: ReadonlyArray<Pick<Goal, "id" | "parentId">>,
  allProjects: ReadonlyArray<Pick<Project, "id" | "goalId" | "goalIds" | "goals">>,
  issues: ReadonlyArray<GoalProgressIssueInput>,
): GoalProgressTree {
  // The goal and its sub-goals, at any depth.
  const goalIds = new Set<string>([goal.id]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const sub of allGoals) {
      if (sub.parentId && goalIds.has(sub.parentId) && !goalIds.has(sub.id)) {
        goalIds.add(sub.id);
        grew = true;
      }
    }
  }

  const projectIds = new Set<string>();
  for (const project of allProjects) {
    const linked =
      project.goalIds.some((id) => goalIds.has(id)) ||
      project.goals.some((ref) => goalIds.has(ref.id)) ||
      (project.goalId !== null && goalIds.has(project.goalId));
    if (linked) projectIds.add(project.id);
  }

  const cards = new Map<string, GoalProgressCard>();
  for (const issue of issues) cards.set(issue.id, toGoalProgressCard(issue));

  // Direct members link through a goal or a linked project...
  const direct = new Set<string>();
  const viaGoal = new Set<string>();
  for (const issue of issues) {
    if (issue.goalId !== null && goalIds.has(issue.goalId)) {
      direct.add(issue.id);
      viaGoal.add(issue.id);
    } else if (issue.projectId !== null && projectIds.has(issue.projectId)) {
      direct.add(issue.id);
    }
  }

  // The card each card hangs under: the one it was created from when a run
  // created it from a card, else its parent. A link to the card itself, or to a
  // card the list does not have, counts as none.
  const hangsUnder = new Map<string, string | null>();
  for (const [id, card] of cards) {
    const createdFrom = card.createdFromId;
    const link =
      createdFrom !== null && createdFrom !== id && cards.has(createdFrom)
        ? createdFrom
        : card.parentId !== null && card.parentId !== id && cards.has(card.parentId)
          ? card.parentId
          : null;
    hangsUnder.set(id, link);
  }
  const kidsOfLink = new Map<string, string[]>();
  for (const [id, link] of hangsUnder) {
    if (link !== null) push(kidsOfLink, link, id);
  }

  // ...and everything below a direct member joins through that link.
  const members = new Set<string>(direct);
  const queue = [...direct];
  while (queue.length > 0) {
    const id = queue.pop()!;
    for (const kid of kidsOfLink.get(id) ?? []) {
      if (members.has(kid)) continue;
      members.add(kid);
      queue.push(kid);
    }
  }

  // A link counts in the tree only when it names another member. A link to a
  // card outside the goal makes the card a root instead of dropping it.
  const parentOf = new Map<string, string | null>();
  const kids = new Map<string, string[]>();
  for (const id of members) {
    const link = hangsUnder.get(id) ?? null;
    const within = link !== null && members.has(link) ? link : null;
    parentOf.set(id, within);
    if (within !== null) push(kids, within, id);
  }

  // A loop of parent links has no root, so nothing in or under it is reachable.
  // Cut the loop where a walk up from an unreachable card first repeats.
  const reached = new Set<string>();
  const reach = (start: string): void => {
    const stack = [start];
    while (stack.length > 0) {
      const id = stack.pop()!;
      if (reached.has(id)) continue;
      reached.add(id);
      for (const kid of kids.get(id) ?? []) stack.push(kid);
    }
  };
  for (const [id, link] of parentOf) {
    if (link === null) reach(id);
  }
  const memberCards = [...members].map((id) => cards.get(id)!).sort(compareGoalProgressCards);
  for (const { id } of memberCards) {
    if (reached.has(id)) continue;
    const walked = new Set<string>();
    let cut = id;
    while (!walked.has(cut)) {
      walked.add(cut);
      cut = parentOf.get(cut)!;
    }
    const link = parentOf.get(cut) ?? null;
    if (link !== null) {
      kids.set(link, (kids.get(link) ?? []).filter((kid) => kid !== cut));
    }
    parentOf.set(cut, null);
    reach(cut);
  }

  const nodeOf = new Map<string, GoalProgressNode>();
  for (const id of members) {
    nodeOf.set(id, { card: cards.get(id)!, children: [], tally: emptyGoalProgressTally() });
  }
  const roots: GoalProgressNode[] = [];
  for (const [id, link] of parentOf) {
    const node = nodeOf.get(id)!;
    if (link === null) roots.push(node);
    else nodeOf.get(link)!.children.push(node);
  }
  roots.sort((a, b) => compareGoalProgressCards(a.card, b.card));

  const leaves: GoalProgressCard[] = [];
  const rollUp = (node: GoalProgressNode): GoalProgressTally => {
    node.children.sort((a, b) => compareGoalProgressCards(a.card, b.card));
    if (node.children.length === 0) {
      leaves.push(node.card);
      return tallyOfLeaf(node.card);
    }
    node.tally = emptyGoalProgressTally();
    for (const child of node.children) accumulate(node.tally, rollUp(child));
    return node.tally;
  };
  const tally = emptyGoalProgressTally();
  for (const root of roots) accumulate(tally, rollUp(root));

  // How each leaf reaches the goal: its nearest direct ancestor-or-self says.
  let goalLeaves = 0;
  let projectLeaves = 0;
  for (const leaf of leaves) {
    for (let at: string | null = leaf.id; at !== null; at = parentOf.get(at) ?? null) {
      if (viaGoal.has(at)) {
        goalLeaves += 1;
        break;
      }
      if (direct.has(at)) {
        projectLeaves += 1;
        break;
      }
    }
  }

  return {
    roots,
    cards: memberCards,
    leaves,
    tally,
    viaGoal: goalLeaves,
    viaProject: projectLeaves,
  };
}

/** Ids of every card that has children, i.e. the epic and milestone containers. */
export function goalProgressContainerIds(tree: Pick<GoalProgressTree, "roots">): string[] {
  const ids: string[] = [];
  const walk = (node: GoalProgressNode): void => {
    for (const child of node.children) walk(child);
    if (node.children.length > 0) ids.push(node.card.id);
  };
  for (const root of tree.roots) walk(root);
  return ids;
}

// ---------------------------------------------------------------------------
// Tempo
// ---------------------------------------------------------------------------

const DAY_MS = 86_400_000;

/** Too few finished cards make a percentile meaningless, so ageing waits for this many. */
export const GOAL_PROGRESS_MIN_AGING_SAMPLES = 10;

/** When a done card finished. Falls back to its last update if the host never stamped it. */
export function goalProgressDoneAt(card: GoalProgressCard): number | null {
  return card.status === "done" ? (card.completedAt ?? card.updatedAt) : null;
}

function goalProgressCancelledAt(card: GoalProgressCard): number | null {
  return card.status === "cancelled" ? (card.cancelledAt ?? card.updatedAt) : null;
}

export interface GoalProgressTempo {
  openCount: number;
  doneLast7: number;
  createdLast7: number;
  /** Cards finished per week over the last four weeks. */
  donePerWeek: number;
  /** Weeks to finish the open cards at that pace; null when nothing finished in four weeks. */
  weeksLeft: number | null;
  /** 85th percentile of finished-card duration; null below GOAL_PROGRESS_MIN_AGING_SAMPLES. */
  p85Ms: number | null;
  /** Open cards that started longer ago than p85. */
  aging: number;
}

export function goalProgressTempo(
  leaves: ReadonlyArray<GoalProgressCard>,
  now: number,
): GoalProgressTempo {
  let openCount = 0;
  let doneLast7 = 0;
  let createdLast7 = 0;
  let doneLast28 = 0;
  const durations: number[] = [];
  for (const card of leaves) {
    if (card.status === "done") {
      const finishedAt = goalProgressDoneAt(card);
      if (finishedAt !== null) {
        if (finishedAt >= now - 7 * DAY_MS) doneLast7 += 1;
        if (finishedAt >= now - 28 * DAY_MS) doneLast28 += 1;
        if (card.startedAt !== null && finishedAt > card.startedAt) {
          durations.push(finishedAt - card.startedAt);
        }
      }
    } else if (card.status !== "cancelled") {
      openCount += 1;
    }
    if (card.createdAt >= now - 7 * DAY_MS) createdLast7 += 1;
  }
  durations.sort((a, b) => a - b);
  const p85Ms =
    durations.length >= GOAL_PROGRESS_MIN_AGING_SAMPLES
      ? durations[Math.floor(0.85 * (durations.length - 1))]!
      : null;
  let aging = 0;
  if (p85Ms !== null) {
    for (const card of leaves) {
      if (isGoalProgressAging(card, now, p85Ms)) aging += 1;
    }
  }
  return {
    openCount,
    doneLast7,
    createdLast7,
    donePerWeek: doneLast28 / 4,
    weeksLeft: doneLast28 > 0 ? openCount / (doneLast28 / 4) : null,
    p85Ms,
    aging,
  };
}

/** An open card that started longer ago than the p85 of finished cards. */
export function isGoalProgressAging(
  card: GoalProgressCard,
  now: number,
  p85Ms: number | null,
): boolean {
  return (
    p85Ms !== null &&
    isOpenGoalProgress(card.status) &&
    card.startedAt !== null &&
    now - card.startedAt > p85Ms
  );
}

export interface GoalProgressBurnupPoint {
  t: number;
  scope: number;
  done: number;
}

export interface GoalProgressBurnup {
  start: number;
  end: number;
  stepMs: number;
  points: GoalProgressBurnupPoint[];
}

/**
 * Scope against finished over time. Scope is cards created so far minus cards
 * cancelled so far, which is the denominator the header uses; "done" is cards
 * whose finish time has passed. Daily points for a goal under four weeks old,
 * weekly after that.
 */
export function goalProgressBurnup(
  leaves: ReadonlyArray<GoalProgressCard>,
  now: number,
): GoalProgressBurnup {
  const start = leaves.reduce(
    (first, leaf) => (leaf.createdAt > 0 && leaf.createdAt < first ? leaf.createdAt : first),
    now - 2 * DAY_MS,
  );
  const span = now - start;
  const stepMs = span <= 28 * DAY_MS ? DAY_MS : 7 * DAY_MS;
  const points: GoalProgressBurnupPoint[] = [];
  for (let k = 0, count = Math.max(1, Math.ceil(span / stepMs)); k <= count; k += 1) {
    const t = Math.min(now, start + k * stepMs);
    points.push({
      t,
      scope:
        leaves.filter((leaf) => leaf.createdAt <= t).length -
        leaves.filter((leaf) => (goalProgressCancelledAt(leaf) ?? Infinity) <= t).length,
      done: leaves.filter((leaf) => (goalProgressDoneAt(leaf) ?? Infinity) <= t).length,
    });
  }
  return { start, end: now, stepMs, points };
}

// ---------------------------------------------------------------------------
// Filters
// ---------------------------------------------------------------------------

export type GoalProgressFilter = "all" | "open" | "needs" | "recent" | "aged";

/** The filters that narrow the tree. "all" shows everything and never narrows. */
export type GoalProgressNarrowFilter = Exclude<GoalProgressFilter, "all">;

export const GOAL_PROGRESS_FILTERS: readonly GoalProgressFilter[] = [
  "all",
  "open",
  "needs",
  "recent",
  "aged",
];

/** Which leaves a narrow filter keeps. */
export function goalProgressMatchingLeaves(
  leaves: ReadonlyArray<GoalProgressCard>,
  filter: GoalProgressNarrowFilter,
  now: number,
  p85Ms: number | null,
): Set<string> {
  const kept = new Set<string>();
  for (const card of leaves) {
    const keep =
      filter === "open"
        ? isOpenGoalProgress(card.status)
        : filter === "needs"
          ? card.attention !== "none"
          : filter === "recent"
            ? (goalProgressDoneAt(card) ?? 0) >= now - 7 * DAY_MS
            : isGoalProgressAging(card, now, p85Ms);
    if (keep) kept.add(card.id);
  }
  return kept;
}

/** How many kept leaves sit under each container, and under the tree as a whole. */
export function countGoalProgressMatches(
  tree: Pick<GoalProgressTree, "roots">,
  leafIds: ReadonlySet<string>,
): { total: number; byContainer: Map<string, number> } {
  const byContainer = new Map<string, number>();
  const walk = (node: GoalProgressNode): number => {
    let total = 0;
    if (node.children.length === 0) total = leafIds.has(node.card.id) ? 1 : 0;
    else {
      for (const child of node.children) total += walk(child);
      byContainer.set(node.card.id, total);
    }
    return total;
  };
  let total = 0;
  for (const root of tree.roots) total += walk(root);
  return { total, byContainer };
}

// ---------------------------------------------------------------------------
// Deep trees
// ---------------------------------------------------------------------------
//
// Cards can derive from one another dozens of levels deep — the fix for the fix
// of a fix — and a row that steps a fixed distance in per level runs out of page
// by the tenth. The overview picture and the deep rows both come down to
// looking at the tree from one of its nodes.
//
// How deep a card sits is counted from the top of what is on show: the cards on
// top are at 0, their sub-cards at 1. The overview's axis and the rows' level
// tags both say this number — the overview counts from the goal's own top, the
// rows from the branch they are rooted at.

/** A row's step in from the left, per level, while every level still gets one. */
export const GOAL_PROGRESS_INDENT_PX = 18;
/** Levels that still get the full step. Past them the step shrinks and a row says its level. */
export const GOAL_PROGRESS_INDENT_LEVELS = 8;
const INDENT_TAIL_PX = 4;
const INDENT_TAIL_LEVELS = 20;

/**
 * How far in a row sits, `depth` levels below the top: the full step per level
 * up to GOAL_PROGRESS_INDENT_LEVELS, then a small one, so nesting stays visible
 * as a stair without walking off the edge.
 */
export function goalProgressIndent(depth: number): number {
  return (
    Math.min(depth, GOAL_PROGRESS_INDENT_LEVELS) * GOAL_PROGRESS_INDENT_PX +
    Math.min(Math.max(depth - GOAL_PROGRESS_INDENT_LEVELS, 0), INDENT_TAIL_LEVELS) * INDENT_TAIL_PX
  );
}

const BAND_RAIL_PX = 7;

/**
 * The overview's band heights in px, one per level, the top level first: the
 * top levels get room for a name; past six the bands are thin rails. A shallow
 * tree has fewer levels to spend its height on, so each gets more.
 */
export function goalProgressBandHeights(maxDepth: number): number[] {
  const head = maxDepth <= 4 ? [40, 36, 32, 30, 28] : [30, 26, 22, 19, 16, 14];
  return Array.from({ length: maxDepth + 1 }, (_, depth) =>
    depth < head.length ? head[depth]! : BAND_RAIL_PX,
  );
}

/**
 * How many leaves each narrow filter keeps. Counted once over the whole goal,
 * so the chips hold still while the view moves.
 */
export interface GoalProgressChipCounts {
  open: number;
  needs: number;
  recent: number;
  aged: number;
}

export function goalProgressChipCounts(
  leaves: ReadonlyArray<GoalProgressCard>,
  now: number,
  p85Ms: number | null,
): GoalProgressChipCounts {
  const count = (filter: GoalProgressNarrowFilter) =>
    goalProgressMatchingLeaves(leaves, filter, now, p85Ms).size;
  return { open: count("open"), needs: count("needs"), recent: count("recent"), aged: count("aged") };
}

/** Where each card of a tree is: its node, its parent, and how deep it sits. */
export interface GoalProgressIndex {
  nodeOf: Map<string, GoalProgressNode>;
  parentOf: Map<string, GoalProgressNode | null>;
  /** Levels below the top; a root sits at 0. */
  depthOf: Map<string, number>;
  /** Levels below the top of the deepest leaf; 0 when no card has children. */
  maxDepth: number;
  deepestId: string | null;
}

/** Lookup tables over a tree: each node, its parent, and how deep it sits. */
export function indexGoalProgressTree(tree: Pick<GoalProgressTree, "roots">): GoalProgressIndex {
  const nodeOf = new Map<string, GoalProgressNode>();
  const parentOf = new Map<string, GoalProgressNode | null>();
  const depthOf = new Map<string, number>();
  let maxDepth = 0;
  let deepestId: string | null = null;
  const walk = (node: GoalProgressNode, parent: GoalProgressNode | null, depth: number): void => {
    nodeOf.set(node.card.id, node);
    parentOf.set(node.card.id, parent);
    depthOf.set(node.card.id, depth);
    if (node.children.length === 0 && depth > maxDepth) {
      maxDepth = depth;
      deepestId = node.card.id;
    }
    for (const child of node.children) walk(child, node, depth + 1);
  };
  for (const root of tree.roots) walk(root, null, 0);
  return { nodeOf, parentOf, depthOf, maxDepth, deepestId };
}

/** The node's ancestors from the top down, the node itself last. An id outside the tree gives an empty path. */
export function goalProgressPath(index: GoalProgressIndex, id: string): GoalProgressNode[] {
  const path: GoalProgressNode[] = [];
  for (let node = index.nodeOf.get(id) ?? null; node; node = index.parentOf.get(node.card.id) ?? null) {
    path.unshift(node);
  }
  return path;
}

/** Ids of the node and of everything under it. */
export function goalProgressBranch(index: GoalProgressIndex, id: string): Set<string> {
  const ids = new Set<string>();
  const stack: GoalProgressNode[] = [];
  const start = index.nodeOf.get(id);
  if (start) stack.push(start);
  while (stack.length > 0) {
    const node = stack.pop()!;
    ids.add(node.card.id);
    for (const child of node.children) stack.push(child);
  }
  return ids;
}

/** The part of a tree the rows read: the whole goal, or one branch of it. */
export type GoalProgressBranch = Pick<GoalProgressTree, "roots" | "cards" | "leaves" | "tally">;

/** The tree as seen from one of its nodes: that node becomes the root. */
export function goalProgressBranchOf(node: GoalProgressNode): GoalProgressBranch {
  const cards: GoalProgressCard[] = [];
  const leaves: GoalProgressCard[] = [];
  const walk = (at: GoalProgressNode): void => {
    cards.push(at.card);
    if (at.children.length === 0) leaves.push(at.card);
    for (const child of at.children) walk(child);
  };
  walk(node);
  return { roots: [node], cards, leaves, tally: node.tally };
}

/**
 * The container a pick lands on: a card that is itself a branch, or the branch a
 * leaf sits in. A top-level leaf picks nothing.
 */
export function goalProgressBranchRoot(index: GoalProgressIndex, id: string): GoalProgressNode | null {
  const node = index.nodeOf.get(id);
  if (!node) return null;
  if (node.children.length > 0) return node;
  return index.parentOf.get(node.card.id) ?? null;
}

/**
 * The one container that carries this node's open work onward, when nothing
 * else is left open beside it: the next link of a chain of fixes. `shown` names
 * the children still in view — under a filter a chain runs on through a level
 * whose open cards the filter hides.
 */
export function goalProgressOnward(
  node: GoalProgressNode,
  shown: (child: GoalProgressNode) => boolean = () => true,
): GoalProgressNode | null {
  let container: GoalProgressNode | null = null;
  for (const child of node.children) {
    if (!shown(child)) continue;
    if (child.children.length === 0) {
      if (isOpenGoalProgress(child.card.status)) return null;
    } else if (container !== null) {
      return null;
    } else {
      container = child;
    }
  }
  return container;
}

/** The node and the chain it folds onto: itself, then each link onward. */
export function goalProgressChain(
  node: GoalProgressNode,
  shown?: (child: GoalProgressNode) => boolean,
): GoalProgressNode[] {
  const chain = [node];
  for (let at = goalProgressOnward(node, shown); at; at = goalProgressOnward(at, shown)) chain.push(at);
  return chain;
}

/** Which containers show their children, and which chain nodes stand on a row of their own. */
export interface GoalProgressExpansion {
  open: Record<string, boolean>;
  /** Chain nodes shown one level per row. Only "Expand all" sets this; otherwise a chain is one row. */
  unfold: Set<string>;
}

/** Only the top-level cards open. */
export function topGoalProgressExpansion(view: Pick<GoalProgressTree, "roots">): GoalProgressExpansion {
  const open: Record<string, boolean> = {};
  for (const root of view.roots) {
    if (root.children.length > 0) open[root.card.id] = true;
  }
  return { open, unfold: new Set() };
}

/**
 * Roots open, plus only the first container of the root's end that still has
 * open work. A root that is a chain opens onto the end of the chain — the
 * levels in between stay one path line — not onto its history: a chain under
 * that first container stays folded until it is opened.
 */
export function initialGoalProgressExpansion(view: Pick<GoalProgressTree, "roots">): GoalProgressExpansion {
  const open: Record<string, boolean> = {};
  for (const root of view.roots) {
    if (root.children.length === 0) continue;
    open[root.card.id] = true;
    const chain = goalProgressChain(root);
    const tail = chain[chain.length - 1]!;
    if (chain.length > 1) open[tail.card.id] = true;
    const next = tail.children.find((child) => child.children.length > 0 && openGoalProgress(child.tally) > 0);
    if (next) open[next.card.id] = true;
  }
  return { open, unfold: new Set() };
}

/** Every container open, and every chain shown one level per row. */
export function allGoalProgressExpanded(view: Pick<GoalProgressTree, "roots">): GoalProgressExpansion {
  const open: Record<string, boolean> = {};
  const unfold = new Set<string>();
  const walk = (node: GoalProgressNode): void => {
    if (node.children.length === 0) return;
    open[node.card.id] = true;
    for (const member of goalProgressChain(node).slice(0, -1)) unfold.add(member.card.id);
    for (const child of node.children) walk(child);
  };
  for (const root of view.roots) walk(root);
  return { open, unfold };
}

export interface GoalProgressIcicleBlock {
  id: string;
  /** Where the block starts, and how wide it is, counted in leaves from the left. */
  x: number;
  w: number;
  depth: number;
}

export interface GoalProgressIcicleLayout {
  blocks: GoalProgressIcicleBlock[];
  /** Leaves across the full width. */
  total: number;
  maxDepth: number;
}

/**
 * One block per card for the overview picture: a band per level, a leaf one
 * unit wide, a container as wide as the leaves under it and directly above them.
 */
export function layoutGoalProgressIcicle(tree: Pick<GoalProgressTree, "roots">): GoalProgressIcicleLayout {
  const blocks: GoalProgressIcicleBlock[] = [];
  let cursor = 0;
  let maxDepth = 0;
  // Returns where a node's span starts and how wide it is.
  const place = (node: GoalProgressNode, depth: number): [number, number] => {
    if (node.children.length === 0) {
      const start = cursor;
      cursor += 1;
      maxDepth = Math.max(maxDepth, depth);
      blocks.push({ id: node.card.id, x: start, w: 1, depth });
      return [start, 1];
    }
    let first = -1;
    let count = 0;
    for (const child of node.children) {
      const [start, span] = place(child, depth + 1);
      if (first < 0) first = start;
      count += span;
    }
    blocks.push({ id: node.card.id, x: first, w: count, depth });
    return [first, count];
  };
  for (const root of tree.roots) place(root, 0);
  return { blocks, total: Math.max(1, cursor), maxDepth };
}
