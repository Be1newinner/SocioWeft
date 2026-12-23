import type { FetchLike } from "../gate.js";
import type { Connections, ExternalStore } from "../external/store.js";

/**
 * LinkedIn Pages through the Community Management API, signed in with
 * LinkedIn's own OAuth. Read only: we ask for the two permissions that read a
 * Page's details, statistics and posts, and never call an endpoint that
 * changes anything.
 */
export interface LinkedInApp {
  clientId: string;
  clientSecret: string;
}
export type LinkedInConnection = NonNullable<Connections["linkedin"]>;
export type LinkedInPage = LinkedInConnection["pages"][number];

/** LinkedIn supports each monthly version for at least a year; move this forward before late 2027. */
export const LINKEDIN_VERSION = "202611";
/** rw_organization_admin is the only permission this API has for Page statistics; there is no read-only one. */
export const LINKEDIN_SCOPES = ["rw_organization_admin", "r_organization_social"];
/** Page names are looked up one by one (batch lookups are closed on the Development tier), so only for this many. */
const NAMED_PAGES = 20;
const DAY = 86_400_000;

const REST = "https://api.linkedin.com/rest";
const TOKEN_URL = "https://www.linkedin.com/oauth/v2/accessToken";

export const pageUrl = (p: { id: string; vanity?: string }) => `https://www.linkedin.com/company/${encodeURIComponent(p.vanity || p.id)}/`;
export const orgUrn = (id: string) => encodeURIComponent(`urn:li:organization:${id}`);

export function linkedinAuthUrl(app: LinkedInApp, redirectUri: string, state: string): string {
  const q = new URLSearchParams({ response_type: "code", client_id: app.clientId, redirect_uri: redirectUri, state, scope: LINKEDIN_SCOPES.join(" ") });
  return `https://www.linkedin.com/oauth/v2/authorization?${q}`;
}

export class LinkedInError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "LinkedInError";
  }
}

interface Tokens {
  token: string;
  expiresAt: string;
  refreshToken?: string;
  refreshExpiresAt?: string;
}

async function tokenCall(params: Record<string, string>, fetchImpl: FetchLike, now: number): Promise<Tokens> {
  const res = await fetchImpl(TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params).toString(),
    signal: AbortSignal.timeout(20_000),
  });
  const j = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; refresh_token?: string; refresh_token_expires_in?: number; error_description?: string };
  if (!res.ok || !j.access_token) throw new LinkedInError(`LinkedIn refused the sign-in${j.error_description ? `: ${j.error_description}` : ""}.`, res.status);
  const at = (s: number) => new Date(now + s * 1000).toISOString();
  return {
    token: j.access_token,
    expiresAt: at(j.expires_in ?? 60 * 86_400),
    ...(j.refresh_token ? { refreshToken: j.refresh_token, refreshExpiresAt: at(j.refresh_token_expires_in ?? 365 * 86_400) } : {}),
  };
}

/** Reads with one member's token. The token goes in a header, never in a URL. */
export class LinkedInClient {
  constructor(
    private readonly token: () => Promise<string>,
    private readonly fetchImpl: FetchLike = fetch,
  ) {}

  /** `path` carries its query ready-made: LinkedIn's List(...) and (a:b) syntax must not be escaped. */
  async get<T>(path: string, headers: Record<string, string> = {}): Promise<T> {
    const res = await this.fetchImpl(REST + path, {
      headers: { authorization: `Bearer ${await this.token()}`, "linkedin-version": LINKEDIN_VERSION, "x-restli-protocol-version": "2.0.0", ...headers },
      signal: AbortSignal.timeout(12_000),
    });
    if (res.ok) return (await res.json()) as T;
    const j = (await res.json().catch(() => ({}))) as { message?: string };
    if (res.status === 401) throw new LinkedInError("LinkedIn's sign-in has expired or was removed. Press Reconnect LinkedIn on the settings page.", 401);
    if (res.status === 429) throw new LinkedInError("LinkedIn's daily call limit for this app is used up. It resets at midnight UTC.", 429);
    if (res.status === 403) throw new LinkedInError("LinkedIn refused this: it needs the Super admin role on the Page.", 403);
    throw new LinkedInError(`LinkedIn answered ${res.status}${j.message ? `: ${j.message.slice(0, 200)}` : ""}`, res.status);
  }
}

/** Every Page the signed-in person is an approved admin of. */
export async function listPages(client: LinkedInClient): Promise<LinkedInPage[]> {
  const ids = new Set<string>();
  for (let start = 0; start < 500; start += 100) {
    const r = await client.get<{ elements?: { organization?: string; organizationTarget?: string }[]; paging?: { links?: { rel?: string }[] } }>(
      `/organizationAcls?q=roleAssignee&role=ADMINISTRATOR&state=APPROVED&count=100&start=${start}`,
    );
    for (const e of r.elements ?? []) {
      // Showcase Pages may still come as organizationBrand; LinkedIn maps those to the same id.
      const id = /^urn:li:organization(?:Brand)?:(\d+)$/.exec(e.organization ?? e.organizationTarget ?? "")?.[1];
      if (id) ids.add(id);
    }
    if (!r.paging?.links?.some((l) => l.rel === "next")) break;
  }
  return Promise.all(
    [...ids].map(async (id, i): Promise<LinkedInPage> => {
      const o = i < NAMED_PAGES ? await client.get<{ localizedName?: string; vanityName?: string }>(`/organizations/${id}`).catch(() => null) : null;
      return { id, name: o?.localizedName ?? `Page ${id}`, ...(o?.vanityName ? { vanity: o.vanityName } : {}) };
    }),
  );
}

export async function linkedinConnect(app: LinkedInApp, redirectUri: string, code: string, fetchImpl: FetchLike = fetch, now = Date.now()): Promise<Tokens & { pages: LinkedInPage[] }> {
  const t = await tokenCall({ grant_type: "authorization_code", code, redirect_uri: redirectUri, client_id: app.clientId, client_secret: app.clientSecret }, fetchImpl, now);
  const pages = await listPages(new LinkedInClient(async () => t.token, fetchImpl));
  if (!pages.length) throw new Error("that LinkedIn account isn't a Super admin of any Page.");
  return { ...t, pages };
}

/** The account's client. A sign-in in its last week is renewed first, when LinkedIn gave a refresh token. */
export function linkedinClient(o: { store: ExternalStore; accountId: string; app: LinkedInApp | null; connection: LinkedInConnection; fetch?: FetchLike }): LinkedInClient {
  const fetchImpl = o.fetch ?? fetch;
  let token: Promise<string> | null = null;
  const current = async () => {
    const c = o.connection;
    const now = o.store.parts().now().getTime();
    const renewable = o.app && c.refreshToken && (!c.refreshExpiresAt || Date.parse(c.refreshExpiresAt) > now);
    if (!renewable || Date.parse(c.expiresAt) - now > 7 * DAY) return c.token;
    try {
      const t = await tokenCall({ grant_type: "refresh_token", refresh_token: c.refreshToken!, client_id: o.app!.clientId, client_secret: o.app!.clientSecret }, fetchImpl, now);
      // Read again before saving, so a reconnect or removal made meanwhile isn't undone.
      const saved = (await o.store.connections(o.accountId)).linkedin;
      if (saved?.token === c.token) await o.store.setConnection(o.accountId, "linkedin", { ...saved, ...t });
      return t.token;
    } catch (e) {
      console.error("LinkedIn token refresh failed:", e instanceof Error ? e.message : e);
      return c.token;
    }
  };
  return new LinkedInClient(() => (token ??= current()), fetchImpl);
}
