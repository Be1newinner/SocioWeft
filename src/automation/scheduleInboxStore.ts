import { disabledAccount } from "../external/schema.js";
import { randomBytes } from "node:crypto";
import type { Db, ExternalStore } from "../external/store.js";

/**
 * Tables for the Automation section's post scheduler and inbox, in the
 * external MCP's own Postgres database next to the mcpx_* tables in
 * src/external/schema.ts. Kept in their own module so the scheduler and inbox
 * don't touch the account store. Every statement is idempotent and runs once
 * per process before the first query.
 */
export const SCHEDULE_INBOX_SCHEMA = [
  // A post queued for Instagram. Media are public https URLs that Instagram downloads.
  `CREATE TABLE IF NOT EXISTS mcpx_scheduled_posts (
    id             TEXT PRIMARY KEY,
    account_id     TEXT NOT NULL REFERENCES mcpx_accounts(id) ON DELETE CASCADE,
    ig_user_id     TEXT NOT NULL,
    ig_username    TEXT NOT NULL,
    kind           TEXT NOT NULL,
    media          TEXT NOT NULL,
    caption        TEXT NOT NULL,
    share_to_feed  BOOLEAN NOT NULL DEFAULT true,
    publish_at     TIMESTAMPTZ NOT NULL,
    time_zone      TEXT NOT NULL,
    status         TEXT NOT NULL,
    container_id   TEXT,
    children       TEXT,
    media_id       TEXT,
    permalink      TEXT,
    note           TEXT,
    error          TEXT,
    attempts       INTEGER NOT NULL DEFAULT 0,
    locked_until   TIMESTAMPTZ,
    created_at     TIMESTAMPTZ NOT NULL,
    updated_at     TIMESTAMPTZ NOT NULL,
    published_at   TIMESTAMPTZ
  )`,
  `CREATE INDEX IF NOT EXISTS mcpx_scheduled_posts_due_idx ON mcpx_scheduled_posts (status, publish_at)`,
  `CREATE INDEX IF NOT EXISTS mcpx_scheduled_posts_account_idx ON mcpx_scheduled_posts (account_id, publish_at)`,
  // Canned answers for the inbox.
  `CREATE TABLE IF NOT EXISTS mcpx_saved_replies (
    id          TEXT PRIMARY KEY,
    account_id  TEXT NOT NULL REFERENCES mcpx_accounts(id) ON DELETE CASCADE,
    title       TEXT NOT NULL,
    body        TEXT NOT NULL,
    created_at  TIMESTAMPTZ NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS mcpx_saved_replies_account_idx ON mcpx_saved_replies (account_id)`,
  // A person who wrote in (by Instagram username): lead status, tags and a private note.
  `CREATE TABLE IF NOT EXISTS mcpx_inbox_contacts (
    account_id   TEXT NOT NULL REFERENCES mcpx_accounts(id) ON DELETE CASCADE,
    contact_key  TEXT NOT NULL,
    status       TEXT,
    tags         TEXT NOT NULL,
    note         TEXT,
    updated_at   TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (account_id, contact_key)
  )`,
  // When the account last opened each conversation, for the unread mark.
  `CREATE TABLE IF NOT EXISTS mcpx_inbox_reads (
    account_id  TEXT NOT NULL REFERENCES mcpx_accounts(id) ON DELETE CASCADE,
    thread_id   TEXT NOT NULL,
    read_at     TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (account_id, thread_id)
  )`,
];

export type PostKind = "image" | "reel" | "carousel" | "story";
export type PostStatus = "queued" | "processing" | "published" | "failed" | "cancelled";
/** One item of a post: a photo or a video at a public https URL. */
export interface MediaItem {
  type: "image" | "video";
  url: string;
}

