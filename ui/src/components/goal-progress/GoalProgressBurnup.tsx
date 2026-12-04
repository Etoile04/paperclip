// Burn-up: one line for scope, one for finished, read off the cards' own
// timestamps, plus the four numbers that say how the goal is moving.
import { useEffect, useRef, useState } from "react";
import { ChevronDown } from "lucide-react";
import {
  GOAL_PROGRESS_MIN_AGING_SAMPLES,
  type GoalProgressBurnup,
  type GoalProgressTempo,
} from "@/lib/goal-progress";

const LABEL_W = 36;
const PAD_X = 12;
const CHART_H = 132;
const DAY_MS = 86_400_000;

interface BurnupProps {
  stats: GoalProgressTempo;
  series: GoalProgressBurnup;
}

export function GoalProgressBurnup({ stats, series }: BurnupProps) {
  const [open, setOpen] = useState(true);
  const { ref, width } = useElementWidth<HTMLElement>();

  const { start, end, points } = series;
  const timeW = Math.max(240, width - LABEL_W - PAD_X * 2 - 12);
  const x = (t: number) => LABEL_W + ((t - start) / (end - start)) * timeW;
  const chartTop = 20;
  const chartBottom = CHART_H - 22;
  const yMax = Math.max(1, ...points.map((point) => Math.max(point.scope, point.done)));
  const y = (n: number) => chartBottom - (n / yMax) * (chartBottom - chartTop);
  const scopePoints = points.map((point) => `${x(point.t)},${y(point.scope)}`).join(" ");
  const donePoints = points.map((point) => `${x(point.t)},${y(point.done)}`).join(" ");
  const last = points[points.length - 1];
  // Label every point while there is room for it, every other one after that.
  const labelEvery = points.length <= 10 ? 1 : 2;

  return (
    <section ref={ref} className="rounded-lg border">
      {/* The toggle leads, so a narrow column wraps the numbers under themselves, not under the toggle. */}
      <header className="flex items-start gap-x-4 px-3 py-2">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
          className="flex shrink-0 items-center gap-1 py-0.5 text-xs text-foreground hover:text-muted-foreground"
        >
          Burn-up
          <ChevronDown className={`size-3.5 transition-transform ${open ? "" : "-rotate-90"}`} />
        </button>
        <div className="flex min-w-0 flex-1 flex-wrap gap-x-6 gap-y-1 text-sm">
          <Stat label="Open" value={`${stats.openCount}`} />
          <Stat label="Last 7 days" value={`${stats.doneLast7} done · ${stats.createdLast7} added`} />
          <Stat
            label="At the 4-week pace"
            value={stats.weeksLeft === null ? "no basis to project" : `about ${stats.weeksLeft.toFixed(1)} weeks left`}
            hint={
              stats.donePerWeek > 0
                ? `${stats.donePerWeek.toFixed(1)} cards finished per week over the last four weeks. A straight extrapolation of that average, not a forecast.`
                : "Nothing finished in the last four weeks, so there is no pace to extrapolate."
            }
          />
          <Stat
            label="Aging"
            value={
              stats.p85Ms === null
                ? "too few finished cards to judge"
                : stats.aging === 0
                  ? "none"
                  : `${stats.aging}`
            }
            hint={
              stats.p85Ms === null
                ? `Needs ${GOAL_PROGRESS_MIN_AGING_SAMPLES} finished cards with a start time before a percentile means anything.`
                : `Open cards that started more than ${Math.round(stats.p85Ms / DAY_MS)} days ago — longer than 85% of finished cards took.`
            }
          />
        </div>
      </header>

      {open && (
        <div className="px-3 pb-2">
          <svg width={LABEL_W + timeW + PAD_X} height={CHART_H} className="block" role="img">
            <title>Burn-up: the dashed line is scope, the solid line is cards done</title>
            {points.map((point, index) => (
              <g key={index}>
                <line x1={x(point.t)} x2={x(point.t)} y1={chartTop} y2={chartBottom} stroke="var(--border)" />
                {index % labelEvery === 0 && (
                  <text
                    x={x(point.t)}
                    y={CHART_H - 6}
                    fontSize={11}
                    textAnchor={index === points.length - 1 ? "end" : index === 0 ? "start" : "middle"}
                    fill="var(--muted-foreground)"
                  >
                    {formatDate(point.t)}
                  </text>
                )}
              </g>
            ))}
            <text x={LABEL_W - 6} y={y(yMax) + 4} fontSize={11} textAnchor="end" fill="var(--muted-foreground)">
              {yMax}
            </text>
            <text x={LABEL_W - 6} y={chartBottom + 4} fontSize={11} textAnchor="end" fill="var(--muted-foreground)">
              0
            </text>
            <polyline
              points={scopePoints}
              fill="none"
              stroke="var(--muted-foreground)"
              strokeWidth={1.5}
              strokeDasharray="5 4"
            />
            <polyline points={donePoints} fill="none" stroke="var(--status-task-done)" strokeWidth={2} />
            {points.map((point, index) => (
              <circle key={index} cx={x(point.t)} cy={y(point.done)} r={2.5} fill="var(--status-task-done)" />
            ))}
            {last && (
              <>
                <text
                  x={x(last.t) - 6}
                  y={y(last.scope) - 8}
                  fontSize={11}
                  textAnchor="end"
                  fill="var(--muted-foreground)"
                >
                  Scope {last.scope}
                </text>
                <text
                  x={x(last.t) - 6}
                  y={y(last.done) + 16}
                  fontSize={11}
                  textAnchor="end"
                  fill="var(--status-task-done)"
                >
                  Done {last.done}
                </text>
              </>
            )}
          </svg>
        </div>
      )}
    </section>
  );
}

function Stat({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <span className="text-muted-foreground" title={hint}>
      {label} <span className="font-medium text-foreground">{value}</span>
    </span>
  );
}

function formatDate(t: number): string {
  const date = new Date(t);
  return `${date.getMonth() + 1}/${date.getDate()}`;
}

function useElementWidth<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const update = () => setWidth(element.clientWidth);
    update();
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return { ref, width };
}
