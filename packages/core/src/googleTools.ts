import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { ExternalGate, GoogleReadEntry } from "./gate.js";
import { checkCompatibility, GA_DATE, GA_MATCH_TYPES, listFields, listProperties, propertyDetails, runFunnel, runPivot, runRealtime, runReport } from "./google/analytics.js";
import type { GoogleClient } from "./google/auth.js";
import type { GoogleConfig } from "./google/config.js";
import { searchConsoleRange } from "./google/dates.js";
import { GSC_DIMENSIONS, GSC_OPERATORS, GSC_SEARCH_TYPES, inspectUrl, listSitemaps, listSites, searchAnalytics, urlBelongsTo } from "./google/searchConsole.js";
import { guard } from "./result.js";

export interface GoogleDeps {
  config: GoogleConfig;
  /** Present when the service account key could be read. */
  client?: GoogleClient;
  /** A Google account (Gmail) sign-in, when GOOGLE_OAUTH_* is set. Used for both parts in place of the service account. */
  oauthClient?: GoogleClient;
}

/** Read only, and the data comes from outside SocioWeft (Google). */
const GOOGLE_READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const;

const fieldName = z.string().regex(/^[A-Za-z0-9_:]{1,100}$/, "A GA4 API name such as pagePath, sessionSource or customEvent:form_name");
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "YYYY-MM-DD");
const gaDate = z.string().regex(GA_DATE, "YYYY-MM-DD, today, yesterday or NdaysAgo");

/**
 * Search Console (gsc_*) and GA4 (ga_*) tools. Each call is first allowed and
 * logged by the gate (the external MCP's switch and activity log), then sent to
 * Google with a read-only token: the Gmail sign-in when set, else the service account.
 */
