import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { Redis } from "./redis.js";
import { CounterLimiter, type RateLimiter } from "./ratelimit.js";
import { normalizeSettings, type ReportSettings, type ReportState } from "../reports/settings.js";
import { disabledAccount, SCHEMA } from "./schema.js";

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
};

/** The log keeps this many entries per account, newest first. */
export const LOG_LIMIT = 1000;
export const TOKEN_PREFIX = "shp_mcpx_";
/** OAuth access and refresh tokens (header only, never in a URL). */
export const ACCESS_PREFIX = "shp_mcpa_";
export const REFRESH_PREFIX = "shp_mcpr_";
export const ACCESS_SECONDS = 3600;
export const REFRESH_SECONDS = 90 * 24 * 3600;

export interface OAuthClient {
  id: string;
  name: string;
  redirectUris: string[];
  /** "none" for public clients (PKCE only), else client_secret_post or client_secret_basic. */
  authMethod: "none" | "client_secret_post" | "client_secret_basic";
}

/** What an authorization code stands for, kept in Redis for a few minutes and used once. */
export interface AuthCode {
  accountId: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  scope: string;
  resource: string;
}

export interface GrantRow {
  id: string;
  clientName: string;
  createdAt: string;
  lastUsedAt: string | null;
}

export interface IssuedTokens {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  refresh_token: string;
  scope: string;
}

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

/** An account's weekly report and SEO alert settings, check memory and last runs. */
export interface ReportRow {
  settings: ReportSettings;
  state: ReportState;
  reportSentAt: string | null;
  alertsCheckedAt: string | null;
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
  /** Facebook Pages: each ticked Page with its own token (the person's token isn't kept), and the Page used by default. */
  facebook?: { pages: { id: string; name: string; token: string }[]; pageId: string; connectedAt: string };
  /** LinkedIn Pages: the person's sign-in (60 days, renewed when LinkedIn gives a refresh token) and every Page they're a Super admin of. */
  linkedin?: { token: string; expiresAt: string; refreshToken?: string; refreshExpiresAt?: string; pages: { id: string; name: string; vanity?: string }[]; pageId: string; connectedAt: string };
  /** Google Business Profile: its own Google sign-in (business.manage only), apart from the read-only Google connection. location is accounts/…/locations/…. */
  gbp?: { refreshToken: string; connectedAt: string; locations: { name: string; title: string; address?: string }[]; location?: string; /** Why Google wouldn't list the locations, until a refresh works. */ locationsProblem?: string };
}
export type Service = keyof Connections;
export const SERVICES: Service[] = ["site", "google", "bing", "clarity", "dataforseo", "pagespeed", "indexnow", "instagram", "facebook", "linkedin", "gbp"];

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

/**
 * For an app that never reads or saves an account's connections (the admin
 * app): it needs no ENCRYPTION_KEY, and any attempt to use one fails loudly
 * instead of writing data sealed with the wrong key.
 */
export class NoSealer extends Sealer {
  constructor() {
    super(randomBytes(32).toString("hex"));
  }
  override seal(): string {
    throw new Error("This app has no ENCRYPTION_KEY, so it can't save an account's connections.");
  }
  override open(): string {
    throw new Error("This app has no ENCRYPTION_KEY, so it can't read an account's connections.");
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
    /** Upstash Ratelimit on Vercel; by default a counter in `redis` (tests, local runs). */
    private readonly limiter: RateLimiter = new CounterLimiter(redis),
  ) {}

  /** The database (its queries run after the tables exist), sealer and clock, for stores that sit beside this one (Instagram automation). */
  parts(): { db: Db; query: <R = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<R[]>; sealer: Sealer; now: () => Date } {
    return { db: this.db, query: (sql, params) => this.q(sql, params), sealer: this.sealer, now: this.now };
  }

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

