import { accountToolConfig, instagramDeps } from "../external/accountEnv.js";
import type { DashboardConfig } from "../external/config.js";
import type { Connections, ExternalStore } from "../external/store.js";
import { gbpClientFor, performance as gbpPerformance } from "../gbp/api.js";
import { runReport } from "../google/analytics.js";
import { searchAnalytics } from "../google/searchConsole.js";
import { BioStore } from "../linkbio/store.js";
import { RankStore } from "../ranks/store.js";
import type { FetchLike } from "../gate.js";

/**
 * Gathers one month of a workspace's numbers for its client report, from its
 * own connections only and only from free sources: Search Console, GA4,
 * Instagram insights, Business Profile performance, and the app's own rank
 * tracker and link-in-bio counts (already stored, so nothing is spent).
 * Each section says why it's empty instead of failing the whole report.
 */

export type MetricKind = "count" | "percent" | "position";

export interface Metric {
  label: string;
  now: number | null;
  before: number | null;
  kind: MetricKind;
}

export interface Table {
  title: string;
  columns: string[];
  rows: string[][];
}

export interface Section {
  title: string;
  subtitle?: string;
  metrics: Metric[];
  /** Daily values for a small bar chart. */
  daily?: { label: string; values: { day: string; value: number }[] };
  tables?: Table[];
  problem?: string;
}

export interface MonthlyReport {
  month: string;
  /** e.g. "November 2026". */
  monthName: string;
  range: { start: string; end: string };
  previous: { start: string; end: string };
  site: string | null;
  sections: Section[];
}

/** YYYY-MM for the last full month before `now` (UTC). */
export function lastMonth(now: Date): string {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
  return d.toISOString().slice(0, 7);
}

/** The first and last day of a month, and of the month before it. */
export function monthRange(month: string): { start: string; end: string; previous: { start: string; end: string }; name: string } {
  const [y, m] = month.split("-").map(Number);
  const start = new Date(Date.UTC(y, m - 1, 1));
  const end = new Date(Date.UTC(y, m, 0));
  const pStart = new Date(Date.UTC(y, m - 2, 1));
  const pEnd = new Date(Date.UTC(y, m - 1, 0));
  const day = (d: Date) => d.toISOString().slice(0, 10);
  return { start: day(start), end: day(end), previous: { start: day(pStart), end: day(pEnd) }, name: start.toLocaleDateString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" }) };
}

export const validMonth = (m: string | null | undefined): m is string => /^\d{4}-(0[1-9]|1[0-2])$/.test(m ?? "");

const message = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 300);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : null);
const dayList = (start: string, end: string) => {
  const out: string[] = [];
  for (let t = Date.parse(`${start}T00:00:00Z`); t <= Date.parse(`${end}T00:00:00Z`); t += 86_400_000) out.push(new Date(t).toISOString().slice(0, 10));
  return out;
};

export interface ReportDeps {
  store: ExternalStore;
  config: Pick<DashboardConfig, "google" | "meta">;
  fetch?: FetchLike;
}

