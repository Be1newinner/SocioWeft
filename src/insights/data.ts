import { conversionReport, instagramLookup } from "../attribution/report.js";
import { buildReport } from "../aivis/report.js";
import { AiVisibilityStore } from "../aivis/store.js";
import { CompetitorStore } from "../competitors/store.js";
import { summarizeAll, summarySince } from "../competitors/summary.js";
import { accountToolConfig } from "../external/accountEnv.js";
import type { DashboardConfig } from "../external/config.js";
import type { Connections, Db, ExternalStore } from "../external/store.js";
import { runReport } from "../google/analytics.js";
import { searchAnalytics } from "../google/searchConsole.js";
import { sourcesFor, type ReportSources } from "../reports/collect.js";
import { aggregateSearchRows, bingDate, callBing, type BingSignIn } from "../seo/bing.js";
import { defaultHttp, type SeoHttp } from "../seo/http.js";
import { queryCrux } from "../seo/pagespeed.js";
import { addDays, chunks, eachDay, type Range, type RangeChoice } from "./range.js";

/**
 * The numbers behind the Dashboard and the Reports page, read from each
 * account's own connections only (never another account's or the server's).
 * Only free sources are called: Search Console, GA4, Bing, the Chrome UX
 * Report, Instagram insights, and this app's own tables (automations, AI
 * visibility, competitors). Nothing here spends DataForSEO credit.
 *
 * Results are cached per account for CACHE_MINUTES in mcpx_insights_cache, so
 * opening the dashboard again doesn't call every service again.
 */

export const CACHE_MINUTES = 30;
/** Each source gets this long before it's shown as "didn't answer in time". */
export const SOURCE_TIMEOUT_MS = 20_000;

