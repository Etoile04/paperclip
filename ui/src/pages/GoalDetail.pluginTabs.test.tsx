// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Goal } from "@paperclipai/shared";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GoalDetail } from "./GoalDetail";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mockGoalsApi = vi.hoisted(() => ({ get: vi.fn(), list: vi.fn() }));
const mockProjectsApi = vi.hoisted(() => ({ list: vi.fn() }));
const mockUsePluginSlots = vi.hoisted(() => vi.fn());
const mockPluginSlotMount = vi.hoisted(() => vi.fn());

vi.mock("../api/goals", () => ({ goalsApi: mockGoalsApi }));
vi.mock("../api/projects", () => ({ projectsApi: mockProjectsApi }));
vi.mock("@/lib/router", () => ({ useParams: () => ({ goalId: "goal-1", companyPrefix: "org" }) }));
vi.mock("../context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompanyId: "company-1", setSelectedCompanyId: vi.fn() }),
}));
vi.mock("../context/PanelContext", () => ({
  usePanel: () => ({ openPanel: vi.fn(), closePanel: vi.fn(), panelVisible: false, setPanelVisible: vi.fn() }),
}));
vi.mock("../context/DialogContext", () => ({ useDialogActions: () => ({ openNewGoal: vi.fn() }) }));
vi.mock("../context/BreadcrumbContext", () => ({ useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }) }));
vi.mock("@/plugins/slots", () => ({
  PluginSlotMount: (props: unknown) => {
    mockPluginSlotMount(props);
    return <div data-testid="plugin-slot-mount" />;
  },
  usePluginSlots: mockUsePluginSlots,
}));
vi.mock("../components/InlineEditor", () => ({
  InlineEditor: ({ value }: { value?: string }) => <span>{value}</span>,
}));
vi.mock("../components/GoalProperties", () => ({ GoalProperties: () => null }));

async function act(callback: () => void | Promise<void>) {
  let result: void | Promise<void> = undefined;
  flushSync(() => {
    result = callback();
  });
  await result;
}

function goal(): Goal {
  const now = new Date("2026-05-01T00:00:00Z");
  return {
    id: "goal-1",
    companyId: "company-1",
    title: "Ship the migration",
    description: null,
    level: "company",
    status: "active",
    parentId: null,
    createdAt: now,
    updatedAt: now,
  } as Goal;
}

const progressTab = {
  type: "detailTab",
  id: "progress",
  displayName: "Progress",
  exportName: "GoalProgressTab",
  entityTypes: ["goal"],
  pluginId: "plugin-1",
  pluginKey: "paperclip.goal-progress",
  pluginDisplayName: "Goal Progress",
  pluginVersion: "0.1.0",
};

async function renderPage() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const container = document.createElement("div");
  document.body.appendChild(container);
  let root: Root | null = createRoot(container);
  await act(() => root!.render(<QueryClientProvider client={queryClient}><GoalDetail /></QueryClientProvider>));
  for (let round = 0; round < 4; round += 1) {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  }
  return {
    container,
    tabLabels: () => [...container.querySelectorAll('[role="tab"]')].map((tab) => tab.textContent),
    async cleanup() {
      await act(() => root?.unmount());
      root = null;
      container.remove();
      await act(() => queryClient.clear());
    },
  };
}

describe("GoalDetail plugin tabs", () => {
  beforeEach(() => {
    mockGoalsApi.get.mockResolvedValue(goal());
    mockGoalsApi.list.mockResolvedValue([goal()]);
    mockProjectsApi.list.mockResolvedValue([]);
    mockUsePluginSlots.mockReturnValue({ slots: [], isLoading: false });
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("asks for goal detail tabs once the goal's company is known", async () => {
    const page = await renderPage();
    try {
      expect(mockUsePluginSlots).toHaveBeenCalledWith({
        slotTypes: ["detailTab"],
        entityType: "goal",
        companyId: "company-1",
        enabled: true,
      });
    } finally {
      await page.cleanup();
    }
  });

  it("shows only the goal's own tabs when no plugin adds one", async () => {
    const page = await renderPage();
    try {
      expect(page.tabLabels()).toEqual(["Sub-Goals (0)", "Projects (0)"]);
    } finally {
      await page.cleanup();
    }
  });

  it("lists a plugin's tab after the goal's own and mounts it for this goal when chosen", async () => {
    mockUsePluginSlots.mockReturnValue({ slots: [progressTab], isLoading: false });
    const page = await renderPage();
    try {
      expect(page.tabLabels()).toEqual(["Sub-Goals (0)", "Projects (0)", "Progress"]);
      expect(page.container.querySelector('[data-testid="plugin-slot-mount"]')).toBeNull();

      const trigger = [...page.container.querySelectorAll('[role="tab"]')]
        .find((tab) => tab.textContent === "Progress")!;
      await act(() => { trigger.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 })); });

      expect(page.container.querySelector('[data-testid="plugin-slot-mount"]')).not.toBeNull();
      expect(mockPluginSlotMount).toHaveBeenCalledWith({
        slot: progressTab,
        context: { companyId: "company-1", companyPrefix: "org", entityId: "goal-1", entityType: "goal" },
        missingBehavior: "placeholder",
      });
    } finally {
      await page.cleanup();
    }
  });
});
