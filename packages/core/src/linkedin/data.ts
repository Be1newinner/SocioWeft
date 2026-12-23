import type { Db, ExternalStore } from "../external/store.js";
import { addDays, dayOf, daysBetween, eachDay, type Range } from "../insights/range.js";
import { LinkedInError, orgUrn, pageUrl, type LinkedInClient, type LinkedInPage } from "./api.js";

/**
 * One Page's numbers. LinkedIn's Development tier allows 100 calls per person
 * and 500 per app a day, so a Page is read whole (a year of days, its latest
 * posts, its audience) in about 8 calls and kept for FRESH_HOURS. The report,
 * its CSV files and the li_* tools all read that copy, whatever the dates.
 *
 * Only the Page's own data and totals are kept, never who followed, reacted or
 * commented: LinkedIn doesn't let apps export members' data.
 */
export const FRESH_HOURS = 6;
/** After a failed part, ask again this soon. */
const RETRY_MINUTES = 30;
/** A part that fails keeps its older numbers for this long. */
const KEEP_OLD_DAYS = 7;
export const REFRESHES_PER_DAY = 3;
const POSTS = 50;

export const LINKEDIN_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS mcpx_linkedin_pages (
    account_id  TEXT NOT NULL REFERENCES mcpx_accounts(id) ON DELETE CASCADE,
    page_id     TEXT NOT NULL,
    data        TEXT NOT NULL,
    PRIMARY KEY (account_id, page_id)
  )`,
];

export interface DayStats {
  impressions?: number;
  clicks?: number;
  reactions?: number;
  comments?: number;
  reposts?: number;
  followers?: number;
  views?: number;
}
export interface LinkedInPost {
  id: string;
  published: string;
  text: string;
  url: string;
  /** null when LinkedIn didn't give this post's numbers. */
  stats: { impressions: number; clicks: number; reactions: number; comments: number; reposts: number } | null;
}
export interface Share {
  name: string;
  followers: number;
}
export type Part = "details" | "followers" | "content" | "growth" | "visitors" | "posts" | "audience";
export interface Snapshot {
  fetchedAt: string;
  page: { id: string; name: string; url: string; vanity?: string; website?: string; description?: string; size?: string; type?: string; founded?: number };
  followers: number | null;
  /** The first and last day asked for. */
  range: Range;
  days: Record<string, DayStats>;
  posts: LinkedInPost[];
  audience: { functions: Share[]; seniorities: Share[]; companySizes: Share[] } | null;
  /** What couldn't be read this time, and why. */
  errors: Partial<Record<Part, string>>;
}

// LinkedIn's standardized lists, kept here so naming them costs no calls.
const FUNCTIONS = ["", "Accounting", "Administrative", "Arts and Design", "Business Development", "Community and Social Services", "Consulting", "Education", "Engineering", "Entrepreneurship", "Finance", "Healthcare Services", "Human Resources", "Information Technology", "Legal", "Marketing", "Media and Communication", "Military and Protective Services", "Operations", "Product Management", "Program and Project Management", "Purchasing", "Quality Assurance", "Real Estate", "Research", "Sales", "Customer Success and Support"];
const SENIORITIES = ["", "Unpaid", "Training", "Entry", "Senior", "Manager", "Director", "VP", "CXO", "Partner", "Owner"];
const sizeName = (s: string) => {
  const m = /^SIZE_(\d+)(?:_TO_(\d+))?(_OR_MORE)?$/.exec(s);
  if (!m) return s;
  const n = (v: string) => Number(v).toLocaleString("en-US");
  return m[2] ? `${n(m[1])} to ${n(m[2])} people` : m[3] ? `${n(m[1])} or more people` : m[1] === "1" ? "1 person" : `${n(m[1])} people`;
};

/** LinkedIn's "little text": \( escapes, {hashtag|\#|word} and @[Name](urn) become plain text. */
export const plainText = (s: string) =>
  s
    .replace(/\{hashtag\|\\?#\|([^}]*)\}/g, "#$1")
    .replace(/@\[((?:\\.|[^\]\\])*)\]\(urn:[^)]*\)/g, "$1")
    .replace(/\\([\\|{}@[\]()<>#*_~])/g, "$1");

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const msDay = (ms: number) => dayOf(new Date(ms));

interface ShareStats {
  impressionCount?: number;
  clickCount?: number;
  likeCount?: number;
  commentCount?: number;
  shareCount?: number;
}
const statsOf = (s: ShareStats | undefined) => ({ impressions: num(s?.impressionCount), clicks: num(s?.clickCount), reactions: num(s?.likeCount), comments: num(s?.commentCount), reposts: num(s?.shareCount) });

/** Reads everything about one Page. Each part can fail alone; `old` fills the gaps while it's recent. */
export async function fetchSnapshot(client: LinkedInClient, page: LinkedInPage, now: Date, old: Snapshot | null = null): Promise<Snapshot> {
  const urn = orgUrn(page.id);
  const today = dayOf(now);
  const range = { start: addDays(today, -364), end: addDays(today, -1) };
  const intervals = `timeIntervals=(timeRange:(start:${Date.parse(range.start)},end:${Date.parse(today)}),timeGranularityType:DAY)`;
  const keep = old && now.getTime() - Date.parse(old.fetchedAt) < KEEP_OLD_DAYS * 86_400_000 ? old : null;
  const errors: Snapshot["errors"] = {};
  const part = async <T>(name: Part, run: () => Promise<T>): Promise<T | null> => {
    try {
      return await run();
    } catch (e) {
      errors[name] = e instanceof LinkedInError ? e.message : "LinkedIn didn't answer in time.";
      return null;
    }
  };
  type Timed<T> = { elements?: (T & { timeRange?: { start?: number } })[] };
  const org = `q=organizationalEntity&organizationalEntity=${urn}`;

  const [details, followers, content, growth, visitors, posts, audience] = await Promise.all([
    part("details", () => client.get<{ localizedName?: string; vanityName?: string; localizedWebsite?: string; localizedDescription?: string; staffCountRange?: string; primaryOrganizationType?: string; foundedOn?: { year?: number } }>(`/organizations/${page.id}`)),
    part("followers", async () => {
      const n = (await client.get<{ firstDegreeSize?: number }>(`/networkSizes/${urn}?edgeType=COMPANY_FOLLOWED_BY_MEMBER`)).firstDegreeSize;
      return typeof n === "number" ? n : null;
    }),
    part("content", () => client.get<Timed<{ totalShareStatistics?: ShareStats }>>(`/organizationalEntityShareStatistics?${org}&${intervals}`)),
    part("growth", () => client.get<Timed<{ followerGains?: { organicFollowerGain?: number; paidFollowerGain?: number } }>>(`/organizationalEntityFollowerStatistics?${org}&${intervals}`)),
    part("visitors", () => client.get<Timed<{ totalPageStatistics?: { views?: { allPageViews?: { pageViews?: number } } } }>>(`/organizationPageStatistics?q=organization&organization=${urn}&${intervals}`)),
    part("posts", () => readPosts(client, urn, org)),
    part("audience", async () => {
      type Counts = { followerCounts?: { organicFollowerCount?: number } };
      const e = (await client.get<{ elements?: { followerCountsByFunction?: (Counts & { function?: string })[]; followerCountsBySeniority?: (Counts & { seniority?: string })[]; followerCountsByStaffCountRange?: (Counts & { staffCountRange?: string })[] }[] }>(`/organizationalEntityFollowerStatistics?${org}`)).elements?.[0];
      const list = <T extends Counts>(rows: T[] | undefined, name: (r: T) => string): Share[] =>
        (rows ?? []).map((r) => ({ name: name(r), followers: num(r.followerCounts?.organicFollowerCount) })).sort((a, b) => b.followers - a.followers);
      const named = (names: string[], kind: string, u?: string) => {
        const id = Number(u?.split(":").pop());
        return names[id] || `${kind} ${id}`;
      };
      return {
        functions: list(e?.followerCountsByFunction, (r) => named(FUNCTIONS, "Function", r.function)),
        seniorities: list(e?.followerCountsBySeniority, (r) => named(SENIORITIES, "Seniority", r.seniority)),
        companySizes: list(e?.followerCountsByStaffCountRange, (r) => sizeName(r.staffCountRange ?? "")),
      };
    }),
  ]);

  const days: Record<string, DayStats> = {};
  /** Adds one source's days, or that source's older days when it failed. */
  const merge = <T extends { timeRange?: { start?: number } }>(got: { elements?: T[] } | null, keys: (keyof DayStats)[], read: (e: T) => DayStats) => {
    if (got) {
      for (const e of got.elements ?? []) if (e.timeRange?.start !== undefined) Object.assign((days[msDay(e.timeRange.start)] ??= {}), read(e));
      return;
    }
    for (const [day, s] of Object.entries(keep?.days ?? {})) for (const k of keys) if (s[k] !== undefined) (days[day] ??= {})[k] = s[k];
  };
  merge(content, ["impressions", "clicks", "reactions", "comments", "reposts"], (e) => statsOf(e.totalShareStatistics));
  merge(growth, ["followers"], (e) => ({ followers: num(e.followerGains?.organicFollowerGain) + num(e.followerGains?.paidFollowerGain) }));
  merge(visitors, ["views"], (e) => ({ views: num(e.totalPageStatistics?.views?.allPageViews?.pageViews) }));

  const vanity = details?.vanityName ?? page.vanity;
  return {
    fetchedAt: now.toISOString(),
    page: details
      ? { id: page.id, name: details.localizedName ?? page.name, url: pageUrl({ id: page.id, vanity }), vanity, website: details.localizedWebsite, description: details.localizedDescription, size: details.staffCountRange ? sizeName(details.staffCountRange) : undefined, type: details.primaryOrganizationType, founded: details.foundedOn?.year }
      : (keep?.page ?? { id: page.id, name: page.name, url: pageUrl(page), vanity }),
    followers: followers ?? keep?.followers ?? null,
    range,
    days,
    posts: posts ?? keep?.posts ?? [],
    audience: audience ?? keep?.audience ?? null,
    errors,
  };
}

async function readPosts(client: LinkedInClient, urn: string, org: string): Promise<LinkedInPost[]> {
  const r = await client.get<{ elements?: { id: string; commentary?: string; publishedAt?: number; createdAt?: number; lifecycleState?: string }[] }>(`/posts?author=${urn}&q=author&count=${POSTS}&sortBy=CREATED`, { "x-restli-method": "FINDER" });
  const list = (r.elements ?? []).filter((p) => (p.lifecycleState ?? "PUBLISHED") === "PUBLISHED" && /^urn:li:(share|ugcPost):\d+$/.test(p.id));
  const stats = new Map<string, ReturnType<typeof statsOf> | null>();
  await Promise.all(
    (["share", "ugcPost"] as const).map(async (kind) => {
      const ids = list.map((p) => p.id).filter((id) => id.startsWith(`urn:li:${kind}:`));
      if (!ids.length) return;
      try {
        const s = await client.get<{ elements?: { share?: string; ugcPost?: string; totalShareStatistics?: ShareStats }[] }>(`/organizationalEntityShareStatistics?${org}&${kind}s=List(${ids.map(encodeURIComponent).join(",")})`);
        // LinkedIn leaves out posts nobody saw yet: those are zeros, not unknown.
        for (const id of ids) stats.set(id, statsOf(undefined));
        for (const e of s.elements ?? []) stats.set(e[kind] ?? "", statsOf(e.totalShareStatistics));
      } catch (e) {
        console.error("LinkedIn post statistics failed:", e instanceof Error ? e.message : e);
      }
    }),
  );
  return list.map((p) => ({ id: p.id, published: new Date(p.publishedAt ?? p.createdAt ?? 0).toISOString(), text: plainText(p.commentary ?? ""), url: `https://www.linkedin.com/feed/update/${p.id}/`, stats: stats.get(p.id) ?? null }));
}