export const INSIGHTS_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS mcpx_insights_cache (
    account_id  TEXT NOT NULL,
    key         TEXT NOT NULL,
    data        TEXT NOT NULL,
    expires_at  TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (account_id, key)
  )`,
];

/** A source that isn't connected says how to connect it; one that failed says why. */
export interface Missing {
  problem?: string;
  error?: string;
}

export interface Daily {
  day: string;
  [metric: string]: number | string;
}

export interface GscData extends Missing {
  site?: string;
  range?: Range;
  totals?: { clicks: number; impressions: number; ctr: number | null; position: number | null };
  prevTotals?: { clicks: number; impressions: number; ctr: number | null; position: number | null } | null;
  daily?: { day: string; clicks: number; impressions: number }[];
  prevDaily?: { day: string; clicks: number; impressions: number }[];
  queries?: { query: string; clicks: number; impressions: number; ctr: number; position: number }[];
  pages?: { page: string; clicks: number; impressions: number; ctr: number; position: number }[];
}

export interface GaData extends Missing {
  property?: string;
  range?: Range;
  totals?: Record<string, number>;
  prevTotals?: Record<string, number> | null;
  daily?: { day: string; sessions: number; keyEvents: number; activeUsers: number }[];
  prevDaily?: { day: string; sessions: number; keyEvents: number; activeUsers: number }[];
  channels?: { channel: string; sessions: number; activeUsers: number; keyEvents: number; revenue: number }[];
  pages?: { page: string; sessions: number; keyEvents: number }[];
  events?: { event: string; count: number }[];
}

export interface BingData extends Missing {
  site?: string;
  totals?: { clicks: number; impressions: number };
  prevTotals?: { clicks: number; impressions: number } | null;
  daily?: { day: string; clicks: number; impressions: number }[];
  queries?: { query: string; clicks: number; impressions: number; ctr: number | null; position: number | null }[];
}

export interface CruxData extends Missing {
  origin?: string;
  period?: { from: string | null; to: string | null };
  p75?: Record<string, number | null>;
  note?: string;
}

export interface IgData extends Missing {
  username?: string;
  range?: Range;
  followers?: number | null;
  totals?: Record<string, number | null>;
  prevTotals?: Record<string, number | null> | null;
  daily?: { day: string; reach: number | null }[];
  prevDaily?: { day: string; reach: number | null }[];
  posts?: { id: string; when: string; type: string; caption: string; permalink: string | null; likes: number | null; comments: number | null; reach: number | null }[];
  stories?: { id: string; when: string; type: string; permalink: string | null; reach: number | null; replies: number | null }[];
}

export interface AutomationData extends Missing {
  totals?: { triggered: number; openings: number; links: number; collected: number; clicks: number; failed: number };
  prevTotals?: { triggered: number; openings: number; links: number; collected: number; clicks: number; failed: number } | null;
  daily?: { day: string; links: number; clicks: number }[];
  rules?: { name: string; triggered: number; links: number; clicks: number }[];
}

export interface ConversionData extends Missing {
  totals?: { sessions: number; key_events: number; revenue: number };
  posts?: { media_id: string; caption: string | null; permalink: string | null; sessions: number; key_events: number; revenue: number }[];
  sources?: { medium: string; label: string; sessions: number; key_events: number; revenue: number }[];
}

export interface AivisData extends Missing {
  enabled?: boolean;
  prompts?: number;
  mentionRate?: number | null;
  prevMentionRate?: number | null;
  citedRate?: number | null;
  avgPosition?: number | null;
  byDay?: { day: string; rate: number | null }[];
  shareOfVoice?: { name: string; you: boolean; rate: number | null }[];
  promptRows?: { text: string; answers: number; rate: number | null }[];
}

export interface CompetitorData extends Missing {
  rows?: { username: string; followers: number | null; followers7d: number | null; followers30d: number | null; engagementRate: number | null; posts30d: number | null }[];
}

export interface InsightsData {
  generatedAt: string;
  range: { main: Range; gsc: Range; compare: boolean };
  gsc: GscData;
  ga: GaData;
  bing?: BingData;
  crux?: CruxData;
  instagram: IgData;
  automation: AutomationData;
  conversions?: ConversionData;
  aivis: AivisData;
  competitors: CompetitorData;
}

export interface InsightsDeps {
  store: ExternalStore;
  config: Pick<DashboardConfig, "google" | "meta">;
  accountId: string;
  /** Tests replace the outside calls. */
  sources?: ReportSources;
  http?: SeoHttp;
  now?: Date;
}

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e)).replace(/\s+/g, " ").slice(0, 240);
const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : 0);

function withTimeout<T extends Missing>(p: Promise<T>, label: string): Promise<T> {
  return Promise.race([
    p.catch((e) => ({ error: msg(e) }) as T),
    new Promise<T>((resolve) => setTimeout(() => resolve({ error: `${label} didn't answer in time. Try Refresh in a minute.` } as T), SOURCE_TIMEOUT_MS).unref?.()),
  ]);
}

