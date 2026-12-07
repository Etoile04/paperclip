// The rows under the overview: one row per container with a stacked status bar
// of the leaves under it; leaves only appear under an expanded container.
//
// A tree can run dozens of levels deep, so three things differ from a plain
// indented list. The indent takes a full step per level only up to eight and a
// small one after, and a row past that says its level. A node whose open work
// all runs through one container child folds onto it, so a fix of a fix of a
// fix reads as one row — a path line, with the cards at the chain's end below
// it — until "Expand all" lays it out one level per row. And every container
// offers "Only this branch", which roots the rows at it; the page then pins the
// path back up to the goal. Where a row has indented far enough to lose room,
// its numbers drop to a line of their own and the title keeps its length.
//
// A filter narrows which leaves show. With "All" and "Open" containers keep
// their expanded / collapsed state; with the narrow filters (Needs you / Done
// last 7d / Aging) a container that has a match opens by itself, because the
// point of those filters is to land on the few cards straight away.

import { Fragment, useMemo, useState } from "react";
import { ChevronDown, Focus } from "lucide-react";
import { StatusGlyph } from "@/components/StatusGlyph";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import {
  GOAL_PROGRESS_FILTERS,
  GOAL_PROGRESS_INDENT_LEVELS,
  GOAL_PROGRESS_INDENT_PX,
  GOAL_PROGRESS_MIN_AGING_SAMPLES,
  allGoalProgressExpanded,
  countGoalProgressMatches,
  goalProgressBranch,
  goalProgressDoneAt,
  goalProgressIndent,
  goalProgressLabel,
  goalProgressMatchingLeaves,
  goalProgressOnward,
  indexGoalProgressTree,
  initialGoalProgressExpansion,
  isOpenGoalProgress,
  openGoalProgress,
  topGoalProgressExpansion,
  type GoalProgressBranch,
  type GoalProgressCard,
  type GoalProgressExpansion,
  type GoalProgressFilter,
  type GoalProgressNarrowFilter,
  type GoalProgressNode,
  type GoalProgressTempo,
} from "@/lib/goal-progress";
import {
  ATTENTION_LABEL,
  CardLink,
  CompletionText,
  NeedsYouBadge,
  StatusLegend,
  StackedBar,
  glyphTitle,
} from "./GoalProgressParts";

const DAY_MS = 86_400_000;
const PREVIEW_LIMIT = 3;
/** The key of the whole goal's own expansion; a branch uses its root's id. */
const WHOLE_GOAL = "whole-goal";
const NO_PATH: ReadonlySet<string> = new Set();

const FILTER_LABEL: Record<GoalProgressFilter, string> = {
  all: "All",
  open: "Open",
  needs: "Needs you",
  recent: "Done last 7d",
  aged: "Aging",
};

interface RowContext {
  /** Leaves the filter keeps; null when it is "All" and nothing is narrowed. */
  matching: ReadonlySet<string> | null;
  counts: ReadonlyMap<string, number> | null;
  parentOf: ReadonlyMap<string, GoalProgressNode | null>;
  depthOf: ReadonlyMap<string, number>;
  /** The level of the first row, counted from the goal's top-level cards. */
  baseLevel: number;
  /** Cards on the path from the top down to the one in focus; their rows are marked. */
  pathIds: ReadonlySet<string>;
  open: Record<string, boolean>;
  unfold: ReadonlySet<string>;
  onToggle: (id: string) => void;
  onRefold: (memberId: string) => void;
  filter: GoalProgressFilter;
  autoExpand: boolean;
  now: number;
  onShowBranch?: (id: string) => void;
}

function hits(node: GoalProgressNode, ctx: RowContext): number {
  if (ctx.matching === null) return 1;
  if (node.children.length === 0) return ctx.matching.has(node.card.id) ? 1 : 0;
  return ctx.counts?.get(node.card.id) ?? 0;
}

function visibleChildren(node: GoalProgressNode, ctx: RowContext): GoalProgressNode[] {
  return ctx.matching ? node.children.filter((child) => hits(child, ctx) > 0) : node.children;
}