export interface ScheduledPost {
  id: string;
  accountId: string;
  igUserId: string;
  igUsername: string;
  kind: PostKind;
  media: MediaItem[];
  caption: string;
  shareToFeed: boolean;
  publishAt: string;
  timeZone: string;
  status: PostStatus;
  containerId: string | null;
  /** Carousel item containers, made before the carousel itself. */
  children: string[] | null;
  mediaId: string | null;
  permalink: string | null;
  /** Why a post is waiting (the publishing limit, processing). */
  note: string | null;
  error: string | null;
  attempts: number;
  createdAt: string;
  updatedAt: string;
  publishedAt: string | null;
}

export interface NewPost {
  igUserId: string;
  igUsername: string;
  kind: PostKind;
  media: MediaItem[];
  caption: string;
  shareToFeed: boolean;
  publishAt: string;
  timeZone: string;
}

export interface SavedReply {
  id: string;
  title: string;
  body: string;
}

export const LEAD_STATUSES = ["new", "contacted", "qualified", "customer", "not_a_fit"] as const;
export type LeadStatus = (typeof LEAD_STATUSES)[number];

export interface Contact {
  key: string;
  status: LeadStatus | null;
  tags: string[];
  note: string | null;
}

/** An account may queue this many posts that haven't gone out yet. */
export const MAX_PENDING_POSTS = 500;
export const MAX_SAVED_REPLIES = 100;

const iso = (v: unknown): string | null => (v === null || v === undefined ? null : new Date(v as string).toISOString());

type PostRow = {
  id: string;
  account_id: string;
  ig_user_id: string;
  ig_username: string;
  kind: PostKind;
  media: string;
  caption: string;
  share_to_feed: boolean;
  publish_at: unknown;
  time_zone: string;
  status: PostStatus;
  container_id: string | null;
  children: string | null;
  media_id: string | null;
  permalink: string | null;
  note: string | null;
  error: string | null;
  attempts: number;
  created_at: unknown;
  updated_at: unknown;
  published_at: unknown;
};

const toPost = (r: PostRow): ScheduledPost => ({
  id: r.id,
  accountId: r.account_id,
  igUserId: r.ig_user_id,
  igUsername: r.ig_username,
  kind: r.kind,
  media: JSON.parse(r.media) as MediaItem[],
  caption: r.caption,
  shareToFeed: r.share_to_feed !== false,
  publishAt: iso(r.publish_at)!,
  timeZone: r.time_zone,
  status: r.status,
  containerId: r.container_id,
  children: r.children ? (JSON.parse(r.children) as string[]) : null,
  mediaId: r.media_id,
  permalink: r.permalink,
  note: r.note,
  error: r.error,
  attempts: Number(r.attempts ?? 0),
  createdAt: iso(r.created_at)!,
  updatedAt: iso(r.updated_at)!,
  publishedAt: iso(r.published_at),
});

const migrated = new WeakMap<Db, Promise<void>>();

/** The account store's database: its queries run once the mcpx_* tables exist. */
type Base = ReturnType<ExternalStore["parts"]>;

export class ScheduleInboxStore {
  private readonly db: Db;
  private readonly base: Base;
  private readonly now: () => Date;
  constructor(store: ExternalStore, now?: () => Date) {
    this.base = store.parts();
    this.db = this.base.db;
    this.now = now ?? this.base.now;
  }

  private async q<R = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<R[]> {
    let ready = migrated.get(this.db);
    if (!ready) {
      ready = (async () => {
        // The account store creates mcpx_accounts (which these refer to) before its first query.
        await this.base.query(`SELECT 1`);
        for (const stmt of SCHEDULE_INBOX_SCHEMA) await this.db.query(stmt);
      })();
      migrated.set(this.db, ready);
      ready.catch(() => migrated.delete(this.db));
    }
    await ready;
    return (await this.db.query<R>(sql, params)).rows;
  }

  private at = () => this.now().toISOString();

