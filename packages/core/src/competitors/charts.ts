import { esc } from "../dashboard/pages.js";

/**
 * Server-drawn charts as inline SVG: no scripts, so they fit the dashboard's
 * strict CSP. Colors come from the page's CSS variables through classes
 * (see CHART_STYLE), so they follow light and dark mode.
 */

export const CHART_STYLE = `
.chart{display:block;width:100%;height:auto;overflow:visible}
.chart .grid{stroke:var(--line);stroke-width:1}
.chart .axis{fill:var(--ink-soft);font:12px var(--font)}
.chart .line{fill:none;stroke:var(--coral);stroke-width:2.5;stroke-linejoin:round;stroke-linecap:round}
.chart .area{fill:color-mix(in srgb,var(--coral) 14%,transparent);stroke:none}
.chart .dot{fill:var(--coral)}
.chart .bar{fill:color-mix(in srgb,var(--ink-soft) 45%,transparent)}
.chart .bar.you{fill:var(--coral)}
.chart .label{fill:var(--ink);font:600 13px var(--font)}
.chart .value{fill:var(--ink-soft);font:12px var(--font);font-variant-numeric:tabular-nums}
`;

export interface Point {
  /** YYYY-MM-DD */
  day: string;
  value: number | null;
}

const compact = (v: number) => new Intl.NumberFormat("en-IN", { notation: "compact", maximumFractionDigits: 1 }).format(v);
const shortDay = (day: string) => new Date(`${day}T00:00:00Z`).toLocaleDateString("en-IN", { timeZone: "UTC", day: "numeric", month: "short" });

/** "Nice" grid steps for a value range. */
function ticks(min: number, max: number, count = 4): number[] {
  if (min === max) {
    const pad = Math.abs(min) * 0.05 || 1;
    min -= pad;
    max += pad;
  }
  const raw = (max - min) / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw)!;
  const out: number[] = [];
  for (let v = Math.floor(min / step) * step; v <= max + step * 0.001; v += step) out.push(Math.round(v / step) * step);
  if (out[out.length - 1] < max) out.push(out[out.length - 1] + step);
  return out;
}

/** A line over days, with an area under it. Days with no value break nothing: the line joins the known ones. */
export function lineChart(points: Point[], o: { label: string; format?: (v: number) => string; width?: number; height?: number }): string {
  const known = points.filter((p): p is { day: string; value: number } => p.value !== null && Number.isFinite(p.value));
  const W = o.width ?? 640;
  const H = o.height ?? 220;
  const fmt = o.format ?? compact;
  if (known.length < 2) {
    return `<p class="empty">${known.length ? "One day recorded so far. The chart appears after the second daily snapshot." : "No data yet."}</p>`;
  }
  const pad = { l: 56, r: 12, t: 12, b: 28 };
  const values = known.map((p) => p.value);
  const grid = ticks(Math.min(...values), Math.max(...values));
  const lo = grid[0];
  const hi = grid[grid.length - 1];
  const t0 = Date.parse(`${known[0].day}T00:00:00Z`);
  const t1 = Date.parse(`${known[known.length - 1].day}T00:00:00Z`);
  const x = (day: string) => pad.l + ((Date.parse(`${day}T00:00:00Z`) - t0) / Math.max(1, t1 - t0)) * (W - pad.l - pad.r);
  const y = (v: number) => pad.t + (1 - (v - lo) / (hi - lo || 1)) * (H - pad.t - pad.b);
  const xy = known.map((p) => `${x(p.day).toFixed(1)},${y(p.value).toFixed(1)}`);
  const bottom = (H - pad.b).toFixed(1);
  const area = `M${xy[0].split(",")[0]},${bottom} L${xy.join(" L")} L${xy[xy.length - 1].split(",")[0]},${bottom} Z`;
  const gridLines = grid
    .map((v) => `<line class="grid" x1="${pad.l}" x2="${W - pad.r}" y1="${y(v).toFixed(1)}" y2="${y(v).toFixed(1)}"/><text class="axis" x="${pad.l - 8}" y="${(y(v) + 4).toFixed(1)}" text-anchor="end">${esc(fmt(v))}</text>`)
    .join("");
  const mid = known[Math.floor(known.length / 2)];
  const xLabels = [known[0], mid, known[known.length - 1]]
    .filter((p, i, a) => a.findIndex((q) => q.day === p.day) === i)
    .map((p, i, a) => `<text class="axis" x="${x(p.day).toFixed(1)}" y="${H - 8}" text-anchor="${i === 0 ? "start" : i === a.length - 1 ? "end" : "middle"}">${esc(shortDay(p.day))}</text>`)
    .join("");
  const last = known[known.length - 1];
  const summary = `${o.label}: ${fmt(known[0].value)} on ${shortDay(known[0].day)}, ${fmt(last.value)} on ${shortDay(last.day)}.`;
  return `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(summary)}"><title>${esc(summary)}</title>${gridLines}<path class="area" d="${area}"/><polyline class="line" points="${xy.join(" ")}"/><circle class="dot" cx="${x(last.day).toFixed(1)}" cy="${y(last.value).toFixed(1)}" r="4"/>${xLabels}</svg>`;
}

export interface Bar {
  label: string;
  value: number | null;
  /** Drawn in the accent color (the account's own Instagram). */
  you?: boolean;
}

/** Horizontal bars, largest first, for comparing accounts on one number. */
export function barChart(bars: Bar[], o: { label: string; format?: (v: number) => string; width?: number }): string {
  const rows = bars.filter((b): b is Bar & { value: number } => b.value !== null && Number.isFinite(b.value)).sort((a, b) => b.value - a.value);
  if (!rows.length) return `<p class="empty">No data yet.</p>`;
  const fmt = o.format ?? compact;
  const W = o.width ?? 640;
  const rowH = 34;
  const labelW = 170;
  const valueW = 70;
  const max = Math.max(...rows.map((r) => r.value), 0) || 1;
  const H = rows.length * rowH;
  const body = rows
    .map((r, i) => {
      const yy = i * rowH;
      const w = Math.max(2, (Math.max(0, r.value) / max) * (W - labelW - valueW));
      const name = r.label.length > 22 ? `${r.label.slice(0, 21)}…` : r.label;
      return `<text class="label" x="0" y="${yy + 21}">${esc(name)}</text><rect class="bar${r.you ? " you" : ""}" x="${labelW}" y="${yy + 6}" width="${w.toFixed(1)}" height="${rowH - 12}" rx="4"/><text class="value" x="${(labelW + w + 8).toFixed(1)}" y="${yy + 21}">${esc(fmt(r.value))}</text>`;
    })
    .join("");
  const summary = `${o.label}: ${rows.map((r) => `${r.label} ${fmt(r.value)}`).join(", ")}.`;
  return `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(summary)}"><title>${esc(summary)}</title>${body}</svg>`;
}