/** The next link of the chain this node folds onto; under a filter it runs on past cards the filter hides. */
function onward(node: GoalProgressNode, ctx: RowContext): GoalProgressNode | null {
  return goalProgressOnward(node, (child) => hits(child, ctx) > 0);
}

/** One-based "day N", so a card started today reads day 1. */
function dayNumber(now: number, since: number): number {
  return Math.floor((now - since) / DAY_MS) + 1;
}

function daysAgoText(now: number, at: number): string {
  const days = Math.max(0, Math.floor((now - at) / DAY_MS));
  return days === 0 ? "today" : days === 1 ? "1 day ago" : `${days} days ago`;
}

function collectOpenLeaves(
  node: GoalProgressNode,
  limit: number,
  out: GoalProgressCard[] = [],
): GoalProgressCard[] {
  if (out.length >= limit) return out;
  if (node.children.length === 0) {
    if (isOpenGoalProgress(node.card.status)) out.push(node.card);
    return out;
  }
  for (const child of node.children) collectOpenLeaves(child, limit, out);
  return out;
}

/**
 * Past the full indent a row says where it sits; a folded chain says where it
 * ends. The level is counted from the goal's top-level cards, as the overview's
 * axis counts it, so a row says the same level whichever branch is on show.
 */
function LevelTag({ level, ends }: { level: number; ends?: boolean }) {
  if (level <= GOAL_PROGRESS_INDENT_LEVELS) return null;
  return (
    <span
      className="shrink-0 rounded bg-muted px-1 text-[10px] text-muted-foreground"
      title={ends ? `The chain ends at level ${level}` : `Level ${level}`}
    >
      {ends ? "to " : ""}L{level}
    </span>
  );
}

function LeafRow({ card, depth, ctx }: { card: GoalProgressCard; depth: number; ctx: RowContext }) {
  const startedDay = card.startedAt === null ? 0 : dayNumber(ctx.now, card.startedAt);
  const finishedAt = goalProgressDoneAt(card);

  return (
    <div
      className={cn(
        "flex items-center gap-2 rounded-md py-1 pr-2 hover:bg-muted/50",
        ctx.pathIds.has(card.id) && "bg-accent/60",
      )}
      style={{ marginLeft: goalProgressIndent(depth) + GOAL_PROGRESS_INDENT_PX + 6 }}
    >
      <StatusGlyph status={card.glyphStatus} size="sm" title={glyphTitle(card)} />
      <span className="w-[76px] shrink-0 font-mono text-xs text-muted-foreground">
        {goalProgressLabel(card)}
      </span>
      <CardLink card={card} className="min-w-0 flex-1 truncate text-sm hover:underline" />
      <LevelTag level={ctx.baseLevel + depth} />
      {card.attention !== "none" && (
        <span className="shrink-0 text-xs font-medium">{ATTENTION_LABEL[card.attention]}</span>
      )}
      {ctx.filter === "aged" && card.startedAt !== null && (
        <span className="shrink-0 rounded bg-muted px-1.5 text-xs font-medium text-amber-700 dark:text-amber-400">
          Aging · day {startedDay}
        </span>
      )}
      {ctx.filter === "recent" && finishedAt !== null && (
        <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
          Done {daysAgoText(ctx.now, finishedAt)}
        </span>
      )}
      {ctx.filter !== "aged" && card.status === "in_progress" && card.startedAt !== null && (
        <span className="shrink-0 text-xs tabular-nums text-muted-foreground">Day {startedDay}</span>
      )}
    </div>
  );
}

