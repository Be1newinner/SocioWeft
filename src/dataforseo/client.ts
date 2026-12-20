import { readJson, redact, type SeoHttp } from "../seo/http.js";

export const DATAFORSEO_API = "https://api.dataforseo.com/v3";

/** Markets the tools offer by name. DataForSEO Labs data is per country. */
export const MARKETS = {
  india: { location_code: 2356, label: "India" },
  united_states: { location_code: 2840, label: "United States" },
  united_kingdom: { location_code: 2826, label: "United Kingdom" },
  canada: { location_code: 2124, label: "Canada" },
  australia: { location_code: 2036, label: "Australia" },
  united_arab_emirates: { location_code: 2784, label: "United Arab Emirates" },
} as const;
export type Market = keyof typeof MARKETS;
export const MARKET_NAMES = Object.keys(MARKETS) as [Market, ...Market[]];

export interface DataForSeoConfig {
  /** API login and API password from app.dataforseo.com > API Access (not the account password). */
  creds?: { login: string; password: string };
  /** DATAFORSEO_* names missing when only one of the two is set. */
  missing: string[];
  /** The domain whose positions the tools look for, e.g. shipsar.com (no www). */
  domain: string;
  /** Market used when a tool isn't told one. */
  defaultMarket: Market;
}

export function readDataForSeoConfig(env: NodeJS.ProcessEnv = process.env): DataForSeoConfig {
  const login = env.DATAFORSEO_LOGIN?.trim();
  const password = env.DATAFORSEO_PASSWORD?.trim();
  const missing = login && !password ? ["DATAFORSEO_PASSWORD"] : password && !login ? ["DATAFORSEO_LOGIN"] : [];
  const origin = env.SITE_URL?.trim() || "https://www.shipsar.com";
  const domain = cleanDomain(env.DATAFORSEO_DOMAIN?.trim() || new URL(origin).hostname);
  const market = (env.DATAFORSEO_MARKET?.trim() || "india") as Market;
  if (!(market in MARKETS)) throw new Error(`DATAFORSEO_MARKET must be one of ${MARKET_NAMES.join(", ")}.`);
  return { creds: login && password ? { login, password } : undefined, missing, domain, defaultMarket: market };
}

/** shipsar.com from https://www.shipsar.com/path, WWW.Shipsar.com or shipsar.com. */
export function cleanDomain(value: string): string {
  let v = value.trim().toLowerCase();
  if (/^https?:\/\//.test(v)) v = new URL(v).hostname;
  v = v.replace(/\/.*$/, "").replace(/^www\./, "");
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(v)) throw new Error(`"${value}" isn't a domain such as shipsar.com.`);
  return v;
}

/** True when a result's domain is the domain or one of its subdomains (www.shipsar.com counts as shipsar.com). */
export const sameSite = (resultDomain: unknown, domain: string) => {
  const d = String(resultDomain ?? "").toLowerCase().replace(/^www\./, "");
  return d === domain || d.endsWith(`.${domain}`);
};

export const DATAFORSEO_SETUP =
  "DataForSEO isn't connected for this account. On the external MCP's settings page, Connections > DataForSEO, enter the API login and API password from app.dataforseo.com > API Access (not the account's sign-in password).";

/** What DataForSEO's status codes mean for the person who has to fix them. */
function hint(code: number): string {
  if (code === 40100 || code === 40101 || code === 40102 || code === 401)
    return " Check DATAFORSEO_LOGIN and DATAFORSEO_PASSWORD: they are the API login and API password from app.dataforseo.com > API Access, not the account's own password.";
  if (code === 40200 || code === 40210 || code === 402) return " The DataForSEO balance has run out: add funds at app.dataforseo.com.";
  if (code === 40204) return " This DataForSEO API isn't active on the account; it may need to be switched on, or a plan bought, at app.dataforseo.com.";
  if (code === 40202 || code === 40209 || code === 429) return " DataForSEO's rate limit was reached; try again in a minute.";
  return "";
}

export class DataForSeoError extends Error {
  constructor(
    message: string,
    readonly code: number,
  ) {
    super(message);
  }
}

export interface DataForSeoAnswer<T = Record<string, any>> {
  /** tasks[0].result: for most endpoints one object with items[]. */
  result: T[];
  /** What DataForSEO charged for the call, in US dollars. */
  cost: number;
}

/**
 * One DataForSEO call. Live endpoints take exactly one task, so `task` is sent
 * as a one-element array. GET endpoints (account, locations) take none. The
 * password never appears in an error.
 */
