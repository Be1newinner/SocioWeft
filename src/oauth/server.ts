import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { ExternalStore, OAuthClient } from "../external/store.js";

/**
 * OAuth 2.1 for the MCP endpoint, as the MCP authorization spec asks:
 *
 * - /.well-known/oauth-protected-resource[/mcp] (RFC 9728) names this app as
 *   the authorization server for <base>/mcp; /mcp answers 401 with a
 *   WWW-Authenticate header pointing to it.
 * - /.well-known/oauth-authorization-server (RFC 8414) lists the endpoints.
 * - /register (RFC 7591): clients such as Claude register themselves.
 * - /authorize (in the dashboard handler): the account signs in and approves.
 * - /token: authorization code with PKCE (S256 only), and refresh tokens that
 *   rotate on every use; a reused refresh token revokes the grant.
 * - /revoke (RFC 7009).
 *
 * Access tokens last an hour, go only in the Authorization header, and are
 * bound to <base>/mcp (RFC 8707). Only hashes of tokens and client secrets are
 * stored.
 */

export const SCOPE = "mcp";

export const resourceUrl = (base: string) => `${base}/mcp`;
export const resourceMetadataUrl = (base: string) => `${base}/.well-known/oauth-protected-resource/mcp`;

export function protectedResourceMetadata(base: string) {
  return {
    resource: resourceUrl(base),
    authorization_servers: [base],
    scopes_supported: [SCOPE],
    bearer_methods_supported: ["header"],
    resource_name: "Shipsar MCP",
    resource_documentation: `${base}/about`,
  };
}

export function authorizationServerMetadata(base: string) {
  return {
    issuer: base,
    authorization_endpoint: `${base}/authorize`,
    token_endpoint: `${base}/token`,
    registration_endpoint: `${base}/register`,
    revocation_endpoint: `${base}/revoke`,
    scopes_supported: [SCOPE],
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
    revocation_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
    authorization_response_iss_parameter_supported: true,
    service_documentation: `${base}/about`,
  };
}

/** A redirect URI a client may register: https, http only on this machine, or an app's own scheme. No fragments. */
export function validRedirectUri(v: unknown): v is string {
  if (typeof v !== "string" || v.length > 2000) return false;
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    return false;
  }
  if (u.hash || u.username || u.password) return false;
  if (u.protocol === "https:") return true;
  if (u.protocol === "http:") return ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  // Native apps (e.g. cursor://) use their own scheme; never script-like ones.
  return /^[a-z][a-z0-9+.-]*:$/.test(u.protocol) && !["javascript:", "data:", "file:", "vbscript:", "blob:", "about:", "ftp:", "ws:", "wss:"].includes(u.protocol);
}

/** PKCE S256: base64url(sha256(verifier)) must equal the challenge. */
export function pkceOk(verifier: string, challenge: string): boolean {
  if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return false;
  return createHash("sha256").update(verifier).digest("base64url") === challenge;
}

export interface AuthorizeOk {
  client: OAuthClient;
  redirectUri: string;
  codeChallenge: string;
  state: string | null;
  scope: string;
  resource: string;
}

/**
 * Checks an authorization request. A bad client or redirect URI must not
 * redirect anywhere (`fatal`); other problems go back to the client (`redirect`).
 */
export async function checkAuthorize(store: ExternalStore, p: (k: string) => string | null, base: string): Promise<{ ok: AuthorizeOk } | { fatal: string } | { redirect: string }> {
  const client = await store.oauthClient(p("client_id") ?? "");
  if (!client) return { fatal: "This app isn't registered here. Remove the connector in Claude and add it again." };
  const asked = p("redirect_uri");
  const redirectUri = asked ?? (client.redirectUris.length === 1 ? client.redirectUris[0] : null);
  if (!redirectUri || !client.redirectUris.includes(redirectUri)) return { fatal: "The app asked to return to an address it didn't register." };
  const state = p("state");
  const back = (error: string, description: string) => {
    const u = new URL(redirectUri);
    u.searchParams.set("error", error);
    u.searchParams.set("error_description", description);
    if (state) u.searchParams.set("state", state);
    u.searchParams.set("iss", base);
    return { redirect: u.toString() };
  };
  if (p("response_type") !== "code") return back("unsupported_response_type", "Only response_type=code is supported.");
  const challenge = p("code_challenge") ?? "";
  if (p("code_challenge_method") !== "S256" || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) return back("invalid_request", "PKCE with code_challenge_method=S256 is required.");
  const resource = p("resource") ?? resourceUrl(base);
  if (resource.replace(/\/+$/, "") !== resourceUrl(base)) return back("invalid_target", `This server only grants access to ${resourceUrl(base)}.`);
  const scopes = (p("scope") ?? SCOPE).split(/\s+/).filter(Boolean);
  if (scopes.some((s) => s !== SCOPE)) return back("invalid_scope", `The only scope is "${SCOPE}".`);
  return { ok: { client, redirectUri, codeChallenge: challenge, state, scope: SCOPE, resource: resourceUrl(base) } };
}