function Row({ node, depth, ctx }: { node: GoalProgressNode; depth: number; ctx: RowContext }) {
  if (ctx.matching && hits(node, ctx) === 0) return null;
  if (node.children.length === 0) return <LeafRow card={node.card} depth={depth} ctx={ctx} />;

  const id = node.card.id;
  // A node of an unfolded chain stands on its own and is always open.
  const member = ctx.unfold.has(id);
  const chain: GoalProgressNode[] = [node];
  if (!member) {
    for (let at = onward(node, ctx); at; at = onward(at, ctx)) chain.push(at);
  }
  const folded = chain.length - 1;
  const head = chain[0]!;
  const tail = chain[chain.length - 1]!;
  // A folded chain opens onto the cards at its end: the levels in between stay a path on one line.
  const isOpenRow = member || (ctx.autoExpand ? ctx.open[tail.card.id] !== false : !!ctx.open[tail.card.id]);
  // Finished cards beside the levels in between. They count in the bar, and show once the chain is laid out.
  const absorbed = chain
    .slice(0, -1)
    .reduce(
      (sum, at) =>
        sum +
        at.children.filter((kid) => kid.children.length === 0 && !isOpenGoalProgress(kid.card.status))
          .length,
      0,
    );
  const kids = visibleChildren(tail, ctx);
  const preview = isOpenRow || ctx.matching ? [] : collectOpenLeaves(tail, PREVIEW_LIMIT);
  const openUnder = openGoalProgress(head.tally);
  const label = goalProgressLabel(head.card);
  const show = ctx.onShowBranch;

  const chevron = (
    <button
      type="button"
      aria-expanded={isOpenRow}
      aria-label={`${isOpenRow ? "Collapse" : "Expand"} ${label}`}
      onClick={() => (member ? ctx.onRefold(id) : ctx.onToggle(tail.card.id))}
      className="shrink-0 rounded p-0.5 text-muted-foreground hover:text-foreground"
    >
      <ChevronDown className={cn("size-4 transition-transform", !isOpenRow && "-rotate-90")} />
    </button>
  );
  const branchButton = show ? (
    <button
      type="button"
      title="Only this branch"
      aria-label={`Only this branch: ${head.card.title}`}
      onClick={(event) => {
        event.stopPropagation();
        show(id);
      }}
      className="shrink-0 rounded p-0.5 text-muted-foreground hover:text-foreground"
    >
      <Focus className="size-3.5" />
    </button>
  ) : null;
  const levelTag = (
    <LevelTag
      level={ctx.baseLevel + (folded > 0 ? (ctx.depthOf.get(tail.card.id) ?? depth) : depth)}
      ends={folded > 0}
    />
  );
  const absorbedTag =
    folded > 0 && absorbed > 0 && !ctx.matching ? (
      <span
        className="shrink-0 text-[11px] text-muted-foreground"
        title="Finished cards beside the levels in between. They count in the bar, and show once the chain is laid out."
      >
        +{absorbed} finished
      </span>
    ) : null;
  const below = (
    <>
      {isOpenRow &&
        kids.map((kid) => <Row key={kid.card.id} node={kid} depth={depth + 1} ctx={ctx} />)}

      {!isOpenRow && preview.length > 0 && (
        <div
          className="flex flex-wrap items-center gap-1.5 pb-2 text-xs text-muted-foreground"
          style={{ marginLeft: goalProgressIndent(depth) + GOAL_PROGRESS_INDENT_PX + 30 }}
        >
          {preview.map((leaf) => (
            <CardLink
              key={leaf.id}
              card={leaf}
              className="max-w-[18rem] truncate rounded bg-muted px-1.5 py-0.5 hover:bg-accent"
            />
          ))}
          {openUnder > preview.length && <span>+{openUnder - preview.length} more open</span>}
        </div>
      )}
    </>
  );

  // A folded chain gets the whole first line for its path, and its bar a line of its own.
  if (folded > 0) {
    return (
      <>
        <div
          className={cn(
            "rounded-md px-2 py-2 hover:bg-muted/50",
            ctx.pathIds.has(id) && "bg-accent/60",
          )}
          style={{ marginLeft: goalProgressIndent(depth) }}
        >
          <div className="flex items-center gap-2">
            {chevron}
            <StatusGlyph status={tail.card.glyphStatus} size="sm" title={glyphTitle(tail.card)} />
            <div className="min-w-0 flex-1">
              <ChainTitle chain={chain} />
            </div>
            {branchButton}
          </div>
          <div className="mt-1.5 flex flex-wrap items-center gap-2 pl-7">
            {levelTag}
            {absorbedTag}
            <StackedBar tally={head.tally} className="w-24 shrink-0 md:w-40 2xl:w-64" />
            <span className="hidden sm:inline">
              <CompletionText tally={head.tally} />
            </span>
            <NeedsYouBadge count={head.tally.needsYou} />
          </div>
        </div>
        {below}
      </>
    );
  }

  // The title keeps a minimum length and the numbers wrap under it whenever the
  // two do not fit on one line. That is left to the row's own width, because
  // what fits depends on what the row carries — a badge, a deep indent — not
  // on how wide the screen is. The widest bar waits for a screen with room for
  // it: the page column is several hundred px narrower than the viewport.
  return (
    <>
      <div
        className={cn(
          "flex flex-wrap items-center gap-2 rounded-md px-2 py-2 hover:bg-muted/50",
          ctx.pathIds.has(id) && "bg-accent/60",
        )}
        style={{ marginLeft: goalProgressIndent(depth) }}
      >
        {chevron}
        <StatusGlyph status={node.card.glyphStatus} size="sm" title={glyphTitle(node.card)} />
        <CardLink
          card={node.card}
          className="min-w-[9rem] truncate text-sm font-medium hover:underline sm:min-w-[12rem]"
        />
        {levelTag}
        {branchButton}
        <div className="ml-auto flex items-center gap-2 pl-7">
          <StackedBar tally={node.tally} className="w-16 shrink-0 md:w-40 2xl:w-64" />
          <CompletionText tally={node.tally} />
          <NeedsYouBadge count={node.tally.needsYou} />
        </div>
      </div>
      {below}
    </>
  );
}

