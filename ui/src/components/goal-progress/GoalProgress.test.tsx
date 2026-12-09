// @vitest-environment jsdom

import { createRoot, type Root } from "react-dom/client";
import type { AnchorHTMLAttributes, ReactElement } from "react";
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { IssueBlockerAttention } from "@paperclipai/shared";
import {
  buildGoalProgressTree,
  goalProgressBranchOf,
  goalProgressTempo,
  indexGoalProgressTree,
  type GoalProgressIssueInput,
  type GoalProgressNode,
} from "@/lib/goal-progress";
import { queryKeys } from "@/lib/queryKeys";
import { GoalProgress, GoalProgressView } from "./GoalProgress";
import { GoalProgressRows } from "./GoalProgressRows";

vi.mock("@/lib/router", () => ({
  Link: ({ children, to, ...props }: AnchorHTMLAttributes<HTMLAnchorElement> & { to: string }) => (
    <a href={to} {...props}>{children}</a>
  ),
}));

const listCompactMock = vi.hoisted(() => vi.fn());

vi.mock("@/api/issues", () => ({
  issuesApi: { listCompact: listCompactMock },
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const NOW = Date.UTC(2026, 11, 4, 12);
const DAY = 86_400_000;

function issue(id: string, overrides: Partial<GoalProgressIssueInput> = {}): GoalProgressIssueInput {
  const at = new Date(NOW - 40 * DAY);
  return {
    id,
    identifier: `NFM-${id.toUpperCase()}`,
    title: `Card ${id}`,
    status: "todo",
    parentId: null,
    createdFromIssueId: null,
    goalId: null,
    projectId: null,
    createdAt: at,
    startedAt: null,
    completedAt: null,
    cancelledAt: null,
    updatedAt: at,
    ...overrides,
  };
}

const GOAL = { id: "goal-1", parentId: null };
const PROJECTS = [{ id: "proj-1", goalId: null, goalIds: ["goal-1"], goals: [] }];

/** epic with a stuck, a finished and a waiting leaf, plus a lone card on the goal. */
function fixture(): GoalProgressIssueInput[] {
  return [
    issue("epic", { projectId: "proj-1" }),
    issue("stuck", {
      parentId: "epic",
      status: "blocked",
      blockerAttention: { state: "needs_attention" } as IssueBlockerAttention,
    }),
    issue("done-leaf", { parentId: "epic", status: "done", completedAt: new Date(NOW) }),
    issue("todo-leaf", { parentId: "epic" }),
    issue("lone", { goalId: "goal-1" }),
  ];
}

/** An epic with twelve fixes in a line, a finished note beside each, ending in a card in progress and a stuck one. */
function deepFixture(): GoalProgressIssueInput[] {
  const issues = [issue("epic", { projectId: "proj-1" })];
  let parent = "epic";
  for (let i = 0; i < 12; i += 1) {
    issues.push(issue(`fix-${i}`, { parentId: parent, createdAt: new Date(NOW - (40 - i) * DAY) }));
    issues.push(
      issue(`note-${i}`, {
        parentId: `fix-${i}`,
        status: "done",
        createdAt: new Date(NOW - (39 - i) * DAY),
        completedAt: new Date(NOW - (39 - i) * DAY),
      }),
    );
    parent = `fix-${i}`;
  }
  issues.push(
    issue("wip", { parentId: parent, status: "in_progress", startedAt: new Date(NOW - 3 * DAY) }),
    issue("stuck", {
      parentId: parent,
      status: "blocked",
      blockerAttention: { state: "needs_attention" } as IssueBlockerAttention,
    }),
    issue("other", { projectId: "proj-1" }),
    issue("other-card", {
      parentId: "other",
      status: "blocked",
      blockerAttention: { state: "needs_attention" } as IssueBlockerAttention,
    }),
  );
  return issues;
}

function stubResizeObserver() {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
}

let root: Root | null = null;
let container: HTMLDivElement | null = null;

async function render(element: ReactElement): Promise<HTMLElement> {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(element);
  });
  return container;
}

async function rerender(element: ReactElement): Promise<void> {
  await act(async () => {
    root!.render(element);
  });
}

/** Lets what the query scheduler deferred with a timer run inside act's scope. */
async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function click(element: HTMLElement): Promise<void> {
  await act(async () => {
    element.click();
  });
}

/** A pointer event on any element, SVG blocks included, which have no `click()`. */
async function fire(element: Element, type: "click" | "mouseover" | "mouseout"): Promise<void> {
  await act(async () => {
    element.dispatchEvent(new MouseEvent(type, { bubbles: true }));
  });
}

function buttonStartingWith(scope: HTMLElement, text: string): HTMLButtonElement {
  const match = [...scope.querySelectorAll("button")].find((button) =>
    (button.textContent ?? "").startsWith(text),
  );
  if (!match) throw new Error(`No button starting with "${text}"`);
  return match;
}

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = null;
  container?.remove();
  container = null;
  listCompactMock.mockReset();
  vi.unstubAllGlobals();
});

