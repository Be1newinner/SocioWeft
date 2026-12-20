import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { ExternalCallEntry, ExternalGate } from "./gate.js";
import type { GraphClient } from "./instagram/graph.js";
import { guard } from "./result.js";

/**
 * Instagram (ig_*) tools on the account's own connected Instagram
 * professional account. Reads run at once; replying, hiding and publishing
 * default to dry_run: true and act only when the user agrees.
 */
export interface InstagramDeps {
  client?: GraphClient;
  /** The Instagram professional account the tools use. */
  igUserId?: string;
  username?: string;
  /** Why the tools can't run (not connected, expired), or undefined. */
  problem?: string;
  /** Waits between publish status checks (tests make it instant). */
  sleep?: (ms: number) => Promise<void>;
}

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const;
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true } as const;

const graphId = (what: string) => z.string().regex(/^\d{1,40}$/, `A numeric Instagram ${what} id`);
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "YYYY-MM-DD");
const httpsUrl = z.string().url().max(2000).refine((u) => u.startsWith("https://"), "Must be a public https:// URL Instagram can download");

export const ACCOUNT_METRICS = ["reach", "views", "accounts_engaged", "total_interactions", "likes", "comments", "shares", "saves", "replies", "follows_and_unfollows", "profile_links_taps"] as const;
export const MEDIA_METRICS = ["reach", "views", "likes", "comments", "saved", "shares", "total_interactions", "follows", "profile_visits", "replies", "navigation", "ig_reels_avg_watch_time", "ig_reels_video_view_total_time"] as const;

const DAY = 86_400_000;

/** since and until as Unix seconds; Instagram allows at most 30 days per request. */
export function insightRange(a: { start_date?: string; end_date?: string; days: number }, now = Date.now()): { since: number; until: number } {
  const until = a.end_date ? Date.parse(`${a.end_date}T23:59:59Z`) : now;
  const since = a.start_date ? Date.parse(`${a.start_date}T00:00:00Z`) : until - a.days * DAY;
  if (Number.isNaN(since) || Number.isNaN(until) || since >= until) throw new Error("start_date must be before end_date.");
  if (until - since > 30 * DAY + 1000) throw new Error("Instagram gives account insights for at most 30 days per call; split the range.");
  return { since: Math.floor(since / 1000), until: Math.floor(until / 1000) };
}