async function searchConsole(c: Connections, deps: ReportDeps, r: MonthlyReport): Promise<Section> {
  const title = "Google Search";
  const g = accountToolConfig(c, deps.config.google).google;
  const site = g.config.gscSites[0];
  if (!g.oauthClient || !site) return { title, metrics: [], problem: g.config.problems.searchConsole ?? "No Search Console property is ticked for this account." };
  const q = (range: { start: string; end: string }, dimensions: ("query" | "page" | "date")[] = [], rowLimit = 1) =>
    searchAnalytics(g.oauthClient!, { site, startDate: range.start, endDate: range.end, dimensions, filters: [], searchType: "web", rowLimit, startRow: 0, dataState: "all" });
  try {
    const [a, b, queries, pages, days] = await Promise.all([q(r.range), q(r.previous), q(r.range, ["query"], 10), q(r.range, ["page"], 5), q(r.range, ["date"], 31)]);
    const x = a.rows[0];
    const y = b.rows[0];
    return {
      title,
      subtitle: site.replace(/^sc-domain:/, ""),
      metrics: [
        { label: "Clicks", now: x?.clicks ?? 0, before: y?.clicks ?? 0, kind: "count" },
        { label: "Impressions", now: x?.impressions ?? 0, before: y?.impressions ?? 0, kind: "count" },
        { label: "Click rate", now: x ? x.ctr_percent : null, before: y ? y.ctr_percent : null, kind: "percent" },
        { label: "Average position", now: x ? x.position : null, before: y ? y.position : null, kind: "position" },
      ],
      daily: { label: "Clicks per day", values: days.rows.map((d) => ({ day: String((d as Record<string, unknown>).date), value: d.clicks })) },
      tables: [
        { title: "Top searches", columns: ["Search", "Clicks", "Impressions", "Position"], rows: queries.rows.map((d) => [String((d as Record<string, unknown>).query ?? ""), String(d.clicks), String(d.impressions), String(d.position)]) },
        { title: "Top pages", columns: ["Page", "Clicks", "Impressions"], rows: pages.rows.map((d) => [String((d as Record<string, unknown>).page ?? "").replace(/^https?:\/\/(www\.)?/, ""), String(d.clicks), String(d.impressions)]) },
      ],
    };
  } catch (e) {
    return { title, metrics: [], problem: message(e) };
  }
}

const GA = [
  ["activeUsers", "Visitors"],
  ["newUsers", "New visitors"],
  ["sessions", "Visits"],
  ["screenPageViews", "Page views"],
  ["keyEvents", "Key events"],
] as const;

async function analytics(c: Connections, deps: ReportDeps, r: MonthlyReport): Promise<Section> {
  const title = "Website visitors";
  const g = accountToolConfig(c, deps.config.google).google;
  const prop = g.config.ga4PropertyId;
  if (!g.oauthClient || !prop) return { title, metrics: [], problem: g.config.problems.analytics ?? "No GA4 property is set for this account." };
  const q = async (range: { start: string; end: string }) => {
    const res = await runReport(g.oauthClient!, prop, { dateRanges: [{ startDate: range.start, endDate: range.end }], dimensions: [], metrics: GA.map(([m]) => m), filters: [], limit: 1, offset: 0 });
    return (res.rows[0] ?? res.totals[0] ?? {}) as Record<string, unknown>;
  };
  try {
    const [a, b, src] = await Promise.all([
      q(r.range),
      q(r.previous),
      runReport(g.oauthClient, prop, { dateRanges: [{ startDate: r.range.start, endDate: r.range.end }], dimensions: ["sessionDefaultChannelGroup"], metrics: ["sessions"], filters: [], limit: 6, offset: 0 }),
    ]);
    return {
      title,
      subtitle: `Google Analytics property ${prop.replace(/^properties\//, "")}`,
      metrics: GA.map(([m, label]) => ({ label, now: num(a[m]) ?? 0, before: num(b[m]) ?? 0, kind: "count" as const })),
      tables: [
        {
          title: "Where visits came from",
          columns: ["Channel", "Visits"],
          rows: (src.rows as Record<string, unknown>[]).map((row) => [String(row.sessionDefaultChannelGroup ?? ""), String(num(row.sessions) ?? 0)]),
        },
      ],
    };
  } catch (e) {
    return { title, metrics: [], problem: message(e) };
  }
}

const IG = [
  ["reach", "Accounts reached"],
  ["views", "Views"],
  ["accounts_engaged", "Accounts engaged"],
  ["total_interactions", "Interactions"],
  ["profile_links_taps", "Link taps"],
] as const;