export function registerGoogleTools(server: McpServer, api: ExternalGate, google: GoogleDeps | undefined): void {
  const sites = google?.config.gscSites ?? ["sc-domain:shipsar.com"];
  const site = z
    .enum(sites as [string, ...string[]])
    .default(sites[0])
    .describe(`Search Console property. ${sites[0]} unless you name another.`);

  async function read<T>(part: "searchConsole" | "analytics", entry: GoogleReadEntry, run: (client: GoogleClient) => Promise<T>): Promise<T> {
    const problem = google ? google.config.problems[part] : "Google access isn't set up on this MCP server (see mcp-server/README.md, Google set-up).";
    const client = google?.oauthClient ?? google?.client;
    if (problem || !client) throw new Error(problem ?? "Google access isn't set up on this MCP server.");
    await api.allowGoogleRead(entry);
    try {
      return await run(client);
    } catch (e) {
      await api.logGoogleFailure({ ...entry, error: e instanceof Error ? e.message : String(e) });
      throw e;
    }
  }
  const gsc = <T>(target: string, params: Record<string, unknown>, run: (c: GoogleClient) => Promise<T>) => read("searchConsole", { resource: "search-console", target, params }, run);
  const property = () => google?.config.ga4PropertyId ?? "";
  const ga = <T>(params: Record<string, unknown>, run: (c: GoogleClient, propertyId: string) => Promise<T>) =>
    read("analytics", { resource: "analytics", target: `properties/${property()}`, params }, (c) => run(c, property()));

  // ---------- Search Console ----------
  server.registerTool(
    "gsc_search_analytics",
    {
      title: "Search Console performance",
      description:
        "Clicks, impressions, CTR and average position from Google Search Console, grouped by any of date, query, page, country, device and searchAppearance, " +
        "with filters (AND). Dates are YYYY-MM-DD; with none, the last `days` days ending yesterday. Search Console keeps about 16 months, and the last 2–3 days are fresh (still changing) data. " +
        "Countries are 3-letter lower-case codes (ind, usa, gbr); devices are DESKTOP, MOBILE, TABLET.",
      inputSchema: {
        site,
        start_date: isoDate.optional(),
        end_date: isoDate.optional(),
        days: z.number().int().min(1).max(500).default(28).describe("Used when start_date is left out"),
        dimensions: z.array(z.enum(GSC_DIMENSIONS)).max(6).default(["query"]).describe("Empty for site totals"),
        filters: z
          .array(
            z.object({
              dimension: z.enum(["query", "page", "country", "device", "searchAppearance"]),
              operator: z.enum(GSC_OPERATORS).default("equals"),
              expression: z.string().min(1).max(4096),
            }),
          )
          .max(10)
          .default([]),
        search_type: z.enum(GSC_SEARCH_TYPES).default("web"),
        row_limit: z.number().int().min(1).max(25000).default(100),
        start_row: z.number().int().min(0).default(0),
        data_state: z.enum(["final", "all"]).default("all").describe("all includes the fresh last days; final only settled data"),
        aggregation_type: z.enum(["auto", "byPage", "byProperty"]).optional(),
      },
      annotations: GOOGLE_READ,
    },
    guard(async (a) => {
      const range = searchConsoleRange(a.start_date, a.end_date, a.days);
      return gsc(a.site, { ...a, start_date: range.start, end_date: range.end }, (c) =>
        searchAnalytics(c, {
          site: a.site,
          startDate: range.start,
          endDate: range.end,
          dimensions: a.dimensions,
          filters: a.filters,
          searchType: a.search_type,
          rowLimit: a.row_limit,
          startRow: a.start_row,
          dataState: a.data_state,
          aggregationType: a.aggregation_type,
        }),
      );
    }),
  );
  server.registerTool(
    "gsc_list_sites",
    {
      title: "Search Console properties",
      description: "The Search Console properties the service account can see, which of them these tools read, and any that still need the service account added.",
      inputSchema: {},
      annotations: GOOGLE_READ,
    },
    guard(async () => gsc("sites", {}, (c) => listSites(c, sites))),
  );
  server.registerTool(
    "gsc_list_sitemaps",
    { title: "Search Console sitemaps", description: "Sitemaps submitted for a property, with last read date, pending state, warnings, errors and URL counts.", inputSchema: { site }, annotations: GOOGLE_READ },
    guard(async (a) => gsc(a.site, a, (c) => listSitemaps(c, a.site))),
  );
  server.registerTool(
    "gsc_inspect_url",
    {
      title: "Inspect a URL in Search Console",
      description:
        "Google's index status for one page: whether it's indexed, the canonical Google chose, last crawl, robots and fetch state, mobile usability and rich results. " +
        "Google allows about 2,000 inspections a day per property.",
      inputSchema: { url: z.string().url().max(2000), site: z.enum(sites as [string, ...string[]]).optional().describe("Left out, the property the URL belongs to") },
      annotations: GOOGLE_READ,
    },
    guard(async (a) => {
      const target = a.site ?? sites.find((s) => urlBelongsTo(a.url, s));
      if (!target || !urlBelongsTo(a.url, target)) throw new Error(`${a.url} isn't a page of ${a.site ?? sites.join(" or ")}.`);
      return gsc(target, { url: a.url }, (c) => inspectUrl(c, target, a.url));
    }),
  );

  server.registerTool(
    "gsc_inspect_urls",
    {
      title: "Inspect several URLs in Search Console",
      description:
        "Index status for up to 20 pages at once (indexed or not, Google's canonical, last crawl, coverage state), one row per page. Each page counts against Google's 2,000 inspections a day per property.",
      inputSchema: { urls: z.array(z.string().url().max(2000)).min(1).max(20), site: z.enum(sites as [string, ...string[]]).optional() },
      annotations: GOOGLE_READ,
    },
    guard(async (a) => {
      const target = a.site ?? sites.find((s) => urlBelongsTo(a.urls[0], s));
      if (!target) throw new Error(`${a.urls[0]} isn't a page of ${sites.join(" or ")}.`);
      const outside = a.urls.filter((u) => !urlBelongsTo(u, target));
      if (outside.length) throw new Error(`Not pages of ${target}: ${outside.join(", ")}.`);
      return gsc(target, { urls: a.urls }, async (c) => {
        const rows = [];
        for (const url of a.urls) {
          const r = (await inspectUrl(c, target, url).catch((e: unknown) => ({ url, error: e instanceof Error ? e.message : String(e) }))) as Record<string, any>;
          const idx = r.indexStatusResult ?? {};
          rows.push(
            r.error
              ? { url, error: r.error }
              : { url, verdict: idx.verdict ?? null, coverage: idx.coverageState ?? null, indexing: idx.indexingState ?? null, last_crawl: idx.lastCrawlTime ?? null, google_canonical: idx.googleCanonical ?? null, user_canonical: idx.userCanonical ?? null, robots: idx.robotsTxtState ?? null, page_fetch: idx.pageFetchState ?? null },
          );
        }
        return { site: target, inspected: rows.length, pages: rows };
      });
    }),
  );

  // ---------- Google Analytics 4 ----------
  const filters = z
    .array(
      z.object({
        dimension: fieldName,
        match: z.enum(GA_MATCH_TYPES).default("EXACT"),
        value: z.string().min(1).max(1000),
        exclude: z.boolean().default(false),
        case_sensitive: z.boolean().default(false),
      }),
    )
    .max(10)
    .default([])
    .describe("Dimension filters, all of which must match");

  server.registerTool(
    "ga_run_report",
    {
      title: "Google Analytics report",
      description:
        "A GA4 report for the account's GA4 property: any dimensions (e.g. date, pagePath, landingPage, sessionSource, sessionDefaultChannelGroup, country, deviceCategory, eventName) " +
        "and metrics (e.g. sessions, totalUsers, screenPageViews, engagementRate, keyEvents, eventCount). Use ga_list_fields for every name, custom ones included. " +
        "Dates take YYYY-MM-DD, today, yesterday or NdaysAgo. Add compare_* dates to get a dateRange column for both periods.",
      inputSchema: {
        start_date: gaDate.default("28daysAgo"),
        end_date: gaDate.default("yesterday"),
        compare_start_date: gaDate.optional(),
        compare_end_date: gaDate.optional(),
        dimensions: z.array(fieldName).max(9).default([]),
        metrics: z.array(fieldName).min(1).max(10).default(["sessions", "totalUsers", "keyEvents"]),
        filters,
        order_by: z.object({ field: fieldName, desc: z.boolean().default(true) }).optional().describe("A metric or dimension in this report"),
        limit: z.number().int().min(1).max(10000).default(100),
        offset: z.number().int().min(0).default(0),
      },
      annotations: GOOGLE_READ,
    },
    guard(async (a) => {
      if (!!a.compare_start_date !== !!a.compare_end_date) throw new Error("Give both compare_start_date and compare_end_date, or neither.");
      const dateRanges = a.compare_start_date
        ? [
            { startDate: a.start_date, endDate: a.end_date, name: "current" },
            { startDate: a.compare_start_date, endDate: a.compare_end_date!, name: "previous" },
          ]
        : [{ startDate: a.start_date, endDate: a.end_date }];
      return ga(a, (c, id) =>
        runReport(c, id, { dateRanges, dimensions: a.dimensions, metrics: a.metrics, filters: a.filters, orderBy: a.order_by, limit: a.limit, offset: a.offset }),
      );
    }),
  );
  server.registerTool(
    "ga_key_events",
    {
      title: "Google Analytics key events (leads)",
      description:
        "Which events are counted as key events (conversions, such as lead forms) and how many there were, optionally split by one dimension such as sessionSource, landingPage or sessionDefaultChannelGroup.",
      inputSchema: {
        start_date: gaDate.default("28daysAgo"),
        end_date: gaDate.default("yesterday"),
        by: fieldName.optional().describe("One more dimension to split by"),
        limit: z.number().int().min(1).max(10000).default(100),
      },
      annotations: GOOGLE_READ,
    },
    guard(async (a) =>
      ga(a, (c, id) =>
        runReport(c, id, {
          dateRanges: [{ startDate: a.start_date, endDate: a.end_date }],
          dimensions: a.by ? ["eventName", a.by] : ["eventName"],
          metrics: ["keyEvents", "eventCount"],
          filters: [],
          positiveMetric: "keyEvents",
          orderBy: { field: "keyEvents", desc: true },
          limit: a.limit,
          offset: 0,
        }),
      ),
    ),
  );
  server.registerTool(
    "ga_realtime",
    {
      title: "Google Analytics realtime",
      description: "Activity in the last 30 minutes, e.g. activeUsers by unifiedScreenName, country, deviceCategory or eventName.",
      inputSchema: { dimensions: z.array(fieldName).max(4).default([]), metrics: z.array(fieldName).min(1).max(5).default(["activeUsers"]), limit: z.number().int().min(1).max(1000).default(50) },
      annotations: GOOGLE_READ,
    },
    guard(async (a) => ga(a, (c, id) => runRealtime(c, id, a))),
  );
  server.registerTool(
    "ga_list_fields",
    {
      title: "Google Analytics dimensions and metrics",
      description: "The dimension and metric names this GA4 property accepts, custom ones included. Filter with q (matches name, label or category).",
      inputSchema: { q: z.string().max(100).optional(), kind: z.enum(["dimensions", "metrics"]).optional() },
      annotations: GOOGLE_READ,
    },
    guard(async (a) => ga(a, (c, id) => listFields(c, id, a.q, a.kind))),
  );
  // ---------- More GA4: pivots, funnels, compatibility, properties ----------
  server.registerTool(
    "ga_pivot_report",
    {
      title: "Google Analytics pivot table",
      description:
        "A GA4 pivot table: rows split by some dimensions and columns by others (e.g. rows landingPage, columns deviceCategory, metric sessions), like a spreadsheet pivot. " +
        "Rows are ordered by the first metric. Dates take YYYY-MM-DD, today, yesterday or NdaysAgo.",
      inputSchema: {
        start_date: gaDate.default("28daysAgo"),
        end_date: gaDate.default("yesterday"),
        row_dimensions: z.array(fieldName).min(1).max(3),
        column_dimensions: z.array(fieldName).min(1).max(2),
        metrics: z.array(fieldName).min(1).max(5).default(["sessions"]),
        filters,
        row_limit: z.number().int().min(1).max(1000).default(25),
        column_limit: z.number().int().min(1).max(50).default(10),
      },
      annotations: GOOGLE_READ,
    },
    guard(async (a) =>
      ga(a, (c, id) =>
        runPivot(c, id, {
          dateRanges: [{ startDate: a.start_date, endDate: a.end_date }],
          rows: a.row_dimensions,
          columns: a.column_dimensions,
          metrics: a.metrics,
          filters: a.filters,
          rowLimit: a.row_limit,
          columnLimit: a.column_limit,
        }),
      ),
    ),
  );
  server.registerTool(
    "ga_funnel_report",
    {
      title: "Google Analytics funnel",
      description:
        "How many users reach each step of a funnel and where they drop off: steps are events (event_name, e.g. form_start, generate_lead) or pages (page_path, e.g. /contact), in order. " +
        "A closed funnel (the default) counts users only from step 1; an open one lets them join at any step. Optionally split by one dimension (e.g. deviceCategory). Uses GA's funnel API, which Google still marks alpha.",
      inputSchema: {
        start_date: gaDate.default("28daysAgo"),
        end_date: gaDate.default("yesterday"),
        steps: z
          .array(z.object({ name: z.string().min(1).max(100), event_name: fieldName.optional(), page_path: z.string().min(1).max(500).optional(), match: z.enum(GA_MATCH_TYPES).default("BEGINS_WITH") }).refine((s) => !!s.event_name !== !!s.page_path, "Each step has an event_name or a page_path"))
          .min(2)
          .max(10),
        open_funnel: z.boolean().default(false),
        breakdown: fieldName.optional(),
      },
      annotations: GOOGLE_READ,
    },
    guard(async (a) => ga(a, (c, id) => runFunnel(c, id, { dateRanges: [{ startDate: a.start_date, endDate: a.end_date }], steps: a.steps, open: a.open_funnel, breakdown: a.breakdown }))),
  );
  server.registerTool(
    "ga_check_compatibility",
    {
      title: "Check GA4 dimensions and metrics go together",
      description: "Before a report, checks whether the given dimensions and metrics can be used together in this property, and names the ones that can't.",
      inputSchema: { dimensions: z.array(fieldName).max(9).default([]), metrics: z.array(fieldName).max(10).default([]) },
      annotations: GOOGLE_READ,
    },
    guard(async (a) => ga(a, (c, id) => checkCompatibility(c, id, a.dimensions, a.metrics))),
  );
  server.registerTool(
    "ga_list_properties",
    {
      title: "Google Analytics accounts and properties",
      description:
        "Every GA4 account and property the connected Google account can read, with the numeric property ids (the one to enter on the settings page). Uses the Google Analytics Admin API, which must be enabled in the app's Google Cloud project.",
      inputSchema: {},
      annotations: GOOGLE_READ,
    },
    guard(async () => read("searchConsole", { resource: "analytics", target: "accounts", params: {} }, (c) => listProperties(c))),
  );
  server.registerTool(
    "ga_property_details",
    {
      title: "Google Analytics property settings",
      description:
        "The connected GA4 property's settings: name, time zone, currency and industry, its data streams (web URLs and measurement ids), which events are key events, and its custom dimensions and metrics. " +
        "Uses the Google Analytics Admin API (enabled in the app's Google Cloud project). Read only.",
      inputSchema: {},
      annotations: GOOGLE_READ,
    },
    guard(async () => ga({}, (c, id) => propertyDetails(c, id))),
  );
}
