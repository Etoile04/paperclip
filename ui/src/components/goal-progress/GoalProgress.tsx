// The goal page's Progress tab: the goal's cards as a tree with counts rolled
// up, a burn-up of scope against finished, and the filters that connect them.
import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { CompactIssue, Goal, Project } from "@paperclipai/shared";
import { issuesApi } from "@/api/issues";
import { Button } from "@/components/ui/button";
import { StatusGlyph } from "@/components/StatusGlyph";
import { queryKeys } from "@/lib/queryKeys";
import {
  buildGoalProgressTree,
  donePercentGoalProgress,
  goalProgressBurnup,
  goalProgressTempo,
  totalGoalProgress,
  type GoalProgressTally,
  type GoalProgressTree,
} from "@/lib/goal-progress";
import { GoalProgressBurnup } from "./GoalProgressBurnup";
import { NeedsYouBadge } from "./GoalProgressParts";
import { GoalProgressRows } from "./GoalProgressRows";

/**
 * Every card of the organization, a page at a time. The list endpoint has no
 * goal filter, so which cards belong to a goal is decided in the browser, from
 * the whole set. The compact view carries the two attention signals this tab
 * reads; ask for the blocked relations or the blocker signal is left out.
 */
async function listOrganizationCards(companyId: string, signal: AbortSignal): Promise<CompactIssue[]> {
  const pageSize = 500;
  const cards = new Map<string, CompactIssue>();
  let afterId: string | undefined;
  for (;;) {
    const page = await issuesApi.listCompact(
      companyId,
      { includeBlockedBy: true, limit: pageSize, sortField: "id", sortDir: "asc", afterId },
      { signal },
    );
    for (const issue of page) cards.set(issue.id, issue);
    if (page.length < pageSize) return [...cards.values()];
    afterId = page[page.length - 1]!.id;
  }
}

interface GoalProgressProps {
  goal: Pick<Goal, "id">;
  companyId: string;
  allGoals: ReadonlyArray<Pick<Goal, "id" | "parentId">>;
  allProjects: ReadonlyArray<Pick<Project, "id" | "goalId" | "goalIds" | "goals">>;
}

export function GoalProgress({ goal, companyId, allGoals, allProjects }: GoalProgressProps) {
  const { data, isPending, isError, error, refetch } = useQuery({
    queryKey: queryKeys.issues.goalProgress(companyId),
    queryFn: ({ signal }) => listOrganizationCards(companyId, signal),
    staleTime: 60_000,
  });
  const tree = useMemo(
    () => (data ? buildGoalProgressTree(goal, allGoals, allProjects, data) : null),
    [goal, allGoals, allProjects, data],
  );

  if (isPending) {
    return <p className="text-sm text-muted-foreground">Loading the organization's cards…</p>;
  }
  if (!tree) {
    return (
      <div className="space-y-3 text-sm">
        <p className="text-destructive">Couldn't load the cards: {error?.message ?? "unknown error"}</p>
        <Button size="sm" variant="outline" onClick={() => refetch()}>
          Try again
        </Button>
      </div>
    );
  }

  return (
    <>
      {isError && (
        <p className="mb-3 text-sm text-muted-foreground">
          Couldn't refresh. Showing the cards as of the last successful load.
        </p>
      )}
      <GoalProgressView tree={tree} />
    </>
  );
}

function cards(n: number): string {
  return `${n} card${n === 1 ? "" : "s"}`;
}

/** The tab with a tree already built: what the page shows, and what a test or preview can hand in. */
export function GoalProgressView({ tree }: { tree: GoalProgressTree }) {
  // Fixed for the life of the view, so the "day N" labels do not drift under the reader.
  const [now] = useState(() => Date.now());
  const tempo = useMemo(() => goalProgressTempo(tree.leaves, now), [tree, now]);
  const burnup = useMemo(() => goalProgressBurnup(tree.leaves, now), [tree, now]);

  if (tree.roots.length === 0) return <EmptyTree />;

  return (
    <div className="space-y-4">
      <SummaryStrip tally={tree.tally} />
      <p className="text-xs text-muted-foreground">
        {cards(tree.leaves.length)} under this goal: {tree.viaGoal} reached through a goal link,{" "}
        {tree.viaProject} through a linked project. A card with sub-tasks only rolls them up;
        cancelled cards leave the rate.
      </p>
      <GoalProgressBurnup stats={tempo} series={burnup} />
      <GoalProgressRows tree={tree} tempo={tempo} now={now} />
    </div>
  );
}

// Sticks while the tree scrolls, so the goal's own state stays in view. Desktop
// and up only: on mobile the app header owns the top edge.
//
// The page shell (`<main>`) scrolls and keeps 24px of its own padding above
// its content, and a stuck element stops below that padding, leaving a band
// that scrolled rows show through. Sticking 24px higher puts the strip's own
// box over that band instead. Desktop and up only: below that the page itself
// scrolls, under the app header.
function SummaryStrip({ tally }: { tally: GoalProgressTally }) {
  const percent = donePercentGoalProgress(tally);
  return (
    <div className="flex flex-wrap items-center gap-x-5 gap-y-2 border-b py-2 md:sticky md:-top-6 md:z-10 md:bg-background/95 md:backdrop-blur-sm">
      <span className="text-sm font-medium tabular-nums">
        {tally.done}/{totalGoalProgress(tally)} done
        {percent !== null && ` · ${percent}%`}
      </span>
      <span className="inline-flex items-center gap-1.5 text-xs tabular-nums text-muted-foreground">
        <StatusGlyph status="in_progress" size="sm" />
        {tally.in_progress} in progress
      </span>
      <span className="inline-flex items-center gap-1.5 text-xs tabular-nums text-muted-foreground">
        <StatusGlyph status="in_review" size="sm" />
        {tally.in_review} in review
      </span>
      <span className="inline-flex items-center gap-1.5 text-xs tabular-nums text-muted-foreground">
        <StatusGlyph status="blocked" size="sm" />
        {tally.blocked} blocked
      </span>
      <NeedsYouBadge count={tally.needsYou} />
    </div>
  );
}

function EmptyTree() {
  return (
    <div className="rounded-lg border border-dashed p-6 text-sm text-muted-foreground">
      <p>No cards reach this goal yet.</p>
      <p className="mt-1">
        A card counts when its goal is this goal or a sub-goal, when it sits in a project linked to
        them, or when it sits under such a card. A card in none of those places belongs to no goal.
      </p>
    </div>
  );
}
