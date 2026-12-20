import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { conversionReport, instagramLookup, KEY_EVENT, type InstagramLookup } from "./attribution/report.js";
import { hasUtm, MEDIUMS, tagUrl, utmFor } from "./attribution/utm.js";
import type { ExternalGate } from "./gate.js";
import { GA_DATE } from "./google/analytics.js";
import type { GoogleDeps } from "./googleTools.js";
import type { InstagramDeps } from "./instagramTools.js";
import { guard } from "./result.js";

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const;
const LOCAL = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const gaDate = z.string().regex(GA_DATE, "YYYY-MM-DD, today, yesterday or NdaysAgo");

/**
 * ig_conversions: which Instagram posts, DM automations and bio links led to
 * GA4 visits, key events and revenue. utm_link: a tagged link for a post or
 * story, in the same UTM convention (src/attribution/utm.ts).
 */
export function registerAttributionTools(server: McpServer, api: ExternalGate, google: GoogleDeps | undefined, ig: InstagramDeps): void {
  server.registerTool(
    "ig_conversions",
    {
      title: "Instagram post-to-conversion report",
      description:
        "Which Instagram posts, DM automations and bio links led to visits, key events (sign-ups, leads) and revenue in this account's GA4 property, read from SocioWeft's UTM tags " +
        "(utm_source=instagram, utm_medium dm|bio|story|social, utm_campaign post_<media id>, utm_content rule_<id> or link_<id>). " +
        "Gives totals (tagged, tagged by hand, untagged Instagram), by_post (with caption, link and reach for the top posts), by_source (each DM automation or bio link), by_medium and the untagged visits. " +
        "key_event counts one key event (purchase, sign_up, generate_lead…); left out, all key events. scope session credits each visit's own source; first_user credits the source that first brought the user. " +
        "Read only. The `limits` field says what the numbers can't show: pass it on when you report them.",
      inputSchema: {
        start_date: gaDate.optional(),
        end_date: gaDate.default("yesterday"),
        days: z.number().int().min(1).max(400).default(28).describe("Used when start_date is left out"),
        key_event: z.string().regex(KEY_EVENT, "A GA4 event name such as purchase or sign_up").optional(),
        scope: z.enum(["session", "first_user"]).default("session"),
        limit: z.number().int().min(1).max(100).default(25).describe("Rows in each list"),
        reach_for: z.number().int().min(0).max(20).default(10).describe("How many top posts to fetch Instagram reach for (one call each)"),
      },
      annotations: READ,
    },
    guard(async (a: { start_date?: string; end_date: string; days: number; key_event?: string; scope: "session" | "first_user"; limit: number; reach_for: number }) => {
      const problem = google ? google.config.problems.analytics : "Google access isn't set up on this MCP server.";
      const client = google?.oauthClient ?? google?.client;
      const propertyId = google?.config.ga4PropertyId ?? "";
      if (problem || !client || !propertyId) throw new Error(problem ?? "No GA4 property is set for this account.");
      const startDate = a.start_date ?? `${a.days}daysAgo`;
      const entry = { resource: "analytics" as const, target: `properties/${propertyId}`, params: { ...a, start_date: startDate } };
      await api.allowGoogleRead(entry);

      let lookup: InstagramLookup | undefined;
      if (!ig.problem && ig.client && ig.igUserId) {
        const igEntry = { resource: "instagram" as const, target: `@${ig.username ?? ig.igUserId}`, params: { for: "ig_conversions", reach_for: a.reach_for } };
        await api.allowExternal({ ...igEntry, outcome: "read" });
        const inner = instagramLookup(ig.client, ig.igUserId);
        const logged = <T>(p: Promise<T>) => p.catch(async (e: unknown) => {
          await api.logExternalFailure({ ...igEntry, error: e instanceof Error ? e.message : String(e) });
          throw e;
        });
        lookup = { media: (ids) => logged(inner.media(ids)), reach: (id) => logged(inner.reach(id)) };
      }
      try {
        return await conversionReport(client, propertyId, { startDate, endDate: a.end_date, keyEvent: a.key_event, scope: a.scope, reachFor: a.reach_for, limit: a.limit }, lookup);
      } catch (e) {
        await api.logGoogleFailure({ ...entry, error: e instanceof Error ? e.message : String(e) });
        throw e;
      }
    }),
  );

  server.registerTool(
    "utm_link",
    {
      title: "Tracked link for Instagram",
      description:
        "Adds SocioWeft's UTM tags to a link you'll put on Instagram (a story link sticker, a bio, a DM or a caption you share elsewhere), so ig_conversions can credit the post. " +
        "Give media_id (from ig_media) to tie the link to one post. A link that already has utm_ tags is returned unchanged. Makes no outside call.",
      inputSchema: {
        url: z.string().url().max(2000),
        medium: z.enum(MEDIUMS).default("story"),
        media_id: z.string().regex(/^\d{1,40}$/, "A numeric Instagram media id").optional(),
        label: z.string().max(60).optional().describe("utm_content, e.g. a story name or button"),
      },
      annotations: LOCAL,
    },
    guard(async (a: { url: string; medium: (typeof MEDIUMS)[number]; media_id?: string; label?: string }) => {
      if (!/^https?:\/\//i.test(a.url)) throw new Error("The link must start with https:// or http://.");
      const utm = utmFor(a.medium, { mediaId: a.media_id, content: a.label });
      if (hasUtm(a.url)) return { url: a.url, unchanged: "This link already has utm_ tags, so it was left as it is." };
      return { url: tagUrl(a.url, utm), tags: utm };
    }),
  );
}