  // ---------- Scheduled posts ----------
  async addPost(accountId: string, p: NewPost): Promise<ScheduledPost> {
    const [{ n }] = await this.q<{ n: number }>(`SELECT count(*)::int AS n FROM mcpx_scheduled_posts WHERE account_id = $1 AND status IN ('queued', 'processing')`, [accountId]);
    if (Number(n) >= MAX_PENDING_POSTS) throw new Error(`An account can have at most ${MAX_PENDING_POSTS} posts waiting. Cancel some first.`);
    const id = randomBytes(12).toString("base64url");
    const at = this.at();
    const [r] = await this.q<PostRow>(
      `INSERT INTO mcpx_scheduled_posts (id, account_id, ig_user_id, ig_username, kind, media, caption, share_to_feed, publish_at, time_zone, status, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'queued', $11, $11) RETURNING *`,
      [id, accountId, p.igUserId, p.igUsername, p.kind, JSON.stringify(p.media), p.caption, p.shareToFeed, p.publishAt, p.timeZone, at],
    );
    return toPost(r);
  }

  async post(accountId: string, id: string): Promise<ScheduledPost | null> {
    const [r] = await this.q<PostRow>(`SELECT * FROM mcpx_scheduled_posts WHERE id = $1 AND account_id = $2`, [id, accountId]);
    return r ? toPost(r) : null;
  }

  /** Posts whose time falls in [from, to), plus failed ones in that range, oldest first. */
  async postsBetween(accountId: string, from: string, to: string): Promise<ScheduledPost[]> {
    const rows = await this.q<PostRow>(
      `SELECT * FROM mcpx_scheduled_posts WHERE account_id = $1 AND publish_at >= $2 AND publish_at < $3 AND status <> 'cancelled' ORDER BY publish_at ASC LIMIT 500`,
      [accountId, from, to],
    );
    return rows.map(toPost);
  }

  /** What is still to go out, oldest first, and what failed lately. */
  async pending(accountId: string, limit = 100): Promise<ScheduledPost[]> {
    const rows = await this.q<PostRow>(
      `SELECT * FROM mcpx_scheduled_posts WHERE account_id = $1 AND status IN ('queued', 'processing', 'failed') ORDER BY publish_at ASC LIMIT ${Math.max(1, Math.min(500, Math.floor(limit)))}`,
      [accountId],
    );
    return rows.map(toPost);
  }

  async recentPublished(accountId: string, limit = 20): Promise<ScheduledPost[]> {
    const rows = await this.q<PostRow>(
      `SELECT * FROM mcpx_scheduled_posts WHERE account_id = $1 AND status = 'published' ORDER BY published_at DESC LIMIT ${Math.max(1, Math.min(100, Math.floor(limit)))}`,
      [accountId],
    );
    return rows.map(toPost);
  }

  /**
   * Changes a post that hasn't gone out. Any container Instagram already made
   * for it is dropped, so the new media and caption are used.
   */
  async updatePost(accountId: string, id: string, p: NewPost): Promise<ScheduledPost | null> {
    const [r] = await this.q<PostRow>(
      `UPDATE mcpx_scheduled_posts SET ig_user_id = $3, ig_username = $4, kind = $5, media = $6, caption = $7, share_to_feed = $8, publish_at = $9, time_zone = $10,
         status = 'queued', container_id = NULL, children = NULL, note = NULL, error = NULL, attempts = 0, updated_at = $11
       WHERE id = $1 AND account_id = $2 AND status IN ('queued', 'processing', 'failed') AND (locked_until IS NULL OR locked_until < $11) RETURNING *`,
      [id, accountId, p.igUserId, p.igUsername, p.kind, JSON.stringify(p.media), p.caption, p.shareToFeed, p.publishAt, p.timeZone, this.at()],
    );
    return r ? toPost(r) : null;
  }

  async cancelPost(accountId: string, id: string): Promise<boolean> {
    const at = this.at();
    const rows = await this.q(
      `UPDATE mcpx_scheduled_posts SET status = 'cancelled', updated_at = $3 WHERE id = $1 AND account_id = $2 AND status IN ('queued', 'processing', 'failed') AND (locked_until IS NULL OR locked_until < $3) RETURNING id`,
      [id, accountId, at],
    );
    return rows.length > 0;
  }