async function instagram(c: Connections, deps: ReportDeps, r: MonthlyReport): Promise<Section> {
  const title = "Instagram";
  const ig = instagramDeps(c, deps.config.meta);
  if (ig.problem || !ig.client || !ig.igUserId) return { title, metrics: [], problem: ig.problem ?? "Instagram isn't connected for this account." };
  const client = ig.client;
  const id = ig.igUserId;
  // Instagram gives account insights for at most 30 days per call, so a month is read in two parts and added up.
  const totals = async (range: { start: string; end: string }) => {
    const days = dayList(range.start, range.end);
    const parts = [days.slice(0, 15), days.slice(15)].filter((p) => p.length);
    const sums: Record<string, number | null> = {};
    for (const p of parts) {
      const res = await client.get<{ data?: { name: string; total_value?: { value: unknown } }[] }>(`/${id}/insights`, {
        metric: IG.map(([m]) => m).join(","),
        period: "day",
        metric_type: "total_value",
        since: String(Math.floor(Date.parse(`${p[0]}T00:00:00Z`) / 1000)),
        until: String(Math.floor(Date.parse(`${p[p.length - 1]}T23:59:59Z`) / 1000)),
      });
      for (const m of res.data ?? []) {
        const v = num(m.total_value?.value);
        // Reach and accounts engaged count people once per call, so adding two halves overcounts a little; the report says so.
        if (v !== null) sums[m.name] = (sums[m.name] ?? 0) + v;
      }
    }
    return sums;
  };
  try {
    const [a, b, profile, media] = await Promise.all([
      totals(r.range),
      totals(r.previous),
      client.get<{ followers_count?: number; username?: string }>(`/${id}`, { fields: "followers_count,username" }),
      client.get<{ data?: { caption?: string; timestamp?: string; like_count?: number; comments_count?: number; media_product_type?: string; permalink?: string }[] }>(`/${id}/media`, {
        fields: "caption,timestamp,like_count,comments_count,media_product_type,permalink",
        limit: "50",
      }),
    ]);
    const inMonth = (media.data ?? []).filter((m) => m.timestamp && m.timestamp.slice(0, 10) >= r.range.start && m.timestamp.slice(0, 10) <= r.range.end);
    const top = [...inMonth].sort((x, y) => (y.like_count ?? 0) + (y.comments_count ?? 0) - ((x.like_count ?? 0) + (x.comments_count ?? 0))).slice(0, 5);
    return {
      title,
      subtitle: `@${profile.username ?? ig.username ?? id}${typeof profile.followers_count === "number" ? `, ${profile.followers_count.toLocaleString("en-US")} followers now` : ""}`,
      metrics: [...IG.map(([m, label]) => ({ label, now: a[m] ?? null, before: b[m] ?? null, kind: "count" as const })), { label: "Posts", now: inMonth.length, before: null, kind: "count" as const }],
      tables: top.length
        ? [
            {
              title: "Top posts this month",
              columns: ["Post", "Type", "Likes", "Comments"],
              rows: top.map((m) => [(m.caption ?? "(no caption)").replace(/\s+/g, " ").slice(0, 70), (m.media_product_type ?? "").toLowerCase(), String(m.like_count ?? 0), String(m.comments_count ?? 0)]),
            },
          ]
        : undefined,
    };
  } catch (e) {
    return { title, metrics: [], problem: message(e) };
  }
}

async function business(c: Connections, deps: ReportDeps, r: MonthlyReport): Promise<Section | null> {
  if (!c.gbp) return null;
  const title = "Google Business Profile";
  const client = gbpClientFor(c.gbp, deps.config, deps.fetch);
  if (!client || !c.gbp.location) return { title, metrics: [], problem: "Pick the Business Profile location to report on (Growth > Business Profile)." };
  try {
    const [a, b] = await Promise.all([gbpPerformance(client, c.gbp.location, r.range.start, r.range.end), gbpPerformance(client, c.gbp.location, r.previous.start, r.previous.end)]);
    const total = (rows: { metric: string; total: number }[], names: string[]) => rows.filter((x) => names.includes(x.metric)).reduce((t, x) => t + x.total, 0);
    const views = ["BUSINESS_IMPRESSIONS_MOBILE_SEARCH", "BUSINESS_IMPRESSIONS_DESKTOP_SEARCH", "BUSINESS_IMPRESSIONS_MOBILE_MAPS", "BUSINESS_IMPRESSIONS_DESKTOP_MAPS"];
    const pick = (m: string) => ({ now: total(a, [m]), before: total(b, [m]) });
    return {
      title,
      subtitle: c.gbp.locations.find((l) => l.name === c.gbp?.location)?.title,
      metrics: [
        { label: "Profile views", now: total(a, views), before: total(b, views), kind: "count" },
        { label: "Website clicks", ...pick("WEBSITE_CLICKS"), kind: "count" },
        { label: "Calls", ...pick("CALL_CLICKS"), kind: "count" },
        { label: "Directions", ...pick("BUSINESS_DIRECTION_REQUESTS"), kind: "count" },
      ],
    };
  } catch (e) {
    return { title, metrics: [], problem: message(e) };
  }
}