  /**
   * Google proved the address of an account that was never confirmed. Whoever
   * signed up with a password before may not own the address (pre-account
   * hijacking), so that password is dropped and every session ends.
   */
  async verifyByProvider(id: string): Promise<void> {
    const [r] = await this.q<{ password_hash: string | null; verified: boolean }>(`SELECT password_hash, verified FROM mcpx_accounts WHERE id = $1`, [id]);
    if (!r || r.verified) return;
    await this.q(`UPDATE mcpx_accounts SET verified = true, password_hash = NULL, session_version = session_version + 1 WHERE id = $1`, [id]);
    if (r.password_hash) await this.log(id, { who: "account", tool: null, resource: "account", target: "password", outcome: "applied", params: { cleared: "unconfirmed sign-up password dropped after Google sign-in" } });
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
    await this.q(`DELETE FROM mcpx_oauth_grants WHERE account_id = $1`, [id]);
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

  // ---------- OAuth (MCP authorization) ----------
  async registerClient(c: Omit<OAuthClient, "id">): Promise<{ clientId: string; clientSecret: string | null; issuedAt: number }> {
    const clientId = `mcpc_${randomBytes(16).toString("base64url")}`;
    const clientSecret = c.authMethod === "none" ? null : randomBytes(32).toString("base64url");
    const at = this.at();
    await this.q(`INSERT INTO mcpx_oauth_clients (id, secret_hash, name, redirect_uris, auth_method, created_at) VALUES ($1, $2, $3, $4, $5, $6)`, [
      clientId,
      clientSecret ? hash(clientSecret) : null,
      c.name,
      JSON.stringify(c.redirectUris),
      c.authMethod,
      at,
    ]);
    return { clientId, clientSecret, issuedAt: Math.floor(Date.parse(at) / 1000) };
  }

  async oauthClient(id: string): Promise<OAuthClient | null> {
    if (!id || id.length > 100) return null;
    const [r] = await this.q<{ id: string; name: string; redirect_uris: string; auth_method: OAuthClient["authMethod"] }>(`SELECT id, name, redirect_uris, auth_method FROM mcpx_oauth_clients WHERE id = $1`, [id]);
    return r ? { id: r.id, name: r.name, redirectUris: JSON.parse(r.redirect_uris) as string[], authMethod: r.auth_method } : null;
  }

  /** True when the secret is this client's (constant time on the hashes). */
  async clientSecretOk(id: string, secret: string): Promise<boolean> {
    const [r] = await this.q<{ secret_hash: string | null }>(`SELECT secret_hash FROM mcpx_oauth_clients WHERE id = $1`, [id]);
    if (!r?.secret_hash || !secret) return false;
    const a = Buffer.from(r.secret_hash);
    const b = Buffer.from(hash(secret));
    return a.length === b.length && timingSafeEqual(a, b);
  }

  async putCode(code: AuthCode, seconds = 300): Promise<string> {
    const token = randomBytes(32).toString("base64url");
    await this.redis.cmd(["SET", RK.once("code", hash(token)), JSON.stringify(code), "EX", seconds]);
    return token;
  }

  /** The code's details; each code works once. */
  async takeCode(token: string): Promise<AuthCode | null> {
    if (!token || token.length > 100) return null;
    const key = RK.once("code", hash(token));
    const v = await this.redis.cmd<string | null>(["GET", key]);
    if (!v || (await this.redis.cmd<number>(["DEL", key])) !== 1) return null;
    return JSON.parse(v) as AuthCode;
  }

  private newTokens(scope: string) {
    const access = ACCESS_PREFIX + randomBytes(32).toString("base64url");
    const refresh = REFRESH_PREFIX + randomBytes(32).toString("base64url");
    const now = this.now().getTime();
    return {
      access,
      refresh,
      accessExpires: new Date(now + ACCESS_SECONDS * 1000).toISOString(),
      refreshExpires: new Date(now + REFRESH_SECONDS * 1000).toISOString(),
      out: { access_token: access, token_type: "Bearer" as const, expires_in: ACCESS_SECONDS, refresh_token: refresh, scope },
    };
  }

  /** Approves an app for an account: a new grant with its first access and refresh tokens. */
  async issueGrant(code: AuthCode, clientName: string): Promise<IssuedTokens> {
    const t = this.newTokens(code.scope);
    const id = randomBytes(12).toString("base64url");
    await this.q(
      `INSERT INTO mcpx_oauth_grants (id, account_id, client_id, client_name, scope, resource, access_hash, access_expires_at, refresh_hash, refresh_expires_at, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [id, code.accountId, code.clientId, clientName, code.scope, code.resource, hash(t.access), t.accessExpires, hash(t.refresh), t.refreshExpires, this.at()],
    );
    await this.log(code.accountId, { who: clientName, tool: null, resource: "settings", target: `app ${clientName}`, outcome: "applied", params: { connected: clientName } });
    return t.out;
  }

  /**
   * Trades a refresh token for new tokens (both rotate). A refresh token used
   * twice means it leaked, so the whole grant is revoked.
   */
  async refreshGrant(refreshToken: string, clientId: string): Promise<IssuedTokens | null> {
    if (!refreshToken.startsWith(REFRESH_PREFIX) || refreshToken.length > 100) return null;
    const h = hash(refreshToken);
    const [reused] = await this.q<{ id: string }>(`SELECT id FROM mcpx_oauth_grants WHERE prev_refresh_hash = $1 AND revoked_at IS NULL`, [h]);
    if (reused) {
      await this.q(`UPDATE mcpx_oauth_grants SET revoked_at = $2 WHERE id = $1`, [reused.id, this.at()]);
      return null;
    }
    const [g] = await this.q<{ id: string; client_id: string; scope: string; refresh_expires_at: unknown; account_id: string }>(
      `SELECT g.id, g.client_id, g.scope, g.refresh_expires_at, g.account_id FROM mcpx_oauth_grants g JOIN mcpx_accounts a ON a.id = g.account_id
       WHERE g.refresh_hash = $1 AND g.revoked_at IS NULL AND a.verified = true`,
      [h],
    );
    if (!g || g.client_id !== clientId || Date.parse(iso(g.refresh_expires_at)!) <= this.now().getTime()) return null;
    const t = this.newTokens(g.scope);
    await this.q(
      `UPDATE mcpx_oauth_grants SET access_hash = $2, access_expires_at = $3, refresh_hash = $4, refresh_expires_at = $5, prev_refresh_hash = $6 WHERE id = $1`,
      [g.id, hash(t.access), t.accessExpires, hash(t.refresh), t.refreshExpires, h],
    );
    return t.out;
  }

  /** The account and app an access token belongs to while it is live; stamps last use. */
  async checkAccessToken(token: string): Promise<{ accountId: string; name: string; resource: string } | null> {
    if (!token.startsWith(ACCESS_PREFIX) || token.length > 100) return null;
    const h = hash(token);
    const [g] = await this.q<{ id: string; account_id: string; client_name: string; resource: string; access_expires_at: unknown }>(
      `SELECT g.id, g.account_id, g.client_name, g.resource, g.access_expires_at FROM mcpx_oauth_grants g JOIN mcpx_accounts a ON a.id = g.account_id
       WHERE g.access_hash = $1 AND g.revoked_at IS NULL AND a.verified = true`,
      [h],
    );
    if (!g || Date.parse(iso(g.access_expires_at)!) <= this.now().getTime()) return null;
    await this.q(`UPDATE mcpx_oauth_grants SET last_used_at = $2 WHERE id = $1`, [g.id, this.at()]);
    return { accountId: g.account_id, name: g.client_name, resource: g.resource };
  }

  async listGrants(accountId: string): Promise<GrantRow[]> {
    const rows = await this.q<{ id: string; client_name: string; created_at: unknown; last_used_at: unknown }>(
      `SELECT id, client_name, created_at, last_used_at FROM mcpx_oauth_grants WHERE account_id = $1 AND revoked_at IS NULL ORDER BY created_at DESC`,
      [accountId],
    );
    return rows.map((r) => ({ id: r.id, clientName: r.client_name, createdAt: iso(r.created_at)!, lastUsedAt: iso(r.last_used_at) }));
  }

  /** Disconnects one of the account's apps; its tokens stop at once. */
  async revokeGrant(accountId: string, id: string, by: string): Promise<boolean> {
    const [g] = await this.q<{ client_name: string }>(`SELECT client_name FROM mcpx_oauth_grants WHERE id = $1 AND account_id = $2 AND revoked_at IS NULL`, [id, accountId]);
    if (!g) return false;
    await this.q(`UPDATE mcpx_oauth_grants SET revoked_at = $3 WHERE id = $1 AND account_id = $2`, [id, accountId, this.at()]);
    await this.log(accountId, { who: by, tool: null, resource: "settings", target: `app ${g.client_name}`, outcome: "applied", params: { disconnected: g.client_name } });
    return true;
  }

  /** RFC 7009: revokes the grant an access or refresh token belongs to, if it is this client's. */
  async revokeByToken(token: string, clientId: string): Promise<void> {
    if (token.length > 100) return;
    const h = hash(token);
    await this.q(`UPDATE mcpx_oauth_grants SET revoked_at = $3 WHERE (access_hash = $1 OR refresh_hash = $1) AND client_id = $2 AND revoked_at IS NULL`, [h, clientId, this.at()]);
  }

  /** True when the owner disabled this account in the admin panel: no sign-in, no tools, no background jobs. */
  async disabled(accountId: string): Promise<boolean> {
    return (await this.q(`SELECT account_id FROM mcpx_site_account_flags WHERE account_id = $1`, [accountId])).length > 0;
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

  // ---------- Weekly reports and SEO alerts ----------
  /** The account's report settings and check memory (defaults when it never saved any). */
  async reports(accountId: string): Promise<ReportRow> {
    const [r] = await this.q<{ settings: string; state: string; report_sent_at: unknown; alerts_checked_at: unknown }>(
      `SELECT settings, state, report_sent_at, alerts_checked_at FROM mcpx_reports WHERE account_id = $1`,
      [accountId],
    );
    const parse = (v: string | undefined) => {
      try {
        return v ? JSON.parse(v) : {};
      } catch {
        return {};
      }
    };
    return {
      settings: normalizeSettings(parse(r?.settings)),
      state: parse(r?.state) as ReportState,
      reportSentAt: iso(r?.report_sent_at),
      alertsCheckedAt: iso(r?.alerts_checked_at),
    };
  }

  async saveReportSettings(accountId: string, settings: ReportSettings, by: string): Promise<void> {
    const s = normalizeSettings(settings);
    await this.q(
      `INSERT INTO mcpx_reports (account_id, settings, state, weekly_enabled, alerts_enabled, updated_at) VALUES ($1, $2, '{}', $3, $4, $5)
       ON CONFLICT (account_id) DO UPDATE SET settings = EXCLUDED.settings, weekly_enabled = EXCLUDED.weekly_enabled, alerts_enabled = EXCLUDED.alerts_enabled, updated_at = EXCLUDED.updated_at`,
      [accountId, JSON.stringify(s), s.weekly.enabled, s.alerts.enabled, this.at()],
    );
    await this.log(accountId, {
      who: by,
      tool: null,
      resource: "settings",
      target: "reports",
      outcome: "applied",
      params: { weekly: s.weekly.enabled, alerts: s.alerts.enabled },
    });
  }

  /** Stamps a weekly report as done (sent or failed), so the job moves on to the next account. */
  async markReportSent(accountId: string): Promise<void> {
    await this.q(`UPDATE mcpx_reports SET report_sent_at = $2 WHERE account_id = $1`, [accountId, this.at()]);
  }

  /** Saves what the alert checks saw and stamps them as done. */
  async saveAlertState(accountId: string, state: ReportState): Promise<void> {
    await this.q(`UPDATE mcpx_reports SET state = $2, alerts_checked_at = $3 WHERE account_id = $1`, [accountId, JSON.stringify(state), this.at()]);
  }

  /** Verified accounts with weekly reports (or alerts) on whose last run was before `before`, oldest first. */
  async dueReports(kind: "weekly" | "alerts", before: Date, limit: number): Promise<string[]> {
    const [flag, stamp] = kind === "weekly" ? ["weekly_enabled", "report_sent_at"] : ["alerts_enabled", "alerts_checked_at"];
    const rows = await this.q<{ account_id: string; at: unknown }>(
      `SELECT r.account_id, r.${stamp} AS at FROM mcpx_reports r JOIN mcpx_accounts a ON a.id = r.account_id
       WHERE a.verified = true AND r.${flag} = true AND (r.${stamp} IS NULL OR r.${stamp} < $1) AND NOT ${disabledAccount("r.account_id")}`,
      [before.toISOString()],
    );
    const t = (v: unknown) => (v ? Date.parse(iso(v)!) : 0);
    return rows
      .sort((x, y) => t(x.at) - t(y.at) || x.account_id.localeCompare(y.account_id))
      .slice(0, Math.max(0, Math.floor(limit)))
      .map((r) => r.account_id);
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

  // ---------- Run locks (Redis: SET NX EX, so a lock always expires) ----------
  /** A token when the lock was free and is now held for `seconds`; null when another run holds it. */
  async takeLock(name: string, seconds: number): Promise<string | null> {
    const token = randomBytes(12).toString("base64url");
    return (await this.redis.cmd<string | null>(["SET", `mcpx:lock:${name}`, token, "NX", "EX", seconds])) === "OK" ? token : null;
  }

  /** Frees the lock if this run still holds it. */
  async releaseLock(name: string, token: string): Promise<void> {
    const key = `mcpx:lock:${name}`;
    if ((await this.redis.cmd<string | null>(["GET", key])) === token) await this.redis.cmd(["DEL", key]);
  }

  /**
   * True the first time `value` is seen within `seconds` (Redis SET NX): the
   * job endpoint refuses a QStash signature it has already accepted (a replay).
   */
  async firstSeen(kind: string, value: string, seconds: number): Promise<boolean> {
    return (await this.redis.cmd(["SET", RK.once(kind, hash(value)), "1", "NX", "EX", seconds])) === "OK";
  }

  /**
   * Adds `amount` to a total that lives `windowSeconds` (bytes uploaded today); true while the total
   * stays within `max`. A refused amount is taken back, so it doesn't count.
   */
  async underBudget(key: string, amount: number, max: number, windowSeconds: number): Promise<boolean> {
    const k = `mcpx:budget:${key}`;
    const add = Math.max(0, Math.floor(Number.isFinite(amount) ? amount : 0));
    const n = Number(await this.redis.cmd<number>(["INCRBY", k, add]));
    // EXPIRE whenever the counter has no lifetime yet, so a lost EXPIRE can't make it permanent.
    if (n === add || Number(await this.redis.cmd<number>(["TTL", k])) === -1) await this.redis.cmd(["EXPIRE", k, windowSeconds]);
    if (n <= max) return true;
    await this.redis.cmd(["INCRBY", k, -add]);
    return false;
  }

  // ---------- Rate limits (Upstash Ratelimit; see ratelimit.ts) ----------
  /** Counts one attempt; true while under `max` attempts in `windowSeconds`. */
  async underLimit(key: string, max: number, windowSeconds: number): Promise<boolean> {
    return this.limiter.hit(key, max, windowSeconds);
  }
}
