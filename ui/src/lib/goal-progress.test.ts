import { describe, expect, it } from "vitest";
import type {
  Goal,
  IssueBlockerAttention,
  IssueBlockerAttentionState,
  IssueReviewAttention,
  Project,
} from "@paperclipai/shared";
import {
  GOAL_PROGRESS_INDENT_PX,
  allGoalProgressExpanded,
  buildGoalProgressTree,
  countGoalProgressMatches,
  donePercentGoalProgress,
  goalProgressBandHeights,
  goalProgressBranch,
  goalProgressBranchOf,
  goalProgressBranchRoot,
  goalProgressBurnup,
  goalProgressChipCounts,
  goalProgressContainerIds,
  goalProgressDoneAt,
  goalProgressIndent,
  goalProgressLabel,
  goalProgressMatchingLeaves,
  goalProgressOnward,
  goalProgressPath,
  goalProgressTempo,
  goalProgressChain,
  indexGoalProgressTree,
  initialGoalProgressExpansion,
  layoutGoalProgressIcicle,
  toGoalProgressCard,
  topGoalProgressExpansion,
  totalGoalProgress,
  type GoalProgressIssueInput,
  type GoalProgressNode,
  type GoalProgressTree,
} from "./goal-progress";

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 4, 12);
const ago = (days: number) => new Date(NOW - days * DAY);

function issue(id: string, overrides: Partial<GoalProgressIssueInput> = {}): GoalProgressIssueInput {
  return {
    id,
    identifier: `NFM-${id}`,
    title: `Card ${id}`,
    status: "todo",
    parentId: null,
    goalId: null,
    projectId: null,
    createdAt: ago(90),
    startedAt: null,
    completedAt: null,
    cancelledAt: null,
    updatedAt: ago(90),
    ...overrides,
  };
}

function blocker(state: IssueBlockerAttentionState): IssueBlockerAttention {
  return { state } as IssueBlockerAttention;
}

function review(state: IssueReviewAttention["state"]): IssueReviewAttention {
  return { state, paths: [], reason: null };
}

type GoalInput = Pick<Goal, "id" | "parentId">;
type ProjectInput = Pick<Project, "id" | "goalId" | "goalIds" | "goals">;

const GOAL: GoalInput = { id: "goal", parentId: null };
const OTHER_GOAL: GoalInput = { id: "other", parentId: null };
const PROJECT: ProjectInput = { id: "proj", goalId: null, goalIds: ["goal"], goals: [] };

function build(issues: GoalProgressIssueInput[], goals: GoalInput[] = [GOAL], projects: ProjectInput[] = [PROJECT]) {
  return buildGoalProgressTree(GOAL, goals, projects, issues);
}

const ids = (cards: ReadonlyArray<{ id: string }>) => cards.map((card) => card.id);

describe("buildGoalProgressTree: attribution", () => {
  it("takes the cards whose goalId is the goal or a sub-goal at any depth", () => {
    const tree = build(
      [
        issue("own", { goalId: "goal" }),
        issue("child-goal", { goalId: "sub" }),
        issue("grandchild-goal", { goalId: "subsub" }),
        issue("elsewhere", { goalId: "other" }),
      ],
      [
        GOAL,
        { id: "sub", parentId: "goal" },
        { id: "subsub", parentId: "sub" },
        OTHER_GOAL,
      ],
    );
    expect(ids(tree.cards)).toEqual(["child-goal", "grandchild-goal", "own"]);
    expect(tree.viaGoal).toBe(3);
    expect(tree.viaProject).toBe(0);
  });

  it("takes the cards of a project linked by any of a project's three goal links", () => {
    const linked: ProjectInput[] = [
      { id: "by-ids", goalId: null, goalIds: ["goal"], goals: [] },
      { id: "by-refs", goalId: null, goalIds: [], goals: [{ id: "goal", title: "Goal" }] },
      { id: "legacy", goalId: "goal", goalIds: [], goals: [] },
      { id: "unlinked", goalId: null, goalIds: ["other"], goals: [] },
    ];
    const tree = build(
      linked.map((project) => issue(project.id, { projectId: project.id })),
      [GOAL, OTHER_GOAL],
      linked,
    );
    expect(ids(tree.cards)).toEqual(["by-ids", "by-refs", "legacy"]);
    expect(tree.viaProject).toBe(3);
  });

  it("takes everything under a direct member through its parent chain", () => {
    const tree = build([
      issue("epic", { projectId: "proj", parentId: "outside", createdAt: ago(30) }),
      issue("milestone", { parentId: "epic", createdAt: ago(20) }),
      issue("leaf", { parentId: "milestone", createdAt: ago(10) }),
      issue("stray", { parentId: "outside" }),
      issue("unrelated"),
    ]);
    expect(ids(tree.cards)).toEqual(["epic", "milestone", "leaf"]);
    expect(tree.roots.map((root) => root.card.id)).toEqual(["epic"]);
    expect(tree.leaves.map((leaf) => leaf.id)).toEqual(["leaf"]);
    expect(tree.viaProject).toBe(1);
  });

  it("returns an empty tree when no card reaches the goal", () => {
    const tree = build([issue("a"), issue("b", { parentId: "a" })]);
    expect(tree.roots).toEqual([]);
    expect(tree.leaves).toEqual([]);
    expect(totalGoalProgress(tree.tally)).toBe(0);
  });
});

