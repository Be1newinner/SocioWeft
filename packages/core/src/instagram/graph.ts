import { createHmac } from "node:crypto";
import type { FetchLike } from "../gate.js";

/**
 * Instagram through Meta's Graph API, signed in with Facebook Login for
 * Business (the app's "SocioWeft Instagram" login configuration, a user access
 * token). The long-lived token lasts about 60 days and Meta gives no way to
 * renew it from the server, so the account reconnects when it runs out.
 */

export const GRAPH_VERSION = "v23.0";
export const GRAPH = `https://graph.facebook.com/${GRAPH_VERSION}`;

/** The app's Meta login: its app id and secret, and the login configuration that names the permissions. */
export interface MetaApp {
  appId: string;
  appSecret: string;
  configId: string;
}

/** The Facebook Page an Instagram account is linked to, with the Page's own token (Instagram messaging runs on it). */
export async function pageForIg(client: GraphClient, igUserId: string): Promise<{ pageId: string; pageToken: string; pageName: string }> {
  const res = await client.get<{ data?: { id: string; name?: string; access_token?: string; instagram_business_account?: { id: string } }[] }>("/me/accounts", {
    fields: "id,name,access_token,instagram_business_account{id}",
    limit: "100",
  });
  const page = (res.data ?? []).find((p) => p.instagram_business_account?.id === igUserId);
  if (!page?.access_token) {
    throw new Error("Couldn't find the Facebook Page linked to this Instagram account, or Meta gave no Page token. Reconnect Instagram and tick the Page when Meta asks.");
  }
  return { pageId: page.id, pageToken: page.access_token, pageName: page.name ?? "" };
}

/** One Instagram professional account the signed-in person can use, through the Facebook Page it is linked to. */
export interface IgAccount {
  id: string;
  username: string;
  page: string;
}

export class GraphError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: number,
  ) {
    super(message);
    this.name = "GraphError";
  }
}

const EXPIRED = "Instagram's sign-in has expired or was removed. On the settings page, Connections > Instagram, press Reconnect Instagram.";

/** Proves the call comes from this app's server (Meta's "Require App Secret" setting). */
export const appSecretProof = (token: string, appSecret: string) => createHmac("sha256", appSecret).update(token).digest("hex");

async function answer<T>(res: Response): Promise<T> {
  const body = (await res.json().catch(() => ({}))) as { error?: { message?: string; code?: number; error_user_msg?: string } } & T;
  if (!res.ok || body.error) {
    const e = body.error ?? {};
    if (e.code === 190) throw new GraphError(EXPIRED, res.status, 190);
    throw new GraphError(`Instagram refused: ${e.error_user_msg ?? e.message ?? `HTTP ${res.status}`}`, res.status, e.code);
  }
  return body;
}

// ---------- Sign-in (Facebook Login for Business) ----------

export function metaAuthUrl(app: MetaApp, redirectUri: string, state: string): string {
  const u = new URL(`https://www.facebook.com/${GRAPH_VERSION}/dialog/oauth`);
  u.searchParams.set("client_id", app.appId);
  u.searchParams.set("redirect_uri", redirectUri);
  u.searchParams.set("config_id", app.configId);
  u.searchParams.set("response_type", "code");
  u.searchParams.set("override_default_response_type", "true");
  u.searchParams.set("state", state);
  return u.toString();
}

/**
 * Trades the sign-in code for a long-lived user token (about 60 days) and
 * lists the Instagram professional accounts it can reach.
 */
export async function metaConnect(
  app: MetaApp,
  redirectUri: string,
  code: string,
  fetchImpl: FetchLike = fetch,
  now = Date.now(),
): Promise<{ token: string; expiresAt: string | null; accounts: IgAccount[] }> {
  const tokenUrl = (params: Record<string, string>) => {
    const u = new URL(`${GRAPH}/oauth/access_token`);
    for (const [k, v] of Object.entries({ client_id: app.appId, client_secret: app.appSecret, ...params })) u.searchParams.set(k, v);
    return u.toString();
  };
  const timeout = () => ({ signal: AbortSignal.timeout(15_000) });
  const short = await answer<{ access_token?: string }>(await fetchImpl(tokenUrl({ redirect_uri: redirectUri, code }), timeout()));
  if (!short.access_token) throw new Error("Meta sent no access token.");
  const long = await answer<{ access_token?: string; expires_in?: number }>(
    await fetchImpl(tokenUrl({ grant_type: "fb_exchange_token", fb_exchange_token: short.access_token }), timeout()),
  );
  const token = long.access_token ?? short.access_token;
  const accounts = await listIgAccounts(new GraphClient(token, app.appSecret, fetchImpl));
  if (!accounts.length) {
    throw new Error(
      "No Instagram professional account came with that sign-in. The Instagram account must be a Business or Creator account linked to a Facebook Page you manage, and you must tick it (and its Page) when Meta asks.",
    );
  }
  return { token, expiresAt: long.expires_in ? new Date(now + long.expires_in * 1000).toISOString() : null, accounts };
}

export async function listIgAccounts(client: GraphClient): Promise<IgAccount[]> {
  const res = await client.get<{ data?: { name?: string; instagram_business_account?: { id: string; username?: string } }[] }>("/me/accounts", {
    fields: "name,instagram_business_account{id,username}",
    limit: "100",
  });
  return (res.data ?? [])
    .filter((p) => p.instagram_business_account?.id)
    .map((p) => ({ id: p.instagram_business_account!.id, username: p.instagram_business_account!.username ?? p.instagram_business_account!.id, page: p.name ?? "" }));
}

// ---------- Calls ----------

/** Graph API calls with one user token. The token goes in a header, never in a URL. */
export class GraphClient {
  constructor(
    private readonly token: string,
    private readonly appSecret: string | null,
    private readonly fetchImpl: FetchLike = fetch,
  ) {}

  private url(path: string, params: Record<string, string | undefined>): string {
    const u = new URL(GRAPH + path);
    for (const [k, v] of Object.entries(params)) if (v !== undefined) u.searchParams.set(k, v);
    if (this.appSecret) u.searchParams.set("appsecret_proof", appSecretProof(this.token, this.appSecret));
    return u.toString();
  }

  async get<T>(path: string, params: Record<string, string | undefined> = {}): Promise<T> {
    const res = await this.fetchImpl(this.url(path, params), { headers: { authorization: `Bearer ${this.token}` }, signal: AbortSignal.timeout(20_000) });
    return answer<T>(res);
  }

  /** The same client signed in with another token (a Page's own token, for Instagram messaging). */
  withToken(token: string): GraphClient {
    return new GraphClient(token, this.appSecret, this.fetchImpl);
  }

  async delete<T>(path: string, params: Record<string, string | undefined> = {}): Promise<T> {
    const res = await this.fetchImpl(this.url(path, params), { method: "DELETE", headers: { authorization: `Bearer ${this.token}` }, signal: AbortSignal.timeout(20_000) });
    return answer<T>(res);
  }

  async post<T>(path: string, params: Record<string, string | undefined>): Promise<T> {
    const body = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined) body.set(k, v);
    const res = await this.fetchImpl(this.url(path, {}), {
      method: "POST",
      headers: { authorization: `Bearer ${this.token}`, "content-type": "application/x-www-form-urlencoded" },
      body: body.toString(),
      signal: AbortSignal.timeout(20_000),
    });
    return answer<T>(res);
  }
}
