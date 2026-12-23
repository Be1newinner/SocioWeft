import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { FacebookDeps } from "./facebook/pages.js";
import type { ExternalCallEntry, ExternalGate } from "./gate.js";
import type { GraphClient } from "./instagram/graph.js";
import { guard } from "./result.js";

/**
 * Facebook Page (fb_*) tools on the account's own connected Pages. Reads run
 * at once; publishing, editing, deleting, replying and hiding default to
 * dry_run: true and act only when the user agrees.
 */

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const;
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true } as const;
const DESTROY = { ...WRITE, destructiveHint: true } as const;

const pageId = z.string().regex(/^\d{1,40}$/, "A numeric Facebook Page id").optional().describe("A connected Page's id from fb_pages; left out, the Page picked on the settings page");
const postId = z.string().regex(/^\d{1,40}_\d{1,40}$/, "A post id from fb_posts, like 123_456");
const commentId = z.string().regex(/^\d{1,40}(_\d{1,40})?$/, "A comment id from fb_comments");
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "YYYY-MM-DD");
const httpsUrl = z.string().url().max(2000).refine((u) => u.startsWith("https://"), "Must be a public https:// URL");
const dryRun = z.boolean().default(true);
const cursor = z.string().max(500).optional().describe("next_cursor from the previous page");

/** Metrics Meta still answers (page_impressions, page_fans and post_impressions were retired). */
export const PAGE_METRICS = [
  "page_media_view",
  "page_total_media_view_unique",
  "page_post_engagements",
  "page_follows",
  "page_daily_follows_unique",
  "page_daily_unfollows_unique",
  "page_video_views",
] as const;
export const POST_METRICS = ["post_media_view", "post_total_media_view_unique", "post_clicks", "post_reactions_by_type_total"] as const;

const DAY = 86_400_000;
/** Meta's own pages give 30 and 75 days for scheduling; the shorter one is always accepted. */
const SCHEDULE_MIN = 10 * 60_000;
const SCHEDULE_MAX = 30 * DAY;

/** since and until as Unix seconds; Facebook answers at most 90 days per request. */
export function pageInsightRange(a: { start_date?: string; end_date?: string; days: number }, now = Date.now()): { since: number; until: number } {
  const until = a.end_date ? Date.parse(`${a.end_date}T23:59:59Z`) : now;
  const since = a.start_date ? Date.parse(`${a.start_date}T00:00:00Z`) : until - a.days * DAY;
  if (Number.isNaN(since) || Number.isNaN(until) || since >= until) throw new Error("start_date must be before end_date.");
  if (until - since > 90 * DAY) throw new Error("Facebook gives Page insights for at most 90 days per call; split the range.");
  return { since: Math.floor(since / 1000), until: Math.floor(until / 1000) };
}

/** A schedule time as Unix seconds, checked against Facebook's window. */
export function scheduleTime(at: string, now = Date.now()): number {
  const t = Date.parse(at);
  if (Number.isNaN(t)) throw new Error("scheduled_at isn't a date and time.");
  if (t - now < SCHEDULE_MIN || t - now > SCHEDULE_MAX) throw new Error("Facebook schedules posts between 10 minutes and 30 days ahead.");
  return Math.floor(t / 1000);
}

interface PublishArgs {
  message: string;
  link?: string;
  image_urls?: string[];
  alt_texts?: string[];
  video_url?: string;
  video_title?: string;
  scheduled_at?: string;
  page_id?: string;
  dry_run: boolean;
}

type Paged = { data?: unknown[]; paging?: { cursors?: { after?: string }; next?: string } };
const next = (r: Paged) => (r.paging?.next ? (r.paging.cursors?.after ?? null) : null);

