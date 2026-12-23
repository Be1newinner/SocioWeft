import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { ExternalCallEntry, ExternalGate } from "./gate.js";
import { createPost, CTA_TYPES, deletePost, deleteReply, listPosts, listReviews, performance, postBody, replyReview, type GbpClient } from "./gbp/api.js";
import { guard } from "./result.js";

/**
 * Google Business Profile (gbp_*) tools on the account's own Business Profile
 * connection. Reads run at once; replying to reviews and posting or deleting
 * updates act publicly on Google, so they default to dry_run: true.
 */
export interface GbpDeps {
  client?: GbpClient;
  /** accounts/…/locations/… */
  location?: string;
  locationTitle?: string;
  locations?: { name: string; title: string; address?: string }[];
  /** Why Google wouldn't list the locations the last time it was asked. */
  locationsProblem?: string;
  problem?: string;
}

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const;
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true } as const;
const DELETE = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true } as const;
const id = z.string().regex(/^[A-Za-z0-9_-]{4,200}$/);
const dryRun = z.boolean().default(true).describe("true (default) only shows what would happen; send false only after the user agrees.");
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "YYYY-MM-DD");

export function registerGbpTools(server: McpServer, gate: ExternalGate, g: GbpDeps): void {
  async function call<T>(outcome: ExternalCallEntry["outcome"], params: Record<string, unknown>, run: (c: GbpClient, location: string) => Promise<T>): Promise<T> {
    if (g.problem || !g.client) throw new Error(g.problem ?? "Business Profile isn't connected for this account. In the dashboard, Growth > Business Profile, press Connect Business Profile.");
    if (!g.location) throw new Error("No Business Profile location is picked yet. In the dashboard, Growth > Business Profile, pick the location to manage.");
    const entry = { resource: "business-profile" as const, target: g.locationTitle ?? g.location, params };
    await gate.allowExternal({ ...entry, outcome });
    if (outcome === "dry_run") return undefined as T;
    try {
      return await run(g.client, g.location);
    } catch (e) {
      await gate.logExternalFailure({ ...entry, error: e instanceof Error ? e.message : String(e) });
      throw e;
    }
  }

  server.registerTool(
    "gbp_locations",
    {
      title: "Business Profile locations",
      description: "The Google Business Profile locations this account's Business Profile sign-in manages, and which one the gbp_* tools use (picked in the dashboard).",
      inputSchema: {},
      annotations: READ,
    },
    guard(async () => {
      if (g.problem || !g.client) throw new Error(g.problem ?? "Business Profile isn't connected for this account.");
      return { in_use: g.location ? { name: g.location, title: g.locationTitle ?? null } : null, locations: g.locations ?? [], ...(g.locationsProblem ? { problem: g.locationsProblem } : {}) };
    }),
  );

  server.registerTool(
    "gbp_reviews",
    {
      title: "Business Profile reviews",
      description: "The location's Google reviews, newest first: reviewer name, stars, text, dates and the business's reply if any, with the average rating and total. Pass page_token for older ones.",
      inputSchema: { page_size: z.number().int().min(1).max(50).default(20), page_token: z.string().max(500).optional() },
      annotations: READ,
    },
    guard(async (a: { page_size: number; page_token?: string }) => call("read", a, (c, loc) => listReviews(c, loc, { pageSize: a.page_size, pageToken: a.page_token }))),
  );

  server.registerTool(
    "gbp_review_reply",
    {
      title: "Reply to a Google review",
      description:
        "Posts (or replaces) the business's public reply to one review (review_id from gbp_reviews). Defaults to dry_run: true, which only shows the reply. " +
        "Show the user the review and your exact reply, and send dry_run: false only once they agree.",
      inputSchema: { review_id: id, comment: z.string().trim().min(1).max(4000), dry_run: dryRun },
      annotations: WRITE,
    },
    guard(async (a: { review_id: string; comment: string; dry_run: boolean }) => {
      if (a.dry_run) {
        await call("dry_run", { review_id: a.review_id, comment: a.comment.slice(0, 200) }, async () => null);
        return { dry_run: true, would_reply: { review_id: a.review_id, comment: a.comment }, note: "Nothing was posted. Send dry_run: false once the user agrees." };
      }
      await call("applied", { review_id: a.review_id, comment: a.comment.slice(0, 200) }, (c, loc) => replyReview(c, loc, a.review_id, a.comment));
      return { replied: true, review_id: a.review_id };
    }),
  );

  server.registerTool(
    "gbp_review_reply_delete",
    {
      title: "Delete a review reply",
      description: "Deletes the business's reply to one review. Defaults to dry_run: true; send false only once the user agrees.",
      inputSchema: { review_id: id, dry_run: dryRun },
      annotations: DELETE,
    },
    guard(async (a: { review_id: string; dry_run: boolean }) => {
      if (a.dry_run) {
        await call("dry_run", { review_id: a.review_id, delete_reply: true }, async () => null);
        return { dry_run: true, would_delete_reply_of: a.review_id };
      }
      await call("applied", { review_id: a.review_id, delete_reply: true }, (c, loc) => deleteReply(c, loc, a.review_id));
      return { deleted: true, review_id: a.review_id };
    }),
  );

  server.registerTool(
    "gbp_posts",
    {
      title: "Business Profile updates",
      description: "The location's recent updates (\"What's new\" posts): text, state, date, button and link to see it on Google.",
      inputSchema: {},
      annotations: READ,
    },
    guard(async () => call("read", {}, (c, loc) => listPosts(c, loc))),
  );

  server.registerTool(
    "gbp_post_create",
    {
      title: "Post a Business Profile update",
      description:
        "Publishes an update on the business's Google profile (Search and Maps): text up to 1,500 characters, an optional button (LEARN_MORE, BOOK, ORDER, SHOP, SIGN_UP with a link; CALL without) " +
        "and an optional public https photo. Defaults to dry_run: true, which shows exactly what would be posted; send false only once the user agrees.",
      inputSchema: {
        summary: z.string().trim().min(1).max(1500),
        button: z.enum(CTA_TYPES).optional(),
        button_url: z.string().url().max(2000).refine((u) => /^https?:\/\//.test(u), "http(s) only").optional(),
        photo_url: z.string().url().max(2000).refine((u) => u.startsWith("https://"), "https only").optional(),
        dry_run: dryRun,
      },
      annotations: WRITE,
    },
    guard(async (a: { summary: string; button?: (typeof CTA_TYPES)[number]; button_url?: string; photo_url?: string; dry_run: boolean }) => {
      if (a.button && a.button !== "CALL" && !a.button_url) throw new Error("This button needs button_url.");
      const post = { summary: a.summary, ...(a.button ? { cta: { type: a.button, ...(a.button_url ? { url: a.button_url } : {}) } } : {}), ...(a.photo_url ? { photoUrl: a.photo_url } : {}) };
      const params = { summary: a.summary.slice(0, 200), button: a.button ?? null };
      if (a.dry_run) {
        await call("dry_run", params, async () => null);
        return { dry_run: true, would_post: postBody(post), note: "Nothing was posted. Send dry_run: false once the user agrees." };
      }
      const r = await call("applied", params, (c, loc) => createPost(c, loc, post));
      return { posted: true, id: r.name.split("/").pop(), state: r.state ?? null, url: r.searchUrl ?? null };
    }),
  );

  server.registerTool(
    "gbp_post_delete",
    {
      title: "Delete a Business Profile update",
      description: "Deletes one update (post_id from gbp_posts) from the business's Google profile. Defaults to dry_run: true; send false only once the user agrees.",
      inputSchema: { post_id: id, dry_run: dryRun },
      annotations: DELETE,
    },
    guard(async (a: { post_id: string; dry_run: boolean }) => {
      if (a.dry_run) {
        await call("dry_run", { post_id: a.post_id, delete: true }, async () => null);
        return { dry_run: true, would_delete: a.post_id };
      }
      await call("applied", { post_id: a.post_id, delete: true }, (c, loc) => deletePost(c, loc, a.post_id));
      return { deleted: true, post_id: a.post_id };
    }),
  );

  server.registerTool(
    "gbp_performance",
    {
      title: "Business Profile performance",
      description:
        "How people found and contacted the business on Google, per day and in total: views in Search and Maps (phone and computer), website clicks, calls, direction requests, messages and bookings. " +
        "Google's data is a few days behind; at most 18 months back.",
      inputSchema: { start_date: day.optional(), end_date: day.optional(), days: z.number().int().min(1).max(540).default(28) },
      annotations: READ,
    },
    guard(async (a: { start_date?: string; end_date?: string; days: number }) => {
      const end = a.end_date ?? new Date(Date.now() - 2 * 86_400_000).toISOString().slice(0, 10);
      const start = a.start_date ?? new Date(Date.parse(`${end}T00:00:00Z`) - (a.days - 1) * 86_400_000).toISOString().slice(0, 10);
      if (start > end) throw new Error("start_date must be before end_date.");
      return call("read", { start, end }, async (c, loc) => ({ start, end, metrics: await performance(c, loc, start, end) }));
    }),
  );
}
