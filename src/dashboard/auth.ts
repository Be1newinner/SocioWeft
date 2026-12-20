import { createHmac, randomBytes, scrypt as scryptCb, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import type { DashboardConfig } from "../external/config.js";
import type { FetchLike } from "../gate.js";
import { GOOGLE_SCOPES as SCOPES } from "../google/auth.js";

const GOOGLE_SCOPES: readonly string[] = SCOPES;

/**
 * Sign-in for the external MCP's settings page, separate from the admin
 * panel: Google (the app's own OAuth client) or email and password (scrypt
 * hashes in the external store). Anyone can sign up; every account is its own.
 */

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, len: number, opts: { N: number; r: number; p: number; maxmem: number }) => Promise<Buffer>;
const N = 16384;
const R = 8;
const P = 1;
const LEN = 32;
const MAXMEM = 64 * 1024 * 1024;

export const MIN_PASSWORD = 12;
export const MAX_PASSWORD = 200;

/** `scrypt$N$r$p$salt$hash`, salt and hash base64url. scripts/set-password.mjs writes the same format. */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await scrypt(password, salt, LEN, { N, r: R, p: P, maxmem: MAXMEM });
  return ["scrypt", N, R, P, salt.toString("base64url"), hash.toString("base64url")].join("$");
}

/** A hash that never matches, checked when there is no account, so a missing one takes as long as a wrong password. */
const DUMMY = "scrypt$16384$8$1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

export async function checkPassword(password: string, stored: string | null): Promise<boolean> {
  const [kind, n, r, p, salt, hash] = (stored ?? DUMMY).split("$");
  if (kind !== "scrypt" || !salt || !hash) return false;
  const want = Buffer.from(hash, "base64url");
  const got = await scrypt(password, Buffer.from(salt, "base64url"), want.length || LEN, { N: Number(n), r: Number(r), p: Number(p), maxmem: MAXMEM });
  return stored !== null && want.length === got.length && timingSafeEqual(want, got);
}

// ---------- Session cookie ----------
export const SESSION_COOKIE = "mcpx_session";
export const STATE_COOKIE = "mcpx_google_state";
/** Where to go after signing in: an OAuth authorization request waiting for the account. */
export const NEXT_COOKIE = "mcpx_next";
export const SESSION_HOURS = 12;

const sign = (secret: string, data: string) => createHmac("sha256", secret).update(data).digest("base64url");

/** A signed cookie naming the account and its session version (a password change bumps it). */
export function makeSession(secret: string, accountId: string, version: number, now = Date.now()): string {
  const data = Buffer.from(JSON.stringify({ a: accountId, v: version, x: now + SESSION_HOURS * 3600_000 })).toString("base64url");
  return `${data}.${sign(secret, data)}`;
}

/** The account and version a cookie names, or null when it is missing, forged or expired. */
export function readSession(secret: string | null, cookie: string | undefined, now = Date.now()): { accountId: string; version: number } | null {
  if (!cookie || !secret) return null;
  const [data, mac] = cookie.split(".");
  if (!data || !mac) return null;
  const want = Buffer.from(sign(secret, data));
  const got = Buffer.from(mac);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
  try {
    const { a, v, x } = JSON.parse(Buffer.from(data, "base64url").toString("utf8")) as { a: string; v: number; x: number };
    if (typeof a !== "string" || typeof v !== "number" || typeof x !== "number" || x < now) return null;
    return { accountId: a, version: v };
  } catch {
    return null;
  }
}