export function registerFacebookTools(server: McpServer, api: ExternalGate, fb: FacebookDeps): void {
  /** The Page a call is about: the one named, else the post's own Page when connected, else the chosen one. */
  function pick(id?: string, post?: string) {
    if (fb.problem || !fb.pages?.length) throw new Error(fb.problem ?? "Facebook isn't connected for this account. On the settings page, Connections > Facebook Pages, press Connect Facebook.");
    const owner = post?.split("_")[0];
    const page = id ? fb.pages.find((p) => p.id === id) : (fb.pages.find((p) => p.id === owner) ?? fb.pages.find((p) => p.id === fb.pageId) ?? fb.pages[0]);
    if (!page) throw new Error(`Page ${id} isn't connected for this account. fb_pages lists the ones that are.`);
    return page;
  }

  /** The gate allows and logs the call, then it runs on that Page's own token. */
  async function call<T>(
    page: { id: string; name: string; client: GraphClient },
    outcome: ExternalCallEntry["outcome"],
    params: Record<string, unknown>,
    run: (c: GraphClient) => Promise<T>,
    target?: string,
  ): Promise<T> {
    const entry = { resource: "facebook" as const, target: target ?? page.name, params: { ...params, page_id: page.id } };
    await api.allowExternal({ ...entry, outcome });
    try {
      return await run(page.client);
    } catch (e) {
      const timedOut = outcome === "applied" && e instanceof Error && e.name === "TimeoutError";
      const err = timedOut ? new Error("Facebook didn't answer in time, so this may or may not have gone through. Check with fb_posts or fb_comments before trying again.") : e;
      await api.logExternalFailure({ ...entry, error: err instanceof Error ? err.message : String(err) });
      throw err;
    }
  }

  // ---------- Read ----------
  server.registerTool(
    "fb_pages",
    {
      title: "Connected Facebook Pages",
      description: "The Facebook Pages this account connected: id, name, and which one the fb_* tools use when no page_id is given.",
      inputSchema: {},
      annotations: READ,
    },
    guard(async () => {
      const page = pick();
      return call(page, "read", {}, async () => ({ pages: fb.pages!.map((p) => ({ id: p.id, name: p.name, default: p.id === page.id })) }), "connected Pages");
    }),
  );

  server.registerTool(
    "fb_page_profile",
    {
      title: "Facebook Page profile",
      description: "A connected Page's public profile: name, username, about, category, website, link and followers.",
      inputSchema: { page_id: pageId },
      annotations: READ,
    },
    guard(async (a: { page_id?: string }) => {
      const page = pick(a.page_id);
      return call(page, "read", {}, (c) => c.get(`/${page.id}`, { fields: "id,name,username,about,category,website,link,followers_count" }));
    }),
  );

  server.registerTool(
    "fb_posts",
    {
      title: "Facebook Page posts",
      description:
        "A connected Page's posts, newest first: text, link, time, reactions, comments and shares. status scheduled lists the posts waiting to go out instead. " +
        "Use the post ids with fb_post_insights, fb_comments, fb_post_update and fb_post_delete.",
      inputSchema: { status: z.enum(["published", "scheduled"]).default("published"), limit: z.number().int().min(1).max(50).default(12), after: cursor, page_id: pageId },
      annotations: READ,
    },
    guard(async (a: { status: "published" | "scheduled"; limit: number; after?: string; page_id?: string }) => {
      const page = pick(a.page_id);
      return call(page, "read", { status: a.status, limit: a.limit, after: a.after ?? null }, async (c) => {
        const scheduled = a.status === "scheduled";
        const res = await c.get<Paged>(`/${page.id}/${scheduled ? "scheduled_posts" : "published_posts"}`, {
          fields: scheduled ? "id,message,created_time,scheduled_publish_time" : "id,message,created_time,permalink_url,status_type,shares,reactions.summary(total_count).limit(0),comments.summary(total_count).limit(0)",
          limit: String(a.limit),
          after: a.after,
        });
        type Post = { reactions?: { summary?: { total_count?: number } }; comments?: { summary?: { total_count?: number } }; shares?: { count?: number } };
        const posts = scheduled
          ? (res.data ?? [])
          : ((res.data ?? []) as Post[]).map((p) => ({ ...p, reactions: p.reactions?.summary?.total_count ?? 0, comments: p.comments?.summary?.total_count ?? 0, shares: p.shares?.count ?? 0 }));
        return { page: page.name, posts, next_cursor: next(res) };
      });
    }),
  );

  server.registerTool(
    "fb_post_insights",
    {
      title: "Facebook post insights",
      description: "Lifetime numbers for one Page post: media views, unique viewers, clicks and reactions by type.",
      inputSchema: { post_id: postId, metrics: z.array(z.enum(POST_METRICS)).min(1).max(POST_METRICS.length).default([...POST_METRICS]), page_id: pageId },
      annotations: READ,
    },
    guard(async (a: { post_id: string; metrics: string[]; page_id?: string }) =>
      call(pick(a.page_id, a.post_id), "read", { post_id: a.post_id, metrics: a.metrics }, async (c) => {
        const res = await c.get<{ data?: { name: string; values?: { value: unknown }[] }[] }>(`/${a.post_id}/insights`, { metric: a.metrics.join(","), period: "lifetime" });
        return { post_id: a.post_id, metrics: Object.fromEntries((res.data ?? []).map((m) => [m.name, m.values?.[0]?.value ?? null])) };
      }, `post ${a.post_id}`),
    ),
  );

  server.registerTool(
    "fb_page_insights",
    {
      title: "Facebook Page insights",
      description:
        "Daily, weekly or 28-day numbers for a connected Page over at most 90 days: media views, unique viewers, engagements, follows, unfollows and video views. " +
        "Dates are YYYY-MM-DD (UTC); with none, the last `days` days. Unique viewers can't be added up across days: ask for period week or days_28 instead. Facebook gives insights only for Pages with 100 or more likes.",
      inputSchema: {
        start_date: isoDate.optional(),
        end_date: isoDate.optional(),
        days: z.number().int().min(1).max(90).default(28).describe("Used when start_date is left out"),
        period: z.enum(["day", "week", "days_28"]).default("day"),
        metrics: z
          .array(z.enum(PAGE_METRICS))
          .min(1)
          .max(PAGE_METRICS.length)
          .default(["page_media_view", "page_total_media_view_unique", "page_post_engagements", "page_daily_follows_unique", "page_daily_unfollows_unique"])
          .describe("page_follows (total followers) needs period day"),
        page_id: pageId,
      },
      annotations: READ,
    },
    guard(async (a: { start_date?: string; end_date?: string; days: number; period: string; metrics: string[]; page_id?: string }) => {
      if (a.period !== "day" && a.metrics.includes("page_follows")) throw new Error("page_follows is only given per day: use period day, or leave it out.");
      const { since, until } = pageInsightRange(a);
      const page = pick(a.page_id);
      return call(page, "read", { ...a }, async (c) => {
        const res = await c.get<{ data?: { name: string; values?: { value: unknown; end_time?: string }[] }[] }>(`/${page.id}/insights`, {
          metric: a.metrics.join(","),
          period: a.period,
          since: String(since),
          until: String(until),
        });
        return {
          page: page.name,
          period: a.period,
          from: new Date(since * 1000).toISOString().slice(0, 10),
          to: new Date(until * 1000).toISOString().slice(0, 10),
          metrics: Object.fromEntries((res.data ?? []).map((m) => [m.name, (m.values ?? []).map((v) => ({ end: v.end_time?.slice(0, 10) ?? null, value: v.value }))])),
        };
      });
    }),
  );

  server.registerTool(
    "fb_comments",
    {
      title: "Facebook comments",
      description: "Comments on a Page post (post_id from fb_posts), newest first, with whether each is hidden. Give comment_id instead to read the replies under one comment.",
      inputSchema: { post_id: postId.optional(), comment_id: commentId.optional(), limit: z.number().int().min(1).max(50).default(25), after: cursor, page_id: pageId },
      annotations: READ,
    },
    guard(async (a: { post_id?: string; comment_id?: string; limit: number; after?: string; page_id?: string }) => {
      if (!a.post_id === !a.comment_id) throw new Error("Give post_id or comment_id, not both.");
      const parent = (a.post_id ?? a.comment_id)!;
      return call(pick(a.page_id, a.post_id), "read", { parent, limit: a.limit, after: a.after ?? null }, async (c) => {
        const res = await c.get<Paged>(`/${parent}/comments`, {
          fields: "id,message,from,created_time,like_count,comment_count,is_hidden,permalink_url",
          order: "reverse_chronological",
          limit: String(a.limit),
          after: a.after,
        });
        return { parent, comments: res.data ?? [], next_cursor: next(res) };
      }, a.post_id ? `post ${parent}` : `comment ${parent}`);
    }),
  );

  // ---------- Act (dry run first) ----------
  server.registerTool(
    "fb_comment_reply",
    {
      title: "Reply to a Facebook comment",
      description: "Posts a public reply, as the Page, under a comment. dry_run: true (the default) only shows the reply; show it to the user and send dry_run: false only once they agree.",
      inputSchema: { comment_id: commentId, message: z.string().trim().min(1).max(8000), page_id: pageId, dry_run: dryRun },
      annotations: WRITE,
    },
    guard(async (a: { comment_id: string; message: string; page_id?: string; dry_run: boolean }) => {
      const page = pick(a.page_id);
      const params = { comment_id: a.comment_id, message: a.message, dry_run: a.dry_run };
      const target = `comment ${a.comment_id}`;
      if (a.dry_run) return call(page, "dry_run", params, async () => ({ dry_run: true, as_page: page.name, would_reply_to: a.comment_id, message: a.message, next: "Call again with dry_run: false to post it." }), target);
      return call(page, "applied", params, async (c) => ({ replied: true, as_page: page.name, reply_id: (await c.post<{ id: string }>(`/${a.comment_id}/comments`, { message: a.message })).id }), target);
    }),
  );

  server.registerTool(
    "fb_comment_hide",
    {
      title: "Hide or unhide a Facebook comment",
      description: "Hides a comment on the Page's post from everyone but its writer and their friends (hide: false shows it again). dry_run: true (the default) changes nothing.",
      inputSchema: { comment_id: commentId, hide: z.boolean().default(true), page_id: pageId, dry_run: dryRun },
      annotations: { ...WRITE, idempotentHint: true },
    },
    guard(async (a: { comment_id: string; hide: boolean; page_id?: string; dry_run: boolean }) => {
      const page = pick(a.page_id);
      const params = { comment_id: a.comment_id, hide: a.hide, dry_run: a.dry_run };
      const target = `comment ${a.comment_id}`;
      if (a.dry_run) return call(page, "dry_run", params, async () => ({ dry_run: true, comment_id: a.comment_id, would: a.hide ? "hide" : "unhide", next: "Call again with dry_run: false to do it." }), target);
      return call(page, "applied", params, async (c) => {
        succeeded(await c.post(`/${a.comment_id}`, { is_hidden: String(a.hide) }));
        return { comment_id: a.comment_id, hidden: a.hide };
      }, target);
    }),
  );

  /** fb_comment_delete and fb_post_delete: the dry run shows what would go. */
  const remove = (kind: "comment" | "post", id: string, page: ReturnType<typeof pick>, dry: boolean) => {
    const params = { [`${kind}_id`]: id, dry_run: dry };
    const target = `${kind} ${id}`;
    if (dry) {
      return call(page, "dry_run", params, async (c) => ({ dry_run: true, would_delete: await c.get(`/${id}`, { fields: "id,message,created_time" }), next: "This can't be undone. Call again with dry_run: false to delete it." }), target);
    }
    return call(page, "applied", params, async (c) => {
      succeeded(await c.delete(`/${id}`));
      return { deleted: true, [`${kind}_id`]: id };
    }, target);
  };

  server.registerTool(
    "fb_comment_delete",
    {
      title: "Delete a Facebook comment",
      description: "Deletes a comment on the Page's post for good (fb_comment_hide can be undone; this can't). dry_run: true (the default) shows the comment and deletes nothing; send dry_run: false only once the user agrees.",
      inputSchema: { comment_id: commentId, page_id: pageId, dry_run: dryRun },
      annotations: DESTROY,
    },
    guard(async (a: { comment_id: string; page_id?: string; dry_run: boolean }) => remove("comment", a.comment_id, pick(a.page_id), a.dry_run)),
  );

  server.registerTool(
    "fb_publish",
    {
      title: "Publish to a Facebook Page",
      description:
        "Publishes on a connected Page, now or at scheduled_at (10 minutes to 30 days ahead): text, a link (link), 1–10 photos (image_urls) or a video (video_url). Use only one of link, image_urls and video_url. " +
        "Facebook downloads the media from public https URLs. dry_run: true (the default) publishes nothing: show the user the Page, text, media and time, and send dry_run: false only once they agree. A video can take a few minutes to appear.",
      inputSchema: {
        message: z.string().max(60_000).default("").describe("The post's text"),
        link: httpsUrl.optional(),
        image_urls: z.array(httpsUrl).min(1).max(10).optional(),
        alt_texts: z.array(z.string().max(1000)).max(10).optional().describe("Photo descriptions for screen readers, in the order of image_urls"),
        video_url: httpsUrl.optional(),
        video_title: z.string().max(255).optional(),
        scheduled_at: z.string().datetime({ offset: true }).optional().describe("ISO time with its zone, like 2026-01-31T09:00:00+05:30; left out, it goes out now"),
        page_id: pageId,
        dry_run: dryRun,
      },
      annotations: WRITE,
    },
    guard(async (a: PublishArgs) => {
      if ([a.link, a.image_urls, a.video_url].filter(Boolean).length > 1) throw new Error("Use only one of link, image_urls and video_url.");
      if (!a.message.trim() && !a.link && !a.image_urls && !a.video_url) throw new Error("Give a message, a link, photos or a video.");
      if ((a.alt_texts?.length ?? 0) > (a.image_urls?.length ?? 0)) throw new Error("There are more alt_texts than image_urls.");
      const at = a.scheduled_at ? scheduleTime(a.scheduled_at) : null;
      const page = pick(a.page_id);
      const what = { message: a.message, link: a.link, image_urls: a.image_urls, alt_texts: a.alt_texts, video_url: a.video_url, video_title: a.video_title, scheduled_at: a.scheduled_at };
      const params = { ...what, dry_run: a.dry_run };
      if (a.dry_run) return call(page, "dry_run", params, async () => ({ dry_run: true, page: page.name, would_publish: what, when: a.scheduled_at ?? "now", next: "Call again with dry_run: false to publish." }));

      const timing = at ? { published: "false", scheduled_publish_time: String(at), unpublished_content_type: "SCHEDULED" } : {};
      const text = a.message || undefined;
      return call(page, "applied", params, async (c) => {
        const done = (ids: Record<string, unknown>) => ({ [at ? "scheduled" : "published"]: true, page: page.name, ...(at ? { scheduled_at: a.scheduled_at } : {}), ...ids });
        if (a.video_url) {
          const r = await c.post<{ id?: string }>(`/${page.id}/videos`, { file_url: a.video_url, description: text, title: a.video_title, ...timing });
          return done({ video_id: r.id, note: "Facebook is processing the video; it can take a few minutes to appear." });
        }
        if (a.image_urls?.length === 1) {
          const r = await c.post<{ id?: string; post_id?: string }>(`/${page.id}/photos`, { url: a.image_urls[0], caption: text, alt_text_custom: a.alt_texts?.[0] || undefined, ...timing });
          return done({ photo_id: r.id, post_id: r.post_id });
        }
        const attached: Record<string, string> = {};
        if (a.image_urls) {
          // Uploaded unseen first; Facebook drops them after a day if the post itself fails.
          const photos = await Promise.all(
            a.image_urls.map((url, i) => c.post<{ id: string }>(`/${page.id}/photos`, { url, published: "false", temporary: at ? "true" : undefined, alt_text_custom: a.alt_texts?.[i] || undefined })),
          );
          photos.forEach((p, i) => (attached[`attached_media[${i}]`] = JSON.stringify({ media_fbid: p.id })));
        }
        const r = await c.post<{ id: string }>(`/${page.id}/feed`, { message: text, link: a.link, ...attached, ...timing });
        return done({ post_id: r.id });
      });
    }),
  );

  server.registerTool(
    "fb_post_update",
    {
      title: "Edit a Facebook post's text",
      description: "Replaces the text of a Page post. Facebook allows it only for posts published through this app. dry_run: true (the default) shows the old and new text and changes nothing; send dry_run: false only once the user agrees.",
      inputSchema: { post_id: postId, message: z.string().trim().min(1).max(60_000), page_id: pageId, dry_run: dryRun },
      annotations: { ...DESTROY, idempotentHint: true },
    },
    guard(async (a: { post_id: string; message: string; page_id?: string; dry_run: boolean }) => {
      const page = pick(a.page_id, a.post_id);
      const params = { post_id: a.post_id, message: a.message, dry_run: a.dry_run };
      const target = `post ${a.post_id}`;
      if (a.dry_run) {
        return call(page, "dry_run", params, async (c) => ({
          dry_run: true,
          post_id: a.post_id,
          old_message: (await c.get<{ message?: string }>(`/${a.post_id}`, { fields: "message" })).message ?? "",
          new_message: a.message,
          next: "Call again with dry_run: false to change it.",
        }), target);
      }
      return call(page, "applied", params, async (c) => {
        succeeded(await c.post(`/${a.post_id}`, { message: a.message }));
        return { updated: true, post_id: a.post_id };
      }, target);
    }),
  );

  server.registerTool(
    "fb_post_delete",
    {
      title: "Delete a Facebook post",
      description: "Deletes a published or scheduled Page post for good. dry_run: true (the default) shows the post and deletes nothing; send dry_run: false only once the user agrees.",
      inputSchema: { post_id: postId, page_id: pageId, dry_run: dryRun },
      annotations: DESTROY,
    },
    guard(async (a: { post_id: string; page_id?: string; dry_run: boolean }) => remove("post", a.post_id, pick(a.page_id, a.post_id), a.dry_run)),
  );
}

/** Facebook can answer 200 with success: false. */
function succeeded(r: unknown): void {
  if ((r as { success?: boolean } | null)?.success === false) throw new Error("Facebook said the change wasn't made.");
}
