import { accountToolConfig, instagramDeps } from "../external/accountEnv.js";
import type { DashboardConfig } from "../external/config.js";
import type { Connections } from "../external/store.js";
import { runReport } from "../google/analytics.js";
import type { GoogleClient } from "../google/auth.js";
import { searchAnalytics } from "../google/searchConsole.js";
import type { GraphClient } from "../instagram/graph.js";

/**
 * Gathers one account's numbers for the weekly report, from its own
 * connections only, and only from free sources: Search Console, GA4 and
 * Instagram insights. Nothing here spends DataForSEO credit.
 */

/** How a number is shown and compared. */
export type MetricKind = "count" | "percent" | "position";

export interface Metric {
  label: string;
  now: number | null;
  before: number | null;
  kind: MetricKind;
}

export interface ReportSection {
  title: string;
  /** Which property or account, and the dates. */
  subtitle?: string;
  metrics: Metric[];
  /** Extra lines, e.g. top queries. */
  lines?: string[];
  /** Why the section is empty: not connected, or the service refused. */
  problem?: string;
}

export interface WeeklyReport {
  site: string;
  sections: ReportSection[];
}

/** What the report reads, built from an account's connections (tests hand in fakes). */
export interface ReportSources {
  site?: string;
  google?: GoogleClient;
  gscSite?: string;
  gscProblem?: string;
  ga4PropertyId?: string;
  gaProblem?: string;
  instagram?: { client: GraphClient; igUserId: string; username: string };
  igProblem?: string;
}

export function sourcesFor(c: Connections, config: Pick<DashboardConfig, "google" | "meta">): ReportSources {
  const tools = accountToolConfig(c, config.google);
  const g = tools.google;
  const ig = instagramDeps(c, config.meta);
  return {
    site: c.site?.url,
    google: g.oauthClient,
    gscSite: g.config.gscSites[0],
    gscProblem: g.config.problems.searchConsole ?? (g.oauthClient && !g.config.gscSites[0] ? "No Search Console property is ticked for this account." : undefined),
    ga4PropertyId: g.config.ga4PropertyId,
    gaProblem: g.config.problems.analytics,
    instagram: ig.client && ig.igUserId ? { client: ig.client, igUserId: ig.igUserId, username: ig.username ?? ig.igUserId } : undefined,
    igProblem: ig.problem,
  };
}

