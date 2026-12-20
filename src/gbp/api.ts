import type { DashboardConfig } from "../external/config.js";
import type { FetchLike } from "../gate.js";
import { GOOGLE_TOKEN_URL, GoogleApiError, type TokenSource } from "../google/auth.js";

/**
 * Google Business Profile, on its own Google sign-in. The account's main
 * Google connection stays read-only (Search Console and Analytics); this one
 * holds only the business.manage scope, which Business Profile needs to read
 * and answer reviews and to post updates. No Google SDK: plain REST calls.
 *
 * Google gives Business Profile API access only to approved projects: until
 * the Google Cloud project's access request is approved, every call answers
 * 403 or a quota of 0 (see the README).
 */

export const GBP_SCOPE = "https://www.googleapis.com/auth/business.manage";
const ACCOUNTS_API = "https://mybusinessaccountmanagement.googleapis.com/v1";
const INFO_API = "https://mybusinessbusinessinformation.googleapis.com/v1";
const V4_API = "https://mybusiness.googleapis.com/v4";
const PERF_API = "https://businessprofileperformance.googleapis.com/v1";

export const gbpRedirectUri = (config: DashboardConfig) => `${config.publicUrl}/connect/gbp/callback`;

/** Where "Connect Business Profile" sends the person: only business.manage, offline, so the tools keep working. */
export function gbpAuthUrl(config: DashboardConfig, state: string): string {
  const u = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  u.searchParams.set("client_id", config.google!.clientId);
  u.searchParams.set("redirect_uri", gbpRedirectUri(config));
  u.searchParams.set("response_type", "code");
  u.searchParams.set("state", state);
  u.searchParams.set("scope", GBP_SCOPE);
  u.searchParams.set("access_type", "offline");
  u.searchParams.set("prompt", "consent");
  return u.toString();
}

/** Swaps the code for a refresh token that holds business.manage and nothing else. */
export async function gbpConnect(config: DashboardConfig, code: string, fetchImpl: FetchLike = fetch): Promise<string> {
  const res = await fetchImpl(GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ code, client_id: config.google!.clientId, client_secret: config.google!.clientSecret, redirect_uri: gbpRedirectUri(config), grant_type: "authorization_code" }).toString(),
    signal: AbortSignal.timeout(15_000),
  });
  const body = (await res.json().catch(() => ({}))) as { refresh_token?: string; scope?: string; error?: string; error_description?: string };
  if (!res.ok) throw new Error(`Google refused: ${body.error_description ?? body.error ?? res.status}`);
  if (!body.refresh_token) throw new Error("Google sent no refresh token. Remove the app's access at myaccount.google.com/permissions and connect again.");
  const scopes = (body.scope ?? "").split(/\s+/).filter(Boolean);
  if (!scopes.includes(GBP_SCOPE)) throw new Error("Tick the Business Profile box when Google asks, then connect again.");
  if (scopes.some((s) => s !== GBP_SCOPE)) throw new Error("Google granted more than the Business Profile permission; connect again.");
  return body.refresh_token;
}

/** Access tokens from the Business Profile refresh token, refusing a token that holds any other scope. */
export class GbpAuth implements TokenSource {
  private cached?: { token: string; until: number };

  constructor(
    private readonly creds: { clientId: string; clientSecret: string; refreshToken: string },
    private readonly fetchImpl: FetchLike = fetch,
    private readonly now: () => number = Date.now,
  ) {}

  get identity(): string {
    return "the Google account connected for Business Profile";
  }

  async accessToken(): Promise<string> {
    if (this.cached && this.cached.until > this.now()) return this.cached.token;
    const res = await this.fetchImpl(GOOGLE_TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", client_id: this.creds.clientId, client_secret: this.creds.clientSecret, refresh_token: this.creds.refreshToken }).toString(),
      signal: AbortSignal.timeout(15_000),
    });
    const json = (await res.json().catch(() => null)) as { access_token?: string; expires_in?: number; scope?: string; error?: string; error_description?: string } | null;
    if (!res.ok || !json?.access_token) {
      const expired = json?.error === "invalid_grant" ? " The Business Profile sign-in has expired or was revoked: connect it again." : "";
      throw new GoogleApiError(`Google sign-in for Business Profile failed: ${json?.error_description || json?.error || res.status}.${expired}`, res.status || 500);
    }
    const scopes = (json.scope ?? GBP_SCOPE).split(/\s+/).filter(Boolean);
    if (scopes.some((s) => s !== GBP_SCOPE)) throw new GoogleApiError("The Business Profile sign-in holds more than business.manage; connect it again.", 403);
    this.cached = { token: json.access_token, until: this.now() + (Math.max(120, json.expires_in ?? 3600) - 60) * 1000 };
    return json.access_token;
  }
}

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/** Authorised Business Profile calls, with Google's own error message passed on. */
export class GbpClient {
  constructor(
    private readonly auth: TokenSource,
    private readonly fetchImpl: FetchLike = fetch,
  ) {}

