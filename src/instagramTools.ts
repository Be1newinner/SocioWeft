import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { ExternalCallEntry, ExternalGate } from "./gate.js";
import { pageForIg as linkedPage, type GraphClient } from "./instagram/graph.js";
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
        breakdown: z
          .enum(["media_product_type", "follow_type", "follower_type", "contact_button_type"])
          .optional()
          .describe("Split each metric: media_product_type (post, reel, story; reach, views, interactions), follow_type (follower or not; reach, follows_and_unfollows), follower_type (views), contact_button_type (profile_links_taps). Ask only for metrics that support it."),
      },
      annotations: READ,
    },
    guard(async (a: { start_date?: string; end_date?: string; days: number; metrics: string[]; breakdown?: string }) => {
      const { since, until } = insightRange(a);
      return call("read", { ...a }, async (c, id) => {
        const res = await c.get<{ data?: { name: string; total_value?: { value: unknown; breakdowns?: unknown } }[] }>(`/${id}/insights`, {
          metric: a.metrics.join(","),
          period: "day",
          metric_type: "total_value",
          since: String(since),
          until: String(until),
          breakdown: a.breakdown,
        });
        type Breakdowns = { results?: { dimension_values?: string[]; value?: number }[] }[];
        return {
          from: new Date(since * 1000).toISOString().slice(0, 10),
          to: new Date(until * 1000).toISOString().slice(0, 10),
          metrics: Object.fromEntries((res.data ?? []).map((m) => [m.name, m.total_value?.value ?? null])),
          ...(a.breakdown
            ? {
                breakdown: a.breakdown,
                by: Object.fromEntries(
                  (res.data ?? []).map((m) => [m.name, Object.fromEntries(((m.total_value?.breakdowns as Breakdowns | undefined)?.[0]?.results ?? []).map((r) => [r.dimension_values?.join(" / ") ?? "?", r.value ?? 0]))]),
                ),
              }
            : {}),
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

  const media = z
    .object({ image_url: httpsUrl.optional(), video_url: httpsUrl.optional() })
    .refine((m) => !!m.image_url !== !!m.video_url, "Each item has an image_url or a video_url, not both");
  const userTag = z.object({ username: z.string().regex(/^@?[A-Za-z0-9._]{1,30}$/), x: z.number().min(0).max(1).default(0.5), y: z.number().min(0).max(1).default(0.5) });

  server.registerTool(
    "ig_publish",
    {
      title: "Publish to Instagram",
      description:
        "Publishes a photo, a reel, a story (photo or video) or a carousel of 2–10 photos and videos on the connected account. Instagram downloads the media from public https URLs (JPEG for photos; MP4 or MOV for video). " +
        "Optional extras: alt_text (photos), user_tags (photos), location_id (a Facebook Page id of a place), collaborators (up to 3 usernames to invite), cover_url, thumb_offset and audio_name (reels). Stories take no caption. " +
        "dry_run: true (the default) publishes nothing: it checks the request and shows how many of the 24-hour publishing quota (usually 50) are used. Show the user the caption and media, and send dry_run: false only once they agree. " +
        "Video can take a minute to process: if the answer says IN_PROGRESS, call again with the same arguments plus the container_id (or child_ids) it gives, to finish.",
      inputSchema: {
        kind: z.enum(["image", "reel", "carousel", "story"]),
        image_url: httpsUrl.optional().describe("kind image, or a photo story"),
        video_url: httpsUrl.optional().describe("kind reel, or a video story"),
        image_urls: z.array(httpsUrl).min(2).max(10).optional().describe("kind carousel of photos only (or use items)"),
        items: z.array(media).min(2).max(10).optional().describe("kind carousel: photos and videos in order"),
        caption: z.string().max(2200).default(""),
        alt_text: z.string().max(1000).optional().describe("Photo description for screen readers (kind image)"),
        user_tags: z.array(userTag).max(20).optional().describe("People to tag on a photo (kind image), at x/y from 0 to 1"),
        location_id: z.string().regex(/^\d{1,40}$/).optional().describe("Facebook Page id of a place to tag"),
        collaborators: z.array(z.string().regex(/^@?[A-Za-z0-9._]{1,30}$/)).max(3).optional().describe("Usernames to invite as collaborators (image, reel, carousel)"),
        cover_url: httpsUrl.optional().describe("Reel cover image"),
        thumb_offset: z.number().int().min(0).optional().describe("Reel cover frame, in milliseconds, when no cover_url"),
        audio_name: z.string().max(100).optional().describe("Name for the reel's original audio"),
        share_reel_to_feed: z.boolean().default(true),
        container_id: graphId("container").optional().describe("From an IN_PROGRESS answer, to finish publishing it"),
        child_ids: z.array(graphId("container")).min(2).max(10).optional().describe("From an IN_PROGRESS carousel answer, to finish it"),
        dry_run: z.boolean().default(true),
      },
      annotations: WRITE,
    },
    guard(
      async (a: {
        kind: "image" | "reel" | "carousel" | "story";
        image_url?: string;
        video_url?: string;
        image_urls?: string[];
        items?: { image_url?: string; video_url?: string }[];
        caption: string;
        alt_text?: string;
        user_tags?: { username: string; x: number; y: number }[];
        location_id?: string;
        collaborators?: string[];
        cover_url?: string;
        thumb_offset?: number;
        audio_name?: string;
        share_reel_to_feed: boolean;
        container_id?: string;
        child_ids?: string[];
        dry_run: boolean;
      }) => {
        const items: { image_url?: string; video_url?: string }[] | undefined = a.items ?? a.image_urls?.map((u) => ({ image_url: u }));
        const what =
          a.kind === "image" ? a.image_url : a.kind === "reel" ? a.video_url : a.kind === "story" ? (a.image_url ?? a.video_url) : items;
        if (!what) {
          throw new Error(
            a.kind === "image" ? "Give image_url." : a.kind === "reel" ? "Give video_url." : a.kind === "story" ? "Give image_url or video_url." : "Give items (or image_urls), 2 to 10.",
          );
        }
        if (a.kind === "story" && a.image_url && a.video_url) throw new Error("A story is one photo or one video: give image_url or video_url, not both.");
        const params = { kind: a.kind, media: what, caption: a.caption, container_id: a.container_id ?? null, dry_run: a.dry_run };
        const extras = {
          location_id: a.location_id,
          collaborators: a.collaborators?.length ? JSON.stringify(a.collaborators.map((u) => u.replace(/^@/, ""))) : undefined,
        };

        if (a.dry_run) {
          return call("dry_run", params, async (c, id) => {
            const limit = await c.get<{ data?: { quota_usage?: number; config?: { quota_total?: number; quota_duration?: number } }[] }>(`/${id}/content_publishing_limit`, { fields: "quota_usage,config" }).catch(() => ({ data: [] }));
            const q = limit.data?.[0];
            return {
              dry_run: true,
              would_publish: { kind: a.kind, media: what, caption: a.kind === "story" ? "" : a.caption, ...(a.user_tags ? { user_tags: a.user_tags } : {}), ...(a.collaborators ? { collaborators: a.collaborators } : {}) },
              quota: q ? { used: q.quota_usage ?? 0, total: q.config?.quota_total ?? 50, window_hours: (q.config?.quota_duration ?? 86400) / 3600 } : null,
              next: "Call again with dry_run: false to publish.",
            };
          });
        }

        return call("applied", params, async (c, id) => {
          /** Waits for Instagram to download and process a container; false while it is still working. */
          const ready = async (container: string) => {
            for (let i = 0; i < 10; i++) {
              const s = await c.get<{ status_code?: string; status?: string }>(`/${container}`, { fields: "status_code,status" });
              const status = s.status_code ?? "FINISHED";
              if (status === "ERROR" || status === "EXPIRED") throw new Error(`Instagram couldn't use the media (${status}): ${s.status ?? "check the URL is public and the format is supported"}.`);
              if (status === "FINISHED" || status === "PUBLISHED") return true;
              await sleep(4000);
            }
            return false;
          };
          let container = a.container_id;
          if (!container) {
            if (a.kind === "image") {
              container = (
                await c.post<{ id: string }>(`/${id}/media`, {
                  image_url: a.image_url,
                  caption: a.caption,
                  alt_text: a.alt_text,
                  user_tags: a.user_tags?.length ? JSON.stringify(a.user_tags.map((t) => ({ ...t, username: t.username.replace(/^@/, "") }))) : undefined,
                  ...extras,
                })
              ).id;
            } else if (a.kind === "reel") {
              container = (
                await c.post<{ id: string }>(`/${id}/media`, {
                  media_type: "REELS",
                  video_url: a.video_url,
                  caption: a.caption,
                  share_to_feed: String(a.share_reel_to_feed),
                  cover_url: a.cover_url,
                  thumb_offset: a.thumb_offset === undefined ? undefined : String(a.thumb_offset),
                  audio_name: a.audio_name,
                  ...extras,
                })
              ).id;
            } else if (a.kind === "story") {
              container = (await c.post<{ id: string }>(`/${id}/media`, { media_type: "STORIES", image_url: a.image_url, video_url: a.video_url })).id;
            } else {
              const children = a.child_ids ?? [];
              if (!children.length) {
                for (const item of items!) {
                  const child = item.video_url
                    ? await c.post<{ id: string }>(`/${id}/media`, { media_type: "VIDEO", video_url: item.video_url, is_carousel_item: "true" })
                    : await c.post<{ id: string }>(`/${id}/media`, { image_url: item.image_url, is_carousel_item: "true" });
                  children.push(child.id);
                }
              }
              for (const child of children) {
                if (!(await ready(child))) {
                  return { published: false, status: "IN_PROGRESS", child_ids: children, next: "Instagram is still processing the carousel's videos. Call ig_publish again with the same arguments and these child_ids." };
                }
              }
              container = (await c.post<{ id: string }>(`/${id}/media`, { media_type: "CAROUSEL", children: children.join(","), caption: a.caption, ...extras })).id;
            }
          }
          if (!(await ready(container))) {
            return { published: false, status: "IN_PROGRESS", container_id: container, next: "Instagram is still processing the media. Call ig_publish again with the same arguments and this container_id." };
          }
          const post = await c.post<{ id: string }>(`/${id}/media_publish`, { creation_id: container });
          const link = await c.get<{ permalink?: string }>(`/${post.id}`, { fields: "permalink" }).catch(() => ({ permalink: undefined }));
          return { published: true, kind: a.kind, media_id: post.id, permalink: link.permalink ?? null };
        });
      },
    ),
  );

  registerInstagramMore(server, call);
}

type IgCall = <T>(outcome: ExternalCallEntry["outcome"], params: Record<string, unknown>, run: (c: GraphClient, igId: string) => Promise<T>, target?: string) => Promise<T>;

const DESTRUCTIVE = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true } as const;
const POST_FIELDS = "id,caption,media_type,media_product_type,permalink,timestamp,like_count,comments_count";
export const DEMOGRAPHIC_METRICS = ["follower_demographics", "engaged_audience_demographics", "reached_audience_demographics"] as const;
const dryNote = "Call again with dry_run: false to do it.";

/** Instagram tools added for every permission the app holds: media details, stories, tags, audience, hashtags, comment moderation, mentions and Direct messages. */
function registerInstagramMore(server: McpServer, call: IgCall): void {
  // ---------- Read ----------
  server.registerTool(
    "ig_media_details",
    {
      title: "One Instagram post in full",
      description:
        "Everything about one post, reel or story of the connected account (media_id from ig_media or ig_stories): caption, type, media and thumbnail URLs, permalink, shortcode, likes, comments, whether comments are on, " +
        "and each carousel item.",
      inputSchema: { media_id: graphId("media") },
      annotations: READ,
    },
    guard(async (a: { media_id: string }) =>
      call("read", a, async (c) => {
        const m = await c.get<Record<string, unknown> & { children?: { data?: unknown[] } }>(`/${a.media_id}`, {
          fields: `${POST_FIELDS},media_url,thumbnail_url,shortcode,is_comment_enabled,owner{id,username},children{id,media_type,media_url,thumbnail_url,permalink}`,
        });
        return { ...m, children: m.children?.data ?? [] };
      }, `media ${a.media_id}`),
    ),
  );

  server.registerTool(
    "ig_stories",
    {
      title: "Instagram stories live now",
      description: "The connected account's stories from the last 24 hours, with media URL and time. Use ig_media_insights on a story id for reach, replies and navigation (taps forward, back, exits).",
      inputSchema: {},
      annotations: READ,
    },
    guard(async () =>
      call("read", {}, async (c, id) => {
        const res = await c.get<{ data?: unknown[] }>(`/${id}/stories`, { fields: "id,media_type,media_product_type,media_url,thumbnail_url,permalink,timestamp" });
        return { stories: res.data ?? [] };
      }),
    ),
  );

  server.registerTool(
    "ig_tagged_media",
    {
      title: "Posts the account is tagged in",
      description: "Other accounts' posts in which the connected account is tagged, newest first, with who posted it, caption, likes and comments. Pass `after` from next_cursor for more.",
      inputSchema: { limit: z.number().int().min(1).max(50).default(12), after: z.string().max(500).optional() },
      annotations: READ,
    },
    guard(async (a: { limit: number; after?: string }) =>
      call("read", { limit: a.limit, after: a.after ?? null }, async (c, id) => {
        const res = await c.get<{ data?: unknown[]; paging?: { cursors?: { after?: string }; next?: string } }>(`/${id}/tags`, {
          fields: `${POST_FIELDS},username`,
          limit: String(a.limit),
          after: a.after,
        });
        return { posts: res.data ?? [], next_cursor: res.paging?.next ? (res.paging.cursors?.after ?? null) : null };
      }),
    ),
  );

  server.registerTool(
    "ig_audience",
    {
      title: "Instagram audience demographics",
      description:
        "Who follows, engages with or is reached by the connected account, split by age, gender, country or city. follower_demographics needs at least 100 followers; " +
        "engaged and reached audiences cover this_week or this_month. Instagram shows the top 45 values of a breakdown.",
      inputSchema: {
        metric: z.enum(DEMOGRAPHIC_METRICS).default("follower_demographics"),
        breakdown: z.enum(["age", "gender", "country", "city"]).default("country"),
        timeframe: z.enum(["this_week", "this_month"]).default("this_month").describe("For engaged and reached audiences"),
      },
      annotations: READ,
    },
    guard(async (a: { metric: string; breakdown: string; timeframe: string }) =>
      call("read", a, async (c, id) => {
        const res = await c.get<{ data?: { name: string; total_value?: { breakdowns?: { results?: { dimension_values?: string[]; value?: number }[] }[] } }[] }>(`/${id}/insights`, {
          metric: a.metric,
          period: "lifetime",
          metric_type: "total_value",
          breakdown: a.breakdown,
          timeframe: a.metric === "follower_demographics" ? undefined : a.timeframe,
        });
        const rows = (res.data?.[0]?.total_value?.breakdowns?.[0]?.results ?? [])
          .map((r) => ({ [a.breakdown]: r.dimension_values?.[0] ?? null, value: r.value ?? 0 }))
          .sort((x, y) => y.value - x.value);
        return { metric: a.metric, breakdown: a.breakdown, ...(a.metric === "follower_demographics" ? {} : { timeframe: a.timeframe }), rows };
      }),
    ),
  );

  server.registerTool(
    "ig_hashtag_media",
    {
      title: "Top or recent posts for a hashtag",
      description:
        "Public top or recent (last 24 hours) posts using a hashtag, with caption, type, likes and comments. Instagram allows 30 different hashtags per account in 7 days, " +
        "and the Meta app needs Instagram Public Content Access for this; without it Instagram refuses.",
      inputSchema: {
        hashtag: z.string().regex(/^#?[\p{L}\p{N}_]{1,100}$/u, "A hashtag, with or without #"),
        kind: z.enum(["top", "recent"]).default("top"),
        limit: z.number().int().min(1).max(50).default(25),
      },
      annotations: READ,
    },
    guard(async (a: { hashtag: string; kind: "top" | "recent"; limit: number }) => {
      const tag = a.hashtag.replace(/^#/, "");
      return call("read", { ...a, hashtag: tag }, async (c, id) => {
        const found = await c.get<{ data?: { id: string }[] }>("/ig_hashtag_search", { user_id: id, q: tag });
        const hashtagId = found.data?.[0]?.id;
        if (!hashtagId) return { hashtag: tag, posts: [] };
        const res = await c.get<{ data?: unknown[] }>(`/${hashtagId}/${a.kind}_media`, {
          user_id: id,
          fields: "id,caption,media_type,permalink,timestamp,like_count,comments_count",
          limit: String(a.limit),
        });
        return { hashtag: tag, hashtag_id: hashtagId, kind: a.kind, posts: res.data ?? [] };
      }, `#${tag}`);
    }),
  );

  // ---------- Comments (act after a dry run) ----------
  server.registerTool(
    "ig_comment_post",
    {
      title: "Comment on an Instagram post",
      description:
        "Posts a new public comment, as the connected account, on one of its own posts (media_id from ig_media). dry_run: true (the default) only shows it; send dry_run: false only once the user agrees.",
      inputSchema: { media_id: graphId("media"), message: z.string().trim().min(1).max(2200), dry_run: z.boolean().default(true) },
      annotations: WRITE,
    },
    guard(async (a: { media_id: string; message: string; dry_run: boolean }) => {
      if (a.dry_run) return call("dry_run", a, async () => ({ dry_run: true, would_comment_on: a.media_id, message: a.message, next: "Call again with dry_run: false to post it." }), `media ${a.media_id}`);
      return call("applied", a, async (c) => ({ commented: true, comment_id: (await c.post<{ id: string }>(`/${a.media_id}/comments`, { message: a.message })).id }), `media ${a.media_id}`);
    }),
  );

  server.registerTool(
    "ig_comment_delete",
    {
      title: "Delete an Instagram comment",
      description:
        "Deletes a comment (or reply) on the connected account's post for good; it can't be brought back. ig_comment_hide is the gentler choice. dry_run: true (the default) deletes nothing; " +
        "send dry_run: false only once the user agrees.",
      inputSchema: { comment_id: graphId("comment"), dry_run: z.boolean().default(true) },
      annotations: DESTRUCTIVE,
    },
    guard(async (a: { comment_id: string; dry_run: boolean }) => {
      if (a.dry_run) {
        return call("dry_run", a, async (c) => {
          const comment = await c.get<Record<string, unknown>>(`/${a.comment_id}`, { fields: "id,text,username,timestamp" }).catch(() => null);
          return { dry_run: true, would_delete: comment ?? a.comment_id, next: dryNote };
        }, `comment ${a.comment_id}`);
      }
      return call("applied", a, async (c) => {
        await c.delete(`/${a.comment_id}`);
        return { comment_id: a.comment_id, deleted: true };
      }, `comment ${a.comment_id}`);
    }),
  );

  server.registerTool(
    "ig_comments_toggle",
    {
      title: "Turn comments on or off for a post",
      description: "Turns commenting on (enabled: true) or off for one of the connected account's posts. dry_run: true (the default) changes nothing.",
      inputSchema: { media_id: graphId("media"), enabled: z.boolean(), dry_run: z.boolean().default(true) },
      annotations: { ...WRITE, idempotentHint: true },
    },
    guard(async (a: { media_id: string; enabled: boolean; dry_run: boolean }) => {
      if (a.dry_run) return call("dry_run", a, async () => ({ dry_run: true, media_id: a.media_id, would: a.enabled ? "turn comments on" : "turn comments off", next: dryNote }), `media ${a.media_id}`);
      return call("applied", a, async (c) => {
        await c.post(`/${a.media_id}`, { comment_enabled: String(a.enabled) });
        return { media_id: a.media_id, comments_enabled: a.enabled };
      }, `media ${a.media_id}`);
    }),
  );

  server.registerTool(
    "ig_mention_reply",
    {
      title: "Reply where the account was @mentioned",
      description:
        "Replies publicly, as the connected account, on someone else's post where the account was @mentioned: under the comment that mentions it (comment_id), or on the post whose caption mentions it (no comment_id). " +
        "media_id comes from ig_tagged_media or a mention notification. dry_run: true (the default) only shows the reply.",
      inputSchema: { media_id: graphId("media"), comment_id: graphId("comment").optional(), message: z.string().trim().min(1).max(2200), dry_run: z.boolean().default(true) },
      annotations: WRITE,
    },
    guard(async (a: { media_id: string; comment_id?: string; message: string; dry_run: boolean }) => {
      const target = `media ${a.media_id}`;
      if (a.dry_run) return call("dry_run", a, async () => ({ dry_run: true, would_reply_on: a.media_id, under_comment: a.comment_id ?? null, message: a.message, next: "Call again with dry_run: false to post it." }), target);
      return call("applied", a, async (c, id) => ({
        replied: true,
        comment_id: (await c.post<{ id: string }>(`/${id}/mentions`, { media_id: a.media_id, comment_id: a.comment_id, message: a.message })).id,
      }), target);
    }),
  );

  // ---------- Direct messages ----------
  const MESSAGING_NOTE =
    "Direct messages need instagram_manage_messages, the Instagram account's Allow access to messages setting (Settings > Messages and story replies > Message controls > Connected tools) and the linked Facebook Page.";

  server.registerTool(
    "ig_conversations",
    {
      title: "Instagram Direct conversations",
      description:
        "The connected account's Instagram Direct conversations, most recent first, with the other person's username and Instagram-scoped id, and the last message. " +
        `Use ig_messages for a conversation's messages and ig_send_message to answer. ${MESSAGING_NOTE}`,
      inputSchema: { limit: z.number().int().min(1).max(50).default(20), after: z.string().max(500).optional() },
      annotations: READ,
    },
    guard(async (a: { limit: number; after?: string }) =>
      call("read", { limit: a.limit, after: a.after ?? null }, async (c, id) => {
        const page = await pageForIg(c, id);
        const res = await page.client.get<{ data?: Record<string, unknown>[]; paging?: { cursors?: { after?: string }; next?: string } }>(`/${page.pageId}/conversations`, {
          platform: "instagram",
          fields: "id,updated_time,participants,messages.limit(1){id,created_time,from,message}",
          limit: String(a.limit),
          after: a.after,
        });
        return {
          conversations: (res.data ?? []).map((cv) => ({
            id: cv.id,
            updated_time: cv.updated_time,
            participants: (cv.participants as { data?: unknown[] } | undefined)?.data ?? [],
            last_message: (cv.messages as { data?: unknown[] } | undefined)?.data?.[0] ?? null,
          })),
          next_cursor: res.paging?.next ? (res.paging.cursors?.after ?? null) : null,
        };
      }, "direct messages"),
    ),
  );

  server.registerTool(
    "ig_messages",
    {
      title: "Messages in an Instagram conversation",
      description: `The messages of one Direct conversation (id from ig_conversations), newest first, with sender, time, text and attachments. Instagram shows details of the 20 most recent. ${MESSAGING_NOTE}`,
      inputSchema: { conversation_id: z.string().regex(/^[A-Za-z0-9_:=-]{1,300}$/, "A conversation id from ig_conversations"), limit: z.number().int().min(1).max(20).default(20) },
      annotations: READ,
    },
    guard(async (a: { conversation_id: string; limit: number }) =>
      call("read", a, async (c, id) => {
        const page = await pageForIg(c, id);
        const res = await page.client.get<{ messages?: { data?: unknown[] } }>(`/${a.conversation_id}`, {
          fields: `messages.limit(${a.limit}){id,created_time,from,to,message,attachments,story,is_unsupported}`,
        });
        return { conversation_id: a.conversation_id, messages: res.messages?.data ?? [] };
      }, `conversation ${a.conversation_id}`),
    ),
  );

  server.registerTool(
    "ig_send_message",
    {
      title: "Send an Instagram Direct message",
      description:
        "Sends a Direct message as the connected account: to a person who wrote to it (recipient_id, the Instagram-scoped id from ig_conversations), or a private reply to someone who commented " +
        "(reply_to_comment_id, once per comment, within 7 days). Instagram lets a business answer only within 24 hours of the person's last message. Text and/or one image URL. " +
        `dry_run: true (the default) sends nothing; show the user the message and recipient, and send dry_run: false only once they agree. ${MESSAGING_NOTE}`,
      inputSchema: {
        recipient_id: z.string().regex(/^\d{1,40}$/).optional().describe("Instagram-scoped id of the person (from ig_conversations)"),
        reply_to_comment_id: graphId("comment").optional().describe("Send a private reply to the person who wrote this comment"),
        text: z.string().trim().min(1).max(1000).optional(),
        image_url: httpsUrl.optional(),
        dry_run: z.boolean().default(true),
      },
      annotations: WRITE,
    },
    guard(async (a: { recipient_id?: string; reply_to_comment_id?: string; text?: string; image_url?: string; dry_run: boolean }) => {
      if (!!a.recipient_id === !!a.reply_to_comment_id) throw new Error("Give recipient_id or reply_to_comment_id, one of them.");
      if (!a.text && !a.image_url) throw new Error("Give text, image_url or both.");
      if (a.reply_to_comment_id && a.image_url) throw new Error("A private reply to a comment can only be text.");
      const to = a.recipient_id ? { id: a.recipient_id } : { comment_id: a.reply_to_comment_id };
      const target = a.recipient_id ? `dm ${a.recipient_id}` : `comment ${a.reply_to_comment_id}`;
      if (a.dry_run) return call("dry_run", a, async () => ({ dry_run: true, would_send_to: to, text: a.text ?? null, image_url: a.image_url ?? null, next: "Call again with dry_run: false to send it." }), target);
      return call("applied", a, async (c, id) => {
        const page = await pageForIg(c, id);
        const sent: unknown[] = [];
        if (a.text) sent.push(await page.client.post(`/${page.pageId}/messages`, { recipient: JSON.stringify(to), message: JSON.stringify({ text: a.text }) }));
        if (a.image_url) sent.push(await page.client.post(`/${page.pageId}/messages`, { recipient: JSON.stringify(to), message: JSON.stringify({ attachment: { type: "image", payload: { url: a.image_url } } }) }));
        return { sent: true, to, results: sent };
      }, target);
    }),
  );
}

/** The Page linked to the Instagram account, and a client on the Page's own token. */
async function pageForIg(c: GraphClient, igId: string) {
  const p = await linkedPage(c, igId);
  return { pageId: p.pageId, client: c.withToken(p.pageToken) };
}
