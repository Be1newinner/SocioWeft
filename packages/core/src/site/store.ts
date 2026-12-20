import { randomUUID } from "node:crypto";
import type { Db, ExternalStore } from "../external/store.js";
import { WORKSPACE_EMAIL_DOMAIN } from "../workspaces/schema.js";
import { WorkspaceStore } from "../workspaces/store.js";

/** Leaves out agency client workspaces, which are accounts with made-up addresses. */
const NOT_WORKSPACE = `email NOT LIKE '%@${WORKSPACE_EMAIL_DOMAIN}'`;

/**
 * The public site's content and the owner's admin panel: blog posts, page
 * text, contact-form messages, site settings, disabled accounts and the
 * admin log. Tables sit beside the mcpx_* tables in the app's own Postgres
 * (src/external/schema.ts is untouched); every statement is idempotent and
 * runs once per process before the first query, after the core tables.
 *
 * mcpx_site_account_flags has no foreign key on purpose: deleting an account
 * (ExternalStore.deleteAccount) must not trip over it, and a flag left for a
 * deleted account matches nothing.
 */
export const SITE_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS mcpx_site_posts (
    id               TEXT PRIMARY KEY,
    slug             TEXT NOT NULL UNIQUE,
    title            TEXT NOT NULL,
    summary          TEXT NOT NULL,
    body             TEXT NOT NULL,
    category         TEXT NOT NULL,
    tags             TEXT NOT NULL,
    status           TEXT NOT NULL,
    publish_at       TIMESTAMPTZ,
    cover_url        TEXT,
    seo_title        TEXT,
    seo_description  TEXT,
    author           TEXT NOT NULL,
    created_at       TIMESTAMPTZ NOT NULL,
    updated_at       TIMESTAMPTZ NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS mcpx_site_posts_status_idx ON mcpx_site_posts (status, publish_at)`,
  // Text that replaces a built-in page (privacy, terms, ...) or a page the owner added at /pages/<slug>.
  `CREATE TABLE IF NOT EXISTS mcpx_site_pages (
    slug         TEXT PRIMARY KEY,
    title        TEXT NOT NULL,
    description  TEXT NOT NULL,
    body         TEXT NOT NULL,
    published    BOOLEAN NOT NULL DEFAULT true,
    updated_at   TIMESTAMPTZ NOT NULL,
    updated_by   TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS mcpx_site_messages (
    id          TEXT PRIMARY KEY,
    email       TEXT NOT NULL,
    phone       TEXT,
    message     TEXT NOT NULL,
    created_at  TIMESTAMPTZ NOT NULL,
    read_at     TIMESTAMPTZ
  )`,
  `CREATE INDEX IF NOT EXISTS mcpx_site_messages_created_idx ON mcpx_site_messages (created_at)`,
  `CREATE TABLE IF NOT EXISTS mcpx_site_settings (
    key         TEXT PRIMARY KEY,
    value       TEXT NOT NULL,
    updated_at  TIMESTAMPTZ NOT NULL
  )`,
  // mcpx_site_account_flags lives in the core schema (src/external/schema.ts), created before these.
  `CREATE TABLE IF NOT EXISTS mcpx_admin_log (
    id       TEXT PRIMARY KEY,
    at       TIMESTAMPTZ NOT NULL,
    who      TEXT NOT NULL,
    action   TEXT NOT NULL,
    target   TEXT,
    details  TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS mcpx_admin_log_at_idx ON mcpx_admin_log (at)`,
];

/** Contact messages are kept this long, then removed. The privacy policy says so. */
export const MESSAGE_DAYS = 365;
export const ADMIN_LOG_LIMIT = 2000;

export type PostStatus = "draft" | "published";

export interface Post {
  id: string;
  slug: string;
  title: string;
  summary: string;
  /** Markdown (src/site/markdown.ts). */
  body: string;
  category: string;
  tags: string[];
  status: PostStatus;
  /** When a published post goes live; in the future means scheduled. */
  publishAt: string | null;
  coverUrl: string | null;
  seoTitle: string | null;
  seoDescription: string | null;
  author: string;
  createdAt: string;
  updatedAt: string;
}

export type PostInput = Omit<Post, "id" | "createdAt" | "updatedAt">;

export interface SitePage {
  slug: string;
  title: string;
  description: string;
  /** Markdown. */
  body: string;
  published: boolean;
  updatedAt: string;
  updatedBy: string;
}

export interface Message {
  id: string;
  email: string;
  phone: string | null;
  message: string;
  createdAt: string;
  readAt: string | null;
}

export interface AdminLogEntry {
  at: string;
  who: string;
  action: string;
  target: string | null;
  details: string | null;
}

export interface AccountRowView {
  id: string;
  email: string;
  verified: boolean;
  enabled: boolean;
  createdAt: string;
  hasPassword: boolean;
  disabledAt: string | null;
  services: string[];
  tokens: number;
  lastActivity: string | null;
}

/** What the owner can change on the public site without code. */
export interface SiteSettings {
  siteName: string;
  tagline: string;
  /** One line shown above the header on every public page; empty hides it. */
  announcement: string;
  /** Shown on /pricing above the plans. */
  pricingNote: string;
  twitter: string;
  linkedin: string;
  instagram: string;
  github: string;
}

export const DEFAULT_SETTINGS: SiteSettings = {
  siteName: "SocioWeft",
  tagline: "Grow your search and Instagram from one place, and ask Claude about any of it.",
  announcement: "",
  pricingNote: "SocioWeft is free while we're in early access. Paid plans will come later, and we'll say so here first.",
  twitter: "",
  linkedin: "",
  instagram: "",
  github: "",
};

export const SETTING_LIMITS: Record<keyof SiteSettings, number> = {
  siteName: 40,
  tagline: 200,
  announcement: 200,
  pricingNote: 500,
  twitter: 200,
  linkedin: 200,
  instagram: 200,
  github: 200,
};

const iso = (v: unknown): string | null => (v === null || v === undefined ? null : new Date(v as string).toISOString());

/** A URL slug: lower-case letters, digits and single dashes. */
export function slugify(s: string): string {
  return s
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80)
    .replace(/-+$/g, "");
}

/** disabled_by on a client workspace disabled because its agency was. */
const CLIENT_OF = "agency:";

export const validSlug = (s: string) => /^[a-z0-9]+(-[a-z0-9]+)*$/.test(s) && s.length <= 80;

/** Tags as typed: comma separated, trimmed, lower-case, unique, at most 10. */
export function cleanTags(s: string): string[] {
  const out: string[] = [];
  for (const t of s.split(",")) {
    const v = t.trim().toLowerCase().replace(/\s+/g, " ").slice(0, 40);
    if (v && !out.includes(v)) out.push(v);
  }
  return out.slice(0, 10);
}

type PostRow = {
  id: string;
  slug: string;
  title: string;
  summary: string;
  body: string;
  category: string;
  tags: string;
  status: string;
  publish_at: unknown;
  cover_url: string | null;
  seo_title: string | null;
  seo_description: string | null;
  author: string;
  created_at: unknown;
  updated_at: unknown;
};

const toPost = (r: PostRow): Post => ({
  id: r.id,
  slug: r.slug,
  title: r.title,
  summary: r.summary,
  body: r.body,
  category: r.category,
  tags: r.tags ? r.tags.split(",").filter(Boolean) : [],
  status: r.status === "published" ? "published" : "draft",
  publishAt: iso(r.publish_at),
  coverUrl: r.cover_url,
  seoTitle: r.seo_title,
  seoDescription: r.seo_description,
  author: r.author,
  createdAt: iso(r.created_at)!,
  updatedAt: iso(r.updated_at)!,
});

/** True when a post can be seen on the public site at `now`. */
export const isLive = (p: Pick<Post, "status" | "publishAt">, now: Date) => p.status === "published" && p.publishAt !== null && new Date(p.publishAt) <= now;

const migrated = new WeakMap<Db, Promise<void>>();

export class SiteStore {
  constructor(private readonly ext: ExternalStore) {}

  private get parts() {
    return this.ext.parts();
  }

  now(): Date {
    return this.parts.now();
  }

  private async q<R = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<R[]> {
    const { db, query } = this.parts;
    let ready = migrated.get(db);
    if (!ready) {
      ready = (async () => {
        await query("SELECT 1"); // the core tables first
        for (const stmt of SITE_SCHEMA) await db.query(stmt);
      })();
      migrated.set(db, ready);
      ready.catch(() => migrated.delete(db));
    }
    await ready;
    return query<R>(sql, params);
  }

  private at = () => this.now().toISOString();

  // ---------- Posts ----------
  async posts(o: { q?: string; limit?: number } = {}): Promise<Post[]> {
    const rows = await this.q<PostRow>(`SELECT * FROM mcpx_site_posts ORDER BY updated_at DESC LIMIT $1`, [Math.min(o.limit ?? 500, 500)]);
    const q = o.q?.trim().toLowerCase();
    return rows.map(toPost).filter((p) => !q || p.title.toLowerCase().includes(q) || p.slug.includes(q) || p.category.toLowerCase().includes(q));
  }

  /** Posts visitors can see, newest first. */
  async livePosts(o: { category?: string; tag?: string } = {}): Promise<Post[]> {
    const rows = await this.q<PostRow>(`SELECT * FROM mcpx_site_posts WHERE status = 'published' AND publish_at <= $1 ORDER BY publish_at DESC LIMIT 1000`, [this.at()]);
    return rows
      .map(toPost)
      .filter((p) => (!o.category || slugify(p.category) === o.category) && (!o.tag || p.tags.some((t) => slugify(t) === o.tag)));
  }

  async post(id: string): Promise<Post | null> {
    const [r] = await this.q<PostRow>(`SELECT * FROM mcpx_site_posts WHERE id = $1`, [id]);
    return r ? toPost(r) : null;
  }

  async postBySlug(slug: string): Promise<Post | null> {
    const [r] = await this.q<PostRow>(`SELECT * FROM mcpx_site_posts WHERE slug = $1`, [slug]);
    return r ? toPost(r) : null;
  }

  /** Creates (no id) or updates a post. Throws when the slug belongs to another post. */
  async savePost(input: PostInput, id?: string): Promise<Post> {
    const other = await this.postBySlug(input.slug);
    if (other && other.id !== id) throw new Error(`Another post already uses the address /blog/${input.slug}.`);
    const values = [
      input.slug,
      input.title,
      input.summary,
      input.body,
      input.category,
      input.tags.join(","),
      input.status,
      input.publishAt,
      input.coverUrl,
      input.seoTitle,
      input.seoDescription,
      input.author,
      this.at(),
    ];
    if (id) {
      const rows = await this.q<PostRow>(
        `UPDATE mcpx_site_posts SET slug = $1, title = $2, summary = $3, body = $4, category = $5, tags = $6, status = $7, publish_at = $8, cover_url = $9, seo_title = $10, seo_description = $11, author = $12, updated_at = $13 WHERE id = $14 RETURNING *`,
        [...values, id],
      );
      if (!rows[0]) throw new Error("That post no longer exists.");
      return toPost(rows[0]);
    }
    const rows = await this.q<PostRow>(
      `INSERT INTO mcpx_site_posts (slug, title, summary, body, category, tags, status, publish_at, cover_url, seo_title, seo_description, author, updated_at, id, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $13) RETURNING *`,
      [...values, randomUUID()],
    );
    return toPost(rows[0]);
  }

  async deletePost(id: string): Promise<boolean> {
    const before = await this.post(id);
    if (!before) return false;
    await this.q(`DELETE FROM mcpx_site_posts WHERE id = $1`, [id]);
    return true;
  }

  // ---------- Pages ----------
  async pages(): Promise<SitePage[]> {
    const rows = await this.q<Record<string, unknown>>(`SELECT * FROM mcpx_site_pages ORDER BY slug`);
    return rows.map(toPage);
  }

  async page(slug: string): Promise<SitePage | null> {
    const [r] = await this.q<Record<string, unknown>>(`SELECT * FROM mcpx_site_pages WHERE slug = $1`, [slug]);
    return r ? toPage(r) : null;
  }

  async savePage(p: Omit<SitePage, "updatedAt">): Promise<SitePage> {
    await this.q(`DELETE FROM mcpx_site_pages WHERE slug = $1`, [p.slug]);
    const [r] = await this.q<Record<string, unknown>>(
      `INSERT INTO mcpx_site_pages (slug, title, description, body, published, updated_at, updated_by) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
      [p.slug, p.title, p.description, p.body, p.published, this.at(), p.updatedBy],
    );
    return toPage(r);
  }

  async deletePage(slug: string): Promise<boolean> {
    if (!(await this.page(slug))) return false;
    await this.q(`DELETE FROM mcpx_site_pages WHERE slug = $1`, [slug]);
    return true;
  }

  // ---------- Contact messages ----------
  async addMessage(m: { email: string; phone: string | null; message: string }): Promise<string> {
    const id = randomUUID();
    await this.q(`INSERT INTO mcpx_site_messages (id, email, phone, message, created_at) VALUES ($1, $2, $3, $4, $5)`, [id, m.email, m.phone, m.message, this.at()]);
    return id;
  }

  /** Newest first. Messages older than MESSAGE_DAYS are removed first. */
  async messages(o: { unreadOnly?: boolean } = {}): Promise<Message[]> {
    await this.q(`DELETE FROM mcpx_site_messages WHERE created_at < $1`, [new Date(this.now().getTime() - MESSAGE_DAYS * 86_400_000).toISOString()]);
    const rows = await this.q<Record<string, unknown>>(`SELECT * FROM mcpx_site_messages ORDER BY created_at DESC LIMIT 500`);
    return rows.map(toMessage).filter((m) => !o.unreadOnly || !m.readAt);
  }

  async message(id: string): Promise<Message | null> {
    const [r] = await this.q<Record<string, unknown>>(`SELECT * FROM mcpx_site_messages WHERE id = $1`, [id]);
    return r ? toMessage(r) : null;
  }

  async markMessage(id: string, read: boolean): Promise<boolean> {
    if (!(await this.message(id))) return false;
    await this.q(`UPDATE mcpx_site_messages SET read_at = $2 WHERE id = $1`, [id, read ? this.at() : null]);
    return true;
  }

  async deleteMessage(id: string): Promise<boolean> {
    if (!(await this.message(id))) return false;
    await this.q(`DELETE FROM mcpx_site_messages WHERE id = $1`, [id]);
    return true;
  }

  async unreadMessages(): Promise<number> {
    const [r] = await this.q<{ n: unknown }>(`SELECT COUNT(*) AS n FROM mcpx_site_messages WHERE read_at IS NULL`);
    return Number(r?.n ?? 0);
  }

  // ---------- Settings ----------
  async settings(): Promise<SiteSettings> {
    const rows = await this.q<{ key: string; value: string }>(`SELECT key, value FROM mcpx_site_settings`);
    const out: SiteSettings = { ...DEFAULT_SETTINGS };
    for (const r of rows) if (r.key in out) (out as unknown as Record<string, string>)[r.key] = r.value;
    return out;
  }

  async saveSettings(s: SiteSettings): Promise<void> {
    for (const [key, value] of Object.entries(s)) {
      await this.q(`DELETE FROM mcpx_site_settings WHERE key = $1`, [key]);
      await this.q(`INSERT INTO mcpx_site_settings (key, value, updated_at) VALUES ($1, $2, $3)`, [key, value, this.at()]);
    }
  }

  // ---------- Accounts (the owner's view) ----------
  async disabled(accountId: string): Promise<boolean> {
    return (await this.q(`SELECT account_id FROM mcpx_site_account_flags WHERE account_id = $1`, [accountId])).length > 0;
  }

  async disabledReason(accountId: string): Promise<string | null> {
    return (await this.q<{ reason: string | null }>(`SELECT reason FROM mcpx_site_account_flags WHERE account_id = $1`, [accountId]))[0]?.reason ?? null;
  }

  /**
   * Disables an account: it can't sign in, its open sessions end (session
   * version bumped) and its MCP switch is turned off, so every tool call is
   * refused. Nothing it owns is deleted; enabling it again restores sign-in
   * (the owner of the account turns MCP access back on themselves).
   */
  async disableAccount(accountId: string, by: string, reason: string | null): Promise<void> {
    // An agency's client workspaces go with it: their tokens, crons and reports stop too.
    const clients = (await new WorkspaceStore(this.ext).clients(accountId)).map((c) => c.id);
    for (const id of [accountId, ...clients]) {
      await this.q(`DELETE FROM mcpx_site_account_flags WHERE account_id = $1`, [id]);
      await this.q(`INSERT INTO mcpx_site_account_flags (account_id, disabled_at, disabled_by, reason) VALUES ($1, $2, $3, $4)`, [id, this.at(), id === accountId ? by : `${CLIENT_OF}${accountId}`, reason]);
      await this.q(`UPDATE mcpx_accounts SET enabled = false, session_version = session_version + 1 WHERE id = $1`, [id]);
    }
    await this.ext.log(accountId, { who: "SocioWeft admin", tool: null, resource: "account", target: "disabled", outcome: "applied", ...(clients.length ? { params: { clients_disabled: clients.length } } : {}) });
  }

  async enableAccount(accountId: string): Promise<void> {
    // Clients disabled along with this agency come back with it (their owner turns MCP access back on).
    await this.q(`DELETE FROM mcpx_site_account_flags WHERE disabled_by = $1`, [`${CLIENT_OF}${accountId}`]);
    await this.q(`DELETE FROM mcpx_site_account_flags WHERE account_id = $1`, [accountId]);
    await this.ext.log(accountId, { who: "SocioWeft admin", tool: null, resource: "account", target: "enabled again", outcome: "applied" });
  }

  async accounts(o: { q?: string; limit?: number; offset?: number } = {}): Promise<{ rows: AccountRowView[]; total: number }> {
    const q = (o.q ?? "").trim().toLowerCase();
    const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    // Agency client workspaces are accounts too, with made-up addresses (src/workspaces); they aren't people, so they stay out.
    const where = q ? `WHERE email LIKE $1 AND ${NOT_WORKSPACE}` : `WHERE ${NOT_WORKSPACE}`;
    const params = q ? [like] : [];
    const [{ n }] = await this.q<{ n: unknown }>(`SELECT COUNT(*) AS n FROM mcpx_accounts ${where}`, params);
    const limit = Math.min(o.limit ?? 50, 200);
    const accounts = await this.q<Record<string, unknown>>(
      `SELECT id, email, verified, enabled, created_at, password_hash FROM mcpx_accounts ${where} ORDER BY created_at DESC LIMIT ${limit} OFFSET ${Math.max(0, Math.floor(o.offset ?? 0))}`,
      params,
    );
    const ids = accounts.map((a) => String(a.id));
    if (!ids.length) return { rows: [], total: Number(n) };
    const list = ids.map((_, i) => `$${i + 1}`).join(", ");
    const [flags, conns, tokens, last] = await Promise.all([
      this.q<{ account_id: string; disabled_at: unknown }>(`SELECT account_id, disabled_at FROM mcpx_site_account_flags WHERE account_id IN (${list})`, ids),
      this.q<{ account_id: string; service: string }>(`SELECT account_id, service FROM mcpx_connections WHERE account_id IN (${list})`, ids),
      this.q<{ account_id: string }>(`SELECT account_id FROM mcpx_tokens WHERE revoked_at IS NULL AND account_id IN (${list})`, ids),
      this.q<{ account_id: string; at: unknown }>(`SELECT account_id, MAX(at) AS at FROM mcpx_activity_log WHERE account_id IN (${list}) GROUP BY account_id`, ids),
    ]);
    const rows = accounts.map((a) => {
      const id = String(a.id);
      return {
        id,
        email: String(a.email),
        verified: a.verified === true,
        enabled: a.enabled === true,
        createdAt: iso(a.created_at)!,
        hasPassword: Boolean(a.password_hash),
        disabledAt: iso(flags.find((f) => f.account_id === id)?.disabled_at),
        // The IndexNow key is made for every account, so it isn't something they connected.
        services: conns.filter((c) => c.account_id === id && c.service !== "indexnow").map((c) => c.service).sort(),
        tokens: tokens.filter((t) => t.account_id === id).length,
        lastActivity: iso(last.find((l) => l.account_id === id)?.at),
      };
    });
    return { rows, total: Number(n) };
  }

  // ---------- Stats ----------
  async stats(days = 30): Promise<{
    accounts: number;
    verified: number;
    mcpOn: number;
    disabled: number;
    new7: number;
    new30: number;
    calls7: number;
    posts: number;
    livePosts: number;
    unread: number;
    signupsByDay: { day: string; n: number }[];
  }> {
    const now = this.now();
    const ago = (d: number) => new Date(now.getTime() - d * 86_400_000).toISOString();
    const count = async (sql: string, params: unknown[] = []) => Number((await this.q<{ n: unknown }>(sql, params))[0]?.n ?? 0);
    const [accounts, verified, mcpOn, disabled, new7, new30, calls7, posts, livePosts, unread, recent] = await Promise.all([
      count(`SELECT COUNT(*) AS n FROM mcpx_accounts WHERE ${NOT_WORKSPACE}`),
      count(`SELECT COUNT(*) AS n FROM mcpx_accounts WHERE verified = true AND ${NOT_WORKSPACE}`),
      count(`SELECT COUNT(*) AS n FROM mcpx_accounts WHERE enabled = true AND ${NOT_WORKSPACE}`),
      count(`SELECT COUNT(*) AS n FROM mcpx_site_account_flags`),
      count(`SELECT COUNT(*) AS n FROM mcpx_accounts WHERE created_at >= $1 AND ${NOT_WORKSPACE}`, [ago(7)]),
      count(`SELECT COUNT(*) AS n FROM mcpx_accounts WHERE created_at >= $1 AND ${NOT_WORKSPACE}`, [ago(30)]),
      count(`SELECT COUNT(*) AS n FROM mcpx_activity_log WHERE tool IS NOT NULL AND at >= $1`, [ago(7)]),
      count(`SELECT COUNT(*) AS n FROM mcpx_site_posts`),
      count(`SELECT COUNT(*) AS n FROM mcpx_site_posts WHERE status = 'published' AND publish_at <= $1`, [now.toISOString()]),
      count(`SELECT COUNT(*) AS n FROM mcpx_site_messages WHERE read_at IS NULL`),
      this.q<{ created_at: unknown }>(`SELECT created_at FROM mcpx_accounts WHERE created_at >= $1 AND ${NOT_WORKSPACE}`, [ago(days)]),
    ]);
    const byDay = new Map<string, number>();
    for (let i = days - 1; i >= 0; i--) byDay.set(ago(i).slice(0, 10), 0);
    for (const r of recent) {
      const d = iso(r.created_at)!.slice(0, 10);
      if (byDay.has(d)) byDay.set(d, byDay.get(d)! + 1);
    }
    return { accounts, verified, mcpOn, disabled, new7, new30, calls7, posts, livePosts, unread, signupsByDay: [...byDay].map(([day, n]) => ({ day, n })) };
  }

  /**
   * What people use, for the admin app's overview: accounts by type, connected
   * services, automations, scheduled posts and the background jobs' health.
   * Each figure is read on its own; one whose table isn't there yet (a feature
   * no account has opened) is null instead of failing the page.
   */
  async usage(): Promise<UsageStats> {
    const now = this.now();
    const ago = (m: number) => new Date(now.getTime() - m * 60_000).toISOString();
    const count = async (sql: string, params: unknown[] = []) => {
      try {
        return Number((await this.q<{ n: unknown }>(sql, params))[0]?.n ?? 0);
      } catch {
        return null;
      }
    };
    const people = `account_id IN (SELECT id FROM mcpx_accounts WHERE ${NOT_WORKSPACE})`;
    const [agencies, clientWorkspaces, tokens, activeAccounts7, rulesOn, rulesAll, postsQueued, postsLate, postsFailed7, posted7, jobsPending, jobsLate, bioPages] = await Promise.all([
      count(`SELECT COUNT(*) AS n FROM mcpx_account_profiles WHERE kind = 'agency' AND ${people}`),
      count(`SELECT COUNT(*) AS n FROM mcpx_workspaces`),
      count(`SELECT COUNT(*) AS n FROM mcpx_tokens WHERE revoked_at IS NULL`),
      count(`SELECT COUNT(DISTINCT account_id) AS n FROM mcpx_activity_log WHERE at >= $1`, [ago(7 * 1440)]),
      count(`SELECT COUNT(*) AS n FROM mcpx_ig_rules WHERE enabled = true`),
      count(`SELECT COUNT(*) AS n FROM mcpx_ig_rules`),
      count(`SELECT COUNT(*) AS n FROM mcpx_scheduled_posts WHERE status IN ('queued', 'processing')`),
      // Due more than 15 minutes ago and still waiting: the publishing job isn't keeping up.
      count(`SELECT COUNT(*) AS n FROM mcpx_scheduled_posts WHERE status IN ('queued', 'processing') AND publish_at < $1`, [ago(15)]),
      count(`SELECT COUNT(*) AS n FROM mcpx_scheduled_posts WHERE status = 'failed' AND updated_at >= $1`, [ago(7 * 1440)]),
      count(`SELECT COUNT(*) AS n FROM mcpx_scheduled_posts WHERE status = 'published' AND published_at >= $1`, [ago(7 * 1440)]),
      count(`SELECT COUNT(*) AS n FROM mcpx_ig_jobs WHERE done_at IS NULL`),
      count(`SELECT COUNT(*) AS n FROM mcpx_ig_jobs WHERE done_at IS NULL AND due_at < $1`, [ago(15)]),
      count(`SELECT COUNT(*) AS n FROM mcpx_bio_pages`),
    ]);
    let services: { service: string; n: number }[] = [];
    try {
      // The IndexNow key is made for every account, so it isn't something they connected.
      services = (await this.q<{ service: string; n: unknown }>(`SELECT service, COUNT(*) AS n FROM mcpx_connections WHERE service <> 'indexnow' AND ${people} GROUP BY service`))
        .map((r) => ({ service: String(r.service), n: Number(r.n) }))
        .sort((a, b) => b.n - a.n || a.service.localeCompare(b.service));
    } catch {
      services = [];
    }
    const accounts = (await count(`SELECT COUNT(*) AS n FROM mcpx_accounts WHERE ${NOT_WORKSPACE}`)) ?? 0;
    return {
      byKind: { individual: agencies === null ? null : accounts - agencies, agency: agencies },
      clientWorkspaces,
      tokens,
      activeAccounts7,
      services,
      automations: { on: rulesOn, all: rulesAll },
      scheduledPosts: { queued: postsQueued, late: postsLate, failed7: postsFailed7, published7: posted7 },
      jobs: { pending: jobsPending, late: jobsLate },
      bioPages,
    };
  }

  // ---------- Admin log ----------
  async logAdmin(who: string, action: string, target: string | null = null, details: Record<string, unknown> | null = null): Promise<void> {
    await this.q(`INSERT INTO mcpx_admin_log (id, at, who, action, target, details) VALUES ($1, $2, $3, $4, $5, $6)`, [
      randomUUID(),
      this.at(),
      who,
      action,
      target,
      details ? JSON.stringify(details).slice(0, 2000) : null,
    ]);
  }

  async adminLog(limit = 200): Promise<AdminLogEntry[]> {
    const rows = await this.q<Record<string, unknown>>(`SELECT * FROM mcpx_admin_log ORDER BY at DESC LIMIT ${Math.min(limit, ADMIN_LOG_LIMIT)}`);
    return rows.map((r) => ({ at: iso(r.at)!, who: String(r.who), action: String(r.action), target: (r.target as string | null) ?? null, details: (r.details as string | null) ?? null }));
  }
}

