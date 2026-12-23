import { randomBytes } from "node:crypto";
import { attachDatabasePool } from "@vercel/functions";
import { Pool } from "pg";
import type { MetaApp } from "../instagram/graph.js";
import { MemoryRedis, UpstashRedis, type Redis } from "./redis.js";
import { UpstashLimiter } from "./ratelimit.js";
import { ExternalStore, NoSealer, Sealer } from "./store.js";

/**
 * Settings of the external MCP and its settings page, from the environment
 * (see env.sample). Nothing here is shared with the admin panel, and no
 * service keys live here: each account connects its own.
 */
export interface DashboardConfig {
  /** The app's own address, e.g. https://mcp.shipsar.com: links in emails and Google's redirects. */
  publicUrl: string | null;
  /** Signs the session cookie. At least 32 characters. */
  sessionSecret: string | null;
  /** The app's Google OAuth client: "Sign in with Google" and each account's "Connect Google". */
  google: { clientId: string; clientSecret: string } | null;
  /** The app's Meta app and its Instagram login configuration: each account's "Connect Instagram". */
  meta: MetaApp | null;
  /** The same Meta app with its Facebook Pages login configuration (META_FB_CONFIG_ID): each account's "Connect Facebook". */
  metaPages?: MetaApp | null;
  /** The app's LinkedIn app (LINKEDIN_CLIENT_ID, LINKEDIN_CLIENT_SECRET): each account's "Connect LinkedIn". */
  linkedin?: { clientId: string; clientSecret: string } | null;
  /** Connector tokens may come as ?key= in the URL (legacy; OAuth and header tokens are safer). Default true; ALLOW_URL_TOKENS=false turns it off. */
  allowUrlTokens?: boolean;
  /** True when cookies must be Secure (anything but plain http://). */
  secureCookies: boolean;
  /** Where the contact form's messages go (CONTACT_EMAIL, default info@shipsar.com). */
  contactEmail?: string;
  /** The operator named on the privacy, terms and data deletion pages (LEGAL_NAME, default Shipsar). */
  legalName?: string;
  /** The operator's registered address on those pages (LEGAL_ADDRESS), shown when set. */
  legalAddress?: string | null;
  /** Emails allowed into the owner's admin app (OWNER_EMAILS, comma separated). Empty means nobody. */
  ownerEmails?: string[];
  /** The admin app's own address (ADMIN_APP_URL), e.g. https://admin.socioweft.com: the main app sends owners there from /admin. */
  adminUrl?: string | null;
}

export function readDashboardConfig(env: NodeJS.ProcessEnv = process.env): DashboardConfig {
  const publicUrl = env.DASHBOARD_URL?.trim().replace(/\/+$/, "") || null;
  const secret = env.SESSION_SECRET?.trim() || null;
  const id = env.GOOGLE_CLIENT_ID?.trim();
  const clientSecret = env.GOOGLE_CLIENT_SECRET?.trim();
  const [appId, appSecret, configId] = [env.META_APP_ID?.trim(), env.META_APP_SECRET?.trim(), env.META_CONFIG_ID?.trim()];
  const pagesConfigId = env.META_FB_CONFIG_ID?.trim();
  const [liId, liSecret] = [env.LINKEDIN_CLIENT_ID?.trim(), env.LINKEDIN_CLIENT_SECRET?.trim()];
  return {
    publicUrl,
    sessionSecret: secret && secret.length >= 32 ? secret : null,
    google: id && clientSecret ? { clientId: id, clientSecret } : null,
    meta: appId && appSecret && configId ? { appId, appSecret, configId } : null,
    metaPages: appId && appSecret && pagesConfigId ? { appId, appSecret, configId: pagesConfigId } : null,
    linkedin: liId && liSecret ? { clientId: liId, clientSecret: liSecret } : null,
    allowUrlTokens: env.ALLOW_URL_TOKENS?.trim().toLowerCase() !== "false",
    secureCookies: !publicUrl?.startsWith("http://"),
    contactEmail: env.CONTACT_EMAIL?.trim() || "info@shipsar.com",
    legalName: env.LEGAL_NAME?.trim() || "Shipsar",
    legalAddress: env.LEGAL_ADDRESS?.trim() || null,
    ownerEmails: (env.OWNER_EMAILS ?? "")
      .split(",")
      .map((e) => e.trim().toLowerCase())
      .filter((e) => e.includes("@")),
    adminUrl: cleanUrl(env.ADMIN_APP_URL),
  };
}

