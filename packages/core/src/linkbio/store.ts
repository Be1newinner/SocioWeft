import { randomBytes } from "node:crypto";
import type { ExternalStore } from "../external/store.js";
import { ensureTables } from "../external/tables.js";
import { BIO_SCHEMA } from "./schema.js";

/** Days a released handle stays reserved for the account that gave it up. */
export const HANDLE_HOLD_DAYS = 60;
import { dayOf, KEEP_DAYS, lastDays, MAX_LINKS, THEMES, type Device, type Theme } from "./rules.js";

/**
 * Link-in-bio pages, links and their visit and click events, in the external
 * MCP's own Postgres database (the same pool as ExternalStore). Every method
 * that changes something takes the account id, so an account only ever
 * touches its own page and links. Input is checked by the caller with
 * rules.ts; this class only stores it.
 */

export interface BioPage {
  accountId: string;
  handle: string;
  title: string;
  bio: string;
  avatarUrl: string | null;
  theme: Theme;
  published: boolean;
  updatedAt: string;
}

export interface BioLink {
  id: string;
  position: number;
  title: string;
  url: string;
  enabled: boolean;
}

export interface BioEvent {
  accountId: string;
  kind: "view" | "click";
  linkId: string | null;
  referrer: string | null;
  device: Device;
  country: string | null;
}

export interface Count {
  key: string;
  count: number;
}

export interface BioStats {
  days: number;
  from: string;
  to: string;
  views: number;
  clicks: number;
  /** Clicks per view, as a percentage with one decimal, or null with no views. */
  clickRate: number | null;
  links: { id: string; title: string; url: string | null; enabled: boolean; deleted: boolean; clicks: number }[];
  daily: { day: string; views: number; clicks: number }[];
  referrers: Count[];
  devices: Count[];
  countries: Count[];
}

const iso = (v: unknown) => new Date(v as string).toISOString();

type PageRow = { account_id: string; handle: string; title: string; bio: string; avatar_url: string | null; theme: string; published: boolean; updated_at: unknown };
const toPage = (r: PageRow): BioPage => ({
  accountId: r.account_id,
  handle: r.handle,
  title: r.title,
  bio: r.bio,
  avatarUrl: r.avatar_url || null,
  theme: (THEMES as readonly string[]).includes(r.theme) ? (r.theme as Theme) : "sand",
  published: r.published === true,
  updatedAt: iso(r.updated_at),
});
type LinkRow = { id: string; position: number; title: string; url: string; enabled: boolean };
const toLink = (r: LinkRow): BioLink => ({ id: r.id, position: Number(r.position), title: r.title, url: r.url, enabled: r.enabled === true });