describe("buildGoalProgressTree: tally", () => {
  it("counts leaves only, never a container's own status", () => {
    const tree = build([
      issue("epic", { status: "done", projectId: "proj" }),
      issue("todo-leaf", { parentId: "epic", status: "todo" }),
      issue("done-leaf", { parentId: "epic", status: "done" }),
      issue("in-progress-leaf", { parentId: "epic", status: "in_progress" }),
    ]);
    expect(tree.tally).toMatchObject({ done: 1, todo: 1, in_progress: 1 });
    expect(tree.roots[0]!.children).toHaveLength(3);
    expect(tree.leaves).toHaveLength(3);
  });

  it("drops a cancelled leaf from the denominator but keeps it in the bar", () => {
    const tree = build([
      issue("done", { goalId: "goal", status: "done" }),
      issue("cancelled", { goalId: "goal", status: "cancelled" }),
      issue("open", { goalId: "goal" }),
    ]);
    expect(tree.tally).toMatchObject({ done: 1, cancelled: 1, todo: 1 });
    expect(totalGoalProgress(tree.tally)).toBe(2);
    expect(donePercentGoalProgress(tree.tally)).toBe(50);
  });

  it("reports no rate when every leaf is cancelled", () => {
    const tree = build([issue("cancelled", { goalId: "goal", status: "cancelled" })]);
    expect(donePercentGoalProgress(tree.tally)).toBeNull();
  });

  it("counts the leaves where a human is the next actor, and rolls them up", () => {
    const tree = build([
      issue("epic", { projectId: "proj" }),
      issue("stuck", {
        parentId: "epic",
        status: "blocked",
        blockerAttention: blocker("needs_attention"),
      }),
      issue("waiting", {
        parentId: "epic",
        status: "blocked",
        blockerAttention: blocker("covered"),
      }),
      issue("plain", { parentId: "epic" }),
    ]);
    expect(tree.tally.needsYou).toBe(1);
    expect(tree.roots[0]!.tally.needsYou).toBe(1);
  });
});

