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
