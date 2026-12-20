import { readJson, redact, type SeoHttp } from "./http.js";

export const PSI_ENDPOINT = "https://www.googleapis.com/pagespeedonline/v5/runPagespeed";
export const PSI_CATEGORIES = ["performance", "seo", "accessibility", "best-practices"] as const;
export type Strategy = "mobile" | "desktop";

/** Lighthouse lab audits, and the names they are returned under. */
const LAB = [
  ["first-contentful-paint", "fcp_ms"],
  ["largest-contentful-paint", "lcp_ms"],
  ["total-blocking-time", "tbt_ms"],
  ["cumulative-layout-shift", "cls"],
  ["speed-index", "speed_index_ms"],
  ["server-response-time", "ttfb_ms"],
] as const;

/** Real-user (Chrome UX Report) metrics PageSpeed returns, with friendlier names. */
const FIELD = [
  ["LARGEST_CONTENTFUL_PAINT_MS", "lcp_ms"],
  ["CUMULATIVE_LAYOUT_SHIFT_SCORE", "cls"],
  ["INTERACTION_TO_NEXT_PAINT", "inp_ms"],
  ["FIRST_CONTENTFUL_PAINT_MS", "fcp_ms"],
  ["EXPERIMENTAL_TIME_TO_FIRST_BYTE", "ttfb_ms"],
] as const;

type Json = Record<string, any>;

export interface FieldData {
  /** FAST / AVERAGE / SLOW from Google: whether the page passes Core Web Vitals at the 75th percentile. */
  overall: string | null;
  metrics: Record<string, { p75: number; rating: string }>;
}

export interface PageSpeedResult {
  strategy: Strategy;
  url: string;
  final_url?: string;
  scores: Record<string, number | null>;
  lab: Record<string, number | null>;
  /** Real Chrome users of this exact URL over the last 28 days; null when Google has too little data. */
  field_page: FieldData | null;
  /** The same for the whole site (origin). */
  field_origin: FieldData | null;
  opportunities: { id: string; title: string; savings_ms: number | null; savings_bytes: number | null }[];
  failing_seo_audits: { id: string; title: string }[];
}

function field(exp: Json | undefined): FieldData | null {
  if (!exp?.metrics || Object.keys(exp.metrics).length === 0) return null;
  const metrics: FieldData["metrics"] = {};
  for (const [api, name] of FIELD) {
    const m = exp.metrics[api];
    if (!m || typeof m.percentile !== "number") continue;
    // PageSpeed gives CLS multiplied by 100 (e.g. 5 = 0.05).
    metrics[name] = { p75: api === "CUMULATIVE_LAYOUT_SHIFT_SCORE" ? m.percentile / 100 : m.percentile, rating: String(m.category ?? "") };
  }
  return { overall: exp.overall_category ?? null, metrics };
}

const round = (n: unknown, digits = 0) => (typeof n === "number" && Number.isFinite(n) ? Number(n.toFixed(digits)) : null);

/** Turns PageSpeed's large answer into the parts worth acting on. */
export function summarizePageSpeed(strategy: Strategy, url: string, body: Json): PageSpeedResult {
  const lh: Json = body.lighthouseResult ?? {};
  const audits: Json = lh.audits ?? {};
  const scores: Record<string, number | null> = {};
  for (const c of PSI_CATEGORIES) {
    const s = lh.categories?.[c]?.score;
    scores[c] = typeof s === "number" ? Math.round(s * 100) : null;
  }
  const lab: Record<string, number | null> = {};
  for (const [id, name] of LAB) lab[name] = round(audits[id]?.numericValue, name === "cls" ? 3 : 0);

  const opportunities = Object.entries(audits)
    .filter(([, a]) => a?.details?.type === "opportunity" && typeof a.score === "number" && a.score < 0.9)
    .map(([id, a]) => ({
      id,
      title: String(a.title ?? id),
      savings_ms: round(a.details?.overallSavingsMs),
      savings_bytes: round(a.details?.overallSavingsBytes),
    }))
    .sort((x, y) => (y.savings_ms ?? 0) - (x.savings_ms ?? 0))
    .slice(0, 8);

  const seoIds: string[] = (lh.categories?.seo?.auditRefs ?? []).map((r: Json) => r.id);
  const failing_seo_audits = seoIds
    .map((id) => ({ id, a: audits[id] }))
    .filter(({ a }) => a && a.score === 0 && a.scoreDisplayMode !== "notApplicable" && a.scoreDisplayMode !== "manual")
    .map(({ id, a }) => ({ id, title: String(a.title ?? id) }));

  return {
    strategy,
    url,
    final_url: lh.finalDisplayedUrl ?? lh.finalUrl ?? undefined,
    scores,
    lab,
    field_page: field(body.loadingExperience),
    field_origin: field(body.originLoadingExperience),
    opportunities,
    failing_seo_audits,
  };
}

