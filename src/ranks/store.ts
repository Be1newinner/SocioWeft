import { randomBytes } from "node:crypto";
import { MARKET_NAMES, type Market } from "../dataforseo/client.js";
import type { ExternalStore } from "../external/store.js";
import { ensureTables } from "../external/tables.js";
import { RANK_SCHEMA } from "./schema.js";

/** Keywords an account tracks and their daily positions. Every method takes the account id. */

export const MAX_KEYWORDS = 100;
export const DEPTHS = [10, 30, 50, 100] as const;
export type Depth = (typeof DEPTHS)[number];
/** DataForSEO's live SERP price, roughly: about $0.002 per 10 results read. */
export const COST_PER_10 = 0.002;
/** How long history is kept. */
export const KEEP_DAYS = 730;

export interface TrackedKeyword {
  id: string;
  keyword: string;
  market: Market;
  locationCode: number | null;
  locationName: string | null;
  device: "mobile" | "desktop";
  depth: Depth;
  createdAt: string;
  attemptedDay: string | null;
  lastError: string | null;
}

export interface RankPoint {
  day: string;
  position: number | null;
  url: string | null;
}

export interface KeywordSummary extends TrackedKeyword {
  latest: RankPoint | null;
  /** Position change against about 7 and 30 days earlier: positive means it moved up. */
  change7: number | null;
  change30: number | null;
  best: number | null;
  /** The last 30 days, oldest first. */
  recent: RankPoint[];
}

const iso = (v: unknown) => new Date(v as string).toISOString();
const dayOf = (d: Date) => d.toISOString().slice(0, 10);
const minusDays = (day: string, n: number) => dayOf(new Date(Date.parse(`${day}T00:00:00Z`) - n * 86_400_000));

/** A keyword as people type it: one line, 1 to 120 characters, lower-cased like Google treats it. */
export function cleanKeyword(input: string): string | null {
  const k = input.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().toLowerCase();
  return k && k.length <= 120 ? k : null;
}

export const estimateMonthly = (keywords: { depth: number }[]) => Number((keywords.reduce((t, k) => t + (k.depth / 10) * COST_PER_10, 0) * 30).toFixed(2));

type KeywordRow = {
  id: string;
  keyword: string;
  market: string;
  location_code: number | null;
  location_name: string | null;
  device: string;
  depth: number;
  created_at: unknown;
  attempted_day: string | null;
  last_error: string | null;
};
const toKeyword = (r: KeywordRow): TrackedKeyword => ({
  id: r.id,
  keyword: r.keyword,
  market: (MARKET_NAMES as readonly string[]).includes(r.market) ? (r.market as Market) : "india",
  locationCode: r.location_code === null || r.location_code === undefined ? null : Number(r.location_code),
  locationName: r.location_name,
  device: r.device === "desktop" ? "desktop" : "mobile",
  depth: (DEPTHS as readonly number[]).includes(Number(r.depth)) ? (Number(r.depth) as Depth) : 30,
  createdAt: iso(r.created_at),
  attemptedDay: r.attempted_day,
  lastError: r.last_error,
});

/** Change from an earlier position to a later one, where up the list (a smaller number) is positive. Not ranking counts as depth + 1. */
export function movement(before: RankPoint | undefined, after: RankPoint | null, depth: number): number | null {
  if (!before || !after) return null;
  if (before.position === null && after.position === null) return null;
  return (before.position ?? depth + 1) - (after.position ?? depth + 1);
}