// ---------- Search Console ----------
async function gsc(s: ReportSources, r: RangeChoice, detail: boolean): Promise<GscData> {
  if (!s.google || !s.gscSite) return { problem: s.gscProblem ?? "Connect Google to see Search Console." };
  const q = (range: Range, dimensions: ("date" | "query" | "page")[], rowLimit: number) =>
    searchAnalytics(s.google!, { site: s.gscSite!, startDate: range.start, endDate: range.end, dimensions, filters: [], searchType: "web", rowLimit, startRow: 0, dataState: "all" });
  const prev = r.prev(r.gsc);
  const [total, daily, ptotal, pdaily, queries, pages] = await Promise.all([
    q(r.gsc, [], 1),
    q(r.gsc, ["date"], 1000),
    r.compare ? q(prev, [], 1) : null,
    r.compare ? q(prev, ["date"], 1000) : null,
    detail ? q(r.gsc, ["query"], 50) : null,
    detail ? q(r.gsc, ["page"], 50) : null,
  ]);
  const tot = (res: Awaited<ReturnType<typeof q>> | null) => {
    const x = res?.rows[0];
    return { clicks: x?.clicks ?? 0, impressions: x?.impressions ?? 0, ctr: x ? x.ctr_percent : null, position: x ? x.position : null };
  };
  const byDay = (res: Awaited<ReturnType<typeof q>> | null, range: Range) => {
    const m = new Map((res?.rows ?? []).map((row) => [String((row as Record<string, unknown>).date), row]));
    return eachDay(range).map((day) => ({ day, clicks: m.get(day)?.clicks ?? 0, impressions: m.get(day)?.impressions ?? 0 }));
  };
  return {
    site: s.gscSite,
    range: r.gsc,
    totals: tot(total),
    prevTotals: r.compare ? tot(ptotal) : null,
    daily: byDay(daily, r.gsc),
    prevDaily: r.compare ? byDay(pdaily, prev) : undefined,
    queries: queries?.rows.map((row) => ({ query: String((row as Record<string, unknown>).query), clicks: row.clicks, impressions: row.impressions, ctr: row.ctr_percent, position: row.position })),
    pages: pages?.rows.map((row) => ({ page: String((row as Record<string, unknown>).page), clicks: row.clicks, impressions: row.impressions, ctr: row.ctr_percent, position: row.position })),
  };
}

// ---------- GA4 ----------
const GA_TOTALS = ["activeUsers", "newUsers", "sessions", "engagedSessions", "screenPageViews", "keyEvents", "totalRevenue"];

async function ga(s: ReportSources, r: RangeChoice, detail: boolean): Promise<GaData> {
  if (!s.google || !s.ga4PropertyId) return { problem: s.gaProblem ?? "Connect Google and set a GA4 property to see Analytics." };
  const report = (range: Range, dimensions: string[], metrics: string[], limit: number, orderBy?: string) =>
    runReport(s.google!, s.ga4PropertyId!, { dateRanges: [{ startDate: range.start, endDate: range.end }], dimensions, metrics, filters: [], limit, offset: 0, ...(orderBy ? { orderBy: { field: orderBy, desc: true } } : {}) });
  const prev = r.prev(r.main);
  const dailyMetrics = ["sessions", "keyEvents", "activeUsers"];
  const [total, daily, ptotal, pdaily, channels, pages, events] = await Promise.all([
    report(r.main, [], GA_TOTALS, 1),
    report(r.main, ["date"], dailyMetrics, 400),
    r.compare ? report(prev, [], GA_TOTALS, 1) : null,
    r.compare ? report(prev, ["date"], dailyMetrics, 400) : null,
    detail ? report(r.main, ["sessionDefaultChannelGroup"], ["sessions", "activeUsers", "keyEvents", "totalRevenue"], 20, "sessions") : null,
    detail ? report(r.main, ["landingPagePlusQueryString"], ["sessions", "keyEvents"], 25, "sessions") : null,
    detail ? report(r.main, ["eventName"], ["keyEvents"], 25, "keyEvents") : null,
  ]);
  const tot = (res: Awaited<ReturnType<typeof report>> | null) => {
    const row = (res?.rows[0] ?? res?.totals[0] ?? {}) as Record<string, unknown>;
    return Object.fromEntries(GA_TOTALS.map((m) => [m, n(row[m])]));
  };
  const byDay = (res: Awaited<ReturnType<typeof report>> | null, range: Range) => {
    const m = new Map(((res?.rows ?? []) as Record<string, unknown>[]).map((row) => [String(row.date).replace(/^(\d{4})(\d{2})(\d{2})$/, "$1-$2-$3"), row]));
    return eachDay(range).map((day) => ({ day, sessions: n(m.get(day)?.sessions), keyEvents: n(m.get(day)?.keyEvents), activeUsers: n(m.get(day)?.activeUsers) }));
  };
  const rows = (res: Awaited<ReturnType<typeof report>> | null) => (res?.rows ?? []) as Record<string, unknown>[];
  return {
    property: s.ga4PropertyId,
    range: r.main,
    totals: tot(total),
    prevTotals: r.compare ? tot(ptotal) : null,
    daily: byDay(daily, r.main),
    prevDaily: r.compare ? byDay(pdaily, prev) : undefined,
    channels: detail ? rows(channels).map((x) => ({ channel: String(x.sessionDefaultChannelGroup ?? "(other)"), sessions: n(x.sessions), activeUsers: n(x.activeUsers), keyEvents: n(x.keyEvents), revenue: n(x.totalRevenue) })) : undefined,
    pages: detail ? rows(pages).map((x) => ({ page: String(x.landingPagePlusQueryString ?? "(not set)"), sessions: n(x.sessions), keyEvents: n(x.keyEvents) })) : undefined,
    events: detail ? rows(events).filter((x) => n(x.keyEvents) > 0).map((x) => ({ event: String(x.eventName), count: n(x.keyEvents) })) : undefined,
  };
}