describe("buildGoalProgressTree: parent links", () => {
  it("orders siblings oldest first, then by key with numbers compared as numbers", () => {
    const tree = build(
      [
        issue("9", { identifier: "NFM-9", goalId: "goal", createdAt: ago(10) }),
        issue("10", { identifier: "NFM-10", goalId: "goal", createdAt: ago(10) }),
        issue("old", { identifier: "NFM-2", goalId: "goal", createdAt: ago(30) }),
      ],
      [GOAL],
      [],
    );
    expect(tree.roots.map((root) => root.card.id)).toEqual(["old", "9", "10"]);
  });

  it("makes a card whose parent is missing from the tree a root", () => {
    const tree = build([issue("leaf", { goalId: "goal", parentId: "deleted" })]);
    expect(tree.roots.map((root) => root.card.id)).toEqual(["leaf"]);
  });

  it("makes a self-parented card a root", () => {
    const tree = build([issue("self", { goalId: "goal", parentId: "self" })]);
    expect(tree.roots.map((root) => root.card.id)).toEqual(["self"]);
    expect(goalProgressContainerIds(tree)).toEqual([]);
  });

  it("keeps every card of a parent loop visible by cutting one link", () => {
    const tree = build([
      issue("a", { goalId: "goal", parentId: "b", createdAt: ago(20) }),
      issue("b", { parentId: "a", createdAt: ago(10) }),
      issue("c", { parentId: "b", createdAt: ago(5) }),
    ]);
    expect(ids(tree.cards)).toEqual(["a", "b", "c"]);
    const [root, ...extra] = tree.roots;
    expect(extra).toEqual([]);
    expect(root!.card.id).toBe("a");
    const childIds = (nodes: typeof tree.roots) => nodes.map((node) => node.card.id);
    expect(childIds(root!.children)).toEqual(["b"]);
    expect(childIds(root!.children[0]!.children)).toEqual(["c"]);
  });

  it("nests three levels deep and rolls counts up through each", () => {
    const tree = build([
      issue("epic", { projectId: "proj" }),
      issue("m1", { parentId: "epic" }),
      issue("m2", { parentId: "epic" }),
      issue("l1", { parentId: "m1" }),
      issue("l2", { parentId: "m1", status: "done" }),
      issue("l3", { parentId: "m2" }),
    ]);
    const [epic] = tree.roots;
    const [m1] = epic!.children;
    expect(epic!.tally).toMatchObject({ todo: 2, done: 1 });
    expect(m1!.tally).toMatchObject({ todo: 1, done: 1 });
    expect(tree.tally).toMatchObject({ todo: 2, done: 1 });
    expect(tree.leaves).toHaveLength(3);
  });
});

describe("buildGoalProgressTree: derivation links", () => {
  // An epic in the goal, and a card no goal claims.
  const fixture = () => [
    issue("epic", { projectId: "proj", createdAt: ago(40) }),
    issue("outside", { createdAt: ago(40) }),
  ];
  const childIds = (nodes: ReadonlyArray<GoalProgressNode>) => nodes.map((node) => node.card.id);

  it("hangs a card under the card it was created from, ahead of the parent it was filed under", () => {
    const tree = build([
      ...fixture(),
      issue("fix", { parentId: "epic", createdAt: ago(20) }),
      // Filed under the epic, but made while working on the fix.
      issue("follow-up", { parentId: "epic", createdFromIssueId: "fix", createdAt: ago(10) }),
    ]);
    const [epic] = tree.roots;
    expect(childIds(epic!.children)).toEqual(["fix"]);
    expect(childIds(epic!.children[0]!.children)).toEqual(["follow-up"]);
    expect(tree.viaProject).toBe(1);
  });

  it("keeps a card under its parent when no run created it from a card", () => {
    const tree = build([
      ...fixture(),
      issue("manual", { parentId: "epic" }),
      issue("plain", { parentId: "epic", createdFromIssueId: null }),
    ]);
    const [epic] = tree.roots;
    expect(childIds(epic!.children)).toEqual(["manual", "plain"]);
  });

  it("falls back to the parent when the card it was created from is not in the list", () => {
    const tree = build([
      ...fixture(),
      issue("orphan", { parentId: "epic", createdFromIssueId: "gone" }),
    ]);
    const [epic] = tree.roots;
    expect(childIds(epic!.children)).toEqual(["orphan"]);
  });

  it("takes a card that reaches the goal only through the card it was created from", () => {
    // No parent and no goal of its own: it belongs to the goal because the fix under the epic made it.
    const tree = build([
      ...fixture(),
      issue("fix", { parentId: "epic", createdAt: ago(20) }),
      issue("spawn", { createdFromIssueId: "fix", createdAt: ago(10) }),
    ]);
    expect(ids(tree.cards)).toEqual(["epic", "fix", "spawn"]);
    const [epic] = tree.roots;
    expect(childIds(epic!.children[0]!.children)).toEqual(["spawn"]);
    expect(tree.leaves.map((leaf) => leaf.id)).toEqual(["spawn"]);
  });

  it("leaves a card with the card it was created from, when that sits outside the goal", () => {
    // Filed under the epic, but made while working on a card no goal claims.
    const tree = build([...fixture(), issue("stray", { parentId: "epic", createdFromIssueId: "outside" })]);
    expect(ids(tree.cards)).toEqual(["epic"]);
    expect(tree.roots[0]!.children).toEqual([]);
  });

  it("keeps every card of a loop between a creation link and a parent link visible", () => {
    // "a" was made from "b", and "b" is filed under "a".
    const tree = build([
      issue("a", { goalId: "goal", createdFromIssueId: "b", createdAt: ago(20) }),
      issue("b", { parentId: "a", createdAt: ago(10) }),
    ]);
    expect(ids(tree.cards)).toEqual(["a", "b"]);
    expect(childIds(tree.roots)).toEqual(["a"]);
    expect(childIds(tree.roots[0]!.children)).toEqual(["b"]);
  });

  it("carries the card it was created from onto the card, or null when there is none", () => {
    expect(toGoalProgressCard(issue("x", { createdFromIssueId: "y" })).createdFromId).toBe("y");
    expect(toGoalProgressCard(issue("x")).createdFromId).toBeNull();
    expect(toGoalProgressCard(issue("x", { createdFromIssueId: null })).createdFromId).toBeNull();
  });
});

