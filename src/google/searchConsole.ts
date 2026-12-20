import type { GoogleClient } from "./auth.js";

const WEBMASTERS = "https://www.googleapis.com/webmasters/v3";
const INSPECT = "https://searchconsole.googleapis.com/v1/urlInspection/index:inspect";

export const GSC_DIMENSIONS = ["date", "query", "page", "country", "device", "searchAppearance"] as const;
export const GSC_OPERATORS = ["equals", "notEquals", "contains", "notContains", "includingRegex", "excludingRegex"] as const;
export const GSC_SEARCH_TYPES = ["web", "image", "video", "news", "discover", "googleNews"] as const;

export type GscDimension = (typeof GSC_DIMENSIONS)[number];

export interface GscQuery {
  site: string;
  startDate: string;
  endDate: string;
  dimensions: GscDimension[];
  filters: { dimension: Exclude<GscDimension, "date">; operator: (typeof GSC_OPERATORS)[number]; expression: string }[];
  searchType: (typeof GSC_SEARCH_TYPES)[number];
  rowLimit: number;
  startRow: number;
  dataState: "final" | "all";
  aggregationType?: "auto" | "byPage" | "byProperty";
}

interface GscRow {
  keys?: string[];
  clicks: number;
  impressions: number;
  ctr: number;
  position: number;
}

const site = (s: string) => encodeURIComponent(s);
const round = (n: number, places: number) => Math.round(n * 10 ** places) / 10 ** places;

/** The request body for searchAnalytics.query. */
export function searchAnalyticsBody(q: GscQuery): Record<string, unknown> {
  return {
    startDate: q.startDate,
    endDate: q.endDate,
    dimensions: q.dimensions,
    type: q.searchType,
    rowLimit: q.rowLimit,
    startRow: q.startRow,
    dataState: q.dataState,
    ...(q.aggregationType ? { aggregationType: q.aggregationType } : {}),
    ...(q.filters.length ? { dimensionFilterGroups: [{ groupType: "and", filters: q.filters }] } : {}),
  };
}

export async function searchAnalytics(google: GoogleClient, q: GscQuery) {
  const res = await google.post<{ rows?: GscRow[]; responseAggregationType?: string }>(`${WEBMASTERS}/sites/${site(q.site)}/searchAnalytics/query`, searchAnalyticsBody(q));
  const rows = (res.rows ?? []).map((r) => ({
    ...Object.fromEntries(q.dimensions.map((d, i) => [d, r.keys?.[i] ?? null])),
    clicks: r.clicks,
    impressions: r.impressions,
    ctr_percent: round(r.ctr * 100, 2),
    position: round(r.position, 1),
  }));
  return {
    site: q.site,
    start_date: q.startDate,
    end_date: q.endDate,
    search_type: q.searchType,
    data_state: q.dataState,
    dimensions: q.dimensions,
    aggregation: res.responseAggregationType,
    row_count: rows.length,
    rows,
    ...(rows.length === q.rowLimit ? { more: `There may be more rows: call again with start_row: ${q.startRow + q.rowLimit}.` } : {}),
  };
}

export async function listSites(google: GoogleClient, allowed: string[]) {
  const res = await google.get<{ siteEntry?: { siteUrl: string; permissionLevel: string }[] }>(`${WEBMASTERS}/sites`);
  const seen = (res.siteEntry ?? []).map((s) => ({ site: s.siteUrl, permission: s.permissionLevel, readable_here: allowed.includes(s.siteUrl) }));
  const missing = allowed.filter((a) => !seen.some((s) => s.site === a));
  return {
    signed_in_as: google.identity,
    sites: seen,
    ...(missing.length ? { not_shared_yet: missing, fix: `Add ${google.identity} as a Restricted user on these properties in Search Console (Settings > Users and permissions).` } : {}),
  };
}

export async function listSitemaps(google: GoogleClient, siteUrl: string) {
  const res = await google.get<{ sitemap?: Record<string, unknown>[] }>(`${WEBMASTERS}/sites/${site(siteUrl)}/sitemaps`);
  return { site: siteUrl, sitemaps: res.sitemap ?? [] };
}

/** True when `url` is a page of the Search Console property `siteUrl`. */
export function urlBelongsTo(url: string, siteUrl: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return false;
  if (siteUrl.startsWith("sc-domain:")) {
    const domain = siteUrl.slice("sc-domain:".length).toLowerCase();
    const host = u.hostname.toLowerCase();
    return host === domain || host.endsWith(`.${domain}`);
  }
  return url.startsWith(siteUrl);
}

export async function inspectUrl(google: GoogleClient, siteUrl: string, url: string) {
  const res = await google.post<{ inspectionResult?: Record<string, unknown> }>(INSPECT, { inspectionUrl: url, siteUrl, languageCode: "en-US" });
  return { site: siteUrl, url, ...(res.inspectionResult ?? {}) };
}