export const addDays = (day: string, n: number): string => {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const today = (now: Date) => now.toISOString().slice(0, 10);

/** Two back-to-back 7-day windows ending `lagDays` before today (UTC). */
export function weeks(now: Date, lagDays: number) {
  const end = addDays(today(now), -lagDays);
  const start = addDays(end, -6);
  return { now: { start, end }, before: { start: addDays(start, -7), end: addDays(start, -1) } };
}

const shortDay = (day: string) => new Date(`${day}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
export const span = (r: { start: string; end: string }) => `${shortDay(r.start)} to ${shortDay(r.end)}`;

const message = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 300);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : null);

/** Search Console: clicks, impressions, CTR and position, plus the top queries. Its data is about 3 days behind. */
export async function searchConsoleSection(s: ReportSources, now: Date): Promise<ReportSection> {
  const title = "Search Console";
  if (!s.google || !s.gscSite) return { title, metrics: [], problem: s.gscProblem ?? "Google isn't connected." };
  const w = weeks(now, 3);
  const q = (r: { start: string; end: string }, dimensions: "query"[] = [], rowLimit = 1) =>
    searchAnalytics(s.google!, { site: s.gscSite!, startDate: r.start, endDate: r.end, dimensions, filters: [], searchType: "web", rowLimit, startRow: 0, dataState: "all" });
  try {
    const [a, b, top] = await Promise.all([q(w.now), q(w.before), q(w.now, ["query"], 5)]);
    const x = a.rows[0];
    const y = b.rows[0];
    return {
      title,
      subtitle: `${s.gscSite}, ${span(w.now)}`,
      metrics: [
        { label: "Clicks", now: x?.clicks ?? 0, before: y?.clicks ?? 0, kind: "count" },
        { label: "Impressions", now: x?.impressions ?? 0, before: y?.impressions ?? 0, kind: "count" },
        { label: "CTR", now: x ? x.ctr_percent : null, before: y ? y.ctr_percent : null, kind: "percent" },
        { label: "Average position", now: x ? x.position : null, before: y ? y.position : null, kind: "position" },
      ],
      lines: top.rows.length ? ["Top queries by clicks:", ...top.rows.map((r) => `"${searchText((r as Record<string, unknown>).query)}": ${r.clicks} clicks, position ${r.position}`)] : undefined,
    };
  } catch (e) {
    return { title, metrics: [], problem: message(e) };
  }
}

const GA_METRICS = [
  ["activeUsers", "Active users"],
  ["newUsers", "New users"],
  ["sessions", "Sessions"],
  ["screenPageViews", "Views"],
  ["keyEvents", "Key events"],
] as const;

/** GA4: users, sessions, views and key events. */
export async function analyticsSection(s: ReportSources, now: Date): Promise<ReportSection> {
  const title = "Google Analytics";
  if (!s.google || !s.ga4PropertyId) return { title, metrics: [], problem: s.gaProblem ?? "Google isn't connected." };
  const w = weeks(now, 1);
  const q = async (r: { start: string; end: string }) => {
    const res = await runReport(s.google!, s.ga4PropertyId!, {
      dateRanges: [{ startDate: r.start, endDate: r.end }],
      dimensions: [],
      metrics: GA_METRICS.map(([m]) => m),
      filters: [],
      limit: 1,
      offset: 0,
    });
    return (res.rows[0] ?? res.totals[0] ?? {}) as Record<string, unknown>;
  };
  try {
    const [a, b] = await Promise.all([q(w.now), q(w.before)]);
    return {
      title,
      subtitle: `property ${s.ga4PropertyId}, ${span(w.now)}`,
      metrics: GA_METRICS.map(([m, label]) => ({ label, now: num(a[m]) ?? 0, before: num(b[m]) ?? 0, kind: "count" as const })),
    };
  } catch (e) {
    return { title, metrics: [], problem: message(e) };
  }
}

const IG_METRICS = [
  ["reach", "Reach"],
  ["views", "Views"],
  ["accounts_engaged", "Accounts engaged"],
  ["total_interactions", "Interactions"],
  ["profile_links_taps", "Link taps"],
] as const;

/** Instagram: reach, views, engagement and followers. */
export async function instagramSection(s: ReportSources, now: Date): Promise<ReportSection> {
  const title = "Instagram";
  const ig = s.instagram;
  if (!ig) return { title, metrics: [], problem: s.igProblem ?? "Instagram isn't connected." };
  const w = weeks(now, 1);
  const q = async (r: { start: string; end: string }) => {
    const res = await ig.client.get<{ data?: { name: string; total_value?: { value: unknown } }[] }>(`/${ig.igUserId}/insights`, {
      metric: IG_METRICS.map(([m]) => m).join(","),
      period: "day",
      metric_type: "total_value",
      since: String(Math.floor(Date.parse(`${r.start}T00:00:00Z`) / 1000)),
      until: String(Math.floor(Date.parse(`${r.end}T23:59:59Z`) / 1000)),
    });
    return Object.fromEntries((res.data ?? []).map((m) => [m.name, num(m.total_value?.value)]));
  };
  try {
    const [a, b, profile] = await Promise.all([q(w.now), q(w.before), ig.client.get<{ followers_count?: number }>(`/${ig.igUserId}`, { fields: "followers_count" })]);
    return {
      title,
      subtitle: `@${ig.username}, ${span(w.now)}`,
      metrics: IG_METRICS.map(([m, label]) => ({ label, now: a[m] ?? null, before: b[m] ?? null, kind: "count" as const })),
      lines: typeof profile.followers_count === "number" ? [`Followers now: ${profile.followers_count.toLocaleString("en-US")}`] : undefined,
    };
  } catch (e) {
    return { title, metrics: [], problem: message(e) };
  }
}

export async function collectWeekly(s: ReportSources, now: Date = new Date()): Promise<WeeklyReport> {
  const sections = await Promise.all([searchConsoleSection(s, now), analyticsSection(s, now), instagramSection(s, now)]);
  return { site: s.site ? new URL(s.site).hostname : "your website", sections };
}

/**
 * A search query as shown in an email. Searchers type these, so anyone can put
 * text in them ("your site is suspended, visit …"): control characters and line
 * breaks go, the length is capped, and the caller quotes it as a search.
 */
export function searchText(v: unknown, max = 80): string {
  const t = String(v ?? "").replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, " ").replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}