/** One PageSpeed Insights run (Lighthouse lab data plus Chrome UX Report field data). */
export async function runPageSpeed(http: SeoHttp, url: string, strategy: Strategy, apiKey?: string): Promise<PageSpeedResult> {
  const q = new URL(PSI_ENDPOINT);
  q.searchParams.set("url", url);
  q.searchParams.set("strategy", strategy);
  for (const c of PSI_CATEGORIES) q.searchParams.append("category", c);
  if (apiKey) q.searchParams.set("key", apiKey);
  const res = await http.fetch(q.toString(), { headers: { accept: "application/json" }, signal: AbortSignal.timeout(55_000) });
  const { json, text } = await readJson(res);
  if (!res.ok) {
    const message = (json as Json | undefined)?.error?.message ?? text;
    const hint = res.status === 429 && !apiKey ? " Without PAGESPEED_API_KEY, Google's shared quota runs out quickly; add a key (README, PageSpeed set-up)." : "";
    throw new Error(redact(`PageSpeed Insights answered ${res.status} for ${strategy}: ${message}${hint}`, apiKey));
  }
  return summarizePageSpeed(strategy, url, json as Json);
}

// ---------- Chrome UX Report (real-user Core Web Vitals, with history) ----------

export const CRUX_ENDPOINT = "https://chromeuxreport.googleapis.com/v1/records";
const CRUX_METRICS = ["largest_contentful_paint", "interaction_to_next_paint", "cumulative_layout_shift", "first_contentful_paint", "experimental_time_to_first_byte"];
const CRUX_NAMES: Record<string, string> = {
  largest_contentful_paint: "lcp_ms",
  interaction_to_next_paint: "inp_ms",
  cumulative_layout_shift: "cls",
  first_contentful_paint: "fcp_ms",
  experimental_time_to_first_byte: "ttfb_ms",
};

const cruxDate = (d: Json | undefined) => (d ? `${d.year}-${String(d.month).padStart(2, "0")}-${String(d.day).padStart(2, "0")}` : null);

/** The p75 of each Core Web Vital, latest or as weekly history, from the CrUX API. */
export async function queryCrux(http: SeoHttp, key: string, q: { url?: string; origin?: string; formFactor: "PHONE" | "DESKTOP" | "ALL"; history: boolean }) {
  const res = await http.fetch(`${CRUX_ENDPOINT}:${q.history ? "queryHistoryRecord" : "queryRecord"}?key=${encodeURIComponent(key)}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...(q.url ? { url: q.url } : { origin: q.origin }), ...(q.formFactor === "ALL" ? {} : { formFactor: q.formFactor }), metrics: CRUX_METRICS }),
    signal: AbortSignal.timeout(20_000),
  });
  const { json, text } = await readJson(res);
  if (res.status === 404) return { target: q.url ?? q.origin, form_factor: q.formFactor, data: null, note: "Chrome has too few visitors of this page or site to report real-user data." };
  if (!res.ok) throw new Error(redact(`Chrome UX Report answered ${res.status}: ${String((json as Json | undefined)?.error?.message ?? text)}`, key));
  const record = ((json as Json).record ?? {}) as Json;
  const metrics = (record.metrics ?? {}) as Json;
  const out: Record<string, unknown> = {};
  for (const [api, name] of Object.entries(CRUX_NAMES)) {
    const m = metrics[api];
    if (!m) continue;
    const p75 = m.percentiles?.p75;
    const fix = (v: unknown) => (v === null || v === undefined ? null : Number(v));
    out[name] = q.history ? (p75s(m) ?? []).map(fix) : fix(p75);
  }
  const periods = q.history ? ((record.collectionPeriods ?? []) as Json[]).map((p) => ({ from: cruxDate(p.firstDate), to: cruxDate(p.lastDate) })) : undefined;
  return {
    target: q.url ?? q.origin,
    form_factor: q.formFactor,
    ...(q.history ? { periods, p75_by_period: out } : { period: { from: cruxDate(record.collectionPeriod?.firstDate), to: cruxDate(record.collectionPeriod?.lastDate) }, p75: out }),
    thresholds: { lcp_ms: 2500, inp_ms: 200, cls: 0.1 },
  };
}

const p75s = (m: Json) => m.percentilesTimeseries?.p75s as unknown[] | undefined;