/** Where the consent form may send the browser next (CSP form-action), so the redirect to the app isn't blocked. */
export function formActionSource(redirectUri: string): string {
  const u = new URL(redirectUri);
  return u.protocol === "https:" || u.protocol === "http:" ? u.origin : u.protocol;
}

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "authorization, content-type, mcp-protocol-version",
  "access-control-max-age": "86400",
};

function json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff", ...CORS, ...headers }).end(JSON.stringify(body));
}

/** Sends an OAuth error; true, so a route can `return oauthError(...)`. */
const oauthError = (res: ServerResponse, status: number, error: string, description: string, headers: Record<string, string> = {}): true => {
  json(res, status, { error, error_description: description }, headers);
  return true;
};

const OAUTH_ROUTES = new Set([
  ".well-known/oauth-protected-resource",
  ".well-known/oauth-protected-resource/mcp",
  ".well-known/oauth-authorization-server",
  ".well-known/oauth-authorization-server/mcp",
  "register",
  "token",
  "revoke",
]);

export const isOAuthApiRoute = (route: string) => OAUTH_ROUTES.has(route);

/** The client's id and secret from the Basic header or the form. */
function clientCredentials(req: IncomingMessage, f: Record<string, unknown>): { id: string; secret: string | null; basic: boolean } {
  const h = req.headers.authorization;
  if (typeof h === "string" && h.startsWith("Basic ")) {
    const raw = Buffer.from(h.slice(6), "base64").toString("utf8");
    const i = raw.indexOf(":");
    if (i > 0) return { id: decodeURIComponent(raw.slice(0, i)), secret: decodeURIComponent(raw.slice(i + 1)), basic: true };
  }
  return { id: String(f.client_id ?? ""), secret: f.client_secret === undefined ? null : String(f.client_secret), basic: false };
}

/** A client proves itself: public clients by id alone (PKCE protects the code), others with their secret. */
async function authenticateClient(store: ExternalStore, req: IncomingMessage, f: Record<string, unknown>): Promise<OAuthClient | null> {
  const c = clientCredentials(req, f);
  const client = await store.oauthClient(c.id);
  if (!client) return null;
  if (client.authMethod === "none") return client;
  return c.secret && (await store.clientSecretOk(client.id, c.secret)) ? client : null;
}

const str = (v: unknown) => (typeof v === "string" ? v : Array.isArray(v) && typeof v[0] === "string" ? v[0] : "");

/**
 * The OAuth endpoints that machines call (not the consent page). Returns
 * false for routes it doesn't serve.
 */