export async function callDataForSeo<T = Record<string, any>>(
  http: SeoHttp,
  creds: { login: string; password: string },
  path: string,
  task?: Record<string, unknown>,
  timeoutMs = 50_000,
): Promise<DataForSeoAnswer<T>> {
  const auth = Buffer.from(`${creds.login}:${creds.password}`).toString("base64");
  const res = await http.fetch(`${DATAFORSEO_API}${path}`, {
    method: task ? "POST" : "GET",
    headers: { authorization: `Basic ${auth}`, accept: "application/json", ...(task ? { "content-type": "application/json" } : {}) },
    body: task ? JSON.stringify([task]) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const { json, text } = await readJson(res);
  const body = json as Record<string, any> | undefined;
  const clean = (s: string) => redact(s, creds.password, auth);
  const code = Number(body?.status_code) || res.status;
  if (!res.ok || !body || code !== 20000) {
    const message = body?.status_message ?? text;
    throw new DataForSeoError(clean(`DataForSEO answered ${code} for ${path}: ${message}.${hint(code)}`), code);
  }
  const t = body.tasks?.[0];
  const taskCode = Number(t?.status_code);
  if (!t || taskCode !== 20000) {
    throw new DataForSeoError(clean(`DataForSEO refused the ${path} request (${taskCode || "no task"}): ${t?.status_message ?? "no task in the answer"}.${hint(taskCode)}`), taskCode);
  }
  return { result: (t.result ?? []) as T[], cost: roundCost(Number(body.cost) || 0) };
}

export const roundCost = (n: number) => Number(n.toFixed(5));

/** Runs jobs a few at a time (DataForSEO allows 30 at once; Vercel allows 60 seconds). */
export async function inBatches<I, O>(items: I[], size: number, run: (item: I) => Promise<O>): Promise<O[]> {
  const out: O[] = [];
  for (let i = 0; i < items.length; i += size) out.push(...(await Promise.all(items.slice(i, i + size).map(run))));
  return out;
}

// ---------- Answers made smaller ----------

type Json = Record<string, any>;

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** Last 12 months of a keyword's volume, oldest first, as { month: "2026-11", volume }. */
export function monthly(searches: unknown): { month: string; volume: number | null }[] {
  if (!Array.isArray(searches)) return [];
  return searches
    .filter((m: Json) => m && typeof m.year === "number" && typeof m.month === "number")
    .map((m: Json) => ({ month: `${m.year}-${String(m.month).padStart(2, "0")}`, volume: num(m.search_volume) }))
    .sort((a, b) => a.month.localeCompare(b.month))
    .slice(-12);
}

/** A DataForSEO Labs keyword item (keyword_overview, keyword_ideas, keyword_suggestions). */
export function labsKeyword(item: Json, withTrend: boolean) {
  const info: Json = item.keyword_info ?? {};
  const row = {
    keyword: String(item.keyword ?? ""),
    search_volume: num(info.search_volume),
    cpc_usd: num(info.cpc),
    competition: info.competition_level ?? null,
    keyword_difficulty: num(item.keyword_properties?.keyword_difficulty),
    intent: item.search_intent_info?.main_intent ?? null,
  };
  return withTrend ? { ...row, trend: monthly(info.monthly_searches) } : row;
}

/** A Google Ads search volume row. */
export function adsKeyword(item: Json) {
  return {
    keyword: String(item.keyword ?? ""),
    search_volume: num(item.search_volume),
    cpc_usd: num(item.cpc),
    competition: item.competition ?? null,
    competition_index: num(item.competition_index),
    top_of_page_bid_usd: { low: num(item.low_top_of_page_bid), high: num(item.high_top_of_page_bid) },
    trend: monthly(item.monthly_searches),
  };
}

export interface SerpSummary {
  keyword: string;
  location_code: number | null;
  check_url: string | null;
  results_count: number | null;
  /** SERP features on the page, such as local_pack, people_also_ask, ai_overview. */
  features: string[];
  /** The domain's best organic position, or null when it isn't in the results read. */
  position: number | null;
  /** Its position counting every element on the page (ads, maps, boxes). */
  position_absolute: number | null;
  url: string | null;
  /** Every organic position the domain holds in the results read. */
  all_positions: { position: number; url: string }[];
  /** Whether the domain is in the map pack, and where. */
  local_pack: { in_pack: boolean; position: number | null; entries: { position: number; title: string; domain: string | null; rating: number | null; votes: number | null }[] };
  organic: { position: number; domain: string; url: string; title: string }[];
  people_also_ask: string[];
}

/** Turns a live advanced SERP into who ranks, and where the domain is. */
export function summarizeSerp(result: Json, domain: string, organicLimit: number): SerpSummary {
  const items: Json[] = Array.isArray(result.items) ? result.items : [];
  const organic = items.filter((i) => i.type === "organic");
  const mine = organic.filter((i) => sameSite(i.domain, domain));
  const pack = items.filter((i) => i.type === "local_pack");
  const packMine = pack.find((i) => sameSite(i.domain, domain));
  const paa = items
    .filter((i) => i.type === "people_also_ask")
    .flatMap((i) => (Array.isArray(i.items) ? i.items : []))
    .map((q: Json) => String(q.title ?? ""))
    .filter(Boolean)
    .slice(0, 8);
  return {
    keyword: String(result.keyword ?? ""),
    location_code: num(result.location_code),
    check_url: result.check_url ?? null,
    results_count: num(result.se_results_count),
    features: Array.isArray(result.item_types) ? result.item_types.filter((t: unknown) => t !== "organic") : [],
    position: mine.length ? num(mine[0].rank_group) : null,
    position_absolute: mine.length ? num(mine[0].rank_absolute) : null,
    url: mine.length ? String(mine[0].url ?? "") : null,
    all_positions: mine.map((i) => ({ position: Number(i.rank_group), url: String(i.url ?? "") })),
    local_pack: {
      in_pack: !!packMine,
      position: packMine ? num(packMine.rank_group) : null,
      entries: pack.map((i) => ({
        position: Number(i.rank_group),
        title: String(i.title ?? ""),
        domain: i.domain ?? null,
        rating: num(i.rating?.value),
        votes: num(i.rating?.votes_count),
      })),
    },
    organic: organic.slice(0, organicLimit).map((i) => ({ position: Number(i.rank_group), domain: String(i.domain ?? ""), url: String(i.url ?? ""), title: String(i.title ?? "") })),
    people_also_ask: paa,
  };
}
