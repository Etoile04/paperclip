// The hierarchy: one row per container with a stacked status bar of the leaves
// under it; leaves only appear under an expanded container.
//
// A filter narrows which leaves show. With "All" and "Open" containers keep
// their expanded / collapsed state; with the narrow filters (Needs you / Done
// last 7d / Aging) a container that has a match opens by itself, because the
// point of those filters is to land on the few cards straight away.

import { useMemo, useState } from "react";
import { ChevronDown } from "lucide-react";
import { StatusGlyph } from "@/components/StatusGlyph";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import {
  GOAL_PROGRESS_FILTERS,
  GOAL_PROGRESS_MIN_AGING_SAMPLES,
  countGoalProgressMatches,
  goalProgressContainerIds,
  goalProgressDoneAt,
  goalProgressLabel,
  goalProgressMatchingLeaves,
  isOpenGoalProgress,
  openGoalProgress,
  type GoalProgressCard,
  type GoalProgressFilter,
  type GoalProgressNode,
  type GoalProgressTempo,
  type GoalProgressTree,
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

const INDENT = 18;
const DAY_MS = 86_400_000;
const PREVIEW_LIMIT = 3;

const FILTER_LABEL: Record<GoalProgressFilter, string> = {
  all: "All",
  open: "Open",
  needs: "Needs you",
  recent: "Done last 7d",
  aged: "Aging",
};

function rootsOpen(tree: GoalProgressTree): Record<string, boolean> {
  const open: Record<string, boolean> = {};
  for (const root of tree.roots) {
    if (root.children.length > 0) open[root.card.id] = true;
  }
  return open;
}

/** Roots open, plus only the first milestone of the first root that still has open work. */
function initialExpansion(tree: GoalProgressTree): Record<string, boolean> {
  const open = rootsOpen(tree);
  const firstRoot = tree.roots.find(
    (root) => root.children.length > 0 && openGoalProgress(root.tally) > 0,
  );
  const firstMilestone = firstRoot?.children.find(
    (child) => child.children.length > 0 && openGoalProgress(child.tally) > 0,
  );
  if (firstMilestone) open[firstMilestone.card.id] = true;
  return open;
}

function useTreeExpansion(tree: GoalProgressTree) {
  const [open, setOpen] = useState<Record<string, boolean>>(() => initialExpansion(tree));

  return {
    open,
    toggle: (id: string) => setOpen((prev) => ({ ...prev, [id]: !prev[id] })),
    expandAll: () => {
      const next: Record<string, boolean> = {};
      for (const id of goalProgressContainerIds(tree)) next[id] = true;
      setOpen(next);
    },
    collapseToTop: () => setOpen(rootsOpen(tree)),
  };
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

function LeafRow({
  card,
  depth,
  filter,
  now,
}: {
  card: GoalProgressCard;
  depth: number;
  filter: GoalProgressFilter;
  now: number;
}) {
  const startedDay = card.startedAt === null ? 0 : dayNumber(now, card.startedAt);
  const finishedAt = goalProgressDoneAt(card);

  return (
    <div
      className="flex items-center gap-2 rounded-md py-1 pr-2 hover:bg-muted/50"
      style={{ marginLeft: depth * INDENT + INDENT + 6 }}
    >
      <StatusGlyph status={card.glyphStatus} size="sm" title={glyphTitle(card)} />
      <span className="w-[76px] shrink-0 font-mono text-xs text-muted-foreground">
        {goalProgressLabel(card)}
      </span>
      <CardLink card={card} className="min-w-0 flex-1 truncate text-sm hover:underline" />
      {card.attention !== "none" && (
        <span className="shrink-0 text-xs font-medium">{ATTENTION_LABEL[card.attention]}</span>
      )}
      {filter === "aged" && card.startedAt !== null && (
        <span className="shrink-0 rounded bg-muted px-1.5 text-xs font-medium text-amber-700 dark:text-amber-400">
          Aging · day {startedDay}
        </span>
      )}
      {filter === "recent" && finishedAt !== null && (
        <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
          Done {daysAgoText(now, finishedAt)}
        </span>
      )}
      {filter !== "aged" && card.status === "in_progress" && card.startedAt !== null && (
        <span className="shrink-0 text-xs tabular-nums text-muted-foreground">Day {startedDay}</span>
      )}
    </div>
  );
}

interface RowProps {
  node: GoalProgressNode;
  depth: number;
  open: Record<string, boolean>;
  onToggle: (id: string) => void;
  filter: GoalProgressFilter;
  autoExpand: boolean;
  /** Leaves the filter keeps; null when it is "All" and nothing is narrowed. */
  matching: ReadonlySet<string> | null;
  counts: ReadonlyMap<string, number> | null;
  now: number;
}

function Row({ node, depth, open, onToggle, filter, autoExpand, matching, counts, now }: RowProps) {
  const { card, children } = node;
  const isLeaf = children.length === 0;
  const hits = isLeaf ? (matching?.has(card.id) ? 1 : 0) : (counts?.get(card.id) ?? 0);
  if (matching && hits === 0) return null;
  if (isLeaf) return <LeafRow card={card} depth={depth} filter={filter} now={now} />;

  const isOpenRow = autoExpand ? open[card.id] !== false : !!open[card.id];
  const preview = isOpenRow || matching ? [] : collectOpenLeaves(node, PREVIEW_LIMIT);
  const openUnder = openGoalProgress(node.tally);
  const label = goalProgressLabel(card);

  return (
    <>
      <div
        className="flex items-center gap-2 rounded-md px-2 py-2 hover:bg-muted/50"
        style={{ marginLeft: depth * INDENT }}
      >
        <button
          type="button"
          aria-expanded={isOpenRow}
          aria-label={`${isOpenRow ? "Collapse" : "Expand"} ${label}`}
          onClick={() => onToggle(card.id)}
          className="shrink-0 rounded p-0.5 text-muted-foreground hover:text-foreground"
        >
          <ChevronDown className={cn("size-4 transition-transform", !isOpenRow && "-rotate-90")} />
        </button>
        <StatusGlyph status={card.glyphStatus} size="sm" title={glyphTitle(card)} />
        <CardLink card={card} className="min-w-0 flex-1 truncate text-sm font-medium hover:underline" />
        <StackedBar tally={node.tally} className="w-16 shrink-0 md:w-40 xl:w-64" />
        <CompletionText tally={node.tally} />
        <NeedsYouBadge count={node.tally.needsYou} />
      </div>

      {isOpenRow &&
        children.map((child) => (
          <Row
            key={child.card.id}
            node={child}
            depth={depth + 1}
            open={open}
            onToggle={onToggle}
            filter={filter}
            autoExpand={autoExpand}
            matching={matching}
            counts={counts}
            now={now}
          />
        ))}

      {!isOpenRow && preview.length > 0 && (
        <div
          className="flex flex-wrap items-center gap-1.5 pb-2 text-xs text-muted-foreground"
          style={{ marginLeft: depth * INDENT + INDENT + 30 }}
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
}

interface RowsProps {
  tree: GoalProgressTree;
  tempo: GoalProgressTempo;
  now: number;
}

export function GoalProgressRows({ tree, tempo, now }: RowsProps) {
  const [filter, setFilter] = useState<GoalProgressFilter>("all");
  const { open, toggle, expandAll, collapseToTop } = useTreeExpansion(tree);

  const matching = useMemo(
    () => (filter === "all" ? null : goalProgressMatchingLeaves(tree.leaves, filter, now, tempo.p85Ms)),
    [tree, filter, now, tempo.p85Ms],
  );
  const matches = useMemo(
    () => (matching ? countGoalProgressMatches(tree, matching) : null),
    [tree, matching],
  );
  // Under a narrow filter a container starts open; "Open" keeps the user's state.
  const autoExpand = filter === "needs" || filter === "recent" || filter === "aged";
  const chipCounts: Partial<Record<GoalProgressFilter, number>> = {
    open: tempo.openCount,
    needs: tree.tally.needsYou,
    recent: tempo.doneLast7,
    aged: tempo.aging,
  };

  let emptyText: string | null = null;
  if (matching && matches && matches.total === 0) {
    emptyText =
      filter === "aged" && tempo.p85Ms === null
        ? `Too few finished cards to judge ageing yet. It needs ${GOAL_PROGRESS_MIN_AGING_SAMPLES}.`
        : "No cards match this filter.";
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Button size="xs" variant="outline" onClick={expandAll}>
            Expand all
          </Button>
          <Button size="xs" variant="outline" onClick={collapseToTop}>
            Collapse to top
          </Button>
          <span className="mx-1 h-4 w-px bg-border" aria-hidden />
          {GOAL_PROGRESS_FILTERS.map((key) => {
            const active = filter === key;
            const count = chipCounts[key];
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
                {count !== undefined && <span className="ml-1 tabular-nums opacity-70">{count}</span>}
              </Button>
            );
          })}
        </div>
        {/* ml-auto keeps the legend on the right even when it wraps under the chips. */}
        <StatusLegend tally={tree.tally} className="ml-auto" />
      </div>

      <div className="rounded-lg border">
        {tree.roots.map((root) => (
          <Row
            key={root.card.id}
            node={root}
            depth={0}
            open={open}
            onToggle={toggle}
            filter={filter}
            autoExpand={autoExpand}
            matching={matching}
            counts={matches?.byContainer ?? null}
            now={now}
          />
        ))}
        {emptyText !== null && (
          <p className="px-3 py-4 text-sm text-muted-foreground">{emptyText}</p>
        )}
      </div>
    </div>
  );
}