/** An http(s) address with no trailing slash, or null. */
function cleanUrl(v: string | undefined): string | null {
  const s = v?.trim().replace(/\/+$/, "");
  return s && /^https?:\/\/[^\s/]+$/i.test(s) ? s : null;
}

let warned = false;
const warnOnce = (msg: string) => {
  if (!warned) console.warn(msg);
  warned = true;
};

/** One small pool per warm function; Vercel closes idle clients before an instance is suspended. */
function openPool(url: string): Pool {
  const pool = new Pool({ connectionString: url, max: 3, idleTimeoutMillis: 5_000, connectionTimeoutMillis: 10_000 });
  // A connection the server closes (restart, idle timeout) must not crash the process.
  pool.on("error", (e) => console.error("[external db] idle client error", e));
  if (process.env.VERCEL) attachDatabasePool(pool);
  return pool;
}

/**
 * The external MCP's own stores:
 * - EXTERNAL_DATABASE_URL: its own Postgres database (accounts, tokens,
 *   connections, log). Required, also locally.
 * - EXTERNAL_REDIS_REST_URL / _TOKEN: its own Upstash Redis, only for rate
 *   limits and one-time email links. Required on Vercel; a local run without
 *   it keeps those in memory.
 * - ENCRYPTION_KEY: encrypts each account's connections. Required on Vercel;
 *   a local run without it uses a throwaway key.
 */
export function openStore(env: NodeJS.ProcessEnv = process.env, opts: { connections?: boolean } = {}): ExternalStore {
  // The admin app never reads or saves connections, so it runs without ENCRYPTION_KEY.
  const connections = opts.connections !== false;
  const dbUrl = env.EXTERNAL_DATABASE_URL?.trim();
  const url = env.EXTERNAL_REDIS_REST_URL?.trim();
  const token = env.EXTERNAL_REDIS_REST_TOKEN?.trim();
  const key = env.ENCRYPTION_KEY?.trim();
  if (!dbUrl) throw new Error("Missing EXTERNAL_DATABASE_URL (the external MCP's own Postgres database).");
  if (env.VERCEL && (!url || !token)) throw new Error("Missing EXTERNAL_REDIS_REST_URL / EXTERNAL_REDIS_REST_TOKEN (the external MCP's own Upstash Redis, for rate limits and email links).");
  if (connections && env.VERCEL && !key) throw new Error("Missing ENCRYPTION_KEY (openssl rand -hex 32): it encrypts each account's connections.");
  let redis: Redis;
  if (url && token) redis = new UpstashRedis(url, token);
  else {
    warnOnce("EXTERNAL_REDIS_REST_URL isn't set: rate limits and email links are kept in memory (lost on restart).");
    redis = new MemoryRedis();
  }
  if (connections && !key) warnOnce("ENCRYPTION_KEY isn't set: using a throwaway key, so saved connections can't be read after a restart.");
  const sealer = !connections ? new NoSealer() : new Sealer(key || randomBytes(32).toString("hex"));
  // Rate limits through Upstash Ratelimit when Upstash is set; otherwise counted in memory.
  return url && token ? new ExternalStore(openPool(dbUrl), redis, sealer, undefined, new UpstashLimiter(url, token)) : new ExternalStore(openPool(dbUrl), redis, sealer);
}
