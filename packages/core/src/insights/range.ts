/**
 * Date ranges for the Dashboard and Reports pages: a preset (last 7, 28 or 90
 * days) or a custom from/to, the period before it for comparison, and each
 * source's own end date (Search Console runs about 3 days behind, the others
 * about 1).
 */

export interface Range {
  start: string;
  end: string;
}

export interface RangeChoice {
  /** "7" | "28" | "90" | "custom" */
  preset: string;
  days: number;
  /** For sources a day behind (GA4, Instagram, Bing, automations). */
  main: Range;
  /** Search Console, three days behind. */
  gsc: Range;
  compare: boolean;
  /** The same length just before. */
  prev: (r: Range) => Range;
}

export const PRESETS = [7, 28, 90] as const;
export const MAX_DAYS = 365;

export const dayOf = (d: Date) => d.toISOString().slice(0, 10);
export const addDays = (day: string, n: number) => dayOf(new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000));
export const daysBetween = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000) + 1;
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

export const shortDay = (day: string) => new Date(`${day}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
export const spanText = (r: Range) => `${shortDay(r.start)} to ${shortDay(r.end)}`;

/** Every day of a range, oldest first. */
export function eachDay(r: Range): string[] {
  const out: string[] = [];
  for (let d = r.start; d <= r.end && out.length <= MAX_DAYS + 1; d = addDays(d, 1)) out.push(d);
  return out;
}

export const previous = (r: Range): Range => {
  const n = daysBetween(r.start, r.end);
  return { start: addDays(r.start, -n), end: addDays(r.start, -1) };
};

/** Reads ?range=7|28|90 or ?from=&to= and ?compare=none. Anything odd falls back to the last 28 days. */
export function readRange(q: URLSearchParams, now: Date, fallback = 28): RangeChoice {
  const today = dayOf(now);
  const yesterday = addDays(today, -1);
  const compare = q.get("compare") !== "none";
  const from = q.get("from") ?? "";
  const to = q.get("to") ?? "";
  if (ISO_DAY.test(from) && ISO_DAY.test(to) && !Number.isNaN(Date.parse(from)) && !Number.isNaN(Date.parse(to))) {
    const end = to > yesterday ? yesterday : to;
    let start = from > end ? end : from;
    if (daysBetween(start, end) > MAX_DAYS) start = addDays(end, -(MAX_DAYS - 1));
    const days = daysBetween(start, end);
    const gscEnd = end > addDays(today, -3) ? addDays(today, -3) : end;
    return { preset: "custom", days, main: { start, end }, gsc: { start: start > gscEnd ? gscEnd : start, end: gscEnd }, compare, prev: previous };
  }
  const n = (PRESETS as readonly number[]).includes(Number(q.get("range"))) ? Number(q.get("range")) : fallback;
  const main = { start: addDays(yesterday, -(n - 1)), end: yesterday };
  const gscEnd = addDays(today, -3);
  return { preset: String(n), days: n, main, gsc: { start: addDays(gscEnd, -(n - 1)), end: gscEnd }, compare, prev: previous };
}

/** The query string that keeps the current choice (for links and the CSV export). */
export function rangeQuery(r: RangeChoice): URLSearchParams {
  const p = new URLSearchParams();
  if (r.preset === "custom") {
    p.set("from", r.main.start);
    p.set("to", r.main.end);
  } else p.set("range", r.preset);
  if (!r.compare) p.set("compare", "none");
  return p;
}

/** Splits a range into pieces of at most `max` days (Instagram's insights allow 30 per call). */
export function chunks(r: Range, max = 30): Range[] {
  const out: Range[] = [];
  for (let s = r.start; s <= r.end; s = addDays(s, max)) {
    const e = addDays(s, max - 1);
    out.push({ start: s, end: e > r.end ? r.end : e });
  }
  return out;
}

export const change = (now: number | null, before: number | null): number | null => (now === null || before === null || before === 0 ? null : ((now - before) / Math.abs(before)) * 100);
