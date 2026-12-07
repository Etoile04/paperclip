// The overview picture of a goal's cards: one band per level, one block per
// card. A block is as wide as the leaves under it and sits directly above them,
// so a tree dozens of levels deep fits in a few hundred pixels and the work in
// progress shows as where the colour stops. Hovering lights the path from the
// top down to a block and names it in the line below; clicking a block shows
// only that branch in the rows underneath.

import { useId, useMemo } from "react";
import {
  GOAL_PROGRESS_STATUSES,
  donePercentGoalProgress,
  goalProgressBranch,
  goalProgressLevel,
  goalProgressPath,
  layoutGoalProgressIcicle,
  totalGoalProgress,
  type GoalProgressIndex,
  type GoalProgressNode,
  type GoalProgressTally,
  type GoalProgressTree,
} from "@/lib/goal-progress";
import { useElementWidth } from "@/hooks/useElementWidth";
import { ATTENTION_LABEL, STATUS_LABEL, cards, statusColor } from "./GoalProgressParts";

interface IcicleProps {
  tree: GoalProgressTree;
  index: GoalProgressIndex;
  /** The branch the rows are rooted at: it and the path up from it stay outlined. */
  selectedId: string | null;
  /** The block under the pointer, which lights its own path while it is there. */
  hoverId: string | null;
  onHover: (id: string | null) => void;
  onSelect: (id: string) => void;
}

// The actions lead: a narrow column cuts the end of the line, and what to do
// with a block matters more than how to read it.
const HINT =
  "Hover to light the path down to a block; click one to show only that branch below. Each band is a level; a block is as wide as the cards under it and coloured by their status.";

const AXIS_W = 34;
const PAD = 4;
const BAND_GAP = 1;
/** Bands thinner than this have no room for a name. */
const LABEL_MIN_H = 13;
const FONT_PX = 11;
const LABEL_PAD = 5;

/** A band's height: 40px for the top-level cards, four fifths of that a level down, no less than a rail. */
function bandHeight(depth: number): number {
  return Math.max(7, Math.round(40 * 0.8 ** depth));
}

// A full-width character (CJK, full-width punctuation) is a whole em at this size; the rest average a little over half.
const WIDE_CHAR = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303F\uFF00-\uFFEF]/u;

function charWidth(ch: string): number {
  return WIDE_CHAR.test(ch) ? FONT_PX : 6;
}

/** `title` cut with an ellipsis to about `maxWidth` px; null when not even that fits. */
function fitLabel(title: string, maxWidth: number): string | null {
  const chars = Array.from(title);
  let width = 0;
  let room = 0;
  let whole = true;
  for (const ch of chars) {
    width += charWidth(ch);
    if (width > maxWidth) whole = false;
    if (width <= maxWidth - FONT_PX) room += 1;
  }
  if (whole) return title;
  return room === 0 ? null : `${chars.slice(0, room).join("")}…`;
}

/** What a block holds: a leaf's own state, a container's count and rate. */
function describe(node: GoalProgressNode): string {
  if (node.children.length === 0) {
    // The attention wording already says what kind of card it is.
    return node.card.attention === "none"
      ? STATUS_LABEL[node.card.status]
      : ATTENTION_LABEL[node.card.attention];
  }
  const percent = donePercentGoalProgress(node.tally);
  const needs = node.tally.needsYou > 0 ? ` · ${node.tally.needsYou} need you` : "";
  return `${cards(totalGoalProgress(node.tally))} · ${percent === null ? "nothing to rate" : `${percent}% done`}${needs}`;
}

/** A path as one line of text: a long one keeps its ends and counts the middle. */
function pathText(path: GoalProgressNode[]): string {
  const titles = path.map((node) => node.card.title);
  if (titles.length <= 5) return titles.join(" › ");
  const last = titles.length - 1;
  return `${titles[0]} › ${titles[1]} ⋯ ${titles.length - 4} levels ⋯ ${titles[last - 1]} › ${titles[last]}`;
}