describe("toGoalProgressCard", () => {
  it.each([
    ["blocked", "needs_attention", undefined, "blocked_attention", "blocked"],
    ["blocked", "stalled", undefined, "blocked_attention", "blocked"],
    ["blocked", "covered", undefined, "none", "in_queue"],
    ["blocked", "none", undefined, "none", "blocked"],
    ["blocked", undefined, undefined, "none", "blocked"],
    ["in_review", undefined, "stalled", "stalled_review", "in_review"],
    ["in_review", undefined, "none", "none", "in_review"],
    // The signals only speak for the status they describe.
    ["todo", "needs_attention", undefined, "none", "todo"],
    ["in_progress", undefined, "stalled", "none", "in_progress"],
  ] as const)(
    "maps status $0 with blocker $1 and review $2",
    (status, blockerState, reviewState, attention, glyphStatus) => {
      const overrides: Partial<GoalProgressIssueInput> = { status };
      if (blockerState) overrides.blockerAttention = blocker(blockerState);
      if (reviewState) overrides.reviewAttention = review(reviewState);
      const card = toGoalProgressCard(issue("x", overrides));
      expect(card.attention).toBe(attention);
      expect(card.glyphStatus).toBe(glyphStatus);
    },
  );

  it("reads timestamps from Date objects and ISO strings, and rejects unparsable ones", () => {
    const fromIso = toGoalProgressCard(
      issue("iso", {
        createdAt: "2026-11-01T00:00:00.000Z",
        startedAt: "not a date",
        completedAt: null,
        updatedAt: "2026-11-02T00:00:00.000Z",
      }),
    );
    expect(fromIso.createdAt).toBe(Date.UTC(2026, 10, 1));
    expect(fromIso.startedAt).toBeNull();
    expect(fromIso.completedAt).toBeNull();
    expect(fromIso.updatedAt).toBe(Date.UTC(2026, 10, 2));

    const missing = toGoalProgressCard(issue("missing", { createdAt: new Date("nope") }));
    expect(missing.createdAt).toBe(0);
  });

  it("labels a card by its key, or a short id when it has none", () => {
    expect(goalProgressLabel({ id: "abc12345-def", identifier: "NFM-12" })).toBe("NFM-12");
    expect(goalProgressLabel({ id: "abc12345-def", identifier: null })).toBe("abc12345");
  });
});

