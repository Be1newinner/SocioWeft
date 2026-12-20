import { readJson, redact, type SeoHttp } from "./http.js";

/** Microsoft Clarity's Data Export API (Settings > Data Export > Generate new API token in Clarity). */
export const CLARITY_EXPORT_URL = "https://www.clarity.ms/export-data/api/v1/project-live-insights";

/** The breakdowns Clarity offers, by the names the tool takes. */
export const CLARITY_DIMENSIONS = {
  url: "URL",
  source: "Source",
  medium: "Medium",
  campaign: "Campaign",
  channel: "Channel",
  device: "Device",
  browser: "Browser",
  os: "OS",
  country: "Country/Region",
} as const;
export type ClarityDimension = keyof typeof CLARITY_DIMENSIONS;
export const CLARITY_DIMENSION_NAMES = Object.keys(CLARITY_DIMENSIONS) as [ClarityDimension, ...ClarityDimension[]];

export const CLARITY_SETUP =
  "Clarity isn't connected for this account. On the external MCP's settings page, Connections > Microsoft Clarity, paste a Data Export token (Clarity > your project > Settings > Data Export > Generate new API token).";

/** Numbers come back as strings ("9554"); this makes them numbers again. */
const numeric = (v: unknown) => (typeof v === "string" && /^-?\d+(\.\d+)?$/.test(v.trim()) ? Number(v) : v);

export interface ClarityMetric {
  metric: string;
  rows: Record<string, unknown>[];
  row_count: number;
}

/** Reads Clarity's answer: [{ metricName, information: [ {...} ] }]. */
export function readClarity(answer: unknown, limit: number, only?: string[]): ClarityMetric[] {
  const want = only?.map((m) => m.toLowerCase());
  return (Array.isArray(answer) ? answer : [])
    .filter((m) => m && typeof m === "object")
    .map((m: Record<string, unknown>) => {
      const rows = (Array.isArray(m.information) ? m.information : []).map((r: Record<string, unknown>) =>
        Object.fromEntries(Object.entries(r ?? {}).map(([k, v]) => [k, numeric(v)])),
      );
      return { metric: String(m.metricName ?? ""), rows: rows.slice(0, limit), row_count: rows.length };
    })
    .filter((m) => m.metric && (!want?.length || want.some((w) => m.metric.toLowerCase().includes(w))));
}

/** One export call (Clarity allows 10 a day per project). The token is never shown back. */
export async function fetchClarity(http: SeoHttp, token: string, days: 1 | 2 | 3, dimensions: ClarityDimension[]): Promise<unknown> {
  const url = new URL(CLARITY_EXPORT_URL);
  url.searchParams.set("numOfDays", String(days));
  dimensions.slice(0, 3).forEach((d, i) => url.searchParams.set(`dimension${i + 1}`, CLARITY_DIMENSIONS[d]));
  const res = await http.fetch(url.toString(), {
    headers: { authorization: `Bearer ${token}`, accept: "application/json" },
    signal: AbortSignal.timeout(25_000),
  });
  const { json, text } = await readJson(res);
  if (!res.ok || json === undefined) {
    const why =
      res.status === 429
        ? " Clarity's limit of 10 export calls a day for this project is used up; try again tomorrow."
        : res.status === 401 || res.status === 403
          ? " Check CLARITY_API_TOKEN: make a new one in Clarity > Settings > Data Export (project admins only)."
          : "";
    throw new Error(redact(`Clarity answered ${res.status}: ${text.slice(0, 300)}.${why}`, token));
  }
  return json;
}
