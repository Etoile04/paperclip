import { describe, expect, it } from "vitest";
import type {
  Goal,
  IssueBlockerAttention,
  IssueBlockerAttentionState,
  IssueReviewAttention,
  Project,
} from "@paperclipai/shared";
import {
  buildGoalProgressTree,
  countGoalProgressMatches,
  donePercentGoalProgress,
  goalProgressBurnup,
  goalProgressContainerIds,
  goalProgressDoneAt,
  goalProgressLabel,
  goalProgressMatchingLeaves,
  goalProgressTempo,
  toGoalProgressCard,
  totalGoalProgress,
  type GoalProgressIssueInput,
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
});