describe("tempo", () => {
  it("never counts a cancelled card as progress", () => {
    const tree = build([
      issue("done", { goalId: "goal", status: "done", completedAt: ago(3) }),
      issue("cancelled", { goalId: "goal", status: "cancelled", cancelledAt: ago(2) }),
      issue("open", { goalId: "goal", createdAt: ago(2) }),
    ]);
    const tempo = goalProgressTempo(tree.leaves, NOW);
    expect(tempo).toMatchObject({ openCount: 1, doneLast7: 1, createdLast7: 1 });
    const cancelled = tree.leaves.find((leaf) => leaf.id === "cancelled")!;
    expect(goalProgressDoneAt(cancelled)).toBeNull();
  });

  it("reports no weeks left when nothing finished in four weeks", () => {
    const tempo = goalProgressTempo(build([issue("open", { goalId: "goal" })]).leaves, NOW);
    expect(tempo.weeksLeft).toBeNull();
    expect(tempo.donePerWeek).toBe(0);
  });

  it("extrapolates the open cards at the four-week pace", () => {
    const leaves = build([
      ...Array.from({ length: 8 }, (_, n) =>
        issue(`done-${n}`, { goalId: "goal", status: "done", completedAt: ago(n + 1) }),
      ),
      ...Array.from({ length: 16 }, (_, n) => issue(`open-${n}`, { goalId: "goal" })),
    ]).leaves;
    const tempo = goalProgressTempo(leaves, NOW);
    expect(tempo.donePerWeek).toBe(2);
    expect(tempo.weeksLeft).toBe(8);
  });

  it("does not judge ageing below ten finished samples", () => {
    const leaves = build(
      Array.from({ length: 9 }, (_, n) =>
        issue(`done-${n}`, {
          goalId: "goal",
          status: "done",
          startedAt: ago(n + 20),
          completedAt: ago(n),
        }),
      ),
    ).leaves;
    const tempo = goalProgressTempo(leaves, NOW);
    expect(tempo.p85Ms).toBeNull();
    expect(tempo.aging).toBe(0);
  });

  it("counts open cards that started longer ago than the p85 of finished cards", () => {
    // Ten finished cards whose durations run 2, 4, … 20 days: the 85th
    // percentile of ten samples is the ninth, 16 days.
    const finished = Array.from({ length: 10 }, (_, n) =>
      issue(`done-${n}`, {
        goalId: "goal",
        status: "done",
        startedAt: ago((n + 1) * 2),
        completedAt: ago(0),
      }),
    );
    const leaves = build([
      ...finished,
      issue("too-old", { goalId: "goal", status: "in_progress", startedAt: ago(18) }),
      issue("fresh", { goalId: "goal", status: "in_progress", startedAt: ago(15) }),
      issue("unstarted", { goalId: "goal" }),
    ]).leaves;
    const tempo = goalProgressTempo(leaves, NOW);
    expect(tempo.p85Ms).toBe(16 * DAY);
    expect(tempo.aging).toBe(1);
  });
});

describe("burn-up", () => {
  it("drops scope when a card is cancelled and ends on the header's numbers", () => {
    const tree = build([
      issue("done", { goalId: "goal", status: "done", createdAt: ago(40), completedAt: ago(3) }),
      issue("cancelled", {
        goalId: "goal",
        status: "cancelled",
        createdAt: ago(40),
        cancelledAt: ago(10),
      }),
      issue("open", { goalId: "goal", createdAt: ago(5) }),
    ]);
    const series = goalProgressBurnup(tree.leaves, NOW);
    expect(series.points[series.points.length - 1]).toMatchObject({
      t: NOW,
      scope: totalGoalProgress(tree.tally),
      done: tree.tally.done,
    });
    // Weekly points from 40 days ago: 40, 33, 26, 19, 12, 5, 0 days ago. Five
    // days ago the open card has arrived and the cancelled one has left.
    expect(series.points[3]).toMatchObject({ scope: 2, done: 0 });
    expect(series.points[5]).toMatchObject({ scope: 2, done: 0 });
    expect(series.points[6]).toMatchObject({ scope: 2, done: 1 });
  });

  it("steps daily for a young goal and weekly for an old one", () => {
    const young = goalProgressBurnup(
      build([issue("a", { goalId: "goal", createdAt: ago(5) })]).leaves,
      NOW,
    );
    expect(young.stepMs).toBe(DAY);
    expect(young.points).toHaveLength(6);

    const old = goalProgressBurnup(build([issue("a", { goalId: "goal" })]).leaves, NOW);
    expect(old.stepMs).toBe(7 * DAY);
    expect(old.points).toHaveLength(14);
  });
});

