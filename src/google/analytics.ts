import type { GoogleClient } from "./auth.js";

const DATA_API = "https://analyticsdata.googleapis.com/v1beta/properties";

export const GA_MATCH_TYPES = ["EXACT", "BEGINS_WITH", "ENDS_WITH", "CONTAINS", "FULL_REGEXP", "PARTIAL_REGEXP"] as const;

/** GA4 takes YYYY-MM-DD, today, yesterday or NdaysAgo. */
export const GA_DATE = /^(\d{4}-\d{2}-\d{2}|today|yesterday|\d+daysAgo)$/;

export interface GaFilter {
  dimension: string;
  match: (typeof GA_MATCH_TYPES)[number];
  value: string;
  exclude?: boolean;
  case_sensitive?: boolean;
}

export interface GaReport {
  dateRanges: { startDate: string; endDate: string; name?: string }[];
  dimensions: string[];
  metrics: string[];
  filters: GaFilter[];
  orderBy?: { field: string; desc: boolean };
  limit: number;
  offset: number;
  /** Only rows where this metric is above zero (used for key events). */
  positiveMetric?: string;
}

interface Header {
  name: string;
  type?: string;
}
interface GaResponse {
  dimensionHeaders?: Header[];
  metricHeaders?: Header[];
  rows?: { dimensionValues?: { value: string }[]; metricValues?: { value: string }[] }[];
  totals?: { dimensionValues?: { value: string }[]; metricValues?: { value: string }[] }[];
  rowCount?: number;
  metadata?: Record<string, unknown>;
}

function dimensionFilter(filters: GaFilter[]) {
  if (!filters.length) return undefined;
  const expressions = filters.map((f) => {
    const filter = { filter: { fieldName: f.dimension, stringFilter: { matchType: f.match, value: f.value, caseSensitive: f.case_sensitive ?? false } } };
    return f.exclude ? { notExpression: filter } : filter;
  });
  return expressions.length === 1 ? expressions[0] : { andGroup: { expressions } };
}

/** The request body for properties.runReport. */
export function runReportBody(r: GaReport): Record<string, unknown> {
  const order = r.orderBy
    ? [r.metrics.includes(r.orderBy.field) ? { metric: { metricName: r.orderBy.field }, desc: r.orderBy.desc } : { dimension: { dimensionName: r.orderBy.field }, desc: r.orderBy.desc }]
    : undefined;
  return {
    dateRanges: r.dateRanges,
    dimensions: r.dimensions.map((name) => ({ name })),
    metrics: r.metrics.map((name) => ({ name })),
    limit: r.limit,
    offset: r.offset,
    metricAggregations: ["TOTAL"],
    ...(dimensionFilter(r.filters) ? { dimensionFilter: dimensionFilter(r.filters) } : {}),
    ...(r.positiveMetric
      ? { metricFilter: { filter: { fieldName: r.positiveMetric, numericFilter: { operation: "GREATER_THAN", value: { int64Value: "0" } } } } }
      : {}),
    ...(order ? { orderBys: order } : {}),
  };
}

const NUMERIC = new Set(["TYPE_INTEGER", "TYPE_FLOAT", "TYPE_SECONDS", "TYPE_MILLISECONDS", "TYPE_MINUTES", "TYPE_HOURS", "TYPE_STANDARD", "TYPE_CURRENCY", "TYPE_FEET", "TYPE_MILES", "TYPE_METERS", "TYPE_KILOMETERS"]);

function toNumber(value: string, type?: string): number | string {
  if (type && !NUMERIC.has(type)) return value;
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n * 1000) / 1000 : value;
}

/** GA rows as plain objects: { pagePath: "/", sessions: 12 }. */
export function flatten(res: GaResponse) {
  const dims = (res.dimensionHeaders ?? []).map((h) => h.name);
  const mets = res.metricHeaders ?? [];
  const row = (r: NonNullable<GaResponse["rows"]>[number]) => ({
    ...Object.fromEntries(dims.map((d, i) => [d, r.dimensionValues?.[i]?.value ?? null])),
    ...Object.fromEntries(mets.map((m, i) => [m.name, toNumber(r.metricValues?.[i]?.value ?? "", m.type)])),
  });
  const totals = (res.totals ?? []).map((t) => Object.fromEntries(mets.map((m, i) => [m.name, toNumber(t.metricValues?.[i]?.value ?? "", m.type)])));
  return { rows: (res.rows ?? []).map(row), totals };
}

function notes(res: GaResponse): Record<string, unknown> {
  const m = res.metadata ?? {};
  const out: Record<string, unknown> = {};
  if (m.dataLossFromOtherRow) out.other_row = "Some values were grouped into (other) because the report has too many unique rows.";
  if (m.samplingMetadatas) out.sampled = m.samplingMetadatas;
  if (m.thresholdsApplied) out.thresholds = "Google hid some low-count rows (thresholds applied).";
  if (m.currencyCode) out.currency = m.currencyCode;
  if (m.timeZone) out.time_zone = m.timeZone;
  return out;
}

