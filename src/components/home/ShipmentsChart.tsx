import { useId } from "react";
import { tdCls, thCls } from "@/components/ui/form";
import type { ChartDay } from "@/server/dashboard/dashboard";

/**
 * „Товарителници по дни“ on Начало: an inline-SVG line chart (no chart library). Colours are the design tokens
 * (warehouse identity colours, ink for the total), so light and dark themes both work, and every series also has its
 * own marker shape and dash pattern (mirrored in the legend), so identity is never colour alone. Every day has a hover
 * target with its numbers (native tooltip), the value is written above each point of the labelled line, and the same
 * numbers are in a table behind a visible „покажи като таблица“ toggle.
 */

export type SeriesKey = "total" | "fhb" | "eu";

const W = 900;
const H = 260;
const PAD = { left: 40, right: 16, top: 26, bottom: 34 };

const STROKE: Record<SeriesKey, string> = { total: "stroke-ink-2", fhb: "stroke-fhb", eu: "stroke-eu" };
const FILL: Record<SeriesKey, string> = { total: "fill-ink-2", fhb: "fill-fhb", eu: "fill-eu" };
/** Dash pattern per series: total solid, FHB long dashes, euShipments short dashes. */
const DASH: Record<SeriesKey, string | undefined> = { total: undefined, fhb: "8 4", eu: "3 3" };

/** Pure: a round upper bound for the y axis and its tick step (≥ 1). */
export function niceScale(max: number): { top: number; step: number } {
  if (max <= 4) return { top: 4, step: 1 };
  const rough = max / 4;
  const mag = 10 ** Math.floor(Math.log10(rough));
  const step =
    [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= rough && Number.isInteger(s)) ?? 10 * mag;
  return { top: Math.ceil(max / step) * step, step };
}

/** Marker per series: total = diamond, FHB = circle, euShipments = square (≈ 8px, with a surface ring). */
function Marker({ s, cx, cy, ring = true }: { s: SeriesKey; cx: number; cy: number; ring?: boolean }) {
  const cls = `${FILL[s]} pointer-events-none ${ring ? "stroke-surface" : ""}`;
  const sw = ring ? 1.5 : 0;
  if (s === "fhb") return <circle cx={cx} cy={cy} r="4" strokeWidth={sw} className={cls} />;
  if (s === "eu")
    return <rect x={cx - 3.5} y={cy - 3.5} width="7" height="7" strokeWidth={sw} className={cls} />;
  return (
    <path
      d={`M${cx} ${cy - 5}L${cx + 5} ${cy}L${cx} ${cy + 5}L${cx - 5} ${cy}Z`}
      strokeWidth={sw}
      className={cls}
    />
  );
}

