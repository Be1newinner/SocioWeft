import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { ExternalStore } from "./external/store.js";
import type { ExternalGate, FetchLike } from "./gate.js";
import { addDays, daysBetween, previous, type Range } from "./insights/range.js";
import { linkedinClient, pageUrl, type LinkedInApp, type LinkedInConnection, type LinkedInPage } from "./linkedin/api.js";
import { dailyOf, engagementRate, pageSnapshot, totalsOf, type Snapshot } from "./linkedin/data.js";
import { guard } from "./result.js";

/**
 * LinkedIn Page (li_*) tools on the Pages this account's LinkedIn sign-in
 * manages. All of them only read, and they share the copy the LinkedIn report
 * keeps, so asking again doesn't use up LinkedIn's daily calls.
 */
export interface LinkedInDeps {
  store?: ExternalStore;
  accountId?: string;
  app?: LinkedInApp | null;
  connection?: LinkedInConnection;
  fetch?: FetchLike;
}

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const;
const pageId = z.string().regex(/^\d{1,30}$/, "A numeric LinkedIn Page id").optional().describe("A Page's id from li_pages; left out, the Page picked on the settings page");
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "YYYY-MM-DD").refine((d) => !Number.isNaN(Date.parse(d)), "Not a date");

export function registerLinkedInTools(server: McpServer, api: ExternalGate, li: LinkedInDeps): void {
  function connection(): LinkedInConnection {
    if (li.connection?.pages.length) return li.connection;
    throw new Error(
      li.app
        ? "LinkedIn isn't connected for this account. On the settings page, Connections > LinkedIn Pages, press Connect LinkedIn."
        : "LinkedIn connections aren't available on this server yet (LINKEDIN_CLIENT_ID and LINKEDIN_CLIENT_SECRET aren't set).",
    );
  }
  function pick(id?: string): LinkedInPage {
    const c = connection();
    const page = id ? c.pages.find((p) => p.id === id) : (c.pages.find((p) => p.id === c.pageId) ?? c.pages[0]);
    if (!page) throw new Error(`Page ${id} isn't connected for this account. li_pages lists the ones that are.`);
    return page;
  }

  /** The gate allows and logs the call, then the tool reads the Page's kept copy. `needs` are the parts it can't answer without. */
  async function read<T>(id: string | undefined, params: Record<string, unknown>, use: (s: Snapshot) => T): Promise<T & { data_from: string; not_available?: unknown }> {
    const page = pick(id);
    const entry = { resource: "linkedin" as const, target: page.name, params: { ...params, page_id: page.id } };
    await api.allowExternal({ ...entry, outcome: "read" });
    try {
      const client = linkedinClient({ store: li.store!, accountId: li.accountId!, app: li.app ?? null, connection: connection(), fetch: li.fetch });
      const s = await pageSnapshot({ store: li.store!, accountId: li.accountId!, client, page });
      return { ...use(s), data_from: s.fetchedAt, ...(Object.keys(s.errors).length ? { not_available: s.errors } : {}) };
    } catch (e) {
      await api.logExternalFailure({ ...entry, error: e instanceof Error ? e.message : String(e) });
      throw e;
    }
  }

  server.registerTool(
    "li_pages",
    { title: "Connected LinkedIn Pages", description: "Every LinkedIn Page this account's LinkedIn sign-in manages: id, name, link, and which one the li_* tools use when no page_id is given.", inputSchema: {}, annotations: READ },
    guard(async () => {
      const c = connection();
      const chosen = pick();
      await api.allowExternal({ resource: "linkedin", target: "connected Pages", params: {}, outcome: "read" });
      return { pages: c.pages.map((p) => ({ id: p.id, name: p.name, url: pageUrl(p), default: p.id === chosen.id })) };
    }),
  );

  server.registerTool(
    "li_page_profile",
    { title: "LinkedIn Page details", description: "A LinkedIn Page's details: name, link, website, description, company size, type, year founded and total followers.", inputSchema: { page_id: pageId }, annotations: READ },
    guard((a: { page_id?: string }) => read(a.page_id, {}, (s) => ({ ...s.page, followers: s.followers }))),
  );

  server.registerTool(
    "li_page_insights",
    {
      title: "LinkedIn Page insights",
      description:
        "A LinkedIn Page's results for any dates in the last 12 months, with the period before: impressions, clicks, reactions, comments, reposts, engagement rate (percent), new followers and Page views. Organic posts only, not ads. " +
        "Set daily to true for each day. LinkedIn runs one to two days behind; null means it gave no number.",
      inputSchema: { days: z.number().int().min(1).max(364).default(28).describe("The last N days, when start_date is left out"), start_date: isoDate.optional(), end_date: isoDate.optional(), daily: z.boolean().default(false), page_id: pageId },
      annotations: READ,
    },
    guard((a: { days: number; start_date?: string; end_date?: string; daily: boolean; page_id?: string }) =>
      read(a.page_id, { days: a.days, start_date: a.start_date ?? null, end_date: a.end_date ?? null }, (s) => {
        const end = a.end_date && a.end_date < s.range.end ? a.end_date : s.range.end;
        const r: Range = { start: a.start_date ?? addDays(end, -(a.days - 1)), end };
        if (r.start > r.end) throw new Error("start_date must be before end_date, and not in the future.");
        if (r.start < s.range.start) throw new Error(`LinkedIn gives the last 12 months only: start on ${s.range.start} or later.`);
        return { page: s.page.name, start: r.start, end: r.end, days: daysBetween(r.start, r.end), totals: totalsOf(s, r), period_before: totalsOf(s, previous(r)), followers_now: s.followers, ...(a.daily ? { daily: dailyOf(s, r) } : {}) };
      }),
    ),
  );

  server.registerTool(
    "li_posts",
    {
      title: "LinkedIn Page posts",
      description: "A LinkedIn Page's latest posts (up to 50) with their text, link and lifetime results: impressions, clicks, reactions, comments, reposts and engagement rate (percent). Counts only: LinkedIn doesn't let apps export who reacted or commented.",
      inputSchema: { limit: z.number().int().min(1).max(50).default(12), sort_by: z.enum(["newest", "impressions", "engagement"]).default("newest"), page_id: pageId },
      annotations: READ,
    },
    guard((a: { limit: number; sort_by: "newest" | "impressions" | "engagement"; page_id?: string }) =>
      read(a.page_id, { limit: a.limit, sort_by: a.sort_by }, (s) => {
        const rows = s.posts.map((p) => ({ id: p.id, published: p.published, text: p.text, url: p.url, ...(p.stats ? { ...p.stats, engagement: engagementRate(p.stats) } : { results: null }) }));
        if (a.sort_by !== "newest") {
          const k = a.sort_by;
          const v = (r: (typeof rows)[number]) => ("impressions" in r ? (r[k] ?? -1) : -2);
          rows.sort((x, y) => v(y) - v(x));
        }
        return { page: s.page.name, posts: rows.slice(0, a.limit) };
      }),
    ),
  );

  server.registerTool(
    "li_audience",
    { title: "LinkedIn Page audience", description: "Who follows a LinkedIn Page, as totals: followers by job function, seniority and company size. No names or profiles.", inputSchema: { page_id: pageId }, annotations: READ },
    guard((a: { page_id?: string }) => read(a.page_id, {}, (s) => ({ page: s.page.name, followers: s.followers, by_job_function: s.audience?.functions ?? null, by_seniority: s.audience?.seniorities ?? null, by_company_size: s.audience?.companySizes ?? null }))),
  );
}