  /** Moves a waiting or failed post to now, so the next run publishes it. */
  async publishNow(accountId: string, id: string): Promise<boolean> {
    const at = this.at();
    const rows = await this.q(
      `UPDATE mcpx_scheduled_posts SET publish_at = $3, status = CASE WHEN status = 'failed' THEN 'queued' ELSE status END,
         container_id = CASE WHEN status = 'failed' THEN NULL ELSE container_id END, children = CASE WHEN status = 'failed' THEN NULL ELSE children END,
         error = NULL, attempts = 0, updated_at = $3
       WHERE id = $1 AND account_id = $2 AND status IN ('queued', 'processing', 'failed') AND (locked_until IS NULL OR locked_until < $3) RETURNING id`,
      [id, accountId, at],
    );
    return rows.length > 0;
  }

  /** Posts the publisher should look at now: due, or due soon enough to prepare (reels take a while). */
  async duePosts(prepareSeconds: number, limit = 25): Promise<ScheduledPost[]> {
    const until = new Date(this.now().getTime() + prepareSeconds * 1000).toISOString();
    const rows = await this.q<PostRow>(
      `SELECT * FROM mcpx_scheduled_posts WHERE status IN ('queued', 'processing') AND publish_at <= $1 AND (locked_until IS NULL OR locked_until < $2) AND NOT ${disabledAccount("account_id")} ORDER BY publish_at ASC LIMIT ${Math.max(1, Math.min(100, Math.floor(limit)))}`,
      [until, this.at()],
    );
    return rows.map(toPost);
  }

  /** Takes a post for one run, so two runs can't publish it twice. */
  async claim(id: string, seconds = 120): Promise<boolean> {
    const at = this.at();
    const rows = await this.q(
      `UPDATE mcpx_scheduled_posts SET locked_until = $2 WHERE id = $1 AND status IN ('queued', 'processing') AND (locked_until IS NULL OR locked_until < $3) RETURNING id`,
      [id, new Date(this.now().getTime() + seconds * 1000).toISOString(), at],
    );
    return rows.length > 0;
  }

  /** Saves what a run did and lets go of the post. */
  async savePost(
    id: string,
    patch: Partial<Pick<ScheduledPost, "status" | "containerId" | "children" | "mediaId" | "permalink" | "note" | "error" | "attempts" | "publishedAt">>,
  ): Promise<void> {
    const cols: string[] = [];
    const vals: unknown[] = [id];
    const set = (col: string, v: unknown) => {
      vals.push(v);
      cols.push(`${col} = $${vals.length}`);
    };
    if (patch.status !== undefined) set("status", patch.status);
    if (patch.containerId !== undefined) set("container_id", patch.containerId);
    if (patch.children !== undefined) set("children", patch.children ? JSON.stringify(patch.children) : null);
    if (patch.mediaId !== undefined) set("media_id", patch.mediaId);
    if (patch.permalink !== undefined) set("permalink", patch.permalink);
    if (patch.note !== undefined) set("note", patch.note);
    if (patch.error !== undefined) set("error", patch.error ? patch.error.slice(0, 1000) : null);
    if (patch.attempts !== undefined) set("attempts", patch.attempts);
    if (patch.publishedAt !== undefined) set("published_at", patch.publishedAt);
    set("updated_at", this.at());
    cols.push("locked_until = NULL");
    await this.q(`UPDATE mcpx_scheduled_posts SET ${cols.join(", ")} WHERE id = $1`, vals);
  }

  // ---------- Saved replies ----------
  async savedReplies(accountId: string): Promise<SavedReply[]> {
    return this.q<SavedReply>(`SELECT id, title, body FROM mcpx_saved_replies WHERE account_id = $1 ORDER BY title ASC`, [accountId]);
  }

  async savedReply(accountId: string, id: string): Promise<SavedReply | null> {
    return (await this.q<SavedReply>(`SELECT id, title, body FROM mcpx_saved_replies WHERE id = $1 AND account_id = $2`, [id, accountId]))[0] ?? null;
  }

