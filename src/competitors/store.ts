import { disabledAccount } from "../external/schema.js";
import { randomUUID } from "node:crypto";
import type { Db, ExternalStore } from "../external/store.js";
import { COMPETITOR_SCHEMA } from "./schema.js";
import type { Discovered, Metrics } from "./discovery.js";

/**
 * Competitor tracking's own store, on the external MCP's Postgres database.
 * Only public numbers of other Instagram Business and Creator accounts are
 * kept; nothing secret, so nothing here is encrypted.
 */

/** How many rival accounts one account may follow (each costs one Graph call a day). */
export const MAX_COMPETITORS = 10;
/** Posts kept per competitor, newest first. */
const POSTS_KEPT = 60;
/** Daily snapshots kept per competitor. */
const DAYS_KEPT = 400;

export interface Competitor {
  id: string;
  accountId: string;
  username: string;
  igId: string | null;
  name: string | null;
  addedAt: string;
  lastAttemptAt: string | null;
  lastSnapshotAt: string | null;
  lastError: string | null;
}

export interface Snapshot {
  competitorId: string;
  day: string;
  followers: number | null;
  follows: number | null;
  mediaCount: number | null;
  postsSampled: number;
  avgLikes: number | null;
  avgComments: number | null;
  engagementRate: number | null;
  likesHidden: boolean;
}

export interface StoredPost {
  id: string;
  caption: string | null;
  mediaType: string | null;
  productType: string | null;
  permalink: string | null;
  postedAt: string | null;
  likes: number | null;
  comments: number | null;
}

export class CompetitorLimit extends Error {
  constructor() {
    super(`You can track up to ${MAX_COMPETITORS} accounts. Remove one to add another.`);
    this.name = "CompetitorLimit";
  }
}

const iso = (v: unknown): string | null => (v === null || v === undefined ? null : new Date(v as string).toISOString());
const n = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

/** The UTC day of a time, YYYY-MM-DD. */
export const dayOf = (d: Date) => d.toISOString().slice(0, 10);
/** The UTC day `days` before `d`. */
export const daysBefore = (d: Date, days: number) => dayOf(new Date(d.getTime() - days * 86_400_000));

type CompetitorRow = {
  id: string;
  account_id: string;
  username: string;
  ig_id: string | null;
  name: string | null;
  added_at: unknown;
  last_attempt_at: unknown;
  last_snapshot_at: unknown;
  last_error: string | null;
};
type SnapshotRow = {
  competitor_id: string;
  day: string;
  followers: unknown;
  follows: unknown;
  media_count: unknown;
  posts_sampled: unknown;
  avg_likes: unknown;
  avg_comments: unknown;
  engagement_rate: unknown;
  likes_hidden: boolean;
};

const competitor = (r: CompetitorRow): Competitor => ({
  id: r.id,
  accountId: r.account_id,
  username: r.username,
  igId: r.ig_id,
  name: r.name,
  addedAt: iso(r.added_at)!,
  lastAttemptAt: iso(r.last_attempt_at),
  lastSnapshotAt: iso(r.last_snapshot_at),
  lastError: r.last_error,
});
const snapshot = (r: SnapshotRow): Snapshot => ({
  competitorId: r.competitor_id,
  day: r.day,
  followers: n(r.followers),
  follows: n(r.follows),
  mediaCount: n(r.media_count),
  postsSampled: n(r.posts_sampled) ?? 0,
  avgLikes: n(r.avg_likes),
  avgComments: n(r.avg_comments),
  engagementRate: n(r.engagement_rate),
  likesHidden: Boolean(r.likes_hidden),
});

const COLS = "id, account_id, username, ig_id, name, added_at, last_attempt_at, last_snapshot_at, last_error";
const SNAP_COLS = "competitor_id, day, followers, follows, media_count, posts_sampled, avg_likes, avg_comments, engagement_rate, likes_hidden";

/** Pools whose competitor tables are already created in this process. */
const migrated = new WeakMap<Db, Promise<void>>();

export class CompetitorStore {
  private readonly db: Db;
  private readonly query: <R = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<R[]>;
  /** The external store's clock; pages and tools count days from it too. */
  readonly now: () => Date;

  /** Sits beside the external store, on its database, after its own tables exist. */
  constructor(external: ExternalStore) {
    const parts = external.parts();
    this.db = parts.db;
    this.query = parts.query;
    this.now = parts.now;
  }

