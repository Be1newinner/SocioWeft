import { createSign } from "node:crypto";
import type { FetchLike } from "../gate.js";

/**
 * Signs in to Google as a service account (the JSON key in
 * GOOGLE_SERVICE_ACCOUNT_JSON) with read-only scopes, using the OAuth 2.0
 * JWT-bearer grant. No Google SDK: one signed JWT, swapped for an access token
 * that is reused until a minute before it runs out.
 */

/** Read-only: Search Console and Google Analytics. No write scope is ever asked for. */
export const GOOGLE_SCOPES = ["https://www.googleapis.com/auth/webmasters.readonly", "https://www.googleapis.com/auth/analytics.readonly"] as const;

/** Always Google's own token endpoint; a token_uri inside the key file is ignored. */
export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";

export interface ServiceAccount {
  client_email: string;
  private_key: string;
}

/**
 * The key file as pasted into the env var: the JSON itself, or the JSON in
 * base64 (for hosts that mangle multi-line values).
 */
export function parseServiceAccount(raw: string): ServiceAccount {
  let text = raw.trim();
  if (!text.startsWith("{")) text = Buffer.from(text, "base64").toString("utf8").trim();
  let json: Record<string, unknown>;
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new Error("GOOGLE_SERVICE_ACCOUNT_JSON is not valid JSON (paste the whole key file, or its base64).");
  }
  if (json.type !== undefined && json.type !== "service_account") throw new Error('GOOGLE_SERVICE_ACCOUNT_JSON is not a service account key (its "type" isn\'t service_account).');
  const email = json.client_email;
  const rawKey = json.private_key;
  if (typeof email !== "string" || !email.includes("@") || typeof rawKey !== "string" || !rawKey.includes("PRIVATE KEY")) {
    throw new Error("GOOGLE_SERVICE_ACCOUNT_JSON needs client_email and private_key (download a JSON key for the service account).");
  }
  // A key whose newlines arrived as the two characters \n.
  const key = rawKey.includes("\n") ? rawKey : rawKey.replace(/\\n/g, "\n");
  return { client_email: email, private_key: key };
}

const b64url = (input: string | Buffer) => Buffer.from(input).toString("base64url");

/** The signed JWT that asks Google for a read-only access token. */
export function signedAssertion(sa: ServiceAccount, nowSeconds: number): string {
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = b64url(
    JSON.stringify({ iss: sa.client_email, scope: GOOGLE_SCOPES.join(" "), aud: GOOGLE_TOKEN_URL, iat: nowSeconds, exp: nowSeconds + 3600 }),
  );
  const signer = createSign("RSA-SHA256");
  signer.update(`${header}.${claims}`);
  return `${header}.${claims}.${signer.sign(sa.private_key).toString("base64url")}`;
}

export class GoogleApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "GoogleApiError";
  }
}

/** Anything that hands out a Google access token, and says who it signs in as. */
export interface TokenSource {
  accessToken(): Promise<string>;
  /** The email Google sees, for messages about access. */
  readonly identity: string;
}

export class GoogleAuth implements TokenSource {
  private cached?: { token: string; until: number };
  private pending?: Promise<string>;

  constructor(
    readonly account: ServiceAccount,
    private readonly fetchImpl: FetchLike = fetch,
    private readonly now: () => number = Date.now,
  ) {}

  get identity(): string {
    return this.account.client_email;
  }

  async accessToken(): Promise<string> {
    if (this.cached && this.cached.until > this.now()) return this.cached.token;
    this.pending ??= this.fetchToken().finally(() => (this.pending = undefined));
    return this.pending;
  }

  private async fetchToken(): Promise<string> {
    const issuedAt = Math.floor(this.now() / 1000);
    const res = await this.fetchImpl(GOOGLE_TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: signedAssertion(this.account, issuedAt) }).toString(),
      signal: AbortSignal.timeout(15_000),
    });
    const json = (await res.json().catch(() => null)) as { access_token?: string; expires_in?: number; error?: string; error_description?: string } | null;
    if (!res.ok || !json?.access_token) {
      const why = json?.error_description || json?.error || `${res.status} ${res.statusText}`.trim();
      throw new GoogleApiError(`Google sign-in for the service account failed: ${why}. Check GOOGLE_SERVICE_ACCOUNT_JSON (see mcp-server/README.md).`, res.status || 500);
    }
    const lifetime = Math.max(120, json.expires_in ?? 3600);
    this.cached = { token: json.access_token, until: this.now() + (lifetime - 60) * 1000 };
    return json.access_token;
  }
}

