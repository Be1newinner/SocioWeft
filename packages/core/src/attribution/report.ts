import { runReport } from "../google/analytics.js";
import type { GoogleClient } from "../google/auth.js";
import type { GraphClient } from "../instagram/graph.js";
import { INSTAGRAM_SOURCE_REGEX, originOf } from "./utm.js";

/**
 * The post-to-conversion report: GA4 sessions, key events and revenue from
 * Instagram, split by the post, DM automation and bio link that sent them
 * (read back from the UTM tags in ./utm.ts), joined to the posts themselves.
 * GA4 is only read (analytics.readonly).
 */

export type Scope = "session" | "first_user";

export interface ConversionOpts {
  startDate: string;
  endDate: string;
  /** One key event to count (e.g. purchase, sign_up); left out, all key events. */
  keyEvent?: string;
  /** session: the source of each visit; first_user: the source that first brought each user. */
  scope: Scope;
  /** How many posts to look up reach for (one Instagram call each). */
  reachFor: number;
  /** Rows in each list. */
  limit: number;
}

export interface Numbers {
  sessions: number;
  users: number;
  engaged_sessions: number;
  key_events: number;
  transactions: number;
  revenue: number;
}

export interface PostInfo {
  caption?: string;
  permalink?: string;
  timestamp?: string;
  type?: string;
  thumb?: string | null;
}

/** Reads the posts behind the report; each function is allowed to fail. */
export interface InstagramLookup {
  media(ids: string[]): Promise<Map<string, PostInfo>>;
  reach(id: string): Promise<number | null>;
}

const DIMS: Record<Scope, string[]> = {
  session: ["sessionSource", "sessionMedium", "sessionCampaignName", "sessionManualAdContent"],
  first_user: ["firstUserSource", "firstUserMedium", "firstUserCampaignName", "firstUserManualAdContent"],
};

export const KEY_EVENT = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;

export function metricsFor(keyEvent?: string): string[] {
  return ["sessions", "totalUsers", "engagedSessions", keyEvent ? `keyEvents:${keyEvent}` : "keyEvents", "transactions", "totalRevenue"];
}

const zero = (): Numbers => ({ sessions: 0, users: 0, engaged_sessions: 0, key_events: 0, transactions: 0, revenue: 0 });
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : Number(v) || 0);
const round = (n: number, d = 2) => Math.round(n * 10 ** d) / 10 ** d;

const KEYS: (keyof Numbers)[] = ["sessions", "users", "engaged_sessions", "key_events", "transactions", "revenue"];

/** Adds the numbers only; rows may carry more (mediums, media ids). */
function add(to: Numbers, from: Numbers) {
  for (const k of KEYS) to[k] = round(to[k] + from[k]);
}

/** Rates added for reading: key events per session, revenue per session. */
export function withRates<T extends Numbers>(n: T) {
  return { ...n, key_event_rate: n.sessions ? round(n.key_events / n.sessions, 4) : 0, revenue_per_session: n.sessions ? round(n.revenue / n.sessions) : 0 };
}

export interface GroupedRow {
  medium: string;
  mediaId: string | null;
  ruleId: string | null;
  linkId: string | null;
  label: string | null;
  kind: "tagged" | "tagged_other" | "untagged";
  source: string;
  n: Numbers;
}

/** GA4 rows (flattened) to grouped, classified rows. Pure, so tests can feed it rows. */
export function classify(rows: Record<string, unknown>[], scope: Scope, keyEvent?: string): GroupedRow[] {
  const [src, med, camp, cont] = DIMS[scope];
  const ke = keyEvent ? `keyEvents:${keyEvent}` : "keyEvents";
  return rows.map((r) => {
    const o = originOf({ medium: r[med], campaign: r[camp], content: r[cont] });
    return {
      ...o,
      source: String(r[src] ?? ""),
      n: {
        sessions: num(r.sessions),
        users: num(r.totalUsers),
        engaged_sessions: num(r.engagedSessions),
        key_events: num(r[ke]),
        transactions: num(r.transactions),
        revenue: round(num(r.totalRevenue)),
      },
    };
  });
}

