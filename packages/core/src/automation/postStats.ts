import { GraphError, type GraphClient } from "../instagram/graph.js";

/**
 * The account's recent posts with how each one did, for the scheduler's
 * caption helper and best-time suggestions. Reach and interactions come from
 * Instagram's insights in the same call (field expansion); without the
 * insights permission it falls back to likes and comments.
 */

export interface PostStat {
  id: string;
  /** ISO time the post went up. */
  timestamp: string;
  caption: string;
  mediaType: string;
  /** People reached; null when Instagram gave no insights. */
  reach: number | null;
  /** Likes, comments, saves and shares (total_interactions), or likes + comments without insights. */
  interactions: number;
}

export interface PostStats {
  posts: PostStat[];
  /** What the scores rest on. */
  basis: "insights" | "likes";
}

type RawInsight = { name?: string; values?: { value?: unknown }[]; total_value?: { value?: unknown } };
type RawMedia = {
  id: string;
  caption?: string;
  timestamp?: string;
  media_type?: string;
  media_product_type?: string;
  like_count?: number;
  comments_count?: number;
  insights?: { data?: RawInsight[] };
};

/** Instagram writes times as 2026-12-20T09:00:00+0000; make the offset one every parser reads. */
export const graphTime = (t: string) => {
  const ms = Date.parse(t.replace(/([+-]\d{2})(\d{2})$/, "$1:$2"));
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
};

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);

function insight(m: RawMedia, name: string): number | null {
  const row = m.insights?.data?.find((d) => d.name === name);
  return row ? (num(row.total_value?.value) ?? num(row.values?.[0]?.value)) : null;
}

export function toPostStat(m: RawMedia): PostStat | null {
  const timestamp = m.timestamp ? graphTime(m.timestamp) : null;
  if (!m.id || !timestamp) return null;
  const likes = num(m.like_count) ?? 0;
  const comments = num(m.comments_count) ?? 0;
  return {
    id: m.id,
    timestamp,
    caption: (m.caption ?? "").slice(0, 2200),
    mediaType: m.media_product_type === "REELS" ? "REEL" : (m.media_type ?? ""),
    reach: insight(m, "reach"),
    interactions: insight(m, "total_interactions") ?? likes + comments,
  };
}

const BASE_FIELDS = "id,caption,timestamp,media_type,media_product_type,like_count,comments_count";

/** The latest `limit` feed posts and reels (stories expire, so they aren't counted). */
export async function recentPostStats(user: GraphClient, igUserId: string, limit = 50): Promise<PostStats> {
  const get = (fields: string) => user.get<{ data?: RawMedia[] }>(`/${igUserId}/media`, { fields, limit: String(Math.max(1, Math.min(100, limit))) });
  let res: { data?: RawMedia[] };
  let basis: PostStats["basis"] = "insights";
  try {
    res = await get(`${BASE_FIELDS},insights.metric(reach,total_interactions)`);
  } catch (e) {
    // An expired sign-in is the same either way; anything else (most often no
    // instagram_manage_insights, or a post type without those metrics) gets the plain counts.
    if (e instanceof GraphError && e.code === 190) throw e;
    res = await get(BASE_FIELDS);
    basis = "likes";
  }
  const posts = (res.data ?? []).map(toPostStat).filter((p): p is PostStat => p !== null);
  if (basis === "insights" && posts.every((p) => p.reach === null)) basis = "likes";
  return { posts, basis };
}