export interface GoogleAccountCreds {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  /** The Gmail the refresh token belongs to, when known (only used in messages). */
  email?: string;
}

/**
 * Signs in as an ordinary Google account (a Gmail that is a Restricted user in
 * Search Console and a Viewer in GA4) with a refresh token from
 * scripts/google-sign-in.mjs. Google says which scopes the token carries;
 * anything beyond the two read-only scopes is refused, so a token with wider
 * access can't be used here by mistake.
 */
export class GoogleAccountAuth implements TokenSource {
  private cached?: { token: string; until: number };
  private pending?: Promise<string>;

  constructor(
    readonly creds: GoogleAccountCreds,
    private readonly fetchImpl: FetchLike = fetch,
    private readonly now: () => number = Date.now,
  ) {}

  get identity(): string {
    return this.creds.email || "the Google account in GOOGLE_OAUTH_REFRESH_TOKEN";
  }

  async accessToken(): Promise<string> {
    if (this.cached && this.cached.until > this.now()) return this.cached.token;
    this.pending ??= this.fetchToken().finally(() => (this.pending = undefined));
    return this.pending;
  }

  private async fetchToken(): Promise<string> {
    const res = await this.fetchImpl(GOOGLE_TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: this.creds.clientId,
        client_secret: this.creds.clientSecret,
        refresh_token: this.creds.refreshToken,
      }).toString(),
      signal: AbortSignal.timeout(15_000),
    });
    const json = (await res.json().catch(() => null)) as { access_token?: string; expires_in?: number; scope?: string; error?: string; error_description?: string } | null;
    if (!res.ok || !json?.access_token) {
      const why = json?.error_description || json?.error || `${res.status} ${res.statusText}`.trim();
      const expired = json?.error === "invalid_grant" ? " The sign-in has expired or was revoked: run scripts/google-sign-in.mjs again (and check the OAuth app is In production, not Testing)." : "";
      throw new GoogleApiError(`Google sign-in for ${this.identity} failed: ${why}.${expired}`, res.status || 500);
    }
    const scopes = (json.scope ?? "").split(/\s+/).filter(Boolean);
    const allowed: readonly string[] = GOOGLE_SCOPES;
    if (!scopes.length || scopes.some((s) => !allowed.includes(s))) {
      throw new GoogleApiError(
        `The Google sign-in must hold only the read-only scopes ${GOOGLE_SCOPES.join(" ")}, but Google says it holds: ${scopes.join(" ") || "nothing"}. Run scripts/google-sign-in.mjs again.`,
        403,
      );
    }
    const lifetime = Math.max(120, json.expires_in ?? 3600);
    this.cached = { token: json.access_token, until: this.now() + (lifetime - 60) * 1000 };
    return json.access_token;
  }
}

/** Authorised JSON calls to Google's REST APIs, with Google's error message passed on. */
export class GoogleClient {
  constructor(
    readonly auth: TokenSource,
    private readonly fetchImpl: FetchLike = fetch,
  ) {}

  /** The email Google sees for this client's calls. */
  get identity(): string {
    return this.auth.identity;
  }

  async get<T>(url: string): Promise<T> {
    return this.request<T>("GET", url);
  }

  async post<T>(url: string, body: unknown): Promise<T> {
    return this.request<T>("POST", url, body);
  }

  private async request<T>(method: "GET" | "POST", url: string, body?: unknown): Promise<T> {
    const token = await this.auth.accessToken();
    const res = await this.fetchImpl(url, {
      method,
      headers: { authorization: `Bearer ${token}`, accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    const json = (await res.json().catch(() => null)) as (T & { error?: { message?: string; status?: string } }) | null;
    if (!res.ok || !json) {
      const message = json?.error?.message || `${res.status} ${res.statusText}`.trim();
      const hint =
        res.status === 403 || res.status === 401
          ? ` Make sure the API is enabled in the Google Cloud project and ${this.identity} is added as a user on this property (see mcp-server/README.md).`
          : "";
      throw new GoogleApiError(`Google answered ${res.status}: ${message}.${hint}`, res.status);
    }
    return json;
  }
}