// ---------- Bing ----------
async function bing(c: Connections, r: RangeChoice, http: SeoHttp): Promise<BingData> {
  if (!c.bing) return { problem: "Add a Bing Webmaster Tools API key in Settings to see Bing." };
  const seo = accountToolConfig(c, null).seo;
  const signIn: BingSignIn | null = seo.bingOAuth ? { kind: "oauth", creds: seo.bingOAuth } : seo.bingKey ? { kind: "api_key", key: seo.bingKey } : null;
  if (!signIn) return { problem: "Add a Bing Webmaster Tools API key in Settings to see Bing." };
  const site = { siteUrl: seo.bingSiteUrl };
  const prev = r.prev(r.main);
  const [traffic, queries] = await Promise.all([callBing(http, signIn, "GetRankAndTrafficStats", site), callBing(http, signIn, "GetQueryStats", site)]);
  const days = (((traffic as Record<string, unknown>[]) ?? []).map((x) => ({ day: bingDate(x.Date), clicks: n(x.Clicks), impressions: n(x.Impressions) })).filter((x) => x.day) as { day: string; clicks: number; impressions: number }[]).sort((a, b) => a.day.localeCompare(b.day));
  const sum = (range: Range) => days.filter((d) => d.day >= range.start && d.day <= range.end).reduce((t, d) => ({ clicks: t.clicks + d.clicks, impressions: t.impressions + d.impressions }), { clicks: 0, impressions: 0 });
  return {
    site: seo.bingSiteUrl,
    totals: sum(r.main),
    prevTotals: r.compare ? sum(prev) : null,
    daily: days.filter((d) => d.day >= r.main.start && d.day <= r.main.end),
    queries: aggregateSearchRows((queries as Record<string, unknown>[]) ?? [], r.main.start)
      .slice(0, 50)
      .map((q) => ({ query: q.key, clicks: q.clicks, impressions: q.impressions, ctr: q.ctr, position: q.avg_impression_position })),
  };
}

// ---------- Chrome UX Report (real-user Core Web Vitals) ----------
async function crux(c: Connections, http: SeoHttp): Promise<CruxData> {
  if (!c.site) return { problem: "Set your website in Settings." };
  if (!c.pagespeed?.apiKey) return { problem: "Add a Google API key under Settings > PageSpeed to see real-user speed." };
  const origin = new URL(c.site.url).origin;
  const res = (await queryCrux(http, c.pagespeed.apiKey, { origin, formFactor: "PHONE", history: false })) as { data?: null; note?: string; period?: { from: string | null; to: string | null }; p75?: Record<string, number | null> };
  if (res.data === null) return { origin, note: res.note };
  return { origin, period: res.period, p75: res.p75 };
}

// ---------- Instagram ----------
const IG_SUMS = ["views", "total_interactions", "profile_links_taps"] as const;