export function registerInstagramTools(server: McpServer, api: ExternalGate, ig: InstagramDeps): void {
  const sleep = ig.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));

  /** The gate allows and logs the call, then it runs on the account's own token. */
  async function call<T>(outcome: ExternalCallEntry["outcome"], params: Record<string, unknown>, run: (c: GraphClient, igId: string) => Promise<T>, target?: string): Promise<T> {
    if (ig.problem || !ig.client || !ig.igUserId) throw new Error(ig.problem ?? "Instagram isn't connected for this account. On the settings page, Connections > Instagram, press Connect Instagram.");
    const entry = { resource: "instagram" as const, target: target ?? `@${ig.username ?? ig.igUserId}`, params };
    await api.allowExternal({ ...entry, outcome });
    try {
      return await run(ig.client, ig.igUserId);
    } catch (e) {
      await api.logExternalFailure({ ...entry, error: e instanceof Error ? e.message : String(e) });
      throw e;
    }
  }

  // ---------- Read ----------
  server.registerTool(
    "ig_profile",
    {
      title: "Instagram profile",
      description: "The connected Instagram account's profile: username, name, bio, website, followers, following and post count.",
      inputSchema: {},
      annotations: READ,
    },
    guard(async () =>
      call("read", {}, (c, id) => c.get(`/${id}`, { fields: "id,username,name,biography,website,followers_count,follows_count,media_count,profile_picture_url" })),
    ),
  );

  server.registerTool(
    "ig_media",
    {
      title: "Instagram posts",
      description:
        "The connected account's posts, newest first: caption, type (IMAGE, VIDEO, CAROUSEL_ALBUM; product FEED, REELS, STORY), permalink, time, likes and comments. " +
        "Pass `after` from the previous answer's next_cursor for older posts. Use ig_media_insights for reach and views of one post.",
      inputSchema: {
        limit: z.number().int().min(1).max(50).default(12),
        after: z.string().max(500).optional().describe("next_cursor from the previous page"),
      },
      annotations: READ,
    },
    guard(async (a: { limit: number; after?: string }) =>
      call("read", { limit: a.limit, after: a.after ?? null }, async (c, id) => {
        const res = await c.get<{ data?: unknown[]; paging?: { cursors?: { after?: string }; next?: string } }>(`/${id}/media`, {
          fields: "id,caption,media_type,media_product_type,permalink,timestamp,like_count,comments_count",
          limit: String(a.limit),
          after: a.after,
        });
        return { posts: res.data ?? [], next_cursor: res.paging?.next ? (res.paging.cursors?.after ?? null) : null };
      }),
    ),
  );

  server.registerTool(
    "ig_media_insights",
    {
      title: "Instagram post insights",
      description:
        "Reach, views, likes, comments, saves, shares and other metrics for one post, reel or story (media_id from ig_media). " +
        "Not every metric exists for every type: stories have replies and navigation, reels have ig_reels_* watch times. Ask only for what fits, or Instagram refuses the whole call.",
      inputSchema: {
        media_id: graphId("media"),
        metrics: z.array(z.enum(MEDIA_METRICS)).min(1).max(13).default(["reach", "views", "likes", "comments", "saved", "shares", "total_interactions"]),
      },
      annotations: READ,
    },
    guard(async (a: { media_id: string; metrics: string[] }) =>
      call("read", a, async (c) => {
        const res = await c.get<{ data?: { name: string; values?: { value: unknown }[]; total_value?: { value: unknown } }[] }>(`/${a.media_id}/insights`, { metric: a.metrics.join(",") });
        return { media_id: a.media_id, metrics: Object.fromEntries((res.data ?? []).map((m) => [m.name, m.total_value?.value ?? m.values?.[0]?.value ?? null])) };
      }, `media ${a.media_id}`),
    ),
  );

  server.registerTool(
    "ig_account_insights",
    {
      title: "Instagram account insights",
      description:
        "Totals for the connected account over a date range of at most 30 days: reach, views, accounts engaged, interactions, likes, comments, shares, saves, follows and unfollows, link taps. " +
        "Dates are YYYY-MM-DD (UTC); with none, the last `days` days. Instagram keeps about 2 years of account insights.",
      inputSchema: {
        start_date: isoDate.optional(),
        end_date: isoDate.optional(),
        days: z.number().int().min(1).max(30).default(28).describe("Used when start_date is left out"),
        metrics: z.array(z.enum(ACCOUNT_METRICS)).min(1).max(11).default(["reach", "views", "accounts_engaged", "total_interactions", "follows_and_unfollows", "profile_links_taps"]),
      },
      annotations: READ,
    },
    guard(async (a: { start_date?: string; end_date?: string; days: number; metrics: string[] }) => {
      const { since, until } = insightRange(a);
      return call("read", { ...a }, async (c, id) => {
        const res = await c.get<{ data?: { name: string; total_value?: { value: unknown; breakdowns?: unknown } }[] }>(`/${id}/insights`, {
          metric: a.metrics.join(","),
          period: "day",
          metric_type: "total_value",
          since: String(since),
          until: String(until),
        });
        return {
          from: new Date(since * 1000).toISOString().slice(0, 10),
          to: new Date(until * 1000).toISOString().slice(0, 10),
          metrics: Object.fromEntries((res.data ?? []).map((m) => [m.name, m.total_value?.value ?? null])),
        };
      });
    }),
  );

  server.registerTool(
    "ig_lookup",
    {
      title: "Look up another Instagram business account",
      description:
        "Public numbers of another Instagram Business or Creator account by username (a competitor, a partner): bio, followers, post count, and its latest posts with likes and comments. " +
        "Personal accounts can't be looked up.",
      inputSchema: {
        username: z.string().regex(/^@?[A-Za-z0-9._]{1,30}$/, "An Instagram username"),
        posts: z.number().int().min(0).max(25).default(6),
      },
      annotations: READ,
    },
    guard(async (a: { username: string; posts: number }) => {
      const user = a.username.replace(/^@/, "");
      const media = a.posts ? `,media.limit(${a.posts}){caption,media_type,media_product_type,permalink,timestamp,like_count,comments_count}` : "";
      return call("read", { username: user, posts: a.posts }, async (c, id) => {
        const res = await c.get<{ business_discovery?: Record<string, unknown> & { media?: { data?: unknown[] } } }>(`/${id}`, {
          fields: `business_discovery.username(${user}){username,name,biography,website,followers_count,follows_count,media_count${media}}`,
        });
        const d = res.business_discovery ?? {};
        return { ...d, media: d.media?.data ?? [] };
      }, `@${user}`);
    }),
  );

  server.registerTool(
    "ig_comments",
    {
      title: "Instagram comments",
      description: "Comments on one of the connected account's posts (media_id from ig_media), with replies, newest first. Use the comment ids with ig_comment_reply or ig_comment_hide.",
      inputSchema: { media_id: graphId("media"), limit: z.number().int().min(1).max(50).default(25) },
      annotations: READ,
    },
    guard(async (a: { media_id: string; limit: number }) =>
      call("read", a, async (c) => {
        const res = await c.get<{ data?: unknown[] }>(`/${a.media_id}/comments`, {
          fields: "id,text,username,timestamp,like_count,hidden,replies{id,text,username,timestamp}",
          limit: String(a.limit),
        });
        return { media_id: a.media_id, comments: res.data ?? [] };
      }, `media ${a.media_id}`),
    ),
  );

  // ---------- Act (dry run first) ----------
  server.registerTool(
    "ig_comment_reply",
    {
      title: "Reply to an Instagram comment",
      description:
        "Posts a public reply, as the connected account, under a comment on its own post. dry_run: true (the default) only shows the reply; show it to the user and send dry_run: false only once they agree.",
      inputSchema: { comment_id: graphId("comment"), message: z.string().trim().min(1).max(2200), dry_run: z.boolean().default(true) },
      annotations: WRITE,
    },
    guard(async (a: { comment_id: string; message: string; dry_run: boolean }) => {
      const params = { comment_id: a.comment_id, message: a.message, dry_run: a.dry_run };
      if (a.dry_run) return call("dry_run", params, async () => ({ dry_run: true, would_reply_to: a.comment_id, message: a.message, next: "Call again with dry_run: false to post it." }), `comment ${a.comment_id}`);
      return call("applied", params, async (c) => ({ replied: true, reply_id: (await c.post<{ id: string }>(`/${a.comment_id}/replies`, { message: a.message })).id }), `comment ${a.comment_id}`);
    }),
  );

  server.registerTool(
    "ig_comment_hide",
    {
      title: "Hide or unhide an Instagram comment",
      description: "Hides a comment on the connected account's post from everyone but its writer (hide: false shows it again). dry_run: true (the default) changes nothing.",
      inputSchema: { comment_id: graphId("comment"), hide: z.boolean().default(true), dry_run: z.boolean().default(true) },
      annotations: { ...WRITE, idempotentHint: true },
    },
    guard(async (a: { comment_id: string; hide: boolean; dry_run: boolean }) => {
      if (a.dry_run) return call("dry_run", a, async () => ({ dry_run: true, comment_id: a.comment_id, would: a.hide ? "hide" : "unhide", next: "Call again with dry_run: false to do it." }), `comment ${a.comment_id}`);
      return call("applied", a, async (c) => {
        await c.post(`/${a.comment_id}`, { hide: String(a.hide) });
        return { comment_id: a.comment_id, hidden: a.hide };
      }, `comment ${a.comment_id}`);
    }),
  );

  server.registerTool(
    "ig_publish",
    {
      title: "Publish to Instagram",
      description:
        "Publishes a photo, a reel or a carousel of 2–10 photos on the connected account. Instagram downloads the media from public https URLs (JPEG for photos; MP4 for reels). " +
        "dry_run: true (the default) publishes nothing: it checks the request and shows how many of the 24-hour publishing quota (usually 50) are used. Show the user the caption and media, and send dry_run: false only once they agree. " +
        "A reel can take a minute to process: if the answer says IN_PROGRESS, call again with the same arguments plus container_id to finish.",
      inputSchema: {
        kind: z.enum(["image", "reel", "carousel"]),
        image_url: httpsUrl.optional().describe("kind image"),
        video_url: httpsUrl.optional().describe("kind reel"),
        image_urls: z.array(httpsUrl).min(2).max(10).optional().describe("kind carousel"),
        caption: z.string().max(2200).default(""),
        share_reel_to_feed: z.boolean().default(true),
        container_id: graphId("container").optional().describe("From an IN_PROGRESS answer, to finish publishing it"),
        dry_run: z.boolean().default(true),
      },
      annotations: WRITE,
    },
    guard(
      async (a: { kind: "image" | "reel" | "carousel"; image_url?: string; video_url?: string; image_urls?: string[]; caption: string; share_reel_to_feed: boolean; container_id?: string; dry_run: boolean }) => {
        const media = a.kind === "image" ? a.image_url : a.kind === "reel" ? a.video_url : a.image_urls;
        if (!media) throw new Error(a.kind === "image" ? "Give image_url." : a.kind === "reel" ? "Give video_url." : "Give image_urls (2 to 10).");
        const params = { kind: a.kind, media, caption: a.caption, container_id: a.container_id ?? null, dry_run: a.dry_run };

        if (a.dry_run) {
          return call("dry_run", params, async (c, id) => {
            const limit = await c.get<{ data?: { quota_usage?: number; config?: { quota_total?: number; quota_duration?: number } }[] }>(`/${id}/content_publishing_limit`, { fields: "quota_usage,config" }).catch(() => ({ data: [] }));
            const q = limit.data?.[0];
            return {
              dry_run: true,
              would_publish: { kind: a.kind, media, caption: a.caption },
              quota: q ? { used: q.quota_usage ?? 0, total: q.config?.quota_total ?? 50, window_hours: (q.config?.quota_duration ?? 86400) / 3600 } : null,
              next: "Call again with dry_run: false to publish.",
            };
          });
        }

        return call("applied", params, async (c, id) => {
          let container = a.container_id;
          if (!container) {
            if (a.kind === "image") container = (await c.post<{ id: string }>(`/${id}/media`, { image_url: a.image_url, caption: a.caption })).id;
            else if (a.kind === "reel")
              container = (await c.post<{ id: string }>(`/${id}/media`, { media_type: "REELS", video_url: a.video_url, caption: a.caption, share_to_feed: String(a.share_reel_to_feed) })).id;
            else {
              const children: string[] = [];
              for (const url of a.image_urls!) children.push((await c.post<{ id: string }>(`/${id}/media`, { image_url: url, is_carousel_item: "true" })).id);
              container = (await c.post<{ id: string }>(`/${id}/media`, { media_type: "CAROUSEL", children: children.join(","), caption: a.caption })).id;
            }
          }
          // Wait for Instagram to finish downloading and processing (reels take longest).
          let status = "IN_PROGRESS";
          for (let i = 0; i < 10; i++) {
            const s = await c.get<{ status_code?: string; status?: string }>(`/${container}`, { fields: "status_code,status" });
            status = s.status_code ?? "FINISHED";
            if (status === "ERROR" || status === "EXPIRED") throw new Error(`Instagram couldn't use the media (${status}): ${s.status ?? "check the URL is public and the format is supported"}.`);
            if (status === "FINISHED" || status === "PUBLISHED") break;
            await sleep(4000);
          }
          if (status !== "FINISHED" && status !== "PUBLISHED") {
            return { published: false, status: "IN_PROGRESS", container_id: container, next: "Instagram is still processing the media. Call ig_publish again with the same arguments and this container_id." };
          }
          const post = await c.post<{ id: string }>(`/${id}/media_publish`, { creation_id: container });
          const link = await c.get<{ permalink?: string }>(`/${post.id}`, { fields: "permalink" }).catch(() => ({ permalink: undefined }));
          return { published: true, media_id: post.id, permalink: link.permalink ?? null };
        });
      },
    ),
  );
}