/** A folded chain's titles as a wrapping path; a long run keeps its ends and counts the middle. */
function ChainTitle({ chain }: { chain: GoalProgressNode[] }) {
  const middle = chain.length - 4;
  const shown: Array<GoalProgressNode | null> =
    chain.length <= 5 ? chain : [chain[0]!, chain[1]!, null, chain[chain.length - 2]!, chain[chain.length - 1]!];
  return (
    <span
      className="flex flex-wrap items-center gap-1 text-xs text-muted-foreground"
      title={chain.map((at) => at.card.title).join(" › ")}
    >
      {shown.map((at, index) => (
        <Fragment key={at?.card.id ?? "gap"}>
          {index > 0 && <span aria-hidden>{at === null || shown[index - 1] === null ? "⋯" : "›"}</span>}
          {at ? (
            <CardLink
              card={at.card}
              className="max-w-[16rem] shrink-0 truncate rounded bg-muted px-1.5 py-0.5 text-sm font-medium text-foreground hover:bg-accent"
            />
          ) : (
            <span className="px-0.5">{middle} levels</span>
          )}
        </Fragment>
      ))}
    </span>
  );
}

interface RowsProps {
  tree: GoalProgressBranch;
  tempo: GoalProgressTempo;
  now: number;
  /** The container these rows are rooted at; null for the whole goal. */
  viewRootId?: string | null;
  /** The level that container sits at, as the overview counts levels; 1 for the whole goal. */
  rootLevel?: number;
  /** Cards on the path from the top down to the one in focus; their rows are marked. */
  pathIds?: ReadonlySet<string>;
  /** Roots the rows at a container. */
  onShowBranch?: (id: string) => void;
}

