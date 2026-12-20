import { readJson, redact, type SeoHttp } from "./http.js";

/**
 * Bing Webmaster Tools OAuth 2.0 (the default Bing sign-in; the API key is the
 * fallback). scripts/bing-sign-in.mjs gets the refresh token once, with the
 * read-only scope; here it is swapped for an hour-long access token that is
 * reused until a minute before it runs out.
 */
export const BING_OAUTH_AUTHORIZE_URL = "https://www.bing.com/webmasters/oauth/authorize";
export const BING_OAUTH_TOKEN_URL = "https://www.bing.com/webmasters/oauth/token";
/** Read only. webmaster.manage (read and write) is never asked for. */
export const BING_OAUTH_SCOPE = "webmaster.read";

export interface BingOAuthCreds {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
}

export class BingAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BingAuthError";
  }
}

// The server is rebuilt for each request, so tokens are cached per process.
const cache = new Map<string, { token: string; until: number }>();
const pending = new Map<string, Promise<string>>();

/** For tests. */
export function resetBingTokenCache(): void {
  cache.clear();
  pending.clear();
}

/**
 * An access token for the refresh token in the env. Bing may hand back a new
 * refresh token with each refresh; it is ignored, because the env value can't
 * be rewritten from here and Bing keeps accepting the one from the sign-in.
 */
export async function bingAccessToken(http: SeoHttp, creds: BingOAuthCreds): Promise<string> {
  const id = `${creds.clientId}:${creds.refreshToken}`;
  const hit = cache.get(id);
  if (hit && hit.until > http.now()) return hit.token;
  let p = pending.get(id);
  if (!p) {
    p = refresh(http, creds, id).finally(() => pending.delete(id));
    pending.set(id, p);
  }
  return p;
}

async function refresh(http: SeoHttp, creds: BingOAuthCreds, id: string): Promise<string> {
  const secrets = [creds.clientSecret, creds.refreshToken];
  let res: Response;
  try {
    res = await http.fetch(BING_OAUTH_TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams({
        client_id: creds.clientId,
        client_secret: creds.clientSecret,
        refresh_token: creds.refreshToken,
        grant_type: "refresh_token",
      }).toString(),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (e) {
    throw new BingAuthError(redact(`Bing OAuth sign-in couldn't reach Bing: ${e instanceof Error ? e.message : String(e)}`, ...secrets));
  }
  const { json, text } = await readJson(res);
  const body = (json ?? {}) as { access_token?: string; expires_in?: number; error?: string; error_description?: string };
  if (!res.ok || !body.access_token) {
    const why = body.error_description || body.error || text || `${res.status} ${res.statusText}`;
    throw new BingAuthError(
      redact(
        `Bing OAuth sign-in failed (${res.status}): ${why}. Run node scripts/bing-sign-in.mjs again and replace BING_OAUTH_REFRESH_TOKEN (see mcp-server/README.md, Bing set-up).`,
        ...secrets,
      ),
    );
  }
  const lifetime = Math.max(120, Number(body.expires_in) || 3600);
  cache.set(id, { token: body.access_token, until: http.now() + (lifetime - 60) * 1000 });
  return body.access_token;
}