export interface UsageStats {
  /** People's accounts by the type picked at sign-up (agency client workspaces aren't counted). */
  byKind: { individual: number | null; agency: number | null };
  clientWorkspaces: number | null;
  /** Connector tokens not revoked. */
  tokens: number | null;
  /** Accounts with anything in their activity log in the last 7 days. */
  activeAccounts7: number | null;
  /** How many accounts connected each service, most first. */
  services: { service: string; n: number }[];
  automations: { on: number | null; all: number | null };
  scheduledPosts: { queued: number | null; late: number | null; failed7: number | null; published7: number | null };
  /** Automation follow-ups and queued DMs. */
  jobs: { pending: number | null; late: number | null };
  bioPages: number | null;
}

const toPage = (r: Record<string, unknown>): SitePage => ({
  slug: String(r.slug),
  title: String(r.title),
  description: String(r.description),
  body: String(r.body),
  published: r.published === true,
  updatedAt: iso(r.updated_at)!,
  updatedBy: String(r.updated_by),
});

const toMessage = (r: Record<string, unknown>): Message => ({
  id: String(r.id),
  email: String(r.email),
  phone: (r.phone as string | null) ?? null,
  message: String(r.message),
  createdAt: iso(r.created_at)!,
  readAt: iso(r.read_at),
});
