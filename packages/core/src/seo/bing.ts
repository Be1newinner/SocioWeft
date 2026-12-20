import { bingAccessToken, type BingOAuthCreds } from "./bingAuth.js";
import { readJson, redact, type SeoHttp } from "./http.js";

/** Where the API key goes (as ?apikey=). */
export const BING_API = "https://ssl.bing.com/webmaster/api.svc/json";
/** Where an OAuth access token goes (as Authorization: Bearer), as Bing documents it. */
export const BING_OAUTH_API = "https://www.bing.com/webmaster/api.svc/json";

/** How the MCP signs in to Bing: OAuth first, the API key as the fallback. */
export type BingSignIn = { kind: "oauth"; creds: BingOAuthCreds } | { kind: "api_key"; key: string };

export class BingApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** Bing refused the sign-in itself (not the request). */
    readonly signInRefused: boolean,
  ) {
    super(message);
    this.name = "BingApiError";
  }
}

/** Read-only Bing Webmaster API methods these tools may call. */
export const BING_METHODS = [
  "GetQueryStats",
  "GetPageStats",
  "GetRankAndTrafficStats",
  "GetCrawlIssues",
  "GetCrawlStats",
  "GetUrlSubmissionQuota",
  "GetUserSites",
  "GetLinkCounts",
  "GetUrlLinks",
  "GetUrlInfo",
  "GetUrlTrafficInfo",
  "GetQueryPageStats",
  "GetPageQueryStats",
  "GetKeywordStats",
  "GetRelatedKeywords",
  "GetFeeds",
  "GetCrawlSettings",
  "GetBlockedUrls",
  "GetQueryParameters",
] as const;
/** Bing Webmaster methods that send something (each tool dry-runs first). */
export const BING_SEND_METHODS = ["SubmitUrlBatch", "SubmitFeed"] as const;
export type BingSendMethod = (typeof BING_SEND_METHODS)[number];
export type BingMethod = (typeof BING_METHODS)[number];

type Json = Record<string, any>;

/** Bing's crawl issue flags (UrlWithCrawlIssues.CrawlIssues). */
export const CRAWL_ISSUE_FLAGS: [number, string][] = [
  [1, "301 redirect"],
  [2, "302 redirect"],
  [4, "4xx error"],
  [8, "5xx error"],
  [16, "blocked by robots.txt"],
  [32, "contains malware"],
  [64, "important URL blocked by robots.txt"],
  [128, "DNS error"],
  [256, "timeout"],
];

export function crawlIssueNames(flags: number): string[] {
  return CRAWL_ISSUE_FLAGS.filter(([bit]) => (flags & bit) !== 0).map(([, name]) => name);
}

/** Bing's JSON dates look like "/Date(1316156400000-0700)/"; this gives YYYY-MM-DD (UTC). */
export function bingDate(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const m = /\/Date\((-?\d+)([+-]\d{4})?\)\//.exec(value);
  if (!m) return null;
  return new Date(Number(m[1])).toISOString().slice(0, 10);
}

/** Calls one read-only Bing Webmaster method. No key or token is ever shown back. */
export async function callBing(http: SeoHttp, signIn: BingSignIn, method: BingMethod, params: Record<string, string> = {}): Promise<unknown> {
  if (!BING_METHODS.includes(method)) throw new Error(`${method} isn't one of the read-only Bing methods.`);
  return bingRequest(http, signIn, method, params);
}

/** Sends to Bing (URL or sitemap submission) as a JSON POST. */
export async function sendBing(http: SeoHttp, signIn: BingSignIn, method: BingSendMethod, body: Record<string, unknown>): Promise<unknown> {
  if (!BING_SEND_METHODS.includes(method)) throw new Error(`${method} isn't one of the Bing methods these tools may send.`);
  return bingRequest(http, signIn, method, {}, body);
}

async function bingRequest(http: SeoHttp, signIn: BingSignIn, method: string, params: Record<string, string>, body?: Record<string, unknown>): Promise<unknown> {
  const oauth = signIn.kind === "oauth";
  const secrets = oauth ? [signIn.creds.clientSecret, signIn.creds.refreshToken] : [signIn.key];
  const url = new URL(`${oauth ? BING_OAUTH_API : BING_API}/${method}`);
  const headers: Record<string, string> = { accept: "application/json" };
  if (oauth) {
    const token = await bingAccessToken(http, signIn.creds);
    secrets.push(token);
    headers.authorization = `Bearer ${token}`;
  } else url.searchParams.set("apikey", signIn.key);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  if (body) headers["content-type"] = "application/json; charset=utf-8";
  const res = await http.fetch(url.toString(), { method: body ? "POST" : "GET", headers, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(25_000) });
  const { json, text } = await readJson(res);
  if (!res.ok || json === undefined) {
    const err = json as Json | undefined;
    const message = String(err?.Message ?? err?.message ?? text);
    const refused = res.status === 401 || /NotAuthorized|InvalidApiKey|invalid_token|Unauthorized/i.test(message);
    const hint = !refused
      ? ""
      : oauth
        ? " Check that the Bing account you signed in with in scripts/bing-sign-in.mjs has the site added and verified."
        : " Check BING_WEBMASTER_API_KEY, and that the site is added and verified in Bing Webmaster Tools under the same account.";
    throw new BingApiError(redact(`Bing Webmaster API answered ${res.status} for ${method}: ${message}${hint}`, ...secrets), res.status, refused);
  }
  return (json as Json).d ?? json;
}