export async function handleOAuthApi(
  req: IncomingMessage,
  res: ServerResponse,
  route: string,
  body: Record<string, unknown> | undefined,
  ctx: { store: ExternalStore; base: string; ip: string },
): Promise<boolean> {
  if (!isOAuthApiRoute(route)) return false;
  const method = req.method ?? "GET";
  if (method === "OPTIONS") {
    res.writeHead(204, CORS).end();
    return true;
  }
  const { store, base, ip } = ctx;
  const f = body ?? {};

  if (route.startsWith(".well-known/oauth-protected-resource")) {
    json(res, 200, protectedResourceMetadata(base), { "cache-control": "public, max-age=3600" });
    return true;
  }
  if (route.startsWith(".well-known/oauth-authorization-server")) {
    json(res, 200, authorizationServerMetadata(base), { "cache-control": "public, max-age=3600" });
    return true;
  }
  if (method !== "POST") {
    json(res, 405, { error: "invalid_request", error_description: "POST only." }, { allow: "POST, OPTIONS" });
    return true;
  }

  if (route === "register") {
    if (!(await store.underLimit(`oauth-register:${ip}`, 20, 3600))) return oauthError(res, 429, "slow_down", "Too many registrations. Try again later.");
    const uris = Array.isArray(f.redirect_uris) ? f.redirect_uris : typeof f.redirect_uris === "string" ? [f.redirect_uris] : [];
    if (!uris.length || uris.length > 10 || !uris.every(validRedirectUri)) {
      oauthError(res, 400, "invalid_redirect_uri", "redirect_uris must list 1 to 10 https URLs (http only for localhost, or an app's own scheme), without fragments.");
      return true;
    }
    const method = str(f.token_endpoint_auth_method) || "client_secret_basic";
    if (!["none", "client_secret_post", "client_secret_basic"].includes(method)) {
      oauthError(res, 400, "invalid_client_metadata", "token_endpoint_auth_method must be none, client_secret_post or client_secret_basic.");
      return true;
    }
    const grants = Array.isArray(f.grant_types) ? f.grant_types.map(String) : ["authorization_code", "refresh_token"];
    if (!grants.includes("authorization_code") || grants.some((g) => !["authorization_code", "refresh_token"].includes(g))) {
      oauthError(res, 400, "invalid_client_metadata", "grant_types may only be authorization_code and refresh_token.");
      return true;
    }
    const name = (str(f.client_name).replace(/[\u0000-\u001f]/g, "").trim() || "Unnamed app").slice(0, 80);
    const c = await store.registerClient({ name, redirectUris: uris as string[], authMethod: method as OAuthClient["authMethod"] });
    json(res, 201, {
      client_id: c.clientId,
      ...(c.clientSecret ? { client_secret: c.clientSecret, client_secret_expires_at: 0 } : {}),
      client_id_issued_at: c.issuedAt,
      client_name: name,
      redirect_uris: uris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: method,
      scope: SCOPE,
    });
    return true;
  }

  if (route === "token") {
    if (!(await store.underLimit(`oauth-token:${ip}`, 120, 60))) return oauthError(res, 429, "slow_down", "Too many requests.");
    const client = await authenticateClient(store, req, f);
    if (!client) {
      oauthError(res, 401, "invalid_client", "Unknown client or wrong client secret.", { "www-authenticate": 'Basic realm="shipsar-mcp"' });
      return true;
    }
    const grant = str(f.grant_type);
    if (grant === "authorization_code") {
      const code = await store.takeCode(str(f.code));
      if (!code || code.clientId !== client.id) return oauthError(res, 400, "invalid_grant", "The code is unknown, expired, already used or for another app.");
      if (str(f.redirect_uri) && str(f.redirect_uri) !== code.redirectUri) return oauthError(res, 400, "invalid_grant", "redirect_uri doesn't match the authorization request.");
      if (!pkceOk(str(f.code_verifier), code.codeChallenge)) return oauthError(res, 400, "invalid_grant", "PKCE check failed: wrong or missing code_verifier.");
      const asked = str(f.resource);
      if (asked && asked.replace(/\/+$/, "") !== code.resource) return oauthError(res, 400, "invalid_target", `Tokens here are only for ${code.resource}.`);
      json(res, 200, await store.issueGrant(code, client.name));
      return true;
    }
    if (grant === "refresh_token") {
      const out = await store.refreshGrant(str(f.refresh_token), client.id);
      if (!out) return oauthError(res, 400, "invalid_grant", "The refresh token is unknown, expired or revoked. Connect again.");
      json(res, 200, out);
      return true;
    }
    oauthError(res, 400, "unsupported_grant_type", "grant_type must be authorization_code or refresh_token.");
    return true;
  }

  // revoke (RFC 7009): always 200, even for unknown tokens.
  const client = await authenticateClient(store, req, f);
  if (!client) {
    oauthError(res, 401, "invalid_client", "Unknown client or wrong client secret.");
    return true;
  }
  await store.revokeByToken(str(f.token), client.id);
  json(res, 200, {});
  return true;
}
