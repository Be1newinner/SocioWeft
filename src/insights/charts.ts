import { esc } from "../dashboard/pages.js";
import { shortDay } from "./range.js";

/**
 * Inline SVG charts for the Dashboard and Reports pages (no scripts, so the
 * strict CSP holds). Colors come from CSS classes in CHARTS_STYLE, so they
 * follow light and dark mode. Each chart has a text summary for screen readers.
 */

export const CHARTS_STYLE = `
.ichart{display:block;width:100%;height:auto;overflow:visible}
.ichart .grid{stroke:var(--line);stroke-width:1}
.ichart .axis{fill:var(--ink-soft);font:11.5px var(--font)}
.ichart .now{fill:none;stroke:var(--coral);stroke-width:2.4;stroke-linejoin:round;stroke-linecap:round}
.ichart .now2{fill:none;stroke:#4a7cff;stroke-width:2;stroke-linejoin:round;stroke-linecap:round}
.ichart .prev{fill:none;stroke:var(--ink-soft);stroke-width:1.6;stroke-dasharray:4 4;opacity:.7}
.ichart .area{fill:color-mix(in srgb,var(--coral) 13%,transparent)}
.ichart .bar{fill:color-mix(in srgb,var(--coral) 75%,transparent)}
.legend{display:flex;flex-wrap:wrap;gap:6px 14px;font-size:12.5px;color:var(--ink-soft)}
.legend i{display:inline-block;width:14px;height:3px;border-radius:2px;margin-right:6px;vertical-align:middle;background:var(--coral)}
.legend i.prev{background:none;border-top:2px dashed var(--ink-soft);height:0}
.legend i.now2{background:#4a7cff}
`;

export const compact = (v: number) => new Intl.NumberFormat("en-IN", { notation: "compact", maximumFractionDigits: 1 }).format(v);

function ticks(max: number, count = 3): number[] {
  if (max <= 0) return [0, 1];
  const raw = max / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw)!;
  const out: number[] = [];
  for (let v = 0; v < max + step * 0.999; v += step) out.push(Math.round(v / step) * step);
  if (out[out.length - 1] < max) out.push(out[out.length - 1] + step);
  return out;
}

export interface Series {
  label: string;
  values: (number | null)[];
  kind?: "now" | "now2" | "prev";
}

/**
 * Lines over days. `days` labels the first series; a "prev" series is the
 * period before, drawn dashed against the same positions.
 */
export function trendChart(days: string[], series: Series[], o: { label: string; height?: number; format?: (v: number) => string; area?: boolean } = { label: "" }): string {
  const W = 640;
  const H = o.height ?? 180;
  const fmt = o.format ?? compact;
  const all = series.flatMap((s) => s.values).filter((v): v is number => v !== null && Number.isFinite(v));
  if (days.length < 2 || !all.length) return `<p class="empty small">No data for these dates yet.</p>`;
  const pad = { l: 44, r: 8, t: 10, b: 24 };
  const grid = ticks(Math.max(...all, 0));
  const hi = grid[grid.length - 1] || 1;
  const x = (i: number) => pad.l + (i / Math.max(1, days.length - 1)) * (W - pad.l - pad.r);
  const y = (v: number) => pad.t + (1 - v / hi) * (H - pad.t - pad.b);
  const path = (vals: (number | null)[]) => {
    let d = "";
    let pen = false;
    vals.slice(0, days.length).forEach((v, i) => {
      if (v === null || !Number.isFinite(v)) {
        pen = false;
        return;
      }
      d += `${pen ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)}`;
      pen = true;
    });
    return d;
  };
  const gridLines = grid.map((v) => `<line class="grid" x1="${pad.l}" x2="${W - pad.r}" y1="${y(v).toFixed(1)}" y2="${y(v).toFixed(1)}"/><text class="axis" x="${pad.l - 6}" y="${(y(v) + 4).toFixed(1)}" text-anchor="end">${esc(fmt(v))}</text>`).join("");
  const labels = [0, Math.floor((days.length - 1) / 2), days.length - 1]
    .filter((v, i, a) => a.indexOf(v) === i)
    .map((i, k, a) => `<text class="axis" x="${x(i).toFixed(1)}" y="${H - 6}" text-anchor="${k === 0 ? "start" : k === a.length - 1 ? "end" : "middle"}">${esc(shortDay(days[i]))}</text>`)
    .join("");
  const ordered = [...series].sort((a, b) => Number(b.kind === "prev") - Number(a.kind === "prev"));
  const first = series.find((s) => s.kind !== "prev");
  const area =
    o.area !== false && first
      ? (() => {
          const pts = first.values.slice(0, days.length).map((v, i) => (v === null ? null : `${x(i).toFixed(1)},${y(v).toFixed(1)}`));
          const known = pts.filter(Boolean) as string[];
          if (known.length < 2 || pts.some((p) => p === null)) return "";
          return `<path class="area" d="M${x(0).toFixed(1)},${y(0).toFixed(1)} L${known.join(" L")} L${x(days.length - 1).toFixed(1)},${y(0).toFixed(1)} Z"/>`;
        })()
      : "";
  const sum = (vals: (number | null)[]) => vals.reduce<number>((t, v) => t + (v ?? 0), 0);
  const summary = `${o.label}: ${series.map((s) => `${s.label} ${fmt(sum(s.values))} in total`).join(", ")}, ${shortDay(days[0])} to ${shortDay(days[days.length - 1])}.`;
  return `<svg class="ichart" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(summary)}"><title>${esc(summary)}</title>${gridLines}${area}${ordered.map((s) => `<path class="${s.kind ?? "now"}" d="${path(s.values)}"/>`).join("")}${labels}</svg>`;
}

export const legend = (series: Series[]) => `<p class="legend">${series.map((s) => `<span><i class="${s.kind ?? "now"}"></i>${esc(s.label)}</span>`).join("")}</p>`;

/** Simple vertical bars, e.g. a count per day. */
export function barsChart(days: string[], values: number[], o: { label: string; height?: number }): string {
  const W = 640;
  const H = o.height ?? 140;
  if (!days.length || !values.some((v) => v > 0)) return `<p class="empty small">Nothing in these dates yet.</p>`;
  const max = Math.max(...values, 1);
  const pad = { l: 8, r: 8, t: 8, b: 22 };
  const bw = (W - pad.l - pad.r) / days.length;
  const bars = values
    .map((v, i) => {
      const h = (v / max) * (H - pad.t - pad.b);
      return `<rect class="bar" x="${(pad.l + i * bw + bw * 0.12).toFixed(1)}" y="${(H - pad.b - h).toFixed(1)}" width="${Math.max(1, bw * 0.76).toFixed(1)}" height="${h.toFixed(1)}" rx="2"><title>${esc(shortDay(days[i]))}: ${v}</title></rect>`;
    })
    .join("");
  const total = values.reduce((a, b) => a + b, 0);
  const summary = `${o.label}: ${total} in total, most on one day ${max}.`;
  return `<svg class="ichart" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(summary)}"><title>${esc(summary)}</title>${bars}<text class="axis" x="${pad.l}" y="${H - 5}">${esc(shortDay(days[0]))}</text><text class="axis" x="${W - pad.r}" y="${H - 5}" text-anchor="end">${esc(shortDay(days[days.length - 1]))}</text></svg>`;
}