describe("GoalProgress", () => {
  it("shows the goal's cards, built from the organization's cached list", async () => {
    stubResizeObserver();
    const queryClient = new QueryClient();
    queryClient.setQueryData(queryKeys.issues.goalProgress("company-1"), fixture());

    const view = await render(
      <QueryClientProvider client={queryClient}>
        <GoalProgress
          goal={GOAL}
          companyId="company-1"
          allGoals={[GOAL]}
          allProjects={PROJECTS}
        />
      </QueryClientProvider>,
    );

    const text = view.textContent ?? "";
    expect(text).toContain("1/4 done · 25%");
    expect(text).toContain("Needs you 1");
    for (const key of ["EPIC", "STUCK", "DONE-LEAF", "TODO-LEAF", "LONE"]) {
      expect(view.querySelector(`a[href="/issues/NFM-${key}"]`)).not.toBeNull();
    }
    expect(listCompactMock).not.toHaveBeenCalled();
  });

  it("shows a card that reaches the goal only through the card it was created from", async () => {
    stubResizeObserver();
    // No goal and no parent of its own: it is in the goal because a card under the epic made it.
    const queryClient = new QueryClient();
    queryClient.setQueryData(queryKeys.issues.goalProgress("company-1"), [
      ...fixture(),
      issue("spawn", { createdFromIssueId: "todo-leaf", status: "in_progress", startedAt: new Date(NOW - DAY) }),
    ]);

    const view = await render(
      <QueryClientProvider client={queryClient}>
        <GoalProgress
          goal={GOAL}
          companyId="company-1"
          allGoals={[GOAL]}
          allProjects={PROJECTS}
        />
      </QueryClientProvider>,
    );

    const text = view.textContent ?? "";
    expect(text).toContain("1 in progress");
    expect(view.querySelector('a[href="/issues/NFM-SPAWN"]')).not.toBeNull();
    expect(text).toContain("A card hangs under the card it was created from");
  });

  it("asks for every page of the compact list with the blocker signal and the creation source", async () => {
    stubResizeObserver();
    listCompactMock.mockResolvedValue([]);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    await render(
      <QueryClientProvider client={queryClient}>
        <GoalProgress
          goal={GOAL}
          companyId="company-1"
          allGoals={[GOAL]}
          allProjects={PROJECTS}
        />
      </QueryClientProvider>,
    );
    await settle();

    expect(listCompactMock).toHaveBeenCalledWith(
      "company-1",
      expect.objectContaining({ includeBlockedBy: true, includeCreationSource: true, limit: 500 }),
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(container?.textContent).toContain("No cards reach this goal yet.");
  });

  it("says what went wrong and offers a retry when the list fails", async () => {
    listCompactMock.mockRejectedValue(new Error("offline"));
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    const view = await render(
      <QueryClientProvider client={queryClient}>
        <GoalProgress
          goal={GOAL}
          companyId="company-1"
          allGoals={[GOAL]}
          allProjects={PROJECTS}
        />
      </QueryClientProvider>,
    );
    await settle();

    expect(view.textContent).toContain("Couldn't load the cards: offline");
    expect(buttonStartingWith(view, "Try again")).toBeDefined();
  });
});

describe("GoalProgressRows", () => {
  function renderRows() {
    const tree = buildGoalProgressTree(GOAL, [GOAL], PROJECTS, fixture());
    return render(<GoalProgressRows tree={tree} tempo={goalProgressTempo(tree.leaves, NOW)} now={NOW} />);
  }

  it("narrows the rows to the cards that need a human", async () => {
    const view = await renderRows();
    expect(view.textContent).toContain("NFM-TODO-LEAF");

    await click(buttonStartingWith(view, "Needs you"));

    expect(view.textContent).toContain("NFM-STUCK");
    expect(view.textContent).not.toContain("NFM-TODO-LEAF");
    expect(buttonStartingWith(view, "Needs you").getAttribute("aria-pressed")).toBe("true");
  });

  it("swaps a collapsed container's leaves for a few of its open cards", async () => {
    const view = await renderRows();
    const toggle = view.querySelector<HTMLButtonElement>('button[aria-label="Collapse NFM-EPIC"]');
    expect(toggle).not.toBeNull();

    await click(toggle!);

    expect(toggle!.getAttribute("aria-expanded")).toBe("false");
    expect(view.querySelector('a[href="/issues/NFM-DONE-LEAF"]')).toBeNull();
    expect(view.querySelector('a[href="/issues/NFM-STUCK"]')).not.toBeNull();
  });
});

describe("GoalProgressView", () => {
  const deepTree = () => buildGoalProgressTree(GOAL, [GOAL], PROJECTS, deepFixture());

  function block(view: HTMLElement, id: string): Element {
    const found = view.querySelector(`[data-block-id="${id}"]`);
    if (!found) throw new Error(`No overview block ${id}`);
    return found;
  }

  /** What the overview's axis says, top band first. */
  function axis(view: HTMLElement): Array<string | null> {
    return [...view.querySelectorAll("svg > text")].map((label) => label.textContent);
  }

  it("explains the rule when no card reaches the goal", async () => {
    const view = await render(
      <GoalProgressView tree={buildGoalProgressTree(GOAL, [GOAL], PROJECTS, [])} />,
    );
    expect(view.textContent).toContain("No cards reach this goal yet.");
    expect(view.textContent).toContain("belongs to no goal");
  });

  it("draws a block per card over the rows and says how deep the cards go", async () => {
    stubResizeObserver();
    const view = await render(<GoalProgressView tree={deepTree()} />);

    for (const id of ["epic", "fix-0", "fix-11", "wip", "other", "other-card"]) block(view, id);
    expect(view.querySelectorAll("[data-block-id]").length).toBe(12 * 2 + 1 + 2 + 2);
    expect(view.textContent).toContain("The deepest card sits at level 13.");
    expect(view.textContent).toContain("⋯9 levels⋯");
    // Levels count from 0, and a deep tree's axis names every fifth past twelve.
    expect(axis(view)).toEqual(["L0", "L5", "L10"]);
    // A deep tree gives its top levels 30, 26, 22… px; the block leaves a gap below it.
    expect(block(view, "epic").querySelector("rect")?.getAttribute("height")).toBe("29");
    expect(block(view, "fix-0").querySelector("rect")?.getAttribute("height")).toBe("25");
  });

  it("draws the picture over a flat tree too, as one band", async () => {
    stubResizeObserver();
    const view = await render(
      <GoalProgressView tree={buildGoalProgressTree(GOAL, [GOAL], PROJECTS, [issue("lone", { goalId: "goal-1" })])} />,
    );
    expect(block(view, "lone")).toBeDefined();
    expect(axis(view)).toEqual(["L0"]);
    expect(view.textContent).toContain("NFM-LONE");
    expect(view.textContent).not.toContain("The deepest card");
  });

  it("keeps the chips on the whole goal's numbers while the rows show one branch", async () => {
    stubResizeObserver();
    const view = await render(<GoalProgressView tree={deepTree()} />);
    expect(buttonStartingWith(view, "Needs you").textContent).toBe("Needs you2");

    await fire(block(view, "other"), "click");

    // The branch holds one of the two cards; the chip still says two, and narrows the rows to that one.
    expect(buttonStartingWith(view, "Needs you").textContent).toBe("Needs you2");
    await click(buttonStartingWith(view, "Needs you"));
    expect(view.querySelector('a[href="/issues/NFM-OTHER-CARD"]')).not.toBeNull();
    expect(view.querySelector('a[href="/issues/NFM-STUCK"]')).toBeNull();
  });

  it("roots the rows at the branch of a clicked block, pins the path, and comes back whole", async () => {
    stubResizeObserver();
    const view = await render(<GoalProgressView tree={deepTree()} />);

    await fire(block(view, "other"), "click");

    expect(view.querySelector('a[href="/issues/NFM-OTHER-CARD"]')).not.toBeNull();
    expect(view.textContent).not.toContain("9 levels");
    expect(view.textContent).not.toContain("NFM-WIP");
    expect(block(view, "other").querySelector('rect[stroke-width="2"]')).not.toBeNull();
    const path = view.textContent ?? "";
    expect(path).toContain("Path");
    expect(path).toContain("Whole goal");
    expect(path).toContain("Card other");

    await click(buttonStartingWith(view, "Whole goal"));

    expect(view.textContent).toContain("⋯9 levels⋯");
    expect(view.textContent).toContain("NFM-WIP");
    expect(view.textContent).not.toContain("Whole goal");
  });

  it("roots the rows at the branch a clicked card sits in", async () => {
    stubResizeObserver();
    const view = await render(<GoalProgressView tree={deepTree()} />);

    await fire(block(view, "wip"), "click");

    // The rows start at the container the card sits in, the end of the chain: no path line, just its cards.
    expect(view.querySelector('a[href="/issues/NFM-OTHER-CARD"]')).toBeNull();
    expect(view.textContent).not.toContain("to L");
    expect(view.textContent).toContain("Card epic");
    expect(block(view, "fix-11").querySelector('rect[stroke-width="2"]')).not.toBeNull();
  });

  it("lights the path down to the block under the pointer, and names it below the picture", async () => {
    stubResizeObserver();
    const view = await render(<GoalProgressView tree={deepTree()} />);

    await fire(block(view, "wip"), "mouseover");

    expect(block(view, "wip").getAttribute("opacity")).toBe("1");
    expect(block(view, "fix-5").getAttribute("opacity")).toBe("1");
    expect(block(view, "other").getAttribute("opacity")).toBe("0.22");
    expect(view.textContent).toContain("L13");
    expect(view.textContent).toContain("under Card epic › Card fix-0 ⋯ 9 levels ⋯ Card fix-10 › Card fix-11");

    await fire(block(view, "wip"), "mouseout");

    expect(block(view, "other").getAttribute("opacity")).toBe("1");
    expect(view.textContent).not.toContain("under Card epic");
  });
});

describe("GoalProgressRows: deep chains", () => {
  const tree = () => buildGoalProgressTree(GOAL, [GOAL], PROJECTS, deepFixture());
  const nodeOf = (built: ReturnType<typeof tree>, id: string): GoalProgressNode => {
    const found = indexGoalProgressTree(built).nodeOf.get(id);
    if (!found) throw new Error(`No node ${id}`);
    return found;
  };

  it("folds a chain of fixes into one path line with the cards at its end below", async () => {
    stubResizeObserver();
    const whole = tree();
    const view = await render(
      <GoalProgressRows tree={whole} tempo={goalProgressTempo(whole.leaves, NOW)} now={NOW} />,
    );

    const text = view.textContent ?? "";
    expect(text).toContain("⋯9 levels⋯");
    expect(text).toContain("to L12");
    // The notes beside the inner levels; the one beside the chain's end is a row of its own.
    expect(text).toContain("+11 finished");
    expect(view.querySelector('a[href="/issues/NFM-FIX-5"]')).toBeNull();
    expect(view.querySelector('a[href="/issues/NFM-FIX-11"]')).not.toBeNull();
    // Opened onto the chain's end.
    expect(view.querySelector('a[href="/issues/NFM-WIP"]')).not.toBeNull();
    expect(view.querySelector('button[aria-label="Collapse NFM-EPIC"]')).not.toBeNull();
  });

  it("lays the chain out one level per row on request, each saying its level, and folds it back from any of them", async () => {
    stubResizeObserver();
    const whole = tree();
    const view = await render(
      <GoalProgressRows tree={whole} tempo={goalProgressTempo(whole.leaves, NOW)} now={NOW} />,
    );

    await click(buttonStartingWith(view, "Expand all"));

    expect(view.querySelector('a[href="/issues/NFM-FIX-5"]')).not.toBeNull();
    expect(view.textContent).toContain("L10");
    expect(view.textContent).not.toContain("9 levels");

    await click(view.querySelector<HTMLButtonElement>('button[aria-label="Collapse NFM-FIX-5"]')!);

    expect(view.querySelector('a[href="/issues/NFM-FIX-5"]')).toBeNull();
    expect(view.textContent).toContain("⋯9 levels⋯");
  });

  it("offers each container as the branch to show", async () => {
    stubResizeObserver();
    const whole = tree();
    const show = vi.fn();
    const view = await render(
      <GoalProgressRows
        tree={whole}
        tempo={goalProgressTempo(whole.leaves, NOW)}
        now={NOW}
        onShowBranch={show}
      />,
    );

    await click(view.querySelector<HTMLButtonElement>('button[aria-label="Only this branch: Card other"]')!);

    expect(show).toHaveBeenCalledWith("other");
  });

  it("numbers a chain's levels from the branch on show, as its indent does", async () => {
    stubResizeObserver();
    const whole = tree();
    const tempo = goalProgressTempo(whole.leaves, NOW);
    // Rooted at fix-2: the chain's end is nine indents down, not the twelve it is from the goal's top.
    const view = await render(
      <GoalProgressRows
        tree={goalProgressBranchOf(nodeOf(whole, "fix-2"))}
        tempo={tempo}
        now={NOW}
        viewRootId="fix-2"
      />,
    );

    expect(view.textContent).toContain("to L9");
    expect(view.textContent).not.toContain("to L12");
  });

  it("keeps each view's expansion, so coming back to a branch finds it as left", async () => {
    stubResizeObserver();
    const whole = tree();
    const tempo = goalProgressTempo(whole.leaves, NOW);
    const view = await render(<GoalProgressRows tree={whole} tempo={tempo} now={NOW} />);

    await click(view.querySelector<HTMLButtonElement>('button[aria-label="Collapse NFM-OTHER"]')!);

    await rerender(
      <GoalProgressRows
        tree={goalProgressBranchOf(nodeOf(whole, "epic"))}
        tempo={tempo}
        now={NOW}
        viewRootId="epic"
      />,
    );
    expect(view.textContent).toContain("⋯9 levels⋯");

    await rerender(<GoalProgressRows tree={whole} tempo={tempo} now={NOW} />);
    expect(view.querySelector('button[aria-label="Expand NFM-OTHER"]')).not.toBeNull();
  });
});