  async call<T>(method: Method, url: string, body?: unknown): Promise<T> {
    const token = await this.auth.accessToken();
    const res = await this.fetchImpl(url, {
      method,
      headers: { authorization: `Bearer ${token}`, accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text();
    type Answer = T & { error?: { message?: string } };
    let json: Answer | null = null;
    try {
      json = (text ? JSON.parse(text) : {}) as Answer;
    } catch {
      json = null;
    }
    if (!res.ok || json === null) {
      const message = json?.error?.message || `${res.status} ${res.statusText}`.trim();
      const hint =
        res.status === 403 || res.status === 429
          ? " Google gives Business Profile API access only to approved Google Cloud projects; check the project's access request and that the Business Profile APIs are enabled."
          : "";
      throw new GoogleApiError(`Business Profile answered ${res.status}: ${message}.${hint}`, res.status);
    }
    return json;
  }
}

export interface GbpLocation {
  /** accounts/…/locations/…, the path the review and post APIs take. */
  name: string;
  title: string;
  address?: string;
}

/** Every location the sign-in can manage, across its Business Profile accounts (first 100 per account). */
export async function listLocations(c: GbpClient): Promise<GbpLocation[]> {
  const accounts = await c.call<{ accounts?: { name: string }[] }>("GET", `${ACCOUNTS_API}/accounts?pageSize=20`);
  const out: GbpLocation[] = [];
  for (const a of (accounts.accounts ?? []).slice(0, 20)) {
    const r = await c.call<{ locations?: { name: string; title?: string; storefrontAddress?: { addressLines?: string[]; locality?: string } }[] }>(
      "GET",
      `${INFO_API}/${a.name}/locations?pageSize=100&readMask=name,title,storefrontAddress`,
    );
    for (const l of r.locations ?? []) {
      const addr = [...(l.storefrontAddress?.addressLines ?? []), l.storefrontAddress?.locality].filter(Boolean).join(", ");
      out.push({ name: `${a.name}/${l.name}`, title: l.title ?? l.name, ...(addr ? { address: addr } : {}) });
    }
  }
  return out;
}

const STARS: Record<string, number> = { ONE: 1, TWO: 2, THREE: 3, FOUR: 4, FIVE: 5 };

export interface Review {
  id: string;
  reviewer: string;
  stars: number | null;
  comment: string;
  createdAt: string | null;
  updatedAt: string | null;
  reply: { comment: string; updatedAt: string | null } | null;
}

/** A location's reviews, newest first. */
export async function listReviews(c: GbpClient, location: string, opts: { pageSize?: number; pageToken?: string } = {}) {
  const q = new URLSearchParams({ pageSize: String(Math.min(50, opts.pageSize ?? 20)), orderBy: "updateTime desc" });
  if (opts.pageToken) q.set("pageToken", opts.pageToken);
  const r = await c.call<{
    reviews?: { reviewId: string; reviewer?: { displayName?: string }; starRating?: string; comment?: string; createTime?: string; updateTime?: string; reviewReply?: { comment?: string; updateTime?: string } }[];
    averageRating?: number;
    totalReviewCount?: number;
    nextPageToken?: string;
  }>("GET", `${V4_API}/${location}/reviews?${q}`);
  return {
    average_rating: r.averageRating ?? null,
    total: r.totalReviewCount ?? null,
    next_page_token: r.nextPageToken ?? null,
    reviews: (r.reviews ?? []).map(
      (x): Review => ({
        id: x.reviewId,
        reviewer: x.reviewer?.displayName ?? "A Google user",
        stars: STARS[x.starRating ?? ""] ?? null,
        comment: x.comment ?? "",
        createdAt: x.createTime ?? null,
        updatedAt: x.updateTime ?? null,
        reply: x.reviewReply?.comment ? { comment: x.reviewReply.comment, updatedAt: x.reviewReply.updateTime ?? null } : null,
      }),
    ),
  };
}

/** A review id from Google: letters, digits, dash and underscore. */
export const REVIEW_ID = /^[A-Za-z0-9_-]{4,200}$/;
export const POST_ID = /^[A-Za-z0-9_-]{4,200}$/;

export const replyReview = (c: GbpClient, location: string, reviewId: string, comment: string) => c.call("PUT", `${V4_API}/${location}/reviews/${reviewId}/reply`, { comment });
export const deleteReply = (c: GbpClient, location: string, reviewId: string) => c.call("DELETE", `${V4_API}/${location}/reviews/${reviewId}/reply`);

export interface LocalPost {
  id: string;
  summary: string;
  state: string | null;
  createdAt: string | null;
  url: string | null;
  callToAction: { type: string; url: string | null } | null;
}

export async function listPosts(c: GbpClient, location: string): Promise<LocalPost[]> {
  const r = await c.call<{ localPosts?: { name: string; summary?: string; state?: string; createTime?: string; searchUrl?: string; callToAction?: { actionType: string; url?: string } }[] }>(
    "GET",
    `${V4_API}/${location}/localPosts?pageSize=20`,
  );
  return (r.localPosts ?? []).map((p) => ({
    id: p.name.split("/").pop() ?? p.name,
    summary: p.summary ?? "",
    state: p.state ?? null,
    createdAt: p.createTime ?? null,
    url: p.searchUrl ?? null,
    callToAction: p.callToAction ? { type: p.callToAction.actionType, url: p.callToAction.url ?? null } : null,
  }));
}

export const CTA_TYPES = ["LEARN_MORE", "BOOK", "ORDER", "SHOP", "SIGN_UP", "CALL"] as const;
export type CtaType = (typeof CTA_TYPES)[number];

export interface NewPost {
  summary: string;
  cta?: { type: CtaType; url?: string };
  photoUrl?: string;
}

/** The body Google takes for a standard update ("What's new"). */
export function postBody(p: NewPost) {
  return {
    languageCode: "en",
    topicType: "STANDARD",
    summary: p.summary,
    ...(p.cta ? { callToAction: { actionType: p.cta.type, ...(p.cta.type === "CALL" ? {} : { url: p.cta.url }) } } : {}),
    ...(p.photoUrl ? { media: [{ mediaFormat: "PHOTO", sourceUrl: p.photoUrl }] } : {}),
  };
}

export const createPost = (c: GbpClient, location: string, p: NewPost) => c.call<{ name: string; state?: string; searchUrl?: string }>("POST", `${V4_API}/${location}/localPosts`, postBody(p));
export const deletePost = (c: GbpClient, location: string, postId: string) => c.call("DELETE", `${V4_API}/${location}/localPosts/${postId}`);

export const PERF_METRICS = [
  "BUSINESS_IMPRESSIONS_MOBILE_SEARCH",
  "BUSINESS_IMPRESSIONS_DESKTOP_SEARCH",
  "BUSINESS_IMPRESSIONS_MOBILE_MAPS",
  "BUSINESS_IMPRESSIONS_DESKTOP_MAPS",
  "WEBSITE_CLICKS",
  "CALL_CLICKS",
  "BUSINESS_DIRECTION_REQUESTS",
  "BUSINESS_CONVERSATIONS",
  "BUSINESS_BOOKINGS",
] as const;

/** Daily totals per metric between two days (YYYY-MM-DD), from the Performance API. */
export async function performance(c: GbpClient, location: string, start: string, end: string): Promise<{ metric: string; total: number; daily: { day: string; value: number }[] }[]> {
  const loc = location.split("/").slice(-2).join("/"); // locations/…
  const [sy, sm, sd] = start.split("-").map(Number);
  const [ey, em, ed] = end.split("-").map(Number);
  const q = new URLSearchParams();
  for (const m of PERF_METRICS) q.append("dailyMetrics", m);
  q.set("dailyRange.startDate.year", String(sy));
  q.set("dailyRange.startDate.month", String(sm));
  q.set("dailyRange.startDate.day", String(sd));
  q.set("dailyRange.endDate.year", String(ey));
  q.set("dailyRange.endDate.month", String(em));
  q.set("dailyRange.endDate.day", String(ed));
  const r = await c.call<{
    multiDailyMetricTimeSeries?: { dailyMetricTimeSeries?: { dailyMetric: string; timeSeries?: { datedValues?: { date: { year: number; month: number; day: number }; value?: string }[] } }[] }[];
  }>("GET", `${PERF_API}/${loc}:fetchMultiDailyMetricsTimeSeries?${q}`);
  const pad = (n: number) => String(n).padStart(2, "0");
  return (r.multiDailyMetricTimeSeries ?? [])
    .flatMap((x) => x.dailyMetricTimeSeries ?? [])
    .map((s) => {
      const daily = (s.timeSeries?.datedValues ?? []).map((v) => ({ day: `${v.date.year}-${pad(v.date.month)}-${pad(v.date.day)}`, value: Number(v.value ?? 0) || 0 }));
      return { metric: s.dailyMetric, total: daily.reduce((t, d) => t + d.value, 0), daily };
    });
}

/** The connected client, or why there isn't one. */
export function gbpClientFor(g: { refreshToken: string } | undefined, config: Pick<DashboardConfig, "google">, fetchImpl: FetchLike = fetch): GbpClient | null {
  if (!g || !config.google) return null;
  return new GbpClient(new GbpAuth({ clientId: config.google.clientId, clientSecret: config.google.clientSecret, refreshToken: g.refreshToken }, fetchImpl), fetchImpl);
}