async function instagram(s: ReportSources, r: RangeChoice, detail: boolean): Promise<IgData> {
  const ig = s.instagram;
  if (!ig) return { problem: s.igProblem ?? "Connect Instagram to see your account's numbers." };
  const ts = (day: string, end = false) => String(Math.floor(Date.parse(`${day}T${end ? "23:59:59" : "00:00:00"}Z`) / 1000));
  type Insight = { name: string; total_value?: { value: unknown }; values?: { value: unknown; end_time: string }[] };
  const reachDaily = async (range: Range) => {
    const out = new Map<string, number>();
    for (const part of chunks(range, 30)) {
      const res = await ig.client.get<{ data?: Insight[] }>(`/${ig.igUserId}/insights`, { metric: "reach", period: "day", since: ts(part.start), until: ts(addDays(part.end, 1)) });
      for (const v of res.data?.[0]?.values ?? []) out.set(addDays(v.end_time.slice(0, 10), -1), n(v.value));
    }
    return eachDay(range).map((day) => ({ day, reach: out.has(day) ? out.get(day)! : null }));
  };
  const sums = async (range: Range) => {
    const t: Record<string, number | null> = Object.fromEntries(IG_SUMS.map((m) => [m, 0]));
    for (const part of chunks(range, 30)) {
      const res = await ig.client.get<{ data?: Insight[] }>(`/${ig.igUserId}/insights`, { metric: IG_SUMS.join(","), period: "day", metric_type: "total_value", since: ts(part.start), until: ts(part.end, true) });
      for (const m of res.data ?? []) if (m.name in t) t[m.name] = (t[m.name] ?? 0) + n(m.total_value?.value);
    }
    return t;
  };
  const prev = r.prev(r.main);
  const [daily, prevDaily, totals, prevTotals, profile] = await Promise.all([
    reachDaily(r.main),
    r.compare ? reachDaily(prev) : null,
    sums(r.main),
    r.compare ? sums(prev) : null,
    ig.client.get<{ followers_count?: number }>(`/${ig.igUserId}`, { fields: "followers_count" }),
  ]);
  const addReach = (d: { reach: number | null }[]) => d.reduce((t, x) => t + (x.reach ?? 0), 0);
  const out: IgData = {
    username: ig.username,
    range: r.main,
    followers: typeof profile.followers_count === "number" ? profile.followers_count : null,
    totals: { reach: addReach(daily), ...totals },
    prevTotals: prevTotals && prevDaily ? { reach: addReach(prevDaily), ...prevTotals } : null,
    daily,
    prevDaily: prevDaily ?? undefined,
  };
  if (!detail) return out;
  type Media = { id: string; caption?: string; media_type?: string; media_product_type?: string; permalink?: string; timestamp?: string; like_count?: number; comments_count?: number };
  const media = await ig.client.get<{ data?: Media[] }>(`/${ig.igUserId}/media`, { fields: "id,caption,media_type,media_product_type,permalink,timestamp,like_count,comments_count", limit: "50" });
  const inRange = (media.data ?? []).filter((m) => m.timestamp && m.timestamp.slice(0, 10) >= r.main.start && m.timestamp.slice(0, 10) <= r.main.end);
  const top = [...inRange].sort((a, b) => n(b.like_count) + n(b.comments_count) - (n(a.like_count) + n(a.comments_count))).slice(0, 12);
  const reach = async (id: string) => {
    try {
      const res = await ig.client.get<{ data?: Insight[] }>(`/${id}/insights`, { metric: "reach" });
      return n(res.data?.[0]?.values?.[0]?.value ?? res.data?.[0]?.total_value?.value);
    } catch {
      return null;
    }
  };
  const reaches = await Promise.all(top.map((m) => reach(m.id)));
  out.posts = top.map((m, i) => ({
    id: m.id,
    when: m.timestamp!,
    type: m.media_product_type === "REELS" ? "Reel" : m.media_type === "CAROUSEL_ALBUM" ? "Carousel" : m.media_type === "VIDEO" ? "Video" : "Photo",
    caption: (m.caption ?? "").replace(/\s+/g, " ").slice(0, 120),
    permalink: m.permalink ?? null,
    likes: m.like_count ?? null,
    comments: m.comments_count ?? null,
    reach: reaches[i],
  }));
  try {
    const stories = await ig.client.get<{ data?: Media[] }>(`/${ig.igUserId}/stories`, { fields: "id,media_type,permalink,timestamp" });
    const list = (stories.data ?? []).slice(0, 10);
    const ins = await Promise.all(
      list.map(async (st) => {
        try {
          const res = await ig.client.get<{ data?: Insight[] }>(`/${st.id}/insights`, { metric: "reach,replies" });
          const get = (k: string) => {
            const m = res.data?.find((x) => x.name === k);
            return m ? n(m.values?.[0]?.value ?? m.total_value?.value) : null;
          };
          return { reach: get("reach"), replies: get("replies") };
        } catch {
          return { reach: null, replies: null };
        }
      }),
    );
    out.stories = list.map((st, i) => ({ id: st.id, when: st.timestamp ?? "", type: st.media_type === "VIDEO" ? "Video" : "Photo", permalink: st.permalink ?? null, ...ins[i] }));
  } catch {
    out.stories = [];
  }
  return out;
}

