// The goal page's Progress tab: the goal's cards as a tree with counts rolled
// up, a burn-up of scope against finished, a picture of the whole tree, and the
// rows that read it a branch at a time.
import { Fragment, useCallback, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { CompactIssue, Goal, Project } from "@paperclipai/shared";
import { issuesApi } from "@/api/issues";
import { Button } from "@/components/ui/button";
import { StatusGlyph } from "@/components/StatusGlyph";
import { queryKeys } from "@/lib/queryKeys";
import { cn } from "@/lib/utils";
import {
  buildGoalProgressTree,
  donePercentGoalProgress,
  goalProgressBranchOf,
  goalProgressBranchRoot,
  goalProgressBurnup,
  goalProgressChipCounts,
  goalProgressPath,
  goalProgressTempo,
  indexGoalProgressTree,
  totalGoalProgress,
  type GoalProgressNode,
  type GoalProgressTally,
  type GoalProgressTree,
} from "@/lib/goal-progress";
import { GoalProgressBurnup } from "./GoalProgressBurnup";
import { NeedsYouBadge, cards } from "./GoalProgressParts";
import { GoalProgressIcicle } from "./GoalProgressIcicle";
import { GoalProgressRows } from "./GoalProgressRows";

/**
 * Every card of the organization, a page at a time. The list endpoint has no
 * goal filter, so which cards belong to a goal is decided in the browser, from
 * the whole set. The compact view carries the two attention signals this tab
 * reads; ask for the blocked relations or the blocker signal is left out. The
 * card each card was created from is not on the list unless asked for.
 */
async function listOrganizationCards(companyId: string, signal: AbortSignal): Promise<CompactIssue[]> {
  const pageSize = 500;
  const cards = new Map<string, CompactIssue>();
  let afterId: string | undefined;
  for (;;) {
    const page = await issuesApi.listCompact(
      companyId,
      {
        includeBlockedBy: true,
        includeCreationSource: true,
        limit: pageSize,
        sortField: "id",
        sortDir: "asc",
        afterId,
      },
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

/** The tab with a tree already built: what the page shows, and what a test or preview can hand in. */
export function GoalProgressView({ tree }: { tree: GoalProgressTree }) {
  // Fixed for the life of the view, so the "day N" labels do not drift under the reader.
  const [now] = useState(() => Date.now());
  const index = useMemo(() => indexGoalProgressTree(tree), [tree]);
  const tempo = useMemo(() => goalProgressTempo(tree.leaves, now), [tree, now]);
  const burnup = useMemo(() => goalProgressBurnup(tree.leaves, now), [tree, now]);
  // The container the rows are rooted at; null is the whole goal.
  const [rootId, setRootId] = useState<string | null>(null);
  const [hoverId, setHoverId] = useState<string | null>(null);
  const nodeAt = useCallback((id: string | null) => (id ? (index.nodeOf.get(id) ?? null) : null), [index]);
  // A card that has since left the tree takes its branch with it, back to the whole goal.
  const root = nodeAt(rootId);
  const view = useMemo(() => (root ? goalProgressBranchOf(root) : tree), [tree, root]);

  // A leaf picks the branch it sits in.
  const show = useCallback(
    (id: string | null) => setRootId(id ? (goalProgressBranchRoot(index, id)?.card.id ?? null) : null),
    [index],
  );
  // The path in focus: the block under the pointer's while there is one, else the rooted branch's.
  const focus = nodeAt(hoverId) ?? root;
  const path = useMemo(() => (focus ? goalProgressPath(index, focus.card.id) : []), [index, focus]);
  const pathIds = useMemo(() => new Set(path.map((node) => node.card.id)), [path]);
  // Counted over the whole goal, so the chips hold their numbers while the rows
  // move from branch to branch.
  const chips = useMemo(() => goalProgressChipCounts(tree.leaves, now, tempo.p85Ms), [tree, now, tempo.p85Ms]);

  if (tree.roots.length === 0) return <EmptyTree />;

  return (
    <div className="space-y-4">
      <SummaryStrip
        tally={tree.tally}
        path={root ? goalProgressPath(index, root.card.id) : null}
        onStep={show}
      />
      <p className="text-xs text-muted-foreground">
        {cards(tree.leaves.length)} under this goal: {tree.viaGoal} reached through a goal link,{" "}
        {tree.viaProject} through a linked project. A card hangs under the card it was created from,
        or under its parent when no run created it from a card. A card with sub-tasks only rolls
        them up; cancelled cards leave the rate.
        {index.maxDepth > 0 && ` The deepest card sits at level ${index.maxDepth}.`}
      </p>
      <GoalProgressBurnup stats={tempo} series={burnup} defaultOpen={false} />
      <GoalProgressIcicle
        tree={tree}
        index={index}
        selectedId={root?.card.id ?? null}
        hoverId={hoverId}
        onHover={setHoverId}
        onSelect={show}
      />
      <GoalProgressRows
        tree={view}
        tempo={tempo}
        now={now}
        viewRootId={root?.card.id ?? null}
        pathIds={pathIds}
        chipCounts={chips}
        onShowBranch={show}
      />
    </div>
  );
}

// Sticks while the rows scroll, so the goal's own state, and the way back out of
// a branch, stay in view. Desktop and up only: on mobile the app header owns
// the top edge.
//
// The page shell (`<main>`) scrolls and keeps 24px of its own padding above
// its content, and a stuck element stops below that padding, leaving a band
// that scrolled rows show through. Sticking 24px higher puts the strip's own
// box over that band instead. Desktop and up only: below that the page itself
// scrolls, under the app header.
function SummaryStrip({
  tally,
  path,
  onStep,
}: {
  tally: GoalProgressTally;
  /** The path down to the branch the rows are rooted at; null for the whole goal. */
  path: GoalProgressNode[] | null;
  onStep: (id: string | null) => void;
}) {
  const percent = donePercentGoalProgress(tally);
  return (
    <div className="border-b py-2 md:sticky md:-top-6 md:z-10 md:bg-background/95 md:backdrop-blur-sm">
      <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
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
      {path !== null && path.length > 0 && <Trail path={path} onStep={onStep} />}
    </div>
  );
}

/** Where the rows are rooted, pinned under the goal's numbers: the way back up stays in sight. */
function Trail({ path, onStep }: { path: GoalProgressNode[]; onStep: (id: string | null) => void }) {
  const middle = path.length - 4;
  const shown: Array<GoalProgressNode | null> =
    path.length <= 5 ? path : [path[0]!, path[1]!, null, path[path.length - 2]!, path[path.length - 1]!];
  return (
    <div className="mt-2 flex flex-wrap items-center gap-1 text-xs">
      <span className="text-muted-foreground">Path</span>
      <button
        type="button"
        onClick={() => onStep(null)}
        className="rounded bg-muted px-1.5 py-0.5 hover:bg-accent"
      >
        Whole goal
      </button>
      {shown.map((node, index) => {
        const last = index === shown.length - 1;
        return (
          <Fragment key={node?.card.id ?? "gap"}>
            <span className="text-muted-foreground" aria-hidden>
              {node === null || shown[index - 1] === null ? "⋯" : "›"}
            </span>
            {node ? (
              <button
                type="button"
                disabled={last}
                onClick={() => onStep(node.card.id)}
                title={node.card.title}
                className={cn(
                  "max-w-[14rem] truncate rounded px-1.5 py-0.5",
                  last ? "bg-foreground font-medium text-background" : "bg-muted hover:bg-accent",
                )}
              >
                {node.card.title}
              </button>
            ) : (
              <span className="rounded bg-muted px-1.5 py-0.5 text-muted-foreground">{middle} levels</span>
            )}
          </Fragment>
        );
      })}
    </div>
  );
}

function EmptyTree() {
  return (
    <div className="rounded-lg border border-dashed p-6 text-sm text-muted-foreground">
      <p>No cards reach this goal yet.</p>
      <p className="mt-1">
        A card counts when its goal is this goal or a sub-goal, when it sits in a project linked to
        them, or when it hangs under such a card — under the card it was created from, or its
        parent. A card in none of those places belongs to no goal.
      </p>
    </div>
  );
}