export function cookie(config: DashboardConfig, name: string, value: string, maxAgeSeconds: number): string {
  return [`${name}=${value}`, "Path=/", "HttpOnly", "SameSite=Lax", `Max-Age=${maxAgeSeconds}`, ...(config.secureCookies ? ["Secure"] : [])].join("; ");
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

// ---------- Google ----------
/** "signin": who you are (email). "connect": read-only Search Console and Analytics for this account's tools. */
export type GoogleFlow = "signin" | "connect";

export const googleRedirectUri = (config: DashboardConfig, flow: GoogleFlow) => `${config.publicUrl}/${flow === "signin" ? "login" : "connect"}/google/callback`;

export function googleAuthUrl(config: DashboardConfig, flow: GoogleFlow, state: string): string {
  const u = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  u.searchParams.set("client_id", config.google!.clientId);
  u.searchParams.set("redirect_uri", googleRedirectUri(config, flow));
  u.searchParams.set("response_type", "code");
  u.searchParams.set("state", state);
  if (flow === "signin") {
    u.searchParams.set("scope", "openid email");
    u.searchParams.set("prompt", "select_account");
  } else {
    // Only the two read-only scopes, with a refresh token so the tools can keep reading.
    u.searchParams.set("scope", GOOGLE_SCOPES.join(" "));
    u.searchParams.set("access_type", "offline");
    u.searchParams.set("prompt", "consent");
  }
  return u.toString();
}

type TokenAnswer = { id_token?: string; refresh_token?: string; scope?: string; error_description?: string; error?: string };

async function exchange(config: DashboardConfig, flow: GoogleFlow, code: string, fetchImpl: FetchLike): Promise<TokenAnswer> {
  const res = await fetchImpl("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code,
      client_id: config.google!.clientId,
      client_secret: config.google!.clientSecret,
      redirect_uri: googleRedirectUri(config, flow),
      grant_type: "authorization_code",
    }).toString(),
    signal: AbortSignal.timeout(15_000),
  });
  const body = (await res.json().catch(() => ({}))) as TokenAnswer;
  if (!res.ok) throw new Error(`Google refused: ${body.error_description ?? body.error ?? res.status}`);
  return body;
}

/**
 * Trades a sign-in code for the verified email. The ID token comes straight
 * from Google's token endpoint over TLS, so its claims are checked (issuer,
 * audience, expiry, verified email) without fetching Google's keys.
 */
export async function googleEmail(config: DashboardConfig, code: string, fetchImpl: FetchLike = fetch, now = Date.now()): Promise<string> {
  const body = await exchange(config, "signin", code, fetchImpl);
  if (!body.id_token) throw new Error("Google sent no ID token.");
  const claims = JSON.parse(Buffer.from(body.id_token.split(".")[1] ?? "", "base64url").toString("utf8")) as {
    iss?: string;
    aud?: string;
    exp?: number;
    email?: string;
    email_verified?: boolean;
  };
  if (!["accounts.google.com", "https://accounts.google.com"].includes(claims.iss ?? "")) throw new Error("Google's answer had the wrong issuer.");
  if (claims.aud !== config.google!.clientId) throw new Error("Google's answer was for another app.");
  if (!claims.exp || claims.exp * 1000 < now) throw new Error("Google's answer has expired.");
  if (!claims.email || claims.email_verified !== true) throw new Error("Google didn't confirm the email address.");
  return claims.email.toLowerCase();
}

/** Trades a connect code for a refresh token holding only the read-only scopes. */
export async function googleConnect(config: DashboardConfig, code: string, fetchImpl: FetchLike = fetch): Promise<string> {
  const body = await exchange(config, "connect", code, fetchImpl);
  if (!body.refresh_token) throw new Error("Google sent no refresh token. Remove the app's access at myaccount.google.com/permissions and connect again.");
  const scopes = (body.scope ?? "").split(/\s+/).filter(Boolean);
  const missing = GOOGLE_SCOPES.filter((s) => !scopes.includes(s));
  if (missing.length) throw new Error("Tick both boxes (Search Console and Analytics) when Google asks, then connect again.");
  if (scopes.some((s) => !GOOGLE_SCOPES.includes(s))) throw new Error("Google granted more than the two read-only permissions; connect again.");
  return body.refresh_token;
}