// ---------- Automations (this app's own tables) ----------
async function automation(store: ExternalStore, accountId: string, r: RangeChoice, igUserId: string | undefined): Promise<AutomationData> {
  if (!igUserId) return { problem: "Connect Instagram and set up a comment-to-DM automation to see it here." };
  const q = store.parts().query;
  const counts = async (range: Range) => {
    const from = `${range.start}T00:00:00.000Z`;
    const to = `${addDays(range.end, 1)}T00:00:00.000Z`;
    const sends = await q<{ step: string; status: string; at: unknown }>(`SELECT step, status, at FROM mcpx_ig_sends WHERE account_id = $1 AND at >= $2 AND at < $3`, [accountId, from, to]);
    const clicks = await q<{ clicked_at: unknown }>(`SELECT clicked_at FROM mcpx_ig_links WHERE account_id = $1 AND clicked_at >= $2 AND clicked_at < $3`, [accountId, from, to]);
    const t = { triggered: 0, openings: 0, links: 0, collected: 0, clicks: clicks.length, failed: 0 };
    const byDay = new Map(eachDay(range).map((d) => [d, { links: 0, clicks: 0 }]));
    for (const s of sends) {
      if (s.status === "failed") t.failed++;
      if (s.step === "trigger") t.triggered++;
      if (s.status !== "sent") continue;
      if (s.step === "opening_dm") t.openings++;
      if (s.step === "answer") t.collected++;
      if (s.step === "link_dm") {
        t.links++;
        const d = byDay.get(new Date(s.at as string).toISOString().slice(0, 10));
        if (d) d.links++;
      }
    }
    for (const c of clicks) {
      const d = byDay.get(new Date(c.clicked_at as string).toISOString().slice(0, 10));
      if (d) d.clicks++;
    }
    return { t, daily: [...byDay].map(([day, v]) => ({ day, ...v })) };
  };
  const now = await counts(r.main);
  const before = r.compare ? await counts(r.prev(r.main)) : null;
  const rules = await q<{ id: string; name: string }>(`SELECT id, name FROM mcpx_ig_rules WHERE account_id = $1`, [accountId]);
  const from = `${r.main.start}T00:00:00.000Z`;
  const to = `${addDays(r.main.end, 1)}T00:00:00.000Z`;
  const perRule = await q<{ rule_id: string; step: string; status: string }>(`SELECT rule_id, step, status FROM mcpx_ig_sends WHERE account_id = $1 AND at >= $2 AND at < $3 AND rule_id IS NOT NULL`, [accountId, from, to]);
  const ruleClicks = await q<{ rule_id: string }>(`SELECT rule_id FROM mcpx_ig_links WHERE account_id = $1 AND clicked_at >= $2 AND clicked_at < $3`, [accountId, from, to]);
  return {
    totals: now.t,
    prevTotals: before?.t ?? null,
    daily: now.daily,
    rules: rules
      .map((rule) => ({
        name: rule.name,
        triggered: perRule.filter((x) => x.rule_id === rule.id && x.step === "trigger").length,
        links: perRule.filter((x) => x.rule_id === rule.id && x.step === "link_dm" && x.status === "sent").length,
        clicks: ruleClicks.filter((x) => x.rule_id === rule.id).length,
      }))
      .sort((a, b) => b.triggered - a.triggered),
  };
}