// ---------- The kept copy ----------
const migrated = new WeakMap<Db, Promise<void>>();

async function q<R>(store: ExternalStore, sql: string, params: unknown[]): Promise<R[]> {
  const { db, query } = store.parts();
  let ready = migrated.get(db);
  if (!ready) {
    ready = (async () => {
      for (const s of LINKEDIN_SCHEMA) await query(s);
    })();
    migrated.set(db, ready);
    ready.catch(() => migrated.delete(db));
  }
  await ready;
  return query<R>(sql, params);
}

/** The Page's numbers: the kept copy while it's fresh, else read again. */
export async function pageSnapshot(o: { store: ExternalStore; accountId: string; client: LinkedInClient; page: LinkedInPage; force?: boolean }): Promise<Snapshot> {
  const now = o.store.parts().now();
  const [row] = await q<{ data: string }>(o.store, `SELECT data FROM mcpx_linkedin_pages WHERE account_id = $1 AND page_id = $2`, [o.accountId, o.page.id]);
  const old = row ? (JSON.parse(row.data) as Snapshot) : null;
  if (old && !o.force) {
    const minutes = Object.keys(old.errors).length ? RETRY_MINUTES : FRESH_HOURS * 60;
    if (now.getTime() - Date.parse(old.fetchedAt) < minutes * 60_000) return old;
  }
  const snap = await fetchSnapshot(o.client, o.page, now, old);
  await q(o.store, `INSERT INTO mcpx_linkedin_pages (account_id, page_id, data) VALUES ($1, $2, $3) ON CONFLICT (account_id, page_id) DO UPDATE SET data = EXCLUDED.data`, [o.accountId, o.page.id, JSON.stringify(snap)]);
  return snap;
}