export async function runReport(google: GoogleClient, propertyId: string, r: GaReport) {
  const res = await google.post<GaResponse>(`${DATA_API}/${propertyId}:runReport`, runReportBody(r));
  const { rows, totals } = flatten(res);
  return {
    property: propertyId,
    date_ranges: r.dateRanges,
    row_count: res.rowCount ?? 0,
    rows,
    totals,
    ...notes(res),
    ...((res.rowCount ?? 0) > r.offset + rows.length ? { more: `${res.rowCount} rows in all: call again with offset: ${r.offset + rows.length}.` } : {}),
  };
}

export async function runRealtime(google: GoogleClient, propertyId: string, r: { dimensions: string[]; metrics: string[]; limit: number }) {
  const res = await google.post<GaResponse>(`${DATA_API}/${propertyId}:runRealtimeReport`, {
    dimensions: r.dimensions.map((name) => ({ name })),
    metrics: r.metrics.map((name) => ({ name })),
    limit: r.limit,
    metricAggregations: ["TOTAL"],
  });
  const { rows, totals } = flatten(res);
  return { property: propertyId, window: "last 30 minutes", row_count: res.rowCount ?? 0, rows, totals };
}

interface MetaField {
  apiName: string;
  uiName?: string;
  category?: string;
  type?: string;
  customDefinition?: boolean;
}

export async function listFields(google: GoogleClient, propertyId: string, q?: string, kind?: "dimensions" | "metrics") {
  const res = await google.get<{ dimensions?: MetaField[]; metrics?: MetaField[] }>(`${DATA_API}/${propertyId}/metadata`);
  const match = (f: MetaField) => !q || `${f.apiName} ${f.uiName ?? ""} ${f.category ?? ""}`.toLowerCase().includes(q.toLowerCase());
  const slim = (f: MetaField) => ({ name: f.apiName, label: f.uiName, category: f.category, ...(f.type ? { type: f.type } : {}), ...(f.customDefinition ? { custom: true } : {}) });
  return {
    property: propertyId,
    ...(kind !== "metrics" ? { dimensions: (res.dimensions ?? []).filter(match).map(slim) } : {}),
    ...(kind !== "dimensions" ? { metrics: (res.metrics ?? []).filter(match).map(slim) } : {}),
  };
}

// ---------- More of the Data API, and the Admin API (both read only with analytics.readonly) ----------

const DATA_ALPHA = "https://analyticsdata.googleapis.com/v1alpha/properties";
const ADMIN_API = "https://analyticsadmin.googleapis.com/v1beta";

/** One pivot report: rows split by some dimensions, columns by others. */
export async function runPivot(
  google: GoogleClient,
  propertyId: string,
  r: { dateRanges: { startDate: string; endDate: string }[]; rows: string[]; columns: string[]; metrics: string[]; filters: GaFilter[]; rowLimit: number; columnLimit: number },
) {
  const filter = dimensionFilter(r.filters);
  const res = await google.post<GaResponse & { pivotHeaders?: unknown[] }>(`${DATA_API}/${propertyId}:runPivotReport`, {
    dateRanges: r.dateRanges,
    dimensions: [...r.rows, ...r.columns].map((name) => ({ name })),
    metrics: r.metrics.map((name) => ({ name })),
    pivots: [
      { fieldNames: r.rows, limit: r.rowLimit, orderBys: [{ metric: { metricName: r.metrics[0] }, desc: true }] },
      { fieldNames: r.columns, limit: r.columnLimit },
    ],
    ...(filter ? { dimensionFilter: filter } : {}),
  });
  const { rows } = flatten(res);
  return { property: propertyId, date_ranges: r.dateRanges, row_dimensions: r.rows, column_dimensions: r.columns, rows, ...notes(res) };
}

/** Which of the given dimensions and metrics can't be used together. */
export async function checkCompatibility(google: GoogleClient, propertyId: string, dimensions: string[], metrics: string[]) {
  const res = await google.post<{
    dimensionCompatibilities?: { dimensionMetadata?: { apiName?: string }; compatibility?: string }[];
    metricCompatibilities?: { metricMetadata?: { apiName?: string }; compatibility?: string }[];
  }>(`${DATA_API}/${propertyId}:checkCompatibility`, { dimensions: dimensions.map((name) => ({ name })), metrics: metrics.map((name) => ({ name })) });
  const bad = (list: { compatibility?: string }[] | undefined, name: (x: never) => string | undefined) =>
    (list ?? []).filter((x) => x.compatibility === "INCOMPATIBLE").map((x) => name(x as never));
  const incompatibleDimensions = bad(res.dimensionCompatibilities, (x: { dimensionMetadata?: { apiName?: string } }) => x.dimensionMetadata?.apiName);
  const incompatibleMetrics = bad(res.metricCompatibilities, (x: { metricMetadata?: { apiName?: string } }) => x.metricMetadata?.apiName);
  return {
    property: propertyId,
    compatible: !incompatibleDimensions.length && !incompatibleMetrics.length,
    incompatible_dimensions: incompatibleDimensions,
    incompatible_metrics: incompatibleMetrics,
  };
}

