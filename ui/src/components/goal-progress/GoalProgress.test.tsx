// @vitest-environment jsdom

import { createRoot, type Root } from "react-dom/client";
import type { AnchorHTMLAttributes, ReactElement } from "react";
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { IssueBlockerAttention } from "@paperclipai/shared";
import {
  buildGoalProgressTree,
  goalProgressTempo,
  type GoalProgressIssueInput,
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

function issue(id: string, overrides: Partial<GoalProgressIssueInput> = {}): GoalProgressIssueInput {
  const at = new Date(NOW - 40 * 86_400_000);
  return {
    id,
    identifier: `NFM-${id.toUpperCase()}`,
    title: `Card ${id}`,
    status: "todo",
    parentId: null,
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
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        disconnect() {}
      },
    );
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

  it("asks for every page of the compact list with the blocker signal", async () => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        disconnect() {}
      },
    );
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
      expect.objectContaining({ includeBlockedBy: true, limit: 500 }),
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
  it("explains the rule when no card reaches the goal", async () => {
    const view = await render(
      <GoalProgressView tree={buildGoalProgressTree(GOAL, [GOAL], PROJECTS, [])} />,
    );
    expect(view.textContent).toContain("No cards reach this goal yet.");
    expect(view.textContent).toContain("belongs to no goal");
  });
});
