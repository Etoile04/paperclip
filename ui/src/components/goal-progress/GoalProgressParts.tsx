// Small pieces the goal Progress tab is built from: labels, the stacked status
// bar, the "needs you" badge, and the card link.
import type { CSSProperties, ReactNode } from "react";
import { Link } from "@/lib/router";
import { cn, issueUrl } from "@/lib/utils";
import { taskStatusVar, taskStatusVarDefault } from "@/lib/status-colors";
import { StatusGlyph } from "@/components/StatusGlyph";
import {
  GOAL_PROGRESS_STATUSES,
  donePercentGoalProgress,
  totalGoalProgress,
  type GoalProgressAttention,
  type GoalProgressCard,
  type GoalProgressStatus,
  type GoalProgressTally,
} from "@/lib/goal-progress";

export const STATUS_LABEL: Record<GoalProgressStatus, string> = {
  done: "Done",
  in_progress: "In progress",
  in_review: "In review",
  todo: "Todo",
  backlog: "Backlog",
  blocked: "Blocked",
  cancelled: "Cancelled",
};

/** The second half restates the host's own wording for these states. */
export const ATTENTION_LABEL: Record<Exclude<GoalProgressAttention, "none">, string> = {
  blocked_attention: "Blocked · needs you",
  stalled_review: "Review stalled · needs you",
};

export const NEEDS_YOU_HINT =
  "The app's own signals: a blocker that is waiting on nobody, or a review that has stalled.";

/** The theme's colour for a status, as a CSS variable. */
export function statusColor(status: GoalProgressStatus): string {
  return `var(${taskStatusVar[status] ?? taskStatusVarDefault})`;
}

/** "1 card", "3 cards". */
export function cards(n: number): string {
  return `${n} card${n === 1 ? "" : "s"}`;
}

function summary(tally: GoalProgressTally): string {
  return GOAL_PROGRESS_STATUSES.filter((status) => tally[status] > 0)
    .map((status) => `${tally[status]} ${STATUS_LABEL[status].toLowerCase()}`)
    .join(", ");
}

/** Segments sized by leaf count. Cancelled leaves stay in the bar (pale) so its length is the whole scope. */
export function StackedBar({ tally, className }: { tally: GoalProgressTally; className?: string }) {
  return (
    <div
      className={cn("flex h-2 min-w-0 overflow-hidden rounded-full bg-muted", className)}
      role="img"
      aria-label={summary(tally)}
      title={summary(tally)}
    >
      {GOAL_PROGRESS_STATUSES.map(
        (status) =>
          tally[status] > 0 && (
            <span
              key={status}
              style={{
                flexGrow: tally[status],
                flexBasis: 0,
                minWidth: 3,
                background: statusColor(status),
                opacity: status === "cancelled" ? 0.3 : status === "done" ? 0.75 : 1,
              }}
            />
          ),
      )}
    </div>
  );
}

/** The one thing that must pop out of any overview: cards where a human is the next actor. */
export function NeedsYouBadge({ count }: { count: number }) {
  if (count <= 0) return null;
  return (
    <span
      className="inline-flex shrink-0 items-center gap-1 rounded-full bg-foreground px-2 py-0.5 text-xs font-medium tabular-nums text-background"
      title={NEEDS_YOU_HINT}
    >
      Needs you {count}
    </span>
  );
}

export function StatusLegend({ tally, className }: { tally: GoalProgressTally; className?: string }) {
  return (
    <div className={cn("flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground", className)}>
      {GOAL_PROGRESS_STATUSES.map((status) => (
        <span key={status} className="inline-flex items-center gap-1.5">
          <StatusGlyph status={status} size="sm" />
          {STATUS_LABEL[status]}
          <span className="tabular-nums">{tally[status]}</span>
        </span>
      ))}
    </div>
  );
}

/** `{done}/{total} · {percent}`, with cancelled cards left out of the total. */
export function CompletionText({ tally }: { tally: GoalProgressTally }) {
  const percent = donePercentGoalProgress(tally);
  return (
    <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
      {tally.done}/{totalGoalProgress(tally)}
      {percent !== null && ` · ${percent}%`}
    </span>
  );
}

/** What the status glyph beside a card is saying, for tooltips and screen readers. */
export function glyphTitle(card: GoalProgressCard): string {
  if (card.attention !== "none") return ATTENTION_LABEL[card.attention];
  if (card.glyphStatus === "in_queue") return "Blocked · waiting on work in progress";
  return STATUS_LABEL[card.status];
}

interface CardLinkProps {
  card: GoalProgressCard;
  className?: string;
  style?: CSSProperties;
  children?: ReactNode;
}

/** The host's company-aware link, so a card opens with its hover preview. */
export function CardLink({ card, className, style, children }: CardLinkProps) {
  return (
    <Link to={issueUrl(card)} className={className} style={style}>
      {children ?? card.title}
    </Link>
  );
}