async function ranks(accountId: string, deps: ReportDeps, r: MonthlyReport): Promise<Section | null> {
  const store = new RankStore(deps.store);
  const list = await store.keywords(accountId);
  if (!list.length) return null;
  const rows: string[][] = [];
  let up = 0;
  let down = 0;
  let top10 = 0;
  for (const k of list.slice(0, 25)) {
    const days = Math.ceil((Date.now() - Date.parse(`${r.previous.end}T00:00:00Z`)) / 86_400_000) + 1;
    const h = await store.history(accountId, k.id, Math.min(730, Math.max(1, days)));
    const end = [...h].reverse().find((p) => p.day <= r.range.end);
    const start = [...h].reverse().find((p) => p.day <= r.previous.end) ?? h.find((p) => p.day >= r.range.start);
    const pos = (p?: { position: number | null }) => (p ? (p.position ?? k.depth + 1) : null);
    const ch = pos(start) !== null && pos(end) !== null ? pos(start)! - pos(end)! : null;
    if (ch !== null && ch > 0) up++;
    if (ch !== null && ch < 0) down++;
    if (end?.position && end.position <= 10) top10++;
    rows.push([k.keyword, end ? (end.position === null ? `not in top ${k.depth}` : String(end.position)) : "–", ch === null || ch === 0 ? "–" : ch > 0 ? `up ${ch}` : `down ${-ch}`]);
  }
  return {
    title: "Keyword rankings",
    subtitle: `${list.length} keyword${list.length === 1 ? "" : "s"} tracked on Google`,
    metrics: [
      { label: "In the top 10", now: top10, before: null, kind: "count" },
      { label: "Moved up", now: up, before: null, kind: "count" },
      { label: "Moved down", now: down, before: null, kind: "count" },
    ],
    tables: [{ title: "Positions at the end of the month", columns: ["Keyword", "Position", "Change in the month"], rows }],
  };
}

async function linkInBio(accountId: string, deps: ReportDeps, r: MonthlyReport): Promise<Section | null> {
  const bio = new BioStore(deps.store);
  const page = await bio.page(accountId);
  if (!page) return null;
  const days = Math.ceil((Date.now() - Date.parse(`${r.previous.start}T00:00:00Z`)) / 86_400_000) + 1;
  const s = await bio.stats(accountId, Math.min(365, days));
  const sum = (from: string, to: string, k: "views" | "clicks") => s.daily.filter((d) => d.day >= from && d.day <= to).reduce((t, d) => t + d[k], 0);
  return {
    title: "Link-in-bio page",
    subtitle: `@${page.handle}`,
    metrics: [
      { label: "Page views", now: sum(r.range.start, r.range.end, "views"), before: sum(r.previous.start, r.previous.end, "views"), kind: "count" },
      { label: "Link clicks", now: sum(r.range.start, r.range.end, "clicks"), before: sum(r.previous.start, r.previous.end, "clicks"), kind: "count" },
    ],
  };
}

/** One month's report for a workspace. */
export async function collectMonthly(accountId: string, month: string, deps: ReportDeps): Promise<MonthlyReport> {
  const m = monthRange(month);
  const c = await deps.store.connections(accountId);
  const report: MonthlyReport = { month, monthName: m.name, range: { start: m.start, end: m.end }, previous: m.previous, site: c.site ? new URL(c.site.url).hostname : null, sections: [] };
  const all = await Promise.all([searchConsole(c, deps, report), analytics(c, deps, report), instagram(c, deps, report), business(c, deps, report), ranks(accountId, deps, report), linkInBio(accountId, deps, report)]);
  report.sections = all.filter((s): s is Section => s !== null);
  return report;
}
