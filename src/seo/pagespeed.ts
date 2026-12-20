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