export class RankStore {
  constructor(
    private readonly store: ExternalStore,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private async q<R = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<R[]> {
    await ensureTables(this.store, "ranks", RANK_SCHEMA);
    return (await this.store.parts().db.query<R>(sql, params)).rows;
  }

  today = () => dayOf(this.now());

  async keywords(accountId: string): Promise<TrackedKeyword[]> {
    return (await this.q<KeywordRow>(`SELECT * FROM mcpx_rank_keywords WHERE account_id = $1 ORDER BY keyword, market, device`, [accountId])).map(toKeyword);
  }

  async keyword(accountId: string, id: string): Promise<TrackedKeyword | null> {
    const [r] = await this.q<KeywordRow>(`SELECT * FROM mcpx_rank_keywords WHERE id = $1 AND account_id = $2`, [id, accountId]);
    return r ? toKeyword(r) : null;
  }

  /** Adds keywords (the same keyword, place and device only once). */
  async add(accountId: string, list: string[], o: { market: Market; locationCode: number | null; locationName: string | null; device: "mobile" | "desktop"; depth: Depth }): Promise<{ added: TrackedKeyword[]; skipped: string[] } | { error: string }> {
    const existing = await this.keywords(accountId);
    const clean = [...new Set(list.map(cleanKeyword).filter((k): k is string => Boolean(k)))];
    if (!clean.length) return { error: "Enter at least one keyword." };
    const same = (k: TrackedKeyword, kw: string) => k.keyword === kw && k.market === o.market && k.locationCode === o.locationCode && k.device === o.device;
    const fresh = clean.filter((kw) => !existing.some((k) => same(k, kw)));
    if (existing.length + fresh.length > MAX_KEYWORDS) return { error: `You can track at most ${MAX_KEYWORDS} keywords. Remove some first.` };
    const at = this.now().toISOString();
    const added: TrackedKeyword[] = [];
    for (const kw of fresh) {
      const id = randomBytes(9).toString("base64url");
      await this.q(
        `INSERT INTO mcpx_rank_keywords (id, account_id, keyword, market, location_code, location_name, device, depth, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [id, accountId, kw, o.market, o.locationCode, o.locationName, o.device, o.depth, at],
      );
      added.push({ id, keyword: kw, market: o.market, locationCode: o.locationCode, locationName: o.locationName, device: o.device, depth: o.depth, createdAt: at, attemptedDay: null, lastError: null });
    }
    return { added, skipped: clean.filter((k) => !fresh.includes(k)) };
  }

  /** Stops tracking a keyword; its history goes with it. */
  async remove(accountId: string, id: string): Promise<boolean> {
    return (await this.q(`DELETE FROM mcpx_rank_keywords WHERE id = $1 AND account_id = $2 RETURNING id`, [id, accountId])).length > 0;
  }

  /** One keyword's positions over the last `days` days, oldest first. */
  async history(accountId: string, id: string, days: number): Promise<RankPoint[]> {
    const rows = await this.q<{ day: string; position: number | null; url: string | null }>(
      `SELECT day, position, url FROM mcpx_rank_checks WHERE keyword_id = $1 AND account_id = $2 AND day >= $3 ORDER BY day`,
      [id, accountId, minusDays(this.today(), days - 1)],
    );
    return rows.map((r) => ({ day: r.day, position: r.position === null ? null : Number(r.position), url: r.url }));
  }

  /** Every keyword with its latest position, 7 and 30 day change, best and last 30 days. */
  async summary(accountId: string): Promise<KeywordSummary[]> {
    const [list, rows] = await Promise.all([
      this.keywords(accountId),
      this.q<{ keyword_id: string; day: string; position: number | null; url: string | null }>(
        `SELECT keyword_id, day, position, url FROM mcpx_rank_checks WHERE account_id = $1 AND day >= $2 ORDER BY day`,
        [accountId, minusDays(this.today(), 40)],
      ),
    ]);
    const best = await this.q<{ keyword_id: string; best: number | null }>(`SELECT keyword_id, min(position) AS best FROM mcpx_rank_checks WHERE account_id = $1 GROUP BY keyword_id`, [accountId]);
    const today = this.today();
    return list.map((k) => {
      const pts = rows.filter((r) => r.keyword_id === k.id).map((r) => ({ day: r.day, position: r.position === null ? null : Number(r.position), url: r.url }));
      const latest = pts[pts.length - 1] ?? null;
      const atOrBefore = (day: string) => [...pts].reverse().find((p) => p.day <= day);
      const b = best.find((x) => x.keyword_id === k.id)?.best;
      return {
        ...k,
        latest,
        change7: latest ? movement(atOrBefore(minusDays(latest.day, 7)), latest, k.depth) : null,
        change30: latest ? movement(atOrBefore(minusDays(latest.day, 30)), latest, k.depth) : null,
        best: b === null || b === undefined ? null : Number(b),
        recent: pts.filter((p) => p.day >= minusDays(today, 29)),
      };
    });
  }

  // ---------- For the daily job ----------
  /** Keywords not tried yet today, grouped by account. */
  async due(limit = 2000, accountId?: string): Promise<{ accountId: string; keywords: TrackedKeyword[] }[]> {
    const lim = Math.max(1, Math.min(5000, Math.floor(limit)));
    const rows = await this.q<KeywordRow & { account_id: string }>(
      accountId
        ? `SELECT * FROM mcpx_rank_keywords WHERE (attempted_day IS NULL OR attempted_day < $1) AND account_id = $2 ORDER BY created_at LIMIT ${lim}`
        : `SELECT * FROM mcpx_rank_keywords WHERE attempted_day IS NULL OR attempted_day < $1 ORDER BY created_at LIMIT ${lim}`,
      accountId ? [this.today(), accountId] : [this.today()],
    );
    const by = new Map<string, TrackedKeyword[]>();
    for (const r of rows) by.set(r.account_id, [...(by.get(r.account_id) ?? []), toKeyword(r)]);
    return [...by].map(([accountId, keywords]) => ({ accountId, keywords }));
  }

  /** Marks a keyword as tried today (so a failure isn't retried over and over), with what went wrong if anything. */
  async attempted(id: string, error: string | null): Promise<void> {
    await this.q(`UPDATE mcpx_rank_keywords SET attempted_day = $2, last_error = $3 WHERE id = $1`, [id, this.today(), error ? error.slice(0, 500) : null]);
  }

  async record(accountId: string, keywordId: string, r: { position: number | null; url: string | null; domain: string; cost: number }): Promise<void> {
    const day = this.today();
    const at = this.now().toISOString();
    const params = [keywordId, accountId, day, r.position, r.url, r.domain, Math.round(r.cost * 1_000_000), at];
    const updated = await this.q(
      `UPDATE mcpx_rank_checks SET position = $4, url = $5, domain = $6, cost_micros = $7, checked_at = $8 WHERE keyword_id = $1 AND day = $3 AND account_id = $2 RETURNING day`,
      params,
    );
    if (!updated.length) {
      await this.q(`INSERT INTO mcpx_rank_checks (keyword_id, account_id, day, position, url, domain, cost_micros, checked_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`, params);
    }
    if (Math.random() < 0.01) await this.q(`DELETE FROM mcpx_rank_checks WHERE account_id = $1 AND day < $2`, [accountId, minusDays(day, KEEP_DAYS)]);
  }

  /** What the checks cost this account in the last `days` days, in US dollars. */
  async spent(accountId: string, days: number): Promise<number> {
    const [r] = await this.q<{ micros: number | null }>(`SELECT sum(cost_micros) AS micros FROM mcpx_rank_checks WHERE account_id = $1 AND day >= $2`, [accountId, minusDays(this.today(), days - 1)]);
    return Number(((Number(r?.micros ?? 0) || 0) / 1_000_000).toFixed(4));
  }
}