export function ShipmentsChart({
  data,
  series,
  labelled,
  names,
  title,
  desc,
  dayLabel,
  dayLong,
  dayHeader,
  tableToggle,
}: {
  data: ChartDay[];
  /** Lines to draw, bottom to top. */
  series: SeriesKey[];
  /** The line whose values are written above its points. */
  labelled: SeriesKey;
  names: Record<SeriesKey, string>;
  title: string;
  desc: string;
  /** Short axis label of a day (e.g. "9.12"). */
  dayLabel: (day: string) => string;
  /** Long day name for tooltips and the table. */
  dayLong: (day: string) => string;
  /** Header of the day column in the table. */
  dayHeader: string;
  /** Label of the table toggle („Покажи като таблица“). */
  tableToggle: string;
}) {
  const uid = useId();
  const titleId = `${uid}-title`;
  const descId = `${uid}-desc`;
  const n = data.length;
  const max = Math.max(0, ...data.flatMap((d) => series.map((s) => d[s])));
  const { top, step } = niceScale(max);
  const plotW = W - PAD.left - PAD.right;
  const plotH = H - PAD.top - PAD.bottom;
  const x = (i: number) => PAD.left + (n <= 1 ? plotW / 2 : (i * plotW) / (n - 1));
  const y = (v: number) => PAD.top + plotH - (v / top) * plotH;
  const ticks: number[] = [];
  for (let v = 0; v <= top; v += step) ticks.push(v);
  const colW = n <= 1 ? plotW : plotW / (n - 1);
  const shown = series.slice().reverse(); // legend and table: top line first
  const tooltip = (d: ChartDay) =>
    `${dayLong(d.day)}: ${shown.map((s) => `${names[s]} ${d[s]}`).join(" · ")}`;
  return (
    <div className="flex flex-col gap-2">
      {series.length > 1 && (
        <ul
          className="m-0 flex list-none flex-wrap gap-x-4 gap-y-1 p-0 text-[13px] text-ink-2"
          aria-hidden="true"
        >
          {shown.map((s) => (
            <li key={s} className="flex items-center gap-1.5" data-testid={`chart-legend-${s}`}>
              <svg width="26" height="12" aria-hidden="true">
                <line
                  x1="1"
                  y1="6"
                  x2="25"
                  y2="6"
                  strokeWidth="2"
                  strokeDasharray={DASH[s]}
                  className={STROKE[s]}
                />
                <Marker s={s} cx={13} cy={6} ring={false} />
              </svg>
              {names[s]}
            </li>
          ))}
        </ul>
      )}
      <div className="overflow-x-auto">
        <svg
          viewBox={`0 0 ${W} ${H}`}
          role="img"
          aria-labelledby={`${titleId} ${descId}`}
          className="block h-auto w-full min-w-[640px]"
          data-testid="home-chart"
        >
          <title id={titleId}>{title}</title>
          <desc id={descId}>{desc}</desc>
          {/* Recessive grid and y axis */}
          {ticks.map((v) => (
            <g key={v}>
              <line
                x1={PAD.left}
                x2={W - PAD.right}
                y1={y(v)}
                y2={y(v)}
                strokeWidth="1"
                className={v === 0 ? "stroke-line" : "stroke-line-soft"}
              />
              <text
                x={PAD.left - 8}
                y={y(v) + 4}
                textAnchor="end"
                className="fill-muted font-mono text-[11px]"
              >
                {v}
              </text>
            </g>
          ))}
          {/* Hover columns: highlight + native tooltip with every number of the day */}
          {data.map((d, i) => (
            <rect
              key={`hit-${d.day}`}
              x={x(i) - colW / 2}
              y={PAD.top - 18}
              width={colW}
              height={plotH + 18}
              className="fill-transparent hover:fill-accent/8"
            >
              <title>{tooltip(d)}</title>
            </rect>
          ))}
          {/* Lines */}
          {series.map((s) => (
            <polyline
              key={s}
              points={data.map((d, i) => `${x(i)},${y(d[s])}`).join(" ")}
              fill="none"
              strokeWidth="2"
              strokeDasharray={DASH[s]}
              strokeLinejoin="round"
              strokeLinecap="round"
              className={`${STROKE[s]} pointer-events-none`}
            />
          ))}
          {/* Markers (shape per series) with a surface ring, so overlapping points stay apart */}
          {series.map((s) =>
            data.map((d, i) => <Marker key={`${s}-${d.day}`} s={s} cx={x(i)} cy={y(d[s])} />),
          )}
          {/* Value above each point of the labelled line */}
          {data.map((d, i) => (
            <text
              key={`v-${d.day}`}
              x={x(i)}
              y={y(d[labelled]) - 9}
              textAnchor="middle"
              className="pointer-events-none fill-ink font-mono text-[11px] font-semibold"
            >
              {d[labelled]}
            </text>
          ))}
          {/* X axis: every other day, counted back from today so today is always labelled */}
          {data.map((d, i) =>
            (n - 1 - i) % 2 === 0 ? (
              <text
                key={`x-${d.day}`}
                x={x(i)}
                y={H - PAD.bottom + 18}
                textAnchor="middle"
                className="fill-muted font-mono text-[11px]"
              >
                {dayLabel(d.day)}
              </text>
            ) : null,
          )}
        </svg>
      </div>
      <details className="text-sm" data-testid="home-chart-table">
        <summary className="inline-flex min-h-11 md:min-h-9 cursor-pointer items-center text-accent hover:underline">
          {tableToggle}
        </summary>
        <div className="max-h-96 overflow-auto">
          <table className="w-full max-w-xl border-collapse">
            <caption className="sr-only">{title}</caption>
            <thead>
              <tr>
                <th scope="col" className={thCls}>
                  {dayHeader}
                </th>
                {shown.map((s) => (
                  <th key={s} scope="col" className={`${thCls} text-right`}>
                    {names[s]}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {data
                .slice()
                .reverse()
                .map((d) => (
                  <tr key={d.day}>
                    <th scope="row" className={`${tdCls} text-left font-normal`}>
                      {dayLong(d.day)}
                    </th>
                    {shown.map((s) => (
                      <td key={s} className={`${tdCls} text-right font-mono`}>
                        {d[s]}
                      </td>
                    ))}
                  </tr>
                ))}
            </tbody>
          </table>
        </div>
      </details>
    </div>
  );
}