// ---------- Post conversions ----------
async function conversions(s: ReportSources, r: RangeChoice): Promise<ConversionData> {
  if (!s.google || !s.ga4PropertyId) return { problem: s.gaProblem ?? "Connect Google and set a GA4 property to see which posts lead to sales." };
  const ig = s.instagram ? instagramLookup(s.instagram.client, s.instagram.igUserId) : undefined;
  const rep = await conversionReport(s.google, s.ga4PropertyId, { startDate: r.main.start, endDate: r.main.end, scope: "session", reachFor: 0, limit: 10 }, ig);
  const t = rep.totals.instagram;
  return {
    totals: { sessions: t.sessions, key_events: t.key_events, revenue: t.revenue },
    posts: rep.by_post.map((p) => {
      const x = p as typeof p & { caption?: string; permalink?: string };
      return { media_id: p.media_id, caption: x.caption ? x.caption.replace(/\s+/g, " ").slice(0, 100) : null, permalink: x.permalink ?? null, sessions: p.sessions, key_events: p.key_events, revenue: p.revenue };
    }),
    sources: rep.by_source.map((x) => ({ medium: x.medium, label: x.label ?? x.rule_id ?? x.link_id ?? "", sessions: x.sessions, key_events: x.key_events, revenue: x.revenue })),
  };
}

// ---------- AI visibility ----------
async function aivis(store: ExternalStore, accountId: string, r: RangeChoice, now: Date): Promise<AivisData> {
  const aiv = new AiVisibilityStore(store, () => now);
  const [settings, prompts] = await Promise.all([aiv.settings(accountId), aiv.prompts(accountId)]);
  if (!prompts.length) return { problem: "Add the questions your buyers ask on the AI visibility page to track how often AI answers name you." };
  const prev = r.prev(r.main);
  const checks = await aiv.checks(accountId, r.compare ? prev.start : r.main.start);
  const inMain = checks.filter((c) => c.day >= r.main.start && c.day <= r.main.end);
  const inPrev = checks.filter((c) => c.day >= prev.start && c.day <= prev.end);
  const rep = buildReport(inMain, prompts, settings, r.main.start, r.compare && inPrev.length ? inPrev : null);
  return {
    enabled: settings.enabled,
    prompts: prompts.length,
    mentionRate: rep.totals.mention_rate_pct,
    prevMentionRate: rep.previous?.mention_rate_pct ?? null,
    citedRate: rep.totals.cited_rate_pct,
    avgPosition: rep.totals.avg_position,
    byDay: rep.by_day.map((d) => ({ day: d.day, rate: d.mention_rate_pct })),
    shareOfVoice: rep.share_of_voice.map((x) => ({ name: x.name, you: x.you, rate: x.mention_rate_pct })),
    promptRows: rep.prompts.map((p) => ({ text: p.text, answers: p.answers, rate: p.mention_rate_pct })),
  };
}

// ---------- Competitors ----------
async function competitors(store: ExternalStore, accountId: string, now: Date): Promise<CompetitorData> {
  const cs = new CompetitorStore(store);
  const list = await cs.list(accountId);
  if (!list.length) return { problem: "Add rival Instagram accounts on the Competitors page to compare growth." };
  const history = await cs.accountHistory(accountId, summarySince(now));
  return {
    rows: summarizeAll(list, history).map((x) => ({ username: x.username, followers: x.followers, followers7d: x.followers7d, followers30d: x.followers30d, engagementRate: x.engagementRate, posts30d: x.posts30d })),
  };
}