  private async q<R = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<R[]> {
    let ready = migrated.get(this.db);
    if (!ready) {
      ready = (async () => {
        for (const stmt of COMPETITOR_SCHEMA) await this.query(stmt);
      })();
      migrated.set(this.db, ready);
      ready.catch(() => migrated.delete(this.db));
    }
    await ready;
    return this.query<R>(sql, params);
  }

  private at = () => this.now().toISOString();

  async list(accountId: string): Promise<Competitor[]> {
    return (await this.q<CompetitorRow>(`SELECT ${COLS} FROM mcpx_competitors WHERE account_id = $1 ORDER BY added_at, username`, [accountId])).map(competitor);
  }

  /** By id or username, only within this account. */
  async get(accountId: string, idOrUsername: string): Promise<Competitor | null> {
    const v = idOrUsername.trim().replace(/^@/, "").toLowerCase();
    const [r] = await this.q<CompetitorRow>(`SELECT ${COLS} FROM mcpx_competitors WHERE account_id = $1 AND (id = $2 OR username = $2) LIMIT 1`, [accountId, v]);
    return r ? competitor(r) : null;
  }

  /** Starts following a username (already lower-cased and checked). Returns the existing row when it is followed already. */
  async add(accountId: string, username: string): Promise<{ competitor: Competitor; created: boolean }> {
    const existing = await this.get(accountId, username);
    if (existing) return { competitor: existing, created: false };
    const [{ count }] = await this.q<{ count: unknown }>(`SELECT COUNT(*) AS count FROM mcpx_competitors WHERE account_id = $1`, [accountId]);
    if (Number(count) >= MAX_COMPETITORS) throw new CompetitorLimit();
    const id = randomUUID();
    await this.q(`INSERT INTO mcpx_competitors (id, account_id, username, added_at) VALUES ($1, $2, $3, $4) ON CONFLICT (account_id, username) DO NOTHING`, [id, accountId, username, this.at()]);
    const row = await this.get(accountId, username);
    return { competitor: row!, created: row!.id === id };
  }

  /** Stops following it and drops its history. False when this account has no such competitor. */
  async remove(accountId: string, id: string): Promise<boolean> {
    const rows = await this.q(`DELETE FROM mcpx_competitors WHERE account_id = $1 AND id = $2 RETURNING id`, [accountId, id]);
    return rows.length > 0;
  }

  /** Competitors not yet tried today (UTC), oldest first: the daily job's next batch. */
  async due(limit: number, accountId?: string): Promise<Competitor[]> {
    const today = `${dayOf(this.now())}T00:00:00.000Z`;
    const lim = Math.max(1, Math.min(500, Math.floor(limit)));
    return (
      await this.q<CompetitorRow>(
        `SELECT ${COLS} FROM mcpx_competitors WHERE (last_attempt_at IS NULL OR last_attempt_at < $1) AND NOT ${disabledAccount("account_id")}${accountId ? " AND account_id = $2" : ""} ORDER BY (last_attempt_at IS NOT NULL), last_attempt_at, added_at, id LIMIT ${lim}`,
        accountId ? [today, accountId] : [today],
      )
    ).map(competitor);
  }

  /** The accounts with a competitor not yet tried today (the queue makes one piece per account). */
  async dueAccounts(limit = 1000): Promise<string[]> {
    const today = `${dayOf(this.now())}T00:00:00.000Z`;
    const rows = await this.q<{ account_id: string }>(
      `SELECT DISTINCT account_id FROM mcpx_competitors WHERE (last_attempt_at IS NULL OR last_attempt_at < $1) AND NOT ${disabledAccount("account_id")} LIMIT ${Math.max(1, Math.min(5000, Math.floor(limit)))}`,
      [today],
    );
    return rows.map((r) => r.account_id);
  }