export function GoalProgressRows({
  tree,
  tempo,
  now,
  viewRootId = null,
  rootLevel = 1,
  pathIds = NO_PATH,
  onShowBranch,
}: RowsProps) {
  const [filter, setFilter] = useState<GoalProgressFilter>("all");
  const index = useMemo(() => indexGoalProgressTree(tree), [tree]);
  const initial = useMemo(() => initialGoalProgressExpansion(tree), [tree]);
  // Each view keeps its own expansion, so coming back to a branch finds it as left.
  const viewKey = viewRootId ?? WHOLE_GOAL;
  const [expansions, setExpansions] = useState<Record<string, GoalProgressExpansion>>({});
  const state = expansions[viewKey] ?? initial;
  const setExpansion = (next: GoalProgressExpansion) =>
    setExpansions((prev) => ({ ...prev, [viewKey]: next }));

  // Folding from any level of a chain folds the whole run it belongs to.
  const refold = (memberId: string) => {
    let head = index.nodeOf.get(memberId);
    if (!head) return;
    for (
      let up = index.parentOf.get(head.card.id) ?? null;
      up && state.unfold.has(up.card.id);
      up = index.parentOf.get(up.card.id) ?? null
    ) {
      head = up;
    }
    const run = goalProgressBranch(index, head.card.id);
    setExpansion({
      open: state.open,
      unfold: new Set([...state.unfold].filter((id) => !run.has(id))),
    });
  };

  const { matching, matches } = useMemo(() => {
    if (filter === "all") return { matching: null, matches: null };
    const kept = goalProgressMatchingLeaves(tree.leaves, filter, now, tempo.p85Ms);
    return { matching: kept, matches: countGoalProgressMatches(tree, kept) };
  }, [tree, filter, now, tempo.p85Ms]);
  // Under a narrow filter a container starts open; "Open" keeps the user's state.
  const autoExpand = filter === "needs" || filter === "recent" || filter === "aged";
  // Counted over what these rows show, so a chip's number is the rows it brings.
  const chipCounts = useMemo(() => {
    const kept = (narrow: GoalProgressNarrowFilter) =>
      goalProgressMatchingLeaves(tree.leaves, narrow, now, tempo.p85Ms).size;
    return { open: kept("open"), needs: kept("needs"), recent: kept("recent"), aged: kept("aged") };
  }, [tree, now, tempo.p85Ms]);

  let emptyText: string | null = null;
  if (matching && matches && matches.total === 0) {
    emptyText =
      filter === "aged" && tempo.p85Ms === null
        ? `Too few finished cards to judge ageing yet. It needs ${GOAL_PROGRESS_MIN_AGING_SAMPLES}.`
        : "No cards match this filter.";
  }

  const ctx: RowContext = {
    matching,
    counts: matches?.byContainer ?? null,
    parentOf: index.parentOf,
    depthOf: index.depthOf,
    baseLevel: rootLevel,
    pathIds,
    open: state.open,
    unfold: state.unfold,
    onToggle: (id) => setExpansion({ ...state, open: { ...state.open, [id]: !state.open[id] } }),
    onRefold: refold,
    filter,
    autoExpand,
    now,
    onShowBranch,
  };

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Button size="xs" variant="outline" onClick={() => setExpansion(allGoalProgressExpanded(tree))}>
            Expand all
          </Button>
          <Button size="xs" variant="outline" onClick={() => setExpansion(topGoalProgressExpansion(tree))}>
            Collapse to top
          </Button>
          <span className="mx-1 h-4 w-px bg-border" aria-hidden />
          {GOAL_PROGRESS_FILTERS.map((key) => {
            const active = filter === key;
            return (
              // A quiet highlight on purpose: the one solid, high-contrast mark
              // on this tab is the "Needs you" badge.
              <Button
                key={key}
                size="xs"
                variant="outline"
                aria-pressed={active}
                onClick={() => setFilter(key)}
                className={cn(active && "border-foreground/50 bg-accent font-medium text-accent-foreground")}
              >
                {FILTER_LABEL[key]}
                {key !== "all" && (
                  <span className="ml-1 tabular-nums opacity-70">{chipCounts[key]}</span>
                )}
              </Button>
            );
          })}
        </div>
        {/* ml-auto keeps the legend on the right even when it wraps under the chips. */}
        <StatusLegend tally={tree.tally} className="ml-auto" />
      </div>

      <div className="rounded-lg border">
        {tree.roots.map((root) => (
          <Row key={root.card.id} node={root} depth={0} ctx={ctx} />
        ))}
        {emptyText !== null && (
          <p className="px-3 py-4 text-sm text-muted-foreground">{emptyText}</p>
        )}
      </div>
    </div>
  );
}