// ---------- All of it, cached ----------
const migrated = new WeakMap<Db, Promise<void>>();

async function cacheQuery<R>(store: ExternalStore, sql: string, params: unknown[]): Promise<R[]> {
  const { db, query } = store.parts();
  let ready = migrated.get(db);
  if (!ready) {
    ready = (async () => {
      await query("SELECT 1");
      for (const s of INSIGHTS_SCHEMA) await db.query(s);
    })();
    migrated.set(db, ready);
    ready.catch(() => migrated.delete(db));
  }
  await ready;
  return query<R>(sql, params);
}

export async function forgetInsights(store: ExternalStore, accountId: string): Promise<void> {
  await cacheQuery(store, `DELETE FROM mcpx_insights_cache WHERE account_id = $1`, [accountId]);
}

/**
 * Collects every section for one account and range. `detail` adds the tables
 * the Reports page shows (top queries, pages, channels, posts and so on).
 */
export async function collectInsights(d: InsightsDeps, r: RangeChoice, detail: boolean, fresh = false): Promise<InsightsData> {
  const now = d.now ?? d.store.parts().now();
  const key = `${detail ? "report" : "dash"}:${r.main.start}:${r.main.end}:${r.gsc.start}:${r.compare ? 1 : 0}`;
  if (!fresh) {
    const [hit] = await cacheQuery<{ data: string }>(d.store, `SELECT data FROM mcpx_insights_cache WHERE account_id = $1 AND key = $2 AND expires_at > $3`, [d.accountId, key, now.toISOString()]);
    if (hit) return JSON.parse(hit.data) as InsightsData;
  }
  const c = await d.store.connections(d.accountId);
  const s = d.sources ?? sourcesFor(c, d.config);
  const http = d.http ?? defaultHttp();
  const [g, a, ig, auto, ai, comp, b, cx, conv] = await Promise.all([
    withTimeout(gsc(s, r, detail), "Search Console"),
    withTimeout(ga(s, r, detail), "Google Analytics"),
    withTimeout(instagram(s, r, detail), "Instagram"),
    withTimeout(automation(d.store, d.accountId, r, s.instagram?.igUserId ?? c.instagram?.igUserId), "Automations"),
    withTimeout(aivis(d.store, d.accountId, r, now), "AI visibility"),
    withTimeout(competitors(d.store, d.accountId, now), "Competitors"),
    detail ? withTimeout(bing(c, r, http), "Bing") : undefined,
    detail ? withTimeout(crux(c, http), "Chrome UX Report") : undefined,
    detail ? withTimeout(conversions(s, r), "Post conversions") : undefined,
  ]);
  const data: InsightsData = { generatedAt: now.toISOString(), range: { main: r.main, gsc: r.gsc, compare: r.compare }, gsc: g, ga: a, instagram: ig, automation: auto, aivis: ai, competitors: comp, bing: b, crux: cx, conversions: conv };
  const failed = [g, a, ig, b, cx, conv].some((x) => x?.error);
  // Failures are kept only briefly, so a passing problem doesn't stick for half an hour.
  const minutes = failed ? 3 : CACHE_MINUTES;
  await cacheQuery(d.store, `DELETE FROM mcpx_insights_cache WHERE account_id = $1 AND (key = $2 OR expires_at < $3)`, [d.accountId, key, now.toISOString()]);
  await cacheQuery(d.store, `INSERT INTO mcpx_insights_cache (account_id, key, data, expires_at) VALUES ($1, $2, $3, $4)`, [d.accountId, key, JSON.stringify(data), new Date(now.getTime() + minutes * 60_000).toISOString()]);
  await d.store.log(d.accountId, { who: "Reports", tool: null, resource: "reports", target: detail ? "reports page" : "dashboard", outcome: "read", params: { from: r.main.start, to: r.main.end } });
  return data;
}
