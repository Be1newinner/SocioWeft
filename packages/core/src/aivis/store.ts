import { disabledAccount } from "../external/schema.js";
import { randomBytes } from "node:crypto";
import { MARKET_NAMES, type Market } from "../dataforseo/client.js";
import type { Db, ExternalStore } from "../external/store.js";
import { isTrackEngine, type TrackEngine } from "./engines.js";
import type { Competitor, Score } from "./score.js";

/**
 * AI visibility tracking's data, in the external MCP's own Postgres database
 * next to the mcpx_* tables in src/external/schema.ts: each account's
 * settings, its saved prompts, and one row per prompt, engine and check day
 * with what the answer said about the brand. Nothing secret is kept here (the
 * DataForSEO login stays in the account's sealed connections). Every
 * statement is idempotent and runs once per process before the first query.
 */
export const AIVIS_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS mcpx_aivis_settings (
    account_id       TEXT PRIMARY KEY REFERENCES mcpx_accounts(id) ON DELETE CASCADE,
    enabled          BOOLEAN NOT NULL DEFAULT false,
    engines          TEXT NOT NULL,
    every_days       INTEGER NOT NULL DEFAULT 1,
    market           TEXT NOT NULL,
    brand_names      TEXT NOT NULL,
    competitors      TEXT NOT NULL,
    monthly_cap      INTEGER,
    enabled_at       TIMESTAMPTZ,
    last_queued_day  TEXT,
    last_error       TEXT,
    updated_at       TIMESTAMPTZ NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS mcpx_aivis_prompts (
    id          TEXT PRIMARY KEY,
    account_id  TEXT NOT NULL REFERENCES mcpx_accounts(id) ON DELETE CASCADE,
    text        TEXT NOT NULL,
    created_at  TIMESTAMPTZ NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS mcpx_aivis_prompts_account_idx ON mcpx_aivis_prompts (account_id)`,
  // cost_micros: what DataForSEO charged for this answer, in millionths of a dollar. detail: JSON (competitors, sources, excerpt).
  `CREATE TABLE IF NOT EXISTS mcpx_aivis_checks (
    id               TEXT PRIMARY KEY,
    account_id       TEXT NOT NULL REFERENCES mcpx_accounts(id) ON DELETE CASCADE,
    prompt_id        TEXT NOT NULL,
    engine           TEXT NOT NULL,
    day              TEXT NOT NULL,
    status           TEXT NOT NULL,
    task_id          TEXT,
    cost_micros      INTEGER NOT NULL DEFAULT 0,
    queued_at        TIMESTAMPTZ NOT NULL,
    done_at          TIMESTAMPTZ,
    tries            INTEGER NOT NULL DEFAULT 0,
    answered         BOOLEAN,
    brand_mentioned  BOOLEAN,
    brand_position   INTEGER,
    site_cited       BOOLEAN,
    cited_position   INTEGER,
    detail           TEXT,
    error            TEXT,
    UNIQUE (prompt_id, engine, day)
  )`,
  `CREATE INDEX IF NOT EXISTS mcpx_aivis_checks_account_idx ON mcpx_aivis_checks (account_id, day)`,
  `CREATE INDEX IF NOT EXISTS mcpx_aivis_checks_status_idx ON mcpx_aivis_checks (status, queued_at)`,
  // What removed prompts' checks cost, so removing a prompt never lowers this month's spend or resets the cap.
  `CREATE TABLE IF NOT EXISTS mcpx_aivis_spend_kept (
    account_id   TEXT NOT NULL REFERENCES mcpx_accounts(id) ON DELETE CASCADE,
    day          TEXT NOT NULL,
    cost_micros  INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS mcpx_aivis_spend_kept_idx ON mcpx_aivis_spend_kept (account_id, day)`,
];

/** Most prompts one account may track. */
export const MAX_PROMPTS = 50;
/** Most competitors one account may compare against. */
export const MAX_COMPETITORS = 10;
/** How often a check may run, in days (the job runs once a day). */
export const EVERY_DAYS = [1, 2, 3, 7] as const;
/** Days of checks kept. */
export const DAYS_KEPT = 400;
/** A queued answer DataForSEO hasn't finished after this many days is given up (it keeps tasks 30 days). */
const GIVE_UP_DAYS = 3;

export interface Settings {
  accountId: string;
  enabled: boolean;
  engines: TrackEngine[];
  everyDays: number;
  market: Market;
  /** Empty means the domain's first word. */
  brandNames: string[];
  competitors: Competitor[];
  /** Most to spend in a calendar month (UTC), in US dollars; null for no cap. */
  monthlyCapUsd: number | null;
  enabledAt: string | null;
  lastQueuedDay: string | null;
  lastError: string | null;
}

export interface Prompt {
  id: string;
  text: string;
  createdAt: string;
}

export interface CheckDetail {
  competitors: Score["competitors"];
  citedDomains: string[];
  citedUrls: Score["citedUrls"];
  brandsNamed: string[];
  excerpt: string | null;
}

export interface Check {
  id: string;
  accountId: string;
  promptId: string;
  prompt: string;
  engine: TrackEngine;
  day: string;
  status: "queued" | "done" | "error";
  taskId: string | null;
  costUsd: number;
  answered: boolean | null;
  brandMentioned: boolean | null;
  brandPosition: number | null;
  siteCited: boolean | null;
  citedPosition: number | null;
  detail: CheckDetail | null;
  error: string | null;
  queuedAt: string;
  doneAt: string | null;
}

export interface PendingCheck {
  id: string;
  accountId: string;
  engine: TrackEngine;
  taskId: string;
  day: string;
  tries: number;
}

const iso = (v: unknown): string | null => (v === null || v === undefined ? null : new Date(v as string).toISOString());
const bool = (v: unknown): boolean | null => (v === null || v === undefined ? null : v === true);
const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
const parse = <T>(s: unknown, fallback: T): T => {
  try {
    return s ? (JSON.parse(String(s)) as T) : fallback;
  } catch {
    return fallback;
  }
};

/** The UTC day of a time, YYYY-MM-DD. */
export const dayOf = (d: Date) => d.toISOString().slice(0, 10);
/** The UTC day `days` before `day`. */
export const addDays = (day: string, days: number) => dayOf(new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000));
/** The first day of `day`'s month. */
export const monthStart = (day: string) => `${day.slice(0, 7)}-01`;
/** True when an account last checked on `last` is due again on `today`. */
export const isDue = (last: string | null, everyDays: number, today: string) => !last || addDays(last, everyDays) <= today;

type SettingsRow = {
  account_id: string;
  enabled: boolean;
  engines: string;
  every_days: number;
  market: string;
  brand_names: string;
  competitors: string;
  monthly_cap: number | null;
  enabled_at: unknown;
  last_queued_day: string | null;
  last_error: string | null;
};

export const defaultSettings = (accountId: string, market: Market = "india"): Settings => ({
  accountId,
  enabled: false,
  engines: ["chatgpt", "gemini", "google_ai_overview"],
  everyDays: 1,
  market,
  brandNames: [],
  competitors: [],
  monthlyCapUsd: null,
  enabledAt: null,
  lastQueuedDay: null,
  lastError: null,
});

const toSettings = (r: SettingsRow): Settings => {
  const engines = parse<unknown[]>(r.engines, []).filter(isTrackEngine);
  return {
    accountId: r.account_id,
    enabled: r.enabled === true,
    engines: engines.length ? engines : ["chatgpt"],
    everyDays: Number(r.every_days) || 1,
    market: (MARKET_NAMES as readonly string[]).includes(r.market) ? (r.market as Market) : "india",
    brandNames: parse<string[]>(r.brand_names, []),
    competitors: parse<Competitor[]>(r.competitors, []),
    monthlyCapUsd: r.monthly_cap === null || r.monthly_cap === undefined ? null : Number(r.monthly_cap) / 100,
    enabledAt: iso(r.enabled_at),
    lastQueuedDay: r.last_queued_day,
    lastError: r.last_error,
  };
};

type CheckRow = {
  id: string;
  account_id: string;
  prompt_id: string;
  prompt_text?: string;
  engine: string;
  day: string;
  status: string;
  task_id: string | null;
  cost_micros: number;
  answered: boolean | null;
  brand_mentioned: boolean | null;
  brand_position: number | null;
  site_cited: boolean | null;
  cited_position: number | null;
  detail: string | null;
  error: string | null;
  queued_at: unknown;
  done_at: unknown;
};

const toCheck = (r: CheckRow): Check => ({
  id: r.id,
  accountId: r.account_id,
  promptId: r.prompt_id,
  prompt: r.prompt_text ?? "",
  engine: r.engine as TrackEngine,
  day: r.day,
  status: r.status as Check["status"],
  taskId: r.task_id,
  costUsd: Number(r.cost_micros || 0) / 1_000_000,
  answered: bool(r.answered),
  brandMentioned: bool(r.brand_mentioned),
  brandPosition: num(r.brand_position),
  siteCited: bool(r.site_cited),
  citedPosition: num(r.cited_position),
  detail: r.detail ? parse<CheckDetail | null>(r.detail, null) : null,
  error: r.error,
  queuedAt: iso(r.queued_at)!,
  doneAt: iso(r.done_at),
});

const migrated = new WeakMap<Db, Promise<void>>();

type Base = ReturnType<ExternalStore["parts"]>;

export class AiVisibilityStore {
  private readonly db: Db;
  private readonly base: Base;
  readonly now: () => Date;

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
        for (const stmt of AIVIS_SCHEMA) await this.db.query(stmt);
      })();
      migrated.set(this.db, ready);
      ready.catch(() => migrated.delete(this.db));
    }
    await ready;
    return (await this.db.query<R>(sql, params)).rows;
  }

  private at = () => this.now().toISOString();
  today = () => dayOf(this.now());

  // ---------- Settings ----------
  async settings(accountId: string, market?: Market): Promise<Settings> {
    const [r] = await this.q<SettingsRow>(`SELECT * FROM mcpx_aivis_settings WHERE account_id = $1`, [accountId]);
    return r ? toSettings(r) : defaultSettings(accountId, market);
  }

  /** Saves what the account chose (engines, how often, market, names, competitors, cap). Turning on and off is separate. */
  async saveSettings(accountId: string, s: Pick<Settings, "engines" | "everyDays" | "market" | "brandNames" | "competitors" | "monthlyCapUsd">): Promise<void> {
    const cap = s.monthlyCapUsd === null ? null : Math.round(s.monthlyCapUsd * 100);
    const values = [accountId, JSON.stringify(s.engines), s.everyDays, s.market, JSON.stringify(s.brandNames), JSON.stringify(s.competitors.slice(0, MAX_COMPETITORS)), cap, this.at()];
    const updated = await this.q<{ account_id: string }>(
      `UPDATE mcpx_aivis_settings SET engines = $2, every_days = $3, market = $4, brand_names = $5, competitors = $6, monthly_cap = $7, updated_at = $8 WHERE account_id = $1 RETURNING account_id`,
      values,
    );
    if (!updated.length) {
      await this.q(
        `INSERT INTO mcpx_aivis_settings (account_id, enabled, engines, every_days, market, brand_names, competitors, monthly_cap, updated_at) VALUES ($1, false, $2, $3, $4, $5, $6, $7, $8)`,
        values,
      );
    }
  }

  async setEnabled(accountId: string, enabled: boolean): Promise<void> {
    const s = await this.settings(accountId);
    if (!(await this.q(`SELECT 1 FROM mcpx_aivis_settings WHERE account_id = $1`, [accountId])).length) await this.saveSettings(accountId, s);
    await this.q(`UPDATE mcpx_aivis_settings SET enabled = $2, enabled_at = $3, last_error = NULL, updated_at = $4 WHERE account_id = $1`, [accountId, enabled, enabled ? this.at() : null, this.at()]);
  }

  async setError(accountId: string, error: string | null): Promise<void> {
    await this.q(`UPDATE mcpx_aivis_settings SET last_error = $2 WHERE account_id = $1`, [accountId, error ? error.slice(0, 500) : null]);
  }

  /** Accounts with tracking on that haven't been checked today, oldest first. */
  async candidates(today: string, limit: number): Promise<Settings[]> {
    const rows = await this.q<SettingsRow>(
      `SELECT * FROM mcpx_aivis_settings WHERE enabled = true AND (last_queued_day IS NULL OR last_queued_day < $1) AND NOT ${disabledAccount("account_id")} ORDER BY COALESCE(last_queued_day, '') ASC LIMIT $2`,
      [today, limit],
    );
    return rows.map(toSettings);
  }

  /**
   * Marks an account as checked today, unless another run already did: two
   * runs at once can't both queue (and pay for) the same day.
   */
  async claim(accountId: string, today: string, previous: string | null): Promise<boolean> {
    const rows = previous
      ? await this.q(`UPDATE mcpx_aivis_settings SET last_queued_day = $2 WHERE account_id = $1 AND last_queued_day = $3 RETURNING account_id`, [accountId, today, previous])
      : await this.q(`UPDATE mcpx_aivis_settings SET last_queued_day = $2 WHERE account_id = $1 AND last_queued_day IS NULL RETURNING account_id`, [accountId, today]);
    return rows.length > 0;
  }

  /** Puts the last check day back after a run queued nothing, so the next run tries again. */
  async unclaim(accountId: string, today: string, previous: string | null): Promise<void> {
    await this.q(`UPDATE mcpx_aivis_settings SET last_queued_day = $3 WHERE account_id = $1 AND last_queued_day = $2`, [accountId, today, previous]);
  }

  // ---------- Prompts ----------
  async prompts(accountId: string): Promise<Prompt[]> {
    const rows = await this.q<{ id: string; text: string; created_at: unknown }>(`SELECT id, text, created_at FROM mcpx_aivis_prompts WHERE account_id = $1 ORDER BY created_at ASC, id ASC`, [accountId]);
    return rows.map((r) => ({ id: r.id, text: r.text, createdAt: iso(r.created_at)! }));
  }

  /** Adds prompts (trimmed, 3–300 characters, no repeats ignoring case) up to MAX_PROMPTS. */
  async addPrompts(accountId: string, texts: string[]): Promise<{ added: Prompt[]; skipped: { text: string; why: string }[] }> {
    const have = await this.prompts(accountId);
    const seen = new Set(have.map((p) => p.text.toLowerCase()));
    const added: Prompt[] = [];
    const skipped: { text: string; why: string }[] = [];
    for (const raw of texts) {
      const text = raw.replace(/\s+/g, " ").trim();
      if (!text) continue;
      if (text.length < 3 || text.length > 300) skipped.push({ text: text.slice(0, 80), why: "Prompts are 3 to 300 characters." });
      else if (seen.has(text.toLowerCase())) skipped.push({ text, why: "Already tracked." });
      else if (have.length + added.length >= MAX_PROMPTS) skipped.push({ text, why: `An account can track up to ${MAX_PROMPTS} prompts.` });
      else {
        const p = { id: `aip_${randomBytes(9).toString("base64url")}`, text, createdAt: new Date(this.now().getTime() + added.length).toISOString() };
        await this.q(`INSERT INTO mcpx_aivis_prompts (id, account_id, text, created_at) VALUES ($1, $2, $3, $4)`, [p.id, accountId, p.text, p.createdAt]);
        seen.add(text.toLowerCase());
        added.push(p);
      }
    }
    return { added, skipped };
  }

  /** Removes a prompt and its saved checks. False when the account has no such prompt. */
  async removePrompt(accountId: string, id: string): Promise<boolean> {
    const rows = await this.q<{ id: string }>(`DELETE FROM mcpx_aivis_prompts WHERE id = $1 AND account_id = $2 RETURNING id`, [id, accountId]);
    if (!rows.length) return false;
    // Keep what its checks cost, by day, before they go: the money was spent.
    const spent = await this.q<{ day: string; total: number | string | null }>(
      `SELECT day, sum(cost_micros) AS total FROM mcpx_aivis_checks WHERE prompt_id = $1 AND account_id = $2 GROUP BY day`,
      [id, accountId],
    );
    for (const r of spent) if (Number(r.total) > 0) await this.q(`INSERT INTO mcpx_aivis_spend_kept (account_id, day, cost_micros) VALUES ($1, $2, $3)`, [accountId, r.day, Number(r.total)]);
    await this.q(`DELETE FROM mcpx_aivis_checks WHERE prompt_id = $1 AND account_id = $2`, [id, accountId]);
    return true;
  }

  // ---------- Checks ----------
  async addCheck(c: { accountId: string; promptId: string; engine: TrackEngine; day: string; taskId: string | null; costUsd: number; error?: string }): Promise<void> {
    await this.q(
      `INSERT INTO mcpx_aivis_checks (id, account_id, prompt_id, engine, day, status, task_id, cost_micros, queued_at, error, done_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       ON CONFLICT (prompt_id, engine, day) DO UPDATE SET status = EXCLUDED.status, task_id = EXCLUDED.task_id, cost_micros = mcpx_aivis_checks.cost_micros + EXCLUDED.cost_micros,
         queued_at = EXCLUDED.queued_at, error = EXCLUDED.error, done_at = EXCLUDED.done_at, tries = 0
       WHERE mcpx_aivis_checks.task_id IS NULL AND EXCLUDED.task_id IS NOT NULL`,
      [
        `aic_${randomBytes(9).toString("base64url")}`,
        c.accountId,
        c.promptId,
        c.engine,
        c.day,
        c.taskId ? "queued" : "error",
        c.taskId,
        Math.round(c.costUsd * 1_000_000),
        this.at(),
        c.error ? c.error.slice(0, 500) : null,
        c.taskId ? null : this.at(),
      ],
    );
  }

  /** Spent in the month of `day` (UTC calendar month), in US dollars. */
  async monthSpend(accountId: string, day: string): Promise<number> {
    const [r] = await this.q<{ total: number | string | null }>(`SELECT sum(cost_micros) AS total FROM mcpx_aivis_checks WHERE account_id = $1 AND day >= $2`, [accountId, monthStart(day)]);
    const [k] = await this.q<{ total: number | string | null }>(`SELECT sum(cost_micros) AS total FROM mcpx_aivis_spend_kept WHERE account_id = $1 AND day >= $2`, [accountId, monthStart(day)]);
    return (Number(r?.total ?? 0) + Number(k?.total ?? 0)) / 1_000_000;
  }

  /** Queued answers to fetch, oldest first: everyone's, or one account's. */
  async pending(limit: number, accountId?: string): Promise<PendingCheck[]> {
    const rows = accountId
      ? await this.q<CheckRow & { tries: number }>(`SELECT * FROM mcpx_aivis_checks WHERE status = 'queued' AND account_id = $1 ORDER BY queued_at ASC LIMIT $2`, [accountId, limit])
      : await this.q<CheckRow & { tries: number }>(`SELECT * FROM mcpx_aivis_checks WHERE status = 'queued' ORDER BY queued_at ASC LIMIT $1`, [limit]);
    return rows.filter((r) => r.task_id).map((r) => ({ id: r.id, accountId: r.account_id, engine: r.engine as TrackEngine, taskId: r.task_id!, day: r.day, tries: Number(r.tries) || 0 }));
  }

  async finish(id: string, s: Score): Promise<void> {
    const detail: CheckDetail = { competitors: s.competitors, citedDomains: s.citedDomains, citedUrls: s.citedUrls, brandsNamed: s.brandsNamed, excerpt: s.excerpt };
    await this.q(
      `UPDATE mcpx_aivis_checks SET status = 'done', done_at = $2, answered = $3, brand_mentioned = $4, brand_position = $5, site_cited = $6, cited_position = $7, detail = $8, error = NULL WHERE id = $1`,
      [id, this.at(), s.answered, s.brandMentioned, s.brandPosition, s.siteCited, s.citedPosition, JSON.stringify(detail)],
    );
  }

  /** A fetch that failed: tried again on later runs, and given up after a few days. */
  async failed(p: PendingCheck, error: string, final = false): Promise<void> {
    const giveUp = final || addDays(p.day, GIVE_UP_DAYS) <= dayOf(this.now());
    await this.q(`UPDATE mcpx_aivis_checks SET tries = tries + 1, error = $2, status = $3, done_at = $4 WHERE id = $1`, [p.id, error.slice(0, 500), giveUp ? "error" : "queued", giveUp ? this.at() : null]);
  }

  /** An account's checks from `since` on (any status), with each prompt's text, oldest first. */
  async checks(accountId: string, since: string): Promise<Check[]> {
    const rows = await this.q<CheckRow>(
      `SELECT c.*, p.text AS prompt_text FROM mcpx_aivis_checks c JOIN mcpx_aivis_prompts p ON p.id = c.prompt_id WHERE c.account_id = $1 AND c.day >= $2 ORDER BY c.day ASC, c.queued_at ASC`,
      [accountId, since],
    );
    return rows.map(toCheck);
  }

  /** One prompt's latest checks, newest first. */
  async promptChecks(accountId: string, promptId: string, limit = 30): Promise<Check[]> {
    const rows = await this.q<CheckRow>(
      `SELECT c.*, p.text AS prompt_text FROM mcpx_aivis_checks c JOIN mcpx_aivis_prompts p ON p.id = c.prompt_id WHERE c.account_id = $1 AND c.prompt_id = $2 ORDER BY c.day DESC, c.engine ASC LIMIT $3`,
      [accountId, promptId, limit],
    );
    return rows.map(toCheck);
  }

  /** Deletes checks older than DAYS_KEPT. */
  async purge(): Promise<void> {
    await this.q(`DELETE FROM mcpx_aivis_checks WHERE day < $1`, [addDays(this.today(), -DAYS_KEPT)]);
  }
}