/** Deletes what was kept, for Pages that are no longer connected (all of them by default). */
export async function forgetLinkedIn(store: ExternalStore, accountId: string, keepIds: string[] = []): Promise<void> {
  const rows = await q<{ page_id: string }>(store, `SELECT page_id FROM mcpx_linkedin_pages WHERE account_id = $1`, [accountId]);
  for (const r of rows) if (!keepIds.includes(r.page_id)) await q(store, `DELETE FROM mcpx_linkedin_pages WHERE account_id = $1 AND page_id = $2`, [accountId, r.page_id]);
}

// ---------- Numbers for a range ----------
export type Totals = Record<keyof DayStats, number | null> & { engagement: number | null };
const KEYS: (keyof DayStats)[] = ["impressions", "clicks", "reactions", "comments", "reposts", "followers", "views"];

export function engagementRate(s: { impressions?: number | null; clicks?: number | null; reactions?: number | null; comments?: number | null; reposts?: number | null }): number | null {
  if (!s.impressions) return null;
  return (((s.clicks ?? 0) + (s.reactions ?? 0) + (s.comments ?? 0) + (s.reposts ?? 0)) / s.impressions) * 100;
}

export const dailyOf = (s: Snapshot, r: Range) => eachDay(r).map((day) => ({ day, ...Object.fromEntries(KEYS.map((k) => [k, s.days[day]?.[k] ?? null])) }) as { day: string } & Record<keyof DayStats, number | null>);

/** Sums a range; null for a number LinkedIn gave on no day of it, and for a range older than the year we have. */
export function totalsOf(s: Snapshot, r: Range): Totals | null {
  if (r.start < s.range.start || daysBetween(r.start, r.end) < 1) return null;
  const daily = dailyOf(s, r);
  const t = Object.fromEntries(
    KEYS.map((k) => {
      const v = daily.map((d) => d[k]).filter((x): x is number => x !== null);
      return [k, v.length ? v.reduce((a, b) => a + b, 0) : null];
    }),
  ) as Record<keyof DayStats, number | null>;
  return { ...t, engagement: engagementRate(t) };
}