  /** Saves today's snapshot (replacing an earlier one from today) and the latest posts. */
  async record(competitorId: string, d: Discovered, m: Metrics): Promise<void> {
    const at = this.at();
    const day = dayOf(this.now());
    await this.q(
      `INSERT INTO mcpx_competitor_snapshots (${SNAP_COLS}, taken_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       ON CONFLICT (competitor_id, day) DO UPDATE SET followers = EXCLUDED.followers, follows = EXCLUDED.follows, media_count = EXCLUDED.media_count,
         posts_sampled = EXCLUDED.posts_sampled, avg_likes = EXCLUDED.avg_likes, avg_comments = EXCLUDED.avg_comments,
         engagement_rate = EXCLUDED.engagement_rate, likes_hidden = EXCLUDED.likes_hidden, taken_at = EXCLUDED.taken_at`,
      [competitorId, day, d.followers, d.follows, d.mediaCount, m.postsSampled, m.avgLikes, m.avgComments, m.engagementRate, m.likesHidden, at],
    );
    await this.q(
      `UPDATE mcpx_competitors SET ig_id = $2, name = $3, last_attempt_at = $4, last_snapshot_at = $4, last_error = NULL WHERE id = $1`,
      [competitorId, d.igId, d.name, at],
    );
    for (const p of d.posts) {
      await this.q(
        `INSERT INTO mcpx_competitor_posts (competitor_id, media_id, caption, media_type, product_type, permalink, posted_at, like_count, comments_count, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         ON CONFLICT (competitor_id, media_id) DO UPDATE SET caption = EXCLUDED.caption, like_count = EXCLUDED.like_count, comments_count = EXCLUDED.comments_count, updated_at = EXCLUDED.updated_at`,
        [competitorId, p.id, p.caption, p.mediaType, p.productType, p.permalink, p.postedAt, p.likes, p.comments, at],
      );
    }
    // Keep the newest posts and about a year of days.
    const [cut] = await this.q<{ posted_at: unknown }>(
      `SELECT posted_at FROM mcpx_competitor_posts WHERE competitor_id = $1 AND posted_at IS NOT NULL ORDER BY posted_at DESC OFFSET ${POSTS_KEPT} LIMIT 1`,
      [competitorId],
    );
    if (cut) await this.q(`DELETE FROM mcpx_competitor_posts WHERE competitor_id = $1 AND posted_at <= $2`, [competitorId, iso(cut.posted_at)]);
    await this.q(`DELETE FROM mcpx_competitor_snapshots WHERE competitor_id = $1 AND day < $2`, [competitorId, daysBefore(this.now(), DAYS_KEPT)]);
  }

  /** The day's try failed; it's tried again tomorrow (or on Refresh). */
  async recordError(competitorId: string, error: string): Promise<void> {
    await this.q(`UPDATE mcpx_competitors SET last_attempt_at = $2, last_error = $3 WHERE id = $1`, [competitorId, this.at(), error.slice(0, 500)]);
  }

  /** Daily snapshots of one competitor from `sinceDay`, oldest first. */
  async history(competitorId: string, sinceDay: string): Promise<Snapshot[]> {
    return (await this.q<SnapshotRow>(`SELECT ${SNAP_COLS} FROM mcpx_competitor_snapshots WHERE competitor_id = $1 AND day >= $2 ORDER BY day`, [competitorId, sinceDay])).map(snapshot);
  }

  /** Every competitor's daily snapshots for one account from `sinceDay`, oldest first. */
  async accountHistory(accountId: string, sinceDay: string): Promise<Snapshot[]> {
    return (
      await this.q<SnapshotRow>(
        `SELECT s.competitor_id, s.day, s.followers, s.follows, s.media_count, s.posts_sampled, s.avg_likes, s.avg_comments, s.engagement_rate, s.likes_hidden
         FROM mcpx_competitor_snapshots s JOIN mcpx_competitors c ON c.id = s.competitor_id WHERE c.account_id = $1 AND s.day >= $2 ORDER BY s.day`,
        [accountId, sinceDay],
      )
    ).map(snapshot);
  }

  /** One competitor's stored posts, newest first. */
  async posts(competitorId: string, limit = 24): Promise<StoredPost[]> {
    const rows = await this.q<{ media_id: string; caption: string | null; media_type: string | null; product_type: string | null; permalink: string | null; posted_at: unknown; like_count: unknown; comments_count: unknown }>(
      `SELECT media_id, caption, media_type, product_type, permalink, posted_at, like_count, comments_count FROM mcpx_competitor_posts WHERE competitor_id = $1 ORDER BY posted_at DESC LIMIT ${Math.max(1, Math.min(POSTS_KEPT, Math.floor(limit)))}`,
      [competitorId],
    );
    return rows.map((r) => ({
      id: r.media_id,
      caption: r.caption,
      mediaType: r.media_type,
      productType: r.product_type,
      permalink: r.permalink,
      postedAt: iso(r.posted_at),
      likes: n(r.like_count),
      comments: n(r.comments_count),
    }));
  }
}