export interface FunnelStep {
  name: string;
  event_name?: string;
  page_path?: string;
  match?: (typeof GA_MATCH_TYPES)[number];
}

/** The request body for runFunnelReport (Data API v1alpha). */
export function funnelBody(r: { dateRanges: { startDate: string; endDate: string }[]; steps: FunnelStep[]; open: boolean; breakdown?: string }) {
  return {
    dateRanges: r.dateRanges,
    funnel: {
      isOpenFunnel: r.open,
      steps: r.steps.map((s) => ({
        name: s.name,
        filterExpression: s.event_name
          ? { funnelEventFilter: { eventName: s.event_name } }
          : { funnelFieldFilter: { fieldName: "pagePath", stringFilter: { matchType: s.match ?? "BEGINS_WITH", value: s.page_path } } },
      })),
    },
    ...(r.breakdown ? { funnelBreakdown: { breakdownDimension: { name: r.breakdown } } } : {}),
  };
}

export async function runFunnel(google: GoogleClient, propertyId: string, r: Parameters<typeof funnelBody>[0]) {
  const res = await google.post<{ funnelTable?: GaResponse; metadata?: Record<string, unknown> }>(`${DATA_ALPHA}/${propertyId}:runFunnelReport`, funnelBody(r));
  const { rows } = flatten(res.funnelTable ?? {});
  return { property: propertyId, date_ranges: r.dateRanges, open_funnel: r.open, steps: r.steps.map((s) => s.name), rows, ...notes({ metadata: res.metadata } as GaResponse) };
}

/** Every GA4 account and property the signed-in Google account can read (Admin API). */
export async function listProperties(google: GoogleClient) {
  const out: { account: string; account_name?: string; properties: { property_id: string; name?: string; type?: string }[] }[] = [];
  let pageToken: string | undefined;
  for (let i = 0; i < 10; i++) {
    const res = await google.get<{
      accountSummaries?: { account?: string; displayName?: string; propertySummaries?: { property?: string; displayName?: string; propertyType?: string }[] }[];
      nextPageToken?: string;
    }>(`${ADMIN_API}/accountSummaries?pageSize=200${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ""}`);
    for (const a of res.accountSummaries ?? []) {
      out.push({
        account: String(a.account ?? "").replace(/^accounts\//, ""),
        account_name: a.displayName,
        properties: (a.propertySummaries ?? []).map((p) => ({ property_id: String(p.property ?? "").replace(/^properties\//, ""), name: p.displayName, type: p.propertyType })),
      });
    }
    pageToken = res.nextPageToken;
    if (!pageToken) break;
  }
  return { signed_in_as: google.identity, accounts: out };
}

/** The property's settings: time zone, currency, data streams, key events, custom dimensions and metrics (Admin API). */
export async function propertyDetails(google: GoogleClient, propertyId: string) {
  const base = `${ADMIN_API}/properties/${propertyId}`;
  const safe = <T>(p: Promise<T>) => p.catch((e: unknown) => ({ error: e instanceof Error ? e.message : String(e) }));
  const [property, streams, keyEvents, dims, metrics] = await Promise.all([
    safe(google.get<Record<string, unknown>>(base)),
    safe(google.get<{ dataStreams?: unknown[] }>(`${base}/dataStreams?pageSize=200`)),
    safe(google.get<{ keyEvents?: unknown[] }>(`${base}/keyEvents?pageSize=200`)),
    safe(google.get<{ customDimensions?: unknown[] }>(`${base}/customDimensions?pageSize=200`)),
    safe(google.get<{ customMetrics?: unknown[] }>(`${base}/customMetrics?pageSize=200`)),
  ]);
  const list = (v: unknown, key: string) => ((v as Record<string, unknown>)?.error ? v : ((v as Record<string, unknown[]>)[key] ?? []));
  return {
    property: propertyId,
    settings: property,
    data_streams: list(streams, "dataStreams"),
    key_events: list(keyEvents, "keyEvents"),
    custom_dimensions: list(dims, "customDimensions"),
    custom_metrics: list(metrics, "customMetrics"),
  };
}