describe("filters", () => {
  function fixture() {
    return build([
      issue("epic", { projectId: "proj" }),
      issue("stuck", {
        parentId: "epic",
        status: "blocked",
        blockerAttention: blocker("needs_attention"),
      }),
      issue("finished", { parentId: "epic", status: "done", completedAt: ago(2) }),
      issue("old", { parentId: "epic", status: "in_progress", startedAt: ago(60) }),
      issue("cancelled", { parentId: "epic", status: "cancelled" }),
      issue("other", { goalId: "goal", status: "done", completedAt: ago(2) }),
    ]);
  }

  it("keeps the open, needs-you and recently finished leaves", () => {
    const { leaves } = fixture();
    const kept = (filter: "open" | "needs" | "recent") =>
      [...goalProgressMatchingLeaves(leaves, filter, NOW, null)].sort();
    expect(kept("open")).toEqual(["old", "stuck"]);
    expect(kept("needs")).toEqual(["stuck"]);
    expect(kept("recent")).toEqual(["finished", "other"]);
  });

  it("keeps the ageing leaves once there is a percentile to age against", () => {
    const { leaves } = fixture();
    expect([...goalProgressMatchingLeaves(leaves, "aged", NOW, null)]).toEqual([]);
    expect([...goalProgressMatchingLeaves(leaves, "aged", NOW, 30 * DAY)]).toEqual(["old"]);
  });

  it("counts matches under each container and under the tree", () => {
    const tree = fixture();
    const { total, byContainer } = countGoalProgressMatches(
      tree,
      goalProgressMatchingLeaves(tree.leaves, "recent", NOW, null),
    );
    expect(total).toBe(2);
    expect(byContainer.get("epic")).toBe(1);
    expect(byContainer.has("finished")).toBe(false);
  });

  it("counts each chip's leaves over the leaves it is given", () => {
    const { leaves } = fixture();
    expect(goalProgressChipCounts(leaves, NOW, null)).toEqual({ open: 2, needs: 1, recent: 2, aged: 0 });
    expect(goalProgressChipCounts(leaves, NOW, 30 * DAY)).toEqual({ open: 2, needs: 1, recent: 2, aged: 1 });
  });
});

// Deep trees

/** `length` fixes in a line, each with a finished note beside it; the last one holds the open cards. */
function fixChain(length: number, open: string[] = ["wip"]): GoalProgressIssueInput[] {
  const issues: GoalProgressIssueInput[] = [];
  let parent = "epic";
  for (let i = 0; i < length; i += 1) {
    const id = `fix-${i}`;
    issues.push(issue(id, { parentId: parent, createdAt: ago(90 - i) }));
    issues.push(issue(`${id}-note`, { parentId: id, status: "done", createdAt: ago(80 - i) }));
    parent = id;
  }
  for (const id of open) issues.push(issue(id, { parentId: parent }));
  return [issue("epic", { projectId: "proj" }), ...issues];
}

/** A node of a tree, by card id. */
const node = (tree: Pick<GoalProgressTree, "roots">, id: string): GoalProgressNode => {
  const found = indexGoalProgressTree(tree).nodeOf.get(id);
  if (!found) throw new Error(`No node ${id}`);
  return found;
};

