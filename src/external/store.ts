import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import type { Redis } from "./redis.js";
import { SCHEMA } from "./schema.js";

/**
 * Everything the external MCP keeps, never in the admin panel's database:
 *
 * - Postgres (its own database, EXTERNAL_DATABASE_URL): accounts, connector
 *   tokens (only a SHA-256 hash of each), each account's switch, connections
 *   (each service's keys or sign-in, encrypted with ENCRYPTION_KEY,
 *   AES-256-GCM) and activity log. See schema.ts.
 * - Redis (its own Upstash database): only what expires by itself, the
 *   rate-limit counters and the one-time email links.
 *
 * Anyone can sign up; every account is separate.
 */

/** The part of pg's Pool the store uses (pg-mem's Pool too, in tests). */
export interface Db {
  query<R = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: R[] }>;
}

const RK = {
  once: (kind: string, hash: string) => `mcpx:once:${kind}:${hash}`,
  limit: (key: string) => `mcpx:limit:${key}`,
};

/** The log keeps this many entries per account, newest first. */
export const LOG_LIMIT = 1000;
export const TOKEN_PREFIX = "shp_mcpx_";

export type Outcome = "read" | "dry_run" | "applied" | "failed" | "blocked";

export interface LogEntry {
  at: string;
  /** Token name for MCP calls; the account's email for settings changes. */
  who: string;
  tool: string | null;
  resource: string;
  target: string | null;
  outcome: Outcome;
  params?: Record<string, unknown> | null;
  error?: string | null;
}

export interface TokenRow {
  id: string;
  name: string;
  prefix: string;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

export interface Account {
  id: string;
  email: string;
  verified: boolean;
  createdAt: string;
  /** Bumped by a password change or reset, which signs out every other session. */
  sessionVersion: number;
  hasPassword: boolean;
  enabled: boolean;
  enabledAt: string | null;
}

/** The services an account can connect, and what each one keeps. */
export interface Connections {
  site?: { url: string };
  google?: { refreshToken: string; gscSites: string[]; ga4PropertyId?: string; connectedAt: string; /** Properties the Google account can read, as last listed. */ available?: string[] };
  bing?: { apiKey: string; siteUrl?: string };
  clarity?: { token: string };
  dataforseo?: { login: string; password: string; market?: string };
  pagespeed?: { apiKey: string };
  indexnow?: { key: string };
  /** Facebook Login for Business: a long-lived user token (about 60 days) and the Instagram professional accounts it reaches. */
  instagram?: { token: string; expiresAt: string | null; igUserId: string; username: string; accounts: { id: string; username: string; page: string }[]; connectedAt: string };
}
export type Service = keyof Connections;
export const SERVICES: Service[] = ["site", "google", "bing", "clarity", "dataforseo", "pagespeed", "indexnow", "instagram"];

const hash = (v: string) => createHash("sha256").update(v).digest("hex");

const iso = (v: unknown): string | null => (v === null || v === undefined ? null : new Date(v as string).toISOString());

export const normalEmail = (email: string) => email.trim().toLowerCase();
export const validEmail = (email: string) => /^[^@\s]{1,64}@[^@\s.]+(\.[^@\s.]+)+$/.test(email) && email.length <= 200;

/** AES-256-GCM with a 32-byte key (ENCRYPTION_KEY, hex or base64). */
export class Sealer {
  private readonly key: Buffer;
  constructor(key: string) {
    const k = /^[0-9a-f]{64}$/i.test(key) ? Buffer.from(key, "hex") : Buffer.from(key, "base64");
    if (k.length !== 32) throw new Error("ENCRYPTION_KEY must be 32 bytes: 64 hex characters (openssl rand -hex 32).");
    this.key = k;
  }
  seal(plain: string): string {
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", this.key, iv);
    const body = Buffer.concat([c.update(plain, "utf8"), c.final()]);
    return ["v1", iv.toString("base64url"), c.getAuthTag().toString("base64url"), body.toString("base64url")].join(".");
  }
  open(sealed: string): string {
    const [v, iv, tag, body] = sealed.split(".");
    if (v !== "v1") throw new Error("Unknown sealed format");
    const d = createDecipheriv("aes-256-gcm", this.key, Buffer.from(iv, "base64url"));
    d.setAuthTag(Buffer.from(tag, "base64url"));
    return Buffer.concat([d.update(Buffer.from(body, "base64url")), d.final()]).toString("utf8");
  }
}

type AccountRow = {
  id: string;
  email: string;
  password_hash: string | null;
  verified: boolean;
  session_version: number;
  enabled: boolean;
  enabled_at: Date | string | null;
  created_at: Date | string;
};

const toAccount = (r: AccountRow): Account => ({
  id: r.id,
  email: r.email,
  verified: r.verified === true,
  createdAt: iso(r.created_at)!,
  sessionVersion: Number(r.session_version ?? 0),
  hasPassword: Boolean(r.password_hash),
  enabled: r.enabled === true,
  enabledAt: iso(r.enabled_at),
});

type TokenDbRow = { id: string; name: string; prefix: string; created_at: Date | string; last_used_at: Date | string | null; revoked_at: Date | string | null };
const toToken = (r: TokenDbRow): TokenRow => ({ id: r.id, name: r.name, prefix: r.prefix, createdAt: iso(r.created_at)!, lastUsedAt: iso(r.last_used_at), revokedAt: iso(r.revoked_at) });

/** Pools whose tables are already created in this process. */
const migrated = new WeakMap<Db, Promise<void>>();

export class ExternalStore {