export interface SearchRow {
  key: string;
  clicks: number;
  impressions: number;
  ctr: number;
  /** Bing's average position where the result was shown, weighted by impressions. */
  avg_impression_position: number | null;
  avg_click_position: number | null;
}

/**
 * Bing returns one row per query (or page) per week. This adds them up over
 * the period, keeping Bing's own position figures, weighted by impressions
 * (positions) and clicks (click positions).
 */
export function aggregateSearchRows(rows: Json[], sinceIso: string | null): SearchRow[] {
  const by = new Map<string, { clicks: number; impressions: number; posSum: number; posW: number; cposSum: number; cposW: number }>();
  for (const r of rows) {
    const date = bingDate(r.Date);
    if (sinceIso && date && date < sinceIso) continue;
    const key = String(r.Query ?? r.Page ?? r.Url ?? "");
    if (!key) continue;
    const e = by.get(key) ?? { clicks: 0, impressions: 0, posSum: 0, posW: 0, cposSum: 0, cposW: 0 };
    const clicks = Number(r.Clicks) || 0;
    const impressions = Number(r.Impressions) || 0;
    e.clicks += clicks;
    e.impressions += impressions;
    const pos = Number(r.AvgImpressionPosition);
    if (Number.isFinite(pos) && pos > 0 && impressions > 0) {
      e.posSum += pos * impressions;
      e.posW += impressions;
    }
    const cpos = Number(r.AvgClickPosition);
    if (Number.isFinite(cpos) && cpos > 0 && clicks > 0) {
      e.cposSum += cpos * clicks;
      e.cposW += clicks;
    }
    by.set(key, e);
  }
  return [...by.entries()]
    .map(([key, e]) => ({
      key,
      clicks: e.clicks,
      impressions: e.impressions,
      ctr: e.impressions ? Number((e.clicks / e.impressions).toFixed(4)) : 0,
      avg_impression_position: e.posW ? Number((e.posSum / e.posW).toFixed(1)) : null,
      avg_click_position: e.cposW ? Number((e.cposSum / e.cposW).toFixed(1)) : null,
    }))
    .sort((a, b) => b.impressions - a.impressions || b.clicks - a.clicks);
}

/** Replaces Bing's "/Date(...)/" strings with YYYY-MM-DD, everywhere in a value. */
export function withPlainDates(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withPlainDates);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).filter(([k]) => k !== "__type").map(([k, v]) => [k, withPlainDates(v)]));
  return bingDate(value) ?? value;
}

/** One page of the site with how many inbound links Bing knows of (GetLinkCounts). */
export interface LinkedPage {
  url: string;
  inbound_links: number;
}

/** One inbound link to a page (GetUrlLinks). */
export interface InboundLink {
  from_url: string;
  from_domain: string | null;
  anchor_text: string;
}

const domainOf = (url: string): string | null => {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return null;
  }
};

/** Reads one GetLinkCounts answer: { Links: [{ Url, Count }], TotalPages }. */
export function readLinkCounts(answer: unknown): { pages: LinkedPage[]; totalPages: number } {
  const d = (answer ?? {}) as Json;
  const pages = (Array.isArray(d.Links) ? d.Links : []).map((l: Json) => ({ url: String(l.Url ?? ""), inbound_links: Number(l.Count) || 0 })).filter((l: LinkedPage) => l.url);
  return { pages, totalPages: Number(d.TotalPages) || 0 };
}

/** Reads one GetUrlLinks answer: { Details: [{ AnchorText, Url }], TotalPages }. */
export function readUrlLinks(answer: unknown): { links: InboundLink[]; totalPages: number } {
  const d = (answer ?? {}) as Json;
  const links = (Array.isArray(d.Details) ? d.Details : [])
    .map((l: Json) => ({ from_url: String(l.Url ?? ""), from_domain: domainOf(String(l.Url ?? "")), anchor_text: String(l.AnchorText ?? "").trim() }))
    .filter((l: InboundLink) => l.from_url);
  return { links, totalPages: Number(d.TotalPages) || 0 };
}

/** Linking domains with how many links each gives, most first. */
export function linkingDomains(links: InboundLink[]): { domain: string; links: number }[] {
  const by = new Map<string, number>();
  for (const l of links) if (l.from_domain) by.set(l.from_domain, (by.get(l.from_domain) ?? 0) + 1);
  return [...by.entries()].map(([domain, n]) => ({ domain, links: n })).sort((a, b) => b.links - a.links || a.domain.localeCompare(b.domain));
}