describe("deep trees", () => {
  it("keeps a full step per level up to eight, then a small one, and stops", () => {
    expect(goalProgressIndent(0)).toBe(0);
    expect(goalProgressIndent(8)).toBe(8 * GOAL_PROGRESS_INDENT_PX);
    expect(goalProgressIndent(9)).toBe(8 * GOAL_PROGRESS_INDENT_PX + 4);
    expect(goalProgressIndent(28)).toBe(8 * GOAL_PROGRESS_INDENT_PX + 20 * 4);
    expect(goalProgressIndent(60)).toBe(goalProgressIndent(28));
  });

  it("indexes every node with its parent and depth", () => {
    const tree = build(fixChain(3));
    const index = indexGoalProgressTree(tree);
    expect(index.maxDepth).toBe(4);
    expect(index.deepestId).toBe("wip");
    expect(index.depthOf.get("epic")).toBe(0);
    expect(index.depthOf.get("fix-1")).toBe(2);
    expect(index.parentOf.get("fix-1")?.card.id).toBe("fix-0");
    expect(index.parentOf.get("epic")).toBeNull();
    expect(index.nodeOf.get("wip")?.card.id).toBe("wip");
  });

  it("finds nothing deep in a flat tree", () => {
    const index = indexGoalProgressTree(build([issue("a"), issue("b")]));
    expect(index.maxDepth).toBe(0);
    expect(index.deepestId).toBeNull();
  });

  it("walks a path from the top down to the node", () => {
    const index = indexGoalProgressTree(build(fixChain(3)));
    expect(goalProgressPath(index, "fix-2").map((at) => at.card.id)).toEqual([
      "epic",
      "fix-0",
      "fix-1",
      "fix-2",
    ]);
    expect(goalProgressPath(index, "nowhere")).toEqual([]);
  });

  it("names a node's whole branch", () => {
    const index = indexGoalProgressTree(build(fixChain(2, ["wip", "wip-2"])));
    expect([...goalProgressBranch(index, "fix-1")].sort()).toEqual(["fix-1", "fix-1-note", "wip", "wip-2"]);
    expect(goalProgressBranch(index, "nowhere").size).toBe(0);
  });

  it("shows the tree from one of its nodes", () => {
    const tree = build(fixChain(3));
    const view = goalProgressBranchOf(node(tree, "fix-1"));
    expect(view.roots.map((root) => root.card.id)).toEqual(["fix-1"]);
    // Children read oldest first, so the open card (created with the chain's first fix) leads.
    expect(ids(view.leaves)).toEqual(["wip", "fix-2-note", "fix-1-note"]);
    expect(ids(view.cards)).toEqual(["fix-1", "fix-2", "wip", "fix-2-note", "fix-1-note"]);
    expect(view.tally).toBe(node(tree, "fix-1").tally);
  });

  it("lands a pick on a branch: a container itself, a leaf's parent, nothing for a top-level leaf", () => {
    const index = indexGoalProgressTree(build([...fixChain(2), issue("lone", { goalId: "goal" })]));
    expect(goalProgressBranchRoot(index, "fix-1")?.card.id).toBe("fix-1");
    expect(goalProgressBranchRoot(index, "wip")?.card.id).toBe("fix-1");
    expect(goalProgressBranchRoot(index, "lone")).toBeNull();
    expect(goalProgressBranchRoot(index, "nowhere")).toBeNull();
  });

  it("follows a chain of fixes past the finished cards beside it", () => {
    const tree = build(fixChain(3));
    const epic = node(tree, "epic");
    expect(goalProgressOnward(epic)?.card.id).toBe("fix-0");
    expect(goalProgressChain(epic).map((at) => at.card.id)).toEqual(["epic", "fix-0", "fix-1", "fix-2"]);
    expect(goalProgressChain(node(tree, "fix-2")).map((at) => at.card.id)).toEqual(["fix-2"]);
  });

  it("stops the chain where open work sits beside the next fix", () => {
    const tree = build([...fixChain(2), issue("side", { parentId: "fix-0" })]);
    expect(goalProgressChain(node(tree, "epic")).map((at) => at.card.id)).toEqual(["epic", "fix-0"]);
  });

  it("stops the chain where the work splits in two", () => {
    const tree = build([...fixChain(2), issue("fork", { parentId: "fix-0" }), issue("under-fork", { parentId: "fork" })]);
    expect(goalProgressChain(node(tree, "fix-0")).map((at) => at.card.id)).toEqual(["fix-0"]);
    expect(goalProgressChain(node(tree, "epic")).map((at) => at.card.id)).toEqual(["epic", "fix-0"]);
  });

  it("runs the chain on through open cards a filter hides", () => {
    const tree = build([...fixChain(2), issue("side", { parentId: "fix-0" })]);
    const epic = node(tree, "epic");
    const shown = (child: GoalProgressNode) => child.card.id !== "side";
    expect(goalProgressChain(epic, shown).map((at) => at.card.id)).toEqual(["epic", "fix-0", "fix-1"]);
  });

  it("opens each root onto the end of its chain, and onto the first branch under that end with open work", () => {
    const tree = build([
      ...fixChain(3, []),
      issue("settled", { parentId: "fix-2", status: "done" }),
      issue("settled-note", { parentId: "settled", status: "done" }),
      issue("live", { parentId: "fix-2" }),
      issue("live-note", { parentId: "live" }),
      issue("other-epic", { projectId: "proj" }),
      issue("other-note", { parentId: "other-epic" }),
    ]);
    expect(initialGoalProgressExpansion(tree).open).toEqual({
      epic: true,
      "fix-2": true,
      live: true,
      "other-epic": true,
    });
    expect(initialGoalProgressExpansion(tree).unfold.size).toBe(0);
  });

  it("leaves a chain under that first container folded, one click away", () => {
    // epic › (a card beside) fix-0 › fix-1 › end › leaf: fix-0 to end is one chain, and it stays a path line.
    const tree = build([
      issue("epic", { projectId: "proj" }),
      issue("card", { parentId: "epic" }),
      issue("fix-0", { parentId: "epic" }),
      issue("fix-1", { parentId: "fix-0" }),
      issue("end", { parentId: "fix-1" }),
      issue("leaf", { parentId: "end" }),
    ]);
    expect(initialGoalProgressExpansion(tree).open).toEqual({ epic: true, "fix-0": true });
  });

  it("opens a view rooted in a chain onto the chain's end, and leaves the next chain folded", () => {
    // fix-1 › fix-2 is the rest of the chain; under its end, "live" heads a chain of its own.
    const whole = build([
      ...fixChain(3, []),
      issue("side", { parentId: "fix-2" }),
      issue("live", { parentId: "fix-2", createdAt: ago(1) }),
      issue("live-2", { parentId: "live", createdAt: ago(0.5) }),
      issue("leaf", { parentId: "live-2", createdAt: ago(0.25) }),
    ]);
    expect(initialGoalProgressExpansion(goalProgressBranchOf(node(whole, "fix-1"))).open).toEqual({
      "fix-1": true,
      "fix-2": true,
      live: true,
    });
  });

  it("opens only the top when asked", () => {
    const expansion = topGoalProgressExpansion(build([...fixChain(2), issue("lone", { goalId: "goal" })]));
    expect(expansion.open).toEqual({ epic: true });
  });

  it("opens everything and lays every chain out one level per row", () => {
    const tree = build(fixChain(3));
    const { open, unfold } = allGoalProgressExpanded(tree);
    expect(Object.keys(open).sort()).toEqual(["epic", "fix-0", "fix-1", "fix-2"]);
    expect([...unfold].sort()).toEqual(["epic", "fix-0", "fix-1"]);
  });
});