const byValue = (a: Numbers, b: Numbers) => b.revenue - a.revenue || b.key_events - a.key_events || b.sessions - a.sessions;

/** Sums the classified rows by post, by DM rule / bio link / label, and by medium. */
export function summarize(rows: GroupedRow[], limit: number) {
  const totals = { instagram: zero(), tagged: zero(), tagged_other: zero(), untagged: zero() };
  const posts = new Map<string, Numbers & { mediums: Set<string> }>();
  const sources = new Map<string, Numbers & { medium: string; rule_id: string | null; link_id: string | null; label: string | null; media_ids: Set<string> }>();
  const mediums = new Map<string, Numbers>();
  const untaggedMediums = new Map<string, Numbers>();
  for (const r of rows) {
    add(totals.instagram, r.n);
    add(totals[r.kind], r.n);
    if (r.kind === "untagged") {
      const key = r.medium || "(none)";
      if (!untaggedMediums.has(key)) untaggedMediums.set(key, zero());
      add(untaggedMediums.get(key)!, r.n);
      continue;
    }
    const mkey = r.kind === "tagged" ? r.medium || "(none)" : "hand-tagged";
    if (!mediums.has(mkey)) mediums.set(mkey, zero());
    add(mediums.get(mkey)!, r.n);
    if (r.mediaId) {
      if (!posts.has(r.mediaId)) posts.set(r.mediaId, { ...zero(), mediums: new Set() });
      const p = posts.get(r.mediaId)!;
      add(p, r.n);
      if (r.medium) p.mediums.add(r.medium);
    }
    const skey = r.ruleId ? `rule:${r.ruleId}` : r.linkId ? `link:${r.linkId}` : `${r.kind}:${r.medium}:${r.label ?? ""}`;
    if (!sources.has(skey)) sources.set(skey, { ...zero(), medium: r.kind === "tagged" ? r.medium : "hand-tagged", rule_id: r.ruleId, link_id: r.linkId, label: r.label, media_ids: new Set() });
    const s = sources.get(skey)!;
    add(s, r.n);
    if (r.mediaId) s.media_ids.add(r.mediaId);
  }
  return {
    totals: { instagram: withRates(totals.instagram), tagged: withRates(totals.tagged), tagged_by_hand: withRates(totals.tagged_other), untagged: withRates(totals.untagged) },
    by_post: [...posts.entries()].map(([media_id, p]) => ({ media_id, mediums: [...p.mediums].sort(), ...withRates(numbers(p)) })).sort(byValue).slice(0, limit),
    by_source: [...sources.values()]
      .map((s) => ({ medium: s.medium, rule_id: s.rule_id, link_id: s.link_id, label: s.label, media_ids: [...s.media_ids], ...withRates(numbers(s)) }))
      .sort(byValue)
      .slice(0, limit),
    by_medium: [...mediums.entries()].map(([medium, n]) => ({ medium, ...withRates(n) })).sort(byValue),
    untagged_by_medium: [...untaggedMediums.entries()].map(([medium, n]) => ({ medium, ...withRates(n) })).sort(byValue),
  };
}

/** Just the numbers of a row that carries more. */
const numbers = (o: Numbers): Numbers => ({ sessions: o.sessions, users: o.users, engaged_sessions: o.engaged_sessions, key_events: o.key_events, transactions: o.transactions, revenue: o.revenue });

/** What the numbers can and can't show, said plainly. */
export const LIMITS_NOTE = [
  "Only links with SocioWeft's UTM tags can be traced to a post, DM automation or bio link. Visits from Instagram without tags are counted as untagged.",
  "Instagram opens links in its own browser. GA4 still sees those visits, but a purchase finished later in another browser or app usually counts as direct, so sales from Instagram are likely higher than shown.",
  "Captions can't hold links. Posts are credited through DM automations tied to one post, story link stickers and links you tag for a post (utm_campaign=post_<id>).",
  "Revenue and transactions need GA4 ecommerce (purchase events with a value). Key events are the events marked as key events in GA4.",
  "GA4 may hide small numbers (thresholds) or group rare rows into (other); the answer says so when it happens.",
];