  async addSavedReply(accountId: string, title: string, body: string): Promise<SavedReply> {
    const [{ n }] = await this.q<{ n: number }>(`SELECT count(*)::int AS n FROM mcpx_saved_replies WHERE account_id = $1`, [accountId]);
    if (Number(n) >= MAX_SAVED_REPLIES) throw new Error(`An account can keep at most ${MAX_SAVED_REPLIES} saved replies. Delete some first.`);
    const id = randomBytes(9).toString("base64url");
    await this.q(`INSERT INTO mcpx_saved_replies (id, account_id, title, body, created_at) VALUES ($1, $2, $3, $4, $5)`, [id, accountId, title, body, this.at()]);
    return { id, title, body };
  }

  async updateSavedReply(accountId: string, id: string, title: string, body: string): Promise<boolean> {
    return (await this.q(`UPDATE mcpx_saved_replies SET title = $3, body = $4 WHERE id = $1 AND account_id = $2 RETURNING id`, [id, accountId, title, body])).length > 0;
  }

  async deleteSavedReply(accountId: string, id: string): Promise<boolean> {
    return (await this.q(`DELETE FROM mcpx_saved_replies WHERE id = $1 AND account_id = $2 RETURNING id`, [id, accountId])).length > 0;
  }

  // ---------- Contacts (lead status and tags) ----------
  async contacts(accountId: string, keys: string[]): Promise<Map<string, Contact>> {
    const out = new Map<string, Contact>();
    if (!keys.length) return out;
    const rows = await this.q<{ contact_key: string; status: LeadStatus | null; tags: string; note: string | null }>(
      `SELECT contact_key, status, tags, note FROM mcpx_inbox_contacts WHERE account_id = $1 AND contact_key = ANY($2)`,
      [accountId, keys],
    );
    for (const r of rows) out.set(r.contact_key, { key: r.contact_key, status: r.status, tags: JSON.parse(r.tags) as string[], note: r.note });
    return out;
  }

  async allTags(accountId: string): Promise<string[]> {
    const rows = await this.q<{ tags: string }>(`SELECT tags FROM mcpx_inbox_contacts WHERE account_id = $1`, [accountId]);
    return [...new Set(rows.flatMap((r) => JSON.parse(r.tags) as string[]))].sort();
  }

  async saveContact(accountId: string, c: Contact): Promise<void> {
    await this.q(
      `INSERT INTO mcpx_inbox_contacts (account_id, contact_key, status, tags, note, updated_at) VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (account_id, contact_key) DO UPDATE SET status = EXCLUDED.status, tags = EXCLUDED.tags, note = EXCLUDED.note, updated_at = EXCLUDED.updated_at`,
      [accountId, c.key, c.status, JSON.stringify(c.tags), c.note, this.at()],
    );
  }

  // ---------- Read marks ----------
  async reads(accountId: string, threadIds: string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    if (!threadIds.length) return out;
    const rows = await this.q<{ thread_id: string; read_at: unknown }>(`SELECT thread_id, read_at FROM mcpx_inbox_reads WHERE account_id = $1 AND thread_id = ANY($2)`, [accountId, threadIds]);
    for (const r of rows) out.set(r.thread_id, iso(r.read_at)!);
    return out;
  }

  async markRead(accountId: string, threadId: string, at = this.at()): Promise<void> {
    await this.q(
      `INSERT INTO mcpx_inbox_reads (account_id, thread_id, read_at) VALUES ($1, $2, $3) ON CONFLICT (account_id, thread_id) DO UPDATE SET read_at = EXCLUDED.read_at`,
      [accountId, threadId, at],
    );
  }

  async markUnread(accountId: string, threadId: string): Promise<void> {
    await this.q(`DELETE FROM mcpx_inbox_reads WHERE account_id = $1 AND thread_id = $2`, [accountId, threadId]);
  }
}