  constructor(
    private readonly db: Db,
    private readonly redis: Redis,
    private readonly sealer: Sealer,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** Creates the tables once per process (idempotent), before the first query. */
  private async q<R = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<R[]> {
    let ready = migrated.get(this.db);
    if (!ready) {
      ready = (async () => {
        for (const stmt of SCHEMA) await this.db.query(stmt);
      })();
      migrated.set(this.db, ready);
      ready.catch(() => migrated.delete(this.db));
    }
    await ready;
    return (await this.db.query<R>(sql, params)).rows;
  }

  private at = () => this.now().toISOString();

  // ---------- Accounts ----------
  async accountIdByEmail(email: string): Promise<string | null> {
    return (await this.q<{ id: string }>(`SELECT id FROM mcpx_accounts WHERE email = $1`, [normalEmail(email)]))[0]?.id ?? null;
  }

  async account(id: string): Promise<Account | null> {
    const [r] = await this.q<AccountRow>(`SELECT * FROM mcpx_accounts WHERE id = $1`, [id]);
    return r ? toAccount(r) : null;
  }

  async passwordHash(id: string): Promise<string | null> {
    return (await this.q<{ password_hash: string | null }>(`SELECT password_hash FROM mcpx_accounts WHERE id = $1`, [id]))[0]?.password_hash ?? null;
  }

  /** A new account, or null when the email already has one. */
  async createAccount(email: string, opts: { passwordHash?: string; verified: boolean }): Promise<Account | null> {
    const e = normalEmail(email);
    if (await this.accountIdByEmail(e)) return null;
    const id = randomUUID();
    let rows: AccountRow[];
    try {
      rows = await this.q<AccountRow>(`INSERT INTO mcpx_accounts (id, email, password_hash, verified, created_at) VALUES ($1, $2, $3, $4, $5) RETURNING *`, [
        id,
        e,
        opts.passwordHash ?? null,
        opts.verified,
        this.at(),
      ]);
    } catch (err) {
      // Two sign-ups for one email at once: the unique email lets only one through.
      if (await this.accountIdByEmail(e)) return null;
      throw err;
    }
    // Every account gets its own IndexNow key; its site must serve <key>.txt.
    await this.setConnection(id, "indexnow", { key: randomBytes(16).toString("hex") });
    await this.log(id, { who: e, tool: null, resource: "account", target: "created", outcome: "applied" });
    return toAccount(rows[0]);
  }

  async markVerified(id: string): Promise<void> {
    await this.q(`UPDATE mcpx_accounts SET verified = true WHERE id = $1`, [id]);
  }

  /** Saves a new password hash and signs out every session. */
  async setPassword(id: string, passwordHash: string): Promise<void> {
    await this.q(`UPDATE mcpx_accounts SET password_hash = $2, session_version = session_version + 1 WHERE id = $1`, [id, passwordHash]);
    await this.log(id, { who: "account", tool: null, resource: "account", target: "password", outcome: "applied" });
  }

  /** Deletes the account and everything it owns (tokens, connections, log cascade). Its tokens stop working at once. */
  async deleteAccount(id: string): Promise<void> {
    await this.q(`DELETE FROM mcpx_activity_log WHERE account_id = $1`, [id]);
    await this.q(`DELETE FROM mcpx_connections WHERE account_id = $1`, [id]);
    await this.q(`DELETE FROM mcpx_tokens WHERE account_id = $1`, [id]);
    await this.q(`DELETE FROM mcpx_accounts WHERE id = $1`, [id]);
  }

  // ---------- One-time links (Redis: they expire by themselves) ----------
  async makeOnce(kind: "verify" | "reset", accountId: string, seconds: number): Promise<string> {
    const token = randomBytes(32).toString("base64url");
    await this.redis.cmd(["SET", RK.once(kind, hash(token)), accountId, "EX", seconds]);
    return token;
  }

  /** The account a link belongs to; each link works once. */
  async useOnce(kind: "verify" | "reset", token: string): Promise<string | null> {
    if (!token || token.length > 100) return null;
    const key = RK.once(kind, hash(token));
    const id = await this.redis.cmd<string | null>(["GET", key]);
    if (!id) return null;
    // Only the request that deletes it may use it, so two clicks can't both pass.
    return (await this.redis.cmd<number>(["DEL", key])) === 1 ? id : null;
  }

  // ---------- Switch ----------
  async setEnabled(id: string, enabled: boolean, by: string): Promise<void> {
    await this.q(`UPDATE mcpx_accounts SET enabled = $2, enabled_at = $3 WHERE id = $1`, [id, enabled, this.at()]);
    await this.log(id, { who: by, tool: null, resource: "settings", target: "switch", outcome: "applied", params: { enabled } });
  }

  async enabled(id: string): Promise<boolean> {
    return (await this.q<{ enabled: boolean }>(`SELECT enabled FROM mcpx_accounts WHERE id = $1`, [id]))[0]?.enabled === true;
  }

  // ---------- Connector tokens ----------
  /** Makes a token; the token itself is returned only here. */
  async createToken(accountId: string, name: string, by: string): Promise<{ token: string; row: TokenRow }> {
    const clean = name.trim().slice(0, 60);
    if (!clean) throw new Error("Give the token a name.");
    const [{ n }] = await this.q<{ n: number }>(`SELECT count(*)::int AS n FROM mcpx_tokens WHERE account_id = $1`, [accountId]);
    if (Number(n) >= 50) throw new Error("An account can have at most 50 tokens. Revoke some first.");
    const token = TOKEN_PREFIX + randomBytes(24).toString("base64url");
    const h = hash(token);
    const row: TokenRow = { id: h.slice(0, 16), name: clean, prefix: token.slice(0, TOKEN_PREFIX.length + 4), createdAt: this.at(), lastUsedAt: null, revokedAt: null };
    await this.q(`INSERT INTO mcpx_tokens (token_hash, id, account_id, name, prefix, created_at) VALUES ($1, $2, $3, $4, $5, $6)`, [h, row.id, accountId, row.name, row.prefix, row.createdAt]);
    await this.log(accountId, { who: by, tool: null, resource: "settings", target: `token ${clean}`, outcome: "applied", params: { made: clean } });
    return { token, row };
  }

  async listTokens(accountId: string): Promise<TokenRow[]> {
    const rows = await this.q<TokenDbRow>(`SELECT id, name, prefix, created_at, last_used_at, revoked_at FROM mcpx_tokens WHERE account_id = $1 ORDER BY created_at DESC`, [accountId]);
    return rows.map(toToken);
  }

  /** Revokes one of the account's own tokens; false when it has no such token. */
  async revokeToken(accountId: string, id: string, by: string): Promise<boolean> {
    const [t] = await this.q<{ name: string; revoked_at: unknown }>(`SELECT name, revoked_at FROM mcpx_tokens WHERE id = $1 AND account_id = $2`, [id, accountId]);
    if (!t) return false;
    if (!t.revoked_at) {
      await this.q(`UPDATE mcpx_tokens SET revoked_at = $3 WHERE id = $1 AND account_id = $2`, [id, accountId, this.at()]);
      await this.log(accountId, { who: by, tool: null, resource: "settings", target: `token ${t.name}`, outcome: "applied", params: { revoked: t.name } });
    }
    return true;
  }

  /** The token's account and name when it is live; null when unknown, revoked or its account isn't verified. Stamps last use. */
  async checkToken(token: string): Promise<{ accountId: string; name: string } | null> {
    if (!token.startsWith(TOKEN_PREFIX) || token.length > 100) return null;
    const h = hash(token);
    const [t] = await this.q<{ account_id: string; name: string }>(
      `SELECT t.account_id, t.name FROM mcpx_tokens t JOIN mcpx_accounts a ON a.id = t.account_id
       WHERE t.token_hash = $1 AND t.revoked_at IS NULL AND a.verified = true`,
      [h],
    );
    if (!t) return null;
    await this.q(`UPDATE mcpx_tokens SET last_used_at = $2 WHERE token_hash = $1`, [h, this.at()]);
    return { accountId: t.account_id, name: t.name };
  }

  // ---------- Connections (encrypted) ----------
  async connections(accountId: string): Promise<Connections> {
    const rows = await this.q<{ service: string; sealed: string }>(`SELECT service, sealed FROM mcpx_connections WHERE account_id = $1`, [accountId]);
    const out: Connections = {};
    for (const { service, sealed } of rows) {
      if (!SERVICES.includes(service as Service)) continue;
      try {
        (out as Record<string, unknown>)[service] = JSON.parse(this.sealer.open(sealed));
      } catch (e) {
        console.error(`Could not open the ${service} connection of ${accountId}:`, e);
      }
    }
    return out;
  }

  async setConnection<S extends Service>(accountId: string, service: S, value: Connections[S]): Promise<void> {
    await this.q(
      `INSERT INTO mcpx_connections (account_id, service, sealed, updated_at) VALUES ($1, $2, $3, $4)
       ON CONFLICT (account_id, service) DO UPDATE SET sealed = EXCLUDED.sealed, updated_at = EXCLUDED.updated_at`,
      [accountId, service, this.sealer.seal(JSON.stringify(value)), this.at()],
    );
  }

  async removeConnection(accountId: string, service: Service): Promise<void> {
    await this.q(`DELETE FROM mcpx_connections WHERE account_id = $1 AND service = $2`, [accountId, service]);
  }

  // ---------- Activity log ----------
  async log(accountId: string, entry: Omit<LogEntry, "at">): Promise<void> {
    await this.q(
      `INSERT INTO mcpx_activity_log (account_id, at, who, tool, resource, target, outcome, params, error) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [accountId, this.at(), entry.who, entry.tool, entry.resource, entry.target, entry.outcome, entry.params ? JSON.stringify(entry.params) : null, entry.error ? entry.error.slice(0, 1000) : null],
    );
    // Keep the newest LOG_LIMIT entries per account; trimming every so often is enough.
    if (Math.random() < 0.05) {
      const [cut] = await this.q<{ id: string }>(`SELECT id FROM mcpx_activity_log WHERE account_id = $1 ORDER BY id DESC OFFSET ${LOG_LIMIT} LIMIT 1`, [accountId]);
      if (cut) await this.q(`DELETE FROM mcpx_activity_log WHERE account_id = $1 AND id <= $2`, [accountId, cut.id]);
    }
  }

  async recent(accountId: string, limit = 50): Promise<LogEntry[]> {
    const rows = await this.q<{ at: unknown; who: string; tool: string | null; resource: string; target: string | null; outcome: Outcome; params: string | null; error: string | null }>(
      `SELECT at, who, tool, resource, target, outcome, params, error FROM mcpx_activity_log WHERE account_id = $1 ORDER BY id DESC LIMIT ${Math.max(1, Math.min(200, Math.floor(limit)))}`,
      [accountId],
    );
    return rows.map((r) => ({ at: iso(r.at)!, who: r.who, tool: r.tool, resource: r.resource, target: r.target, outcome: r.outcome, params: r.params ? JSON.parse(r.params) : null, error: r.error }));
  }

  // ---------- Rate limits (Redis: counters that expire by themselves) ----------
  /** Counts one attempt; true while under `max` attempts in `windowSeconds`. */
  async underLimit(key: string, max: number, windowSeconds: number): Promise<boolean> {
    const n = await this.redis.cmd<number>(["INCR", RK.limit(key)]);
    if (n === 1) await this.redis.cmd(["EXPIRE", RK.limit(key), windowSeconds]);
    return n <= max;
  }
}