export class BioStore {
  constructor(
    private readonly store: ExternalStore,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** Creates the tables once per process (after the accounts table they refer to), then runs the query. */
  private async q<R = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<R[]> {
    await ensureTables(this.store, "linkbio", BIO_SCHEMA);
    return (await this.store.parts().db.query<R>(sql, params)).rows;
  }

  private at = () => this.now().toISOString();

  // ---------- Page ----------
  async page(accountId: string): Promise<BioPage | null> {
    const [r] = await this.q<PageRow>(`SELECT * FROM mcpx_bio_pages WHERE account_id = $1`, [accountId]);
    return r ? toPage(r) : null;
  }

  async pageByHandle(handle: string): Promise<BioPage | null> {
    if (!handle || handle.length > 30) return null;
    const [r] = await this.q<PageRow>(`SELECT * FROM mcpx_bio_pages WHERE handle = $1`, [handle.toLowerCase()]);
    return r ? toPage(r) : null;
  }

  /**
   * When another account may take this handle: null when it's free now, else the
   * day its hold ends. A handle someone gave up (renamed, or deleted the page or
   * account) stays theirs for HANDLE_HOLD_DAYS.
   */
  async handleHeldUntil(accountId: string, handle: string): Promise<Date | null> {
    const [h] = await this.q<{ account_id: string; released_at: unknown }>(`SELECT account_id, released_at FROM mcpx_bio_handles WHERE handle = $1`, [handle]);
    if (!h || h.account_id === accountId) return null;
    let released = h.released_at ? new Date(h.released_at as string) : null;
    if (!released) {
      // Its page is gone without a recorded release (the account or client was deleted): the hold starts now.
      if ((await this.q(`SELECT 1 FROM mcpx_bio_pages WHERE handle = $1`, [handle])).length) return null; // still in use: savePage refuses it
      released = this.now();
      await this.q(`UPDATE mcpx_bio_handles SET released_at = $2 WHERE handle = $1 AND released_at IS NULL`, [handle, released.toISOString()]);
    }
    const until = new Date(released.getTime() + HANDLE_HOLD_DAYS * 86_400_000);
    return until > this.now() ? until : null;
  }

  /** The handle an old, released handle moved to, while it's held: old links keep working. */
  async movedTo(oldHandle: string): Promise<string | null> {
    if (!oldHandle || oldHandle.length > 30) return null;
    const [r] = await this.q<{ handle: string; released_at: unknown }>(
      `SELECT p.handle, h.released_at FROM mcpx_bio_handles h JOIN mcpx_bio_pages p ON p.account_id = h.account_id WHERE h.handle = $1 AND h.released_at IS NOT NULL AND p.published = true`,
      [oldHandle.toLowerCase()],
    );
    if (!r) return null;
    return new Date(r.released_at as string).getTime() + HANDLE_HOLD_DAYS * 86_400_000 > this.now().getTime() ? r.handle : null;
  }

  /** Saves the account's page. Handles are unique: another account's handle, or one held for its old owner, is refused. */
  async savePage(accountId: string, p: Omit<BioPage, "accountId" | "updatedAt">): Promise<{ ok: true } | { error: string }> {
    const taken = await this.q<{ account_id: string }>(`SELECT account_id FROM mcpx_bio_pages WHERE handle = $1`, [p.handle]);
    if (taken[0] && taken[0].account_id !== accountId) return { error: "That handle is taken. Pick another." };
    const held = await this.handleHeldUntil(accountId, p.handle);
    if (held) return { error: `That handle was in use until recently and stays reserved for its previous owner until ${held.toISOString().slice(0, 10)}. Pick another.` };
    const before = await this.page(accountId);
    const at = this.at();
    try {
      await this.q(
        `INSERT INTO mcpx_bio_pages (account_id, handle, title, bio, avatar_url, theme, published, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8)
         ON CONFLICT (account_id) DO UPDATE SET handle = EXCLUDED.handle, title = EXCLUDED.title, bio = EXCLUDED.bio, avatar_url = EXCLUDED.avatar_url,
           theme = EXCLUDED.theme, published = EXCLUDED.published, updated_at = EXCLUDED.updated_at`,
        [accountId, p.handle, p.title, p.bio, p.avatarUrl, p.theme, p.published, at],
      );
    } catch (e) {
      // Two accounts claiming one handle at once: the unique handle lets only one through.
      const [now] = await this.q<{ account_id: string }>(`SELECT account_id FROM mcpx_bio_pages WHERE handle = $1`, [p.handle]);
      if (now && now.account_id !== accountId) return { error: "That handle is taken. Pick another." };
      throw e;
    }
    // Remember who holds the handle now, and start the hold on the one given up.
    await this.q(
      `INSERT INTO mcpx_bio_handles (handle, account_id, released_at) VALUES ($1, $2, NULL) ON CONFLICT (handle) DO UPDATE SET account_id = EXCLUDED.account_id, released_at = NULL`,
      [p.handle, accountId],
    );
    if (before && before.handle !== p.handle) await this.q(`UPDATE mcpx_bio_handles SET released_at = $3 WHERE handle = $1 AND account_id = $2`, [before.handle, accountId, at]);
    return { ok: true };
  }

  // ---------- Links ----------
  async links(accountId: string, opts: { enabledOnly?: boolean } = {}): Promise<BioLink[]> {
    const rows = await this.q<LinkRow>(
      `SELECT id, position, title, url, enabled FROM mcpx_bio_links WHERE account_id = $1${opts.enabledOnly ? " AND enabled = true" : ""} ORDER BY position, created_at`,
      [accountId],
    );
    return rows.map(toLink);
  }

  async addLink(accountId: string, title: string, url: string): Promise<BioLink | { error: string }> {
    const [{ n, top }] = await this.q<{ n: number; top: number | null }>(`SELECT count(*)::int AS n, max(position) AS top FROM mcpx_bio_links WHERE account_id = $1`, [accountId]);
    if (Number(n) >= MAX_LINKS) return { error: `A page can have at most ${MAX_LINKS} links. Delete one first.` };
    const link: BioLink = { id: randomBytes(10).toString("base64url"), position: top === null || top === undefined ? 0 : Number(top) + 1, title, url, enabled: true };
    const at = this.at();
    await this.q(`INSERT INTO mcpx_bio_links (id, account_id, position, title, url, enabled, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, true, $6, $6)`, [
      link.id,
      accountId,
      link.position,
      title,
      url,
      at,
    ]);
    return link;
  }

  async updateLink(accountId: string, id: string, title: string, url: string): Promise<boolean> {
    const rows = await this.q(`UPDATE mcpx_bio_links SET title = $3, url = $4, updated_at = $5 WHERE id = $1 AND account_id = $2 RETURNING id`, [id, accountId, title, url, this.at()]);
    return rows.length > 0;
  }

  async setLinkEnabled(accountId: string, id: string, enabled: boolean): Promise<boolean> {
    const rows = await this.q(`UPDATE mcpx_bio_links SET enabled = $3, updated_at = $4 WHERE id = $1 AND account_id = $2 RETURNING id`, [id, accountId, enabled, this.at()]);
    return rows.length > 0;
  }

  async deleteLink(accountId: string, id: string): Promise<boolean> {
    const rows = await this.q(`DELETE FROM mcpx_bio_links WHERE id = $1 AND account_id = $2 RETURNING id`, [id, accountId]);
    return rows.length > 0;
  }

  /** Swaps a link with the one above or below it; false when it has no such neighbour or isn't the account's. */
  async moveLink(accountId: string, id: string, dir: "up" | "down"): Promise<boolean> {
    const list = await this.links(accountId);
    const i = list.findIndex((l) => l.id === id);
    const j = dir === "up" ? i - 1 : i + 1;
    if (i < 0 || j < 0 || j >= list.length) return false;
    // Renumber the whole list in its new order, so equal or gapped positions can't stick.
    [list[i], list[j]] = [list[j], list[i]];
    const at = this.at();
    for (const [k, l] of list.entries()) {
      if (l.position !== k) await this.q(`UPDATE mcpx_bio_links SET position = $3, updated_at = $4 WHERE id = $1 AND account_id = $2`, [l.id, accountId, k, at]);
    }
    return true;
  }

  /**
   * Where a click on a link goes: the URL the account saved for that link,
   * only while the link is shown and its page is published. Nothing a visitor
   * sends ever chooses the destination, so the click address can't be
   * used to redirect anywhere else.
   */
  async linkForRedirect(handle: string, id: string): Promise<{ accountId: string; url: string } | null> {
    const [r] = await this.q<{ account_id: string; url: string }>(
      `SELECT l.account_id, l.url FROM mcpx_bio_links l JOIN mcpx_bio_pages p ON p.account_id = l.account_id
       WHERE l.id = $1 AND p.handle = $2 AND l.enabled = true AND p.published = true`,
      [id, handle],
    );
    return r ? { accountId: r.account_id, url: r.url } : null;
  }

  // ---------- Events ----------
  async record(e: BioEvent): Promise<void> {
    const now = this.now();
    await this.q(`INSERT INTO mcpx_bio_events (account_id, kind, link_id, at, day, referrer, device, country) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`, [
      e.accountId,
      e.kind,
      e.linkId,
      now.toISOString(),
      dayOf(now),
      e.referrer,
      e.device,
      e.country,
    ]);
    // Keep about KEEP_DAYS of history per account; trimming now and then is enough.
    if (Math.random() < 0.01) {
      await this.q(`DELETE FROM mcpx_bio_events WHERE account_id = $1 AND day < $2`, [e.accountId, dayOf(new Date(now.getTime() - KEEP_DAYS * 86_400_000))]);
    }
  }

  /** Views, clicks per link and per day, and where visitors came from, over the last `days` days (today included, UTC). */
  async stats(accountId: string, days: number): Promise<BioStats> {
    const range = lastDays(days, this.now());
    const from = range[0];
    const p = [accountId, from];
    const count = async (sql: string) => (await this.q<{ key: string | null; n: number }>(sql, p)).map((r) => ({ key: r.key, count: Number(r.n) }));
    const [byKind, byLink, byDay, refs, devices, countries, links] = await Promise.all([
      count(`SELECT kind AS key, count(*)::int AS n FROM mcpx_bio_events WHERE account_id = $1 AND day >= $2 GROUP BY kind`),
      count(`SELECT link_id AS key, count(*)::int AS n FROM mcpx_bio_events WHERE account_id = $1 AND day >= $2 AND kind = 'click' GROUP BY link_id`),
      this.q<{ day: string; kind: string; n: number }>(`SELECT day, kind, count(*)::int AS n FROM mcpx_bio_events WHERE account_id = $1 AND day >= $2 GROUP BY day, kind`, p),
      count(`SELECT referrer AS key, count(*)::int AS n FROM mcpx_bio_events WHERE account_id = $1 AND day >= $2 AND kind = 'view' GROUP BY referrer`),
      count(`SELECT device AS key, count(*)::int AS n FROM mcpx_bio_events WHERE account_id = $1 AND day >= $2 AND kind = 'view' GROUP BY device`),
      count(`SELECT country AS key, count(*)::int AS n FROM mcpx_bio_events WHERE account_id = $1 AND day >= $2 AND kind = 'view' GROUP BY country`),
      this.links(accountId),
    ]);
    const views = byKind.find((r) => r.key === "view")?.count ?? 0;
    const clicks = byKind.find((r) => r.key === "click")?.count ?? 0;
    const clicksOf = new Map(byLink.map((r) => [r.key, r.count]));
    const known = new Set(links.map((l) => l.id));
    const deleted = byLink.filter((r) => r.key && !known.has(r.key)).reduce((s, r) => s + r.count, 0);
    const perDay = new Map(range.map((d) => [d, { day: d, views: 0, clicks: 0 }]));
    for (const r of byDay) {
      const d = perDay.get(r.day);
      if (d) d[r.kind === "click" ? "clicks" : "views"] += Number(r.n);
    }
    const top = (rows: { key: string | null; count: number }[], none: string): Count[] =>
      rows
        .map((r) => ({ key: r.key ?? none, count: r.count }))
        .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key))
        .slice(0, 10);
    return {
      days,
      from,
      to: range[range.length - 1],
      views,
      clicks,
      clickRate: views ? Math.round((clicks / views) * 1000) / 10 : null,
      links: [
        ...links.map((l) => ({ id: l.id, title: l.title, url: l.url, enabled: l.enabled, deleted: false, clicks: clicksOf.get(l.id) ?? 0 })),
        ...(deleted ? [{ id: "deleted", title: "Deleted links", url: null, enabled: false, deleted: true, clicks: deleted }] : []),
      ],
      daily: [...perDay.values()],
      referrers: top(refs, "direct"),
      devices: top(devices, "other"),
      countries: top(countries, "unknown"),
    };
  }
}
