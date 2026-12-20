import { GraphError, type GraphClient } from "../instagram/graph.js";

/**
 * Reads another Instagram Business or Creator account's public numbers with
 * the Graph API's business_discovery field, on the account's own connected
 * Instagram (instagram_basic is enough). Personal accounts can't be read this
 * way; Meta answers as if they didn't exist.
 */

/** How many recent posts each snapshot reads (engagement is averaged over these). */
export const POSTS_SAMPLED = 12;

export const USERNAME = /^[A-Za-z0-9._]{1,30}$/;

/** "@Acme.Studio " or an instagram.com profile link → "acme.studio", or null when it can't be a username. */
export function cleanUsername(input: string): string | null {
  let v = input.trim();
  const link = /^(?:https?:\/\/)?(?:www\.)?instagram\.com\/([^/?#]+)/i.exec(v);
  if (link) v = link[1];
  v = v.replace(/^@/, "").toLowerCase();
  return USERNAME.test(v) ? v : null;
}

export interface DiscoveredPost {
  id: string;
  caption: string | null;
  mediaType: string | null;
  productType: string | null;
  permalink: string | null;
  postedAt: string | null;
  likes: number | null;
  comments: number | null;
}

export interface Discovered {
  igId: string | null;
  username: string;
  name: string | null;
  followers: number | null;
  follows: number | null;
  mediaCount: number | null;
  posts: DiscoveredPost[];
}

export interface Metrics {
  postsSampled: number;
  avgLikes: number | null;
  avgComments: number | null;
  /** Average likes plus comments per post, as a percentage of followers. */
  engagementRate: number | null;
  /** The account hides like counts on at least one sampled post, so likes count as 0 there. */
  likesHidden: boolean;
}

type RawPost = { id: string; caption?: string; media_type?: string; media_product_type?: string; permalink?: string; timestamp?: string; like_count?: number; comments_count?: number };
type Raw = {
  id?: string;
  username?: string;
  name?: string;
  followers_count?: number;
  follows_count?: number;
  media_count?: number;
  media?: { data?: RawPost[] };
};

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** Meta's rate-limit error codes (app, user and business use case limits). */
const RATE_LIMITED = new Set([4, 17, 32, 613, 80002]);

export class DiscoveryError extends Error {
  constructor(
    message: string,
    /** expired: reconnect Instagram; missing: no such business/creator account; limited: try later. */
    readonly kind: "expired" | "missing" | "limited" | "other",
  ) {
    super(message);
    this.name = "DiscoveryError";
  }
}

/** One public profile and its latest posts. */
export async function discover(client: GraphClient, igUserId: string, username: string, posts = POSTS_SAMPLED): Promise<Discovered> {
  const user = cleanUsername(username);
  if (!user) throw new DiscoveryError(`"${username}" isn't an Instagram username.`, "missing");
  const media = posts > 0 ? `,media.limit(${Math.min(50, Math.floor(posts))}){id,caption,media_type,media_product_type,permalink,timestamp,like_count,comments_count}` : "";
  let res: { business_discovery?: Raw };
  try {
    res = await client.get<{ business_discovery?: Raw }>(`/${igUserId}`, {
      fields: `business_discovery.username(${user}){id,username,name,followers_count,follows_count,media_count${media}}`,
    });
  } catch (e) {
    if (e instanceof GraphError) {
      if (e.code === 190) throw new DiscoveryError(e.message, "expired");
      if (e.code !== undefined && RATE_LIMITED.has(e.code)) throw new DiscoveryError("Instagram's hourly limit for this account was reached. It tries again on the next run.", "limited");
      if (e.code === 100 || e.code === 110 || e.status === 400) {
        throw new DiscoveryError(`Instagram couldn't find @${user} as a Business or Creator account. Personal and private accounts can't be tracked.`, "missing");
      }
    }
    throw new DiscoveryError(e instanceof Error ? e.message : String(e), "other");
  }
  const d = res.business_discovery;
  if (!d) throw new DiscoveryError(`Instagram couldn't find @${user} as a Business or Creator account. Personal and private accounts can't be tracked.`, "missing");
  return {
    igId: d.id ?? null,
    username: (d.username ?? user).toLowerCase(),
    name: d.name ?? null,
    followers: num(d.followers_count),
    follows: num(d.follows_count),
    mediaCount: num(d.media_count),
    posts: (d.media?.data ?? []).map((p) => ({
      id: String(p.id),
      caption: p.caption ? p.caption.slice(0, 500) : null,
      mediaType: p.media_type ?? null,
      productType: p.media_product_type ?? null,
      permalink: p.permalink ?? null,
      postedAt: p.timestamp ? new Date(p.timestamp).toISOString() : null,
      likes: num(p.like_count),
      comments: num(p.comments_count),
    })),
  };
}

const round = (v: number, places = 2) => Math.round(v * 10 ** places) / 10 ** places;

/** Engagement over the sampled posts. Instagram leaves like_count out where the owner hides likes. */
export function metrics(d: Pick<Discovered, "followers" | "posts">): Metrics {
  const n = d.posts.length;
  if (!n) return { postsSampled: 0, avgLikes: null, avgComments: null, engagementRate: null, likesHidden: false };
  const likesHidden = d.posts.some((p) => p.likes === null);
  const likes = d.posts.reduce((s, p) => s + (p.likes ?? 0), 0) / n;
  const comments = d.posts.reduce((s, p) => s + (p.comments ?? 0), 0) / n;
  const rate = d.followers ? ((likes + comments) / d.followers) * 100 : null;
  return { postsSampled: n, avgLikes: round(likes, 1), avgComments: round(comments, 1), engagementRate: rate === null ? null : round(rate, 3), likesHidden };
}

/** Posts per week, from the spread of the sampled posts' dates (null with fewer than 2 dated posts). */
export function postsPerWeek(posts: { postedAt: string | null }[], now = Date.now()): number | null {
  const times = posts.map((p) => (p.postedAt ? Date.parse(p.postedAt) : NaN)).filter((t) => !Number.isNaN(t));
  if (times.length < 2) return null;
  const oldest = Math.min(...times);
  const days = Math.max(1, (now - oldest) / 86_400_000);
  return round((times.length / days) * 7, 1);
}

/** One post's likes plus comments. */
export const interactions = (p: { likes: number | null; comments: number | null }) => (p.likes ?? 0) + (p.comments ?? 0);