/** Runs the report. Instagram is optional: without it, posts are listed by id only. */
export async function conversionReport(google: GoogleClient, propertyId: string, o: ConversionOpts, ig?: InstagramLookup) {
  const metrics = metricsFor(o.keyEvent);
  const ga = await runReport(google, propertyId, {
    dateRanges: [{ startDate: o.startDate, endDate: o.endDate }],
    dimensions: DIMS[o.scope],
    metrics,
    filters: [{ dimension: DIMS[o.scope][0], match: "PARTIAL_REGEXP", value: INSTAGRAM_SOURCE_REGEX }],
    orderBy: { field: "sessions", desc: true },
    limit: 10000,
    offset: 0,
  });
  const sum = summarize(classify(ga.rows as Record<string, unknown>[], o.scope, o.keyEvent), o.limit);
  let instagram: string | null = ig ? null : "Instagram isn't connected, so posts are shown by id only.";
  let posts: (typeof sum.by_post[number] & PostInfo & { reach?: number | null; revenue_per_1k_reach?: number | null })[] = sum.by_post;
  if (ig && posts.length) {
    try {
      const info = await ig.media(posts.map((p) => p.media_id));
      posts = posts.map((p) => ({ ...p, ...(info.get(p.media_id) ?? {}) }));
      const top = posts.slice(0, o.reachFor);
      const reaches = await Promise.all(top.map((p) => ig.reach(p.media_id).catch(() => null)));
      posts = posts.map((p, i) => {
        if (i >= top.length) return p;
        const reach = reaches[i];
        return { ...p, reach, revenue_per_1k_reach: reach ? round((p.revenue / reach) * 1000) : null };
      });
    } catch (e) {
      instagram = `Couldn't read the posts from Instagram: ${e instanceof Error ? e.message : String(e)}`;
    }
  }
  const { property, date_ranges, row_count, rows: _rows, totals: _t, more: _m, ...gaNotes } = ga as typeof ga & { more?: string };
  return {
    property,
    date_range: date_ranges[0],
    scope: o.scope,
    key_event: o.keyEvent ?? "all key events",
    ga_rows: row_count,
    ...sum,
    by_post: posts,
    ...(instagram ? { instagram } : {}),
    ...gaNotes,
    limits: LIMITS_NOTE,
  };
}

/** The Instagram side, on the account's own token. */
export function instagramLookup(client: GraphClient, igUserId: string): InstagramLookup {
  const FIELDS = "id,caption,media_type,media_product_type,permalink,thumbnail_url,media_url,timestamp";
  type M = { id: string; caption?: string; media_type?: string; media_product_type?: string; permalink?: string; thumbnail_url?: string; media_url?: string; timestamp?: string };
  const info = (m: M): PostInfo => ({
    caption: (m.caption ?? "").slice(0, 140),
    permalink: m.permalink,
    timestamp: m.timestamp,
    type: m.media_product_type === "REELS" ? "REEL" : (m.media_type ?? undefined),
    thumb: m.thumbnail_url ?? (m.media_type === "VIDEO" ? null : (m.media_url ?? null)),
  });
  return {
    async media(ids) {
      const out = new Map<string, PostInfo>();
      const res = await client.get<{ data?: M[] }>(`/${igUserId}/media`, { fields: FIELDS, limit: "50" });
      for (const m of res.data ?? []) out.set(m.id, info(m));
      // Older posts one by one, at most 15.
      const missing = ids.filter((id) => !out.has(id) && /^\d{1,40}$/.test(id)).slice(0, 15);
      await Promise.all(
        missing.map(async (id) => {
          try {
            out.set(id, info(await client.get<M>(`/${id}`, { fields: FIELDS })));
          } catch {
            // Deleted, or not this account's post.
          }
        }),
      );
      return out;
    },
    async reach(id) {
      const res = await client.get<{ data?: { name: string; values?: { value: unknown }[]; total_value?: { value: unknown } }[] }>(`/${id}/insights`, { metric: "reach" });
      const m = res.data?.find((x) => x.name === "reach");
      const v = m?.total_value?.value ?? m?.values?.[0]?.value;
      return typeof v === "number" ? v : null;
    },
  };
}