describe("goalProgressBandHeights", () => {
  it("gives a shallow tree's levels room for a name, and a deep one's top levels, then thin rails", () => {
    expect(goalProgressBandHeights(2)).toEqual([40, 36, 32]);
    expect(goalProgressBandHeights(5)).toEqual([30, 26, 22, 19, 16, 14]);
    expect(goalProgressBandHeights(8)).toEqual([30, 26, 22, 19, 16, 14, 7, 7, 7]);
  });
});

describe("layoutGoalProgressIcicle", () => {
  it("lays a leaf as one unit and a container as wide as the leaves under it, in a band per level", () => {
    const { blocks, total, maxDepth } = layoutGoalProgressIcicle(build(fixChain(3)));
    expect(total).toBe(4);
    expect(maxDepth).toBe(4);
    const byId = new Map(blocks.map((block) => [block.id, block]));
    // Leaves sit oldest first: the open card under the last fix, then the notes back up the chain.
    expect(byId.get("epic")).toEqual({ id: "epic", x: 0, w: 4, depth: 0 });
    expect(byId.get("fix-2")).toEqual({ id: "fix-2", x: 0, w: 2, depth: 3 });
    expect(byId.get("fix-1")).toEqual({ id: "fix-1", x: 0, w: 3, depth: 2 });
    expect(byId.get("wip")).toEqual({ id: "wip", x: 0, w: 1, depth: 4 });
    expect(byId.get("fix-0-note")).toEqual({ id: "fix-0-note", x: 3, w: 1, depth: 2 });
  });

  it("lays the roots one after another", () => {
    const { blocks, total } = layoutGoalProgressIcicle(
      build([issue("a", { goalId: "goal" }), issue("b", { goalId: "goal" }), issue("c", { goalId: "goal" })]),
    );
    expect(total).toBe(3);
    expect(blocks.map((block) => [block.id, block.x, block.w])).toEqual([
      ["a", 0, 1],
      ["b", 1, 1],
      ["c", 2, 1],
    ]);
  });

  it("counts nothing in an empty tree as one unit", () => {
    expect(layoutGoalProgressIcicle(build([]))).toEqual({ blocks: [], total: 1, maxDepth: 0 });
  });
});