export function GoalProgressIcicle({ tree, index, selectedId, hoverId, onHover, onSelect }: IcicleProps) {
  const { ref, width } = useElementWidth<HTMLDivElement>();
  // Labels are clipped by their own block; the clip paths need ids unique to this picture.
  const uid = useId().replace(/[^a-zA-Z0-9]/g, "");
  const layout = useMemo(() => layoutGoalProgressIcicle(tree), [tree]);
  const heights = useMemo(
    () => Array.from({ length: layout.maxDepth + 1 }, (_, depth) => bandHeight(depth)),
    [layout.maxDepth],
  );
  const tops = useMemo(() => {
    const out: number[] = [];
    let y = PAD;
    for (const h of heights) {
      out.push(y);
      y += h + BAND_GAP;
    }
    return out;
  }, [heights]);
  const lastTop = tops[layout.maxDepth] ?? 0;
  const lastHeight = heights[layout.maxDepth] ?? 0;
  const height = lastTop + lastHeight + PAD;

  // The block under the pointer lights its own path; otherwise the selected branch's does.
  const activeId = hoverId ?? selectedId;
  const active = activeId ? (index.nodeOf.get(activeId) ?? null) : null;
  const path = useMemo(() => (active ? goalProgressPath(index, active.card.id) : []), [index, active]);
  const pathIds = useMemo(() => new Set(path.map((node) => node.card.id)), [path]);
  const lit = useMemo(() => {
    if (!active) return null;
    const ids = goalProgressBranch(index, active.card.id);
    for (const node of path) ids.add(node.card.id);
    return ids;
  }, [index, active, path]);
  const hovered = hoverId ? (index.nodeOf.get(hoverId) ?? null) : null;
  const hoveredPath = useMemo(
    () => (hovered ? goalProgressPath(index, hovered.card.id) : []),
    [index, hovered],
  );

  const chartW = Math.max(40, width - AXIS_W - PAD * 2);
  const axisEvery = layout.maxDepth > 12 ? 5 : 1;

  return (
    <section className="rounded-lg border">
      <div ref={ref}>
        <svg width={Math.max(width, 1)} height={height} className="block" role="img">
          <title>
            Overview of the goal&apos;s cards: a band per level, a block as wide as the cards under it
            and coloured by their status
          </title>
          {heights.map((h, depth) =>
            depth % axisEvery === 0 ? (
              <text
                key={depth}
                x={AXIS_W - PAD * 2}
                y={(tops[depth] ?? 0) + h / 2 + 3.5}
                fontSize={10}
                textAnchor="end"
                fill="var(--muted-foreground)"
              >
                L{goalProgressLevel(depth)}
              </text>
            ) : null,
          )}
          {layout.blocks.map(({ id, x, w, depth }) => {
            const node = index.nodeOf.get(id);
            if (!node) return null;
            const px = AXIS_W + (x / layout.total) * chartW;
            const pw = Math.max(1, (w / layout.total) * chartW - 1);
            const py = tops[depth] ?? 0;
            const ph = heights[depth] ?? 7;
            const leaf = node.children.length === 0;
            const named = !leaf && ph >= LABEL_MIN_H;
            const label = named ? fitLabel(node.card.title, pw - LABEL_PAD * 2) : null;
            const clip = `${uid}-${id}`;
            const level = goalProgressLevel(depth);
            return (
              <g
                key={id}
                data-block-id={id}
                opacity={lit && !lit.has(id) ? 0.22 : 1}
                style={{ cursor: "pointer" }}
                onMouseEnter={() => onHover(id)}
                onMouseLeave={() => onHover(null)}
                onClick={() => onSelect(id)}
              >
                <title>{`Level ${level} · ${node.card.title} · ${describe(node)}`}</title>
                {leaf ? (
                  <rect
                    x={px}
                    y={py}
                    width={pw}
                    height={ph - 1}
                    fill={statusColor(node.card.status)}
                    opacity={node.card.status === "cancelled" ? 0.3 : 0.85}
                    shapeRendering="crispEdges"
                  />
                ) : named ? (
                  <>
                    <rect x={px} y={py} width={pw} height={ph - 1} rx={2} fill="var(--card)" stroke="var(--border)" />
                    <Composition tally={node.tally} x={px} width={pw} y={py + ph - 4} height={3} />
                    {label && (
                      <>
                        <clipPath id={clip}>
                          <rect x={px + LABEL_PAD} y={py} width={Math.max(0, pw - LABEL_PAD * 2)} height={ph - 4} />
                        </clipPath>
                        <text
                          x={px + LABEL_PAD}
                          y={py + (ph - 4) / 2 + 4}
                          fontSize={FONT_PX}
                          fill="var(--foreground)"
                          clipPath={`url(#${clip})`}
                        >
                          {label}
                        </text>
                      </>
                    )}
                  </>
                ) : (
                  <>
                    <Composition tally={node.tally} x={px} width={pw} y={py} height={ph - 1} />
                    <rect
                      x={px}
                      y={py}
                      width={pw}
                      height={ph - 1}
                      fill="none"
                      stroke="var(--background)"
                      shapeRendering="crispEdges"
                    />
                  </>
                )}
                {pathIds.has(id) && (
                  <rect
                    x={px + 0.5}
                    y={py + 0.5}
                    width={Math.max(0, pw - 1)}
                    height={ph - 2}
                    fill="none"
                    stroke="var(--foreground)"
                    strokeWidth={selectedId === id ? 2 : 1.25}
                  />
                )}
                {node.tally.needsYou > 0 && ph >= 6 && (
                  <circle cx={px + pw - 3.5} cy={py + 3.5} r={2} fill="var(--foreground)" />
                )}
              </g>
            );
          })}
        </svg>
      </div>
      {/* One line tall whatever it holds, so hovering a block moves nothing under the pointer. */}
      <div className="flex h-8 items-center gap-2 overflow-hidden border-t px-3 text-xs text-muted-foreground">
        {hovered ? (
          <>
            <span className="min-w-0 max-w-[18rem] truncate font-medium text-foreground">
              {hovered.card.title}
            </span>
            <span className="shrink-0">L{goalProgressLevel(hoveredPath.length - 1)}</span>
            <span className="shrink-0">{describe(hovered)}</span>
            <span className="min-w-0 flex-1 truncate">
              {hoveredPath.length > 1 ? `under ${pathText(hoveredPath.slice(0, -1))}` : "a top-level card"}
            </span>
          </>
        ) : (
          <span className="truncate" title={HINT}>
            {HINT}
          </span>
        )}
      </div>
    </section>
  );
}

/** A container's leaves by status, side by side across its block. */
function Composition({
  tally,
  x,
  width,
  y,
  height,
}: {
  tally: GoalProgressTally;
  x: number;
  width: number;
  y: number;
  height: number;
}) {
  const total = GOAL_PROGRESS_STATUSES.reduce((n, status) => n + tally[status], 0);
  if (total === 0) return null;
  let at = x;
  return (
    <g shapeRendering="crispEdges">
      {GOAL_PROGRESS_STATUSES.map((status) => {
        const w = (tally[status] / total) * width;
        const rect =
          tally[status] > 0 ? (
            <rect
              key={status}
              x={at}
              y={y}
              width={w}
              height={height}
              fill={statusColor(status)}
              opacity={status === "cancelled" ? 0.3 : status === "done" ? 0.75 : 1}
            />
          ) : null;
        at += w;
        return rect;
      })}
    </g>
  );
}
