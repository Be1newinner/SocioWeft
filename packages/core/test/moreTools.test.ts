import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { readDataForSeoConfig } from "../src/dataforseo/client.js";
import type { FetchLike } from "../src/gate.js";
import { GOOGLE_SCOPES, GoogleAccountAuth, GoogleClient } from "../src/google/auth.js";
import { funnelBody } from "../src/google/analytics.js";
import { readGoogleConfig } from "../src/google/config.js";
import { readSeoConfig } from "../src/seo/config.js";
import { buildServer, type Deps } from "../src/tools.js";
import { FetchGate } from "./fetchGate.js";

type Call = { method: string; url: URL; body?: any; headers: Record<string, string> };
type Logged = { resource: string; outcome: string; target: string };
const NOW = Date.parse("2026-12-16T12:00:00Z");

const dfsOk = (result: unknown[], cost = 0.01) => ({ status_code: 20000, cost, tasks: [{ status_code: 20000, result }] });

/** Google, Bing, CrUX, DataForSEO and the gate, faked. */
function fakeWorld(calls: Call[], log: Logged[]): FetchLike {
  return async (input, init) => {
    const url = new URL(input);
    const method = init?.method ?? "GET";
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const raw = init?.body ? String(init.body) : undefined;
    let body: any = raw;
    try {
      body = raw ? JSON.parse(raw) : undefined;
    } catch {
      // form body
    }
    const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
    if (url.hostname === "admin.example.com") {
      log.push(body);
      return json({ ok: true });
    }
    calls.push({ method, url, body, headers });
    if (url.href === "https://oauth2.googleapis.com/token") return json({ access_token: "ya29.test", expires_in: 3599, scope: GOOGLE_SCOPES.join(" ") });
    if (url.hostname === "analyticsdata.googleapis.com") {
      if (url.pathname.endsWith(":runPivotReport"))
        return json({ dimensionHeaders: [{ name: "landingPage" }, { name: "deviceCategory" }], metricHeaders: [{ name: "sessions", type: "TYPE_INTEGER" }], rows: [{ dimensionValues: [{ value: "/" }, { value: "mobile" }], metricValues: [{ value: "9" }] }] });
      if (url.pathname.endsWith(":checkCompatibility"))
        return json({ dimensionCompatibilities: [{ dimensionMetadata: { apiName: "pagePath" }, compatibility: "COMPATIBLE" }], metricCompatibilities: [{ metricMetadata: { apiName: "itemRevenue" }, compatibility: "INCOMPATIBLE" }] });
      if (url.pathname.endsWith(":runFunnelReport"))
        return json({ funnelTable: { dimensionHeaders: [{ name: "funnelStepName" }], metricHeaders: [{ name: "activeUsers", type: "TYPE_INTEGER" }], rows: [{ dimensionValues: [{ value: "1. Visit" }], metricValues: [{ value: "100" }] }] } });
    }
    if (url.hostname === "analyticsadmin.googleapis.com") {
      if (url.pathname === "/v1beta/accountSummaries") return json({ accountSummaries: [{ account: "accounts/1", displayName: "Acme", propertySummaries: [{ property: "properties/123456789", displayName: "Site" }] }] });
      if (url.pathname.endsWith("/keyEvents")) return json({ error: { message: "Admin API has not been used" } }, 403);
      if (url.pathname.endsWith("/dataStreams")) return json({ dataStreams: [{ type: "WEB_DATA_STREAM" }] });
      if (url.pathname.endsWith("/customDimensions")) return json({});
      if (url.pathname.endsWith("/customMetrics")) return json({ customMetrics: [] });
      return json({ name: "properties/123456789", timeZone: "Asia/Calcutta" });
    }
    if (url.pathname === "/v1/urlInspection/index:inspect") return json({ inspectionResult: { indexStatusResult: { verdict: body.inspectionUrl.endsWith("/a") ? "PASS" : "NEUTRAL", coverageState: "x" } } });
    if (url.hostname === "ssl.bing.com") {
      const m = url.pathname.split("/").pop();
      if (m === "GetUrlInfo") return json({ d: { Url: url.searchParams.get("url"), HttpStatus: 200, LastCrawledDate: "/Date(1765497600000-0800)/" } });
      if (m === "GetUrlTrafficInfo") return json({ d: { Clicks: 4, Impressions: 50 } });
      if (m === "GetQueryPageStats") return json({ d: [{ Query: "https://www.shipsar.com/a", Date: "/Date(1796083200000)/", Clicks: 2, Impressions: 20 }] });
      if (m === "GetKeywordStats") return json({ d: [{ Query: "app", Impressions: 100, Date: "/Date(1765497600000)/" }] });
      if (m === "GetRelatedKeywords") return json({ d: [{ Query: "app cost", Impressions: 10, BroadImpressions: 30 }, { Query: "app dev", Impressions: 40 }] });
      if (m === "GetFeeds") return json({ d: [{ Url: "https://www.shipsar.com/sitemap.xml", Status: "Success" }] });
      if (m === "GetUrlSubmissionQuota") return json({ d: { DailyQuota: 100, MonthlyQuota: 2800 } });
      if (m === "SubmitUrlBatch" || m === "SubmitFeed") return json({ d: null });
      return json({ d: [] });
    }
    if (url.hostname === "chromeuxreport.googleapis.com") {
      if (body.url === "https://www.shipsar.com/rare") return json({ error: { message: "chrome ux report data not found" } }, 404);
      return json({
        record: {
          metrics: { largest_contentful_paint: { percentilesTimeseries: { p75s: [2400, 2600] } }, cumulative_layout_shift: { percentilesTimeseries: { p75s: ["0.05", null] } } },
          collectionPeriods: [{ firstDate: { year: 2026, month: 11, day: 1 }, lastDate: { year: 2026, month: 11, day: 28 } }, { firstDate: { year: 2026, month: 11, day: 8 }, lastDate: { year: 2026, month: 12, day: 5 } }],
        },
      });
    }
    if (url.hostname === "api.dataforseo.com") {
      const task = body?.[0] ?? {};
      switch (url.pathname.replace("/v3", "")) {
        case "/dataforseo_labs/google/bulk_keyword_difficulty/live":
          return json(dfsOk([{ items: [{ keyword: "a", keyword_difficulty: 10 }, { keyword: "b", keyword_difficulty: 70 }] }]));
        case "/dataforseo_labs/google/domain_rank_overview/live":
          return json(dfsOk([{ items: [{ metrics: { organic: { count: 40, pos_1: 2, pos_2_3: 3, pos_4_10: 5, pos_21_30: 4, pos_91_100: 1, etv: 120.5 } } }] }]));
        case "/dataforseo_labs/google/historical_rank_overview/live":
          return json(dfsOk([{ items: [{ year: 2026, month: 11, metrics: { organic: { count: 38 } } }, { year: 2026, month: 10, metrics: { organic: { count: 30 } } }] }], 0.02));
        case "/dataforseo_labs/google/domain_intersection/live":
          return json(
            dfsOk([{ total_count: 1, items: [{ keyword_data: { keyword: "app cost", keyword_info: { search_volume: 900 } }, first_domain_serp_element: { rank_group: 3, url: `https://${task.target1}/cost` }, second_domain_serp_element: null }] }]),
          );
        case "/keywords_data/google_trends/explore/live":
          return json(dfsOk([{ items: [{ type: "google_trends_graph", averages: [40, 12], data: [{ date_from: "2026-01-01", date_to: "2026-01-07", values: [50, 10] }] }] }]));
        case "/on_page/instant_pages":
          return json(dfsOk([{ items: [{ status_code: 200, onpage_score: 88.5, meta: { title: "Home", htags: { h1: ["Hi"] } }, checks: { is_https: true, no_h1_tag: false, no_image_alt: true, has_meta_description: false } }] }], 0.000125));
        case "/backlinks/referring_domains/live":
          return json(dfsOk([{ total_count: 1, items: [{ domain: "news.in", rank: 50, backlinks: 3 }] }], 0.02));
      }
    }
    return json({ error: { message: `unexpected ${method} ${url.href}` } }, 404);
  };
}

async function connect(calls: Call[], log: Logged[], parts: (keyof Deps)[]) {
  const f = fakeWorld(calls, log);
  const deps: Deps = { gate: new FetchGate(f) };
  if (parts.includes("google")) {
    const config = readGoogleConfig({ GOOGLE_OAUTH_CLIENT_ID: "id", GOOGLE_OAUTH_CLIENT_SECRET: "s", GOOGLE_OAUTH_REFRESH_TOKEN: "r", GA4_PROPERTY_ID: "123456789", GSC_SITES: "sc-domain:shipsar.com" });
    deps.google = { config, oauthClient: new GoogleClient(new GoogleAccountAuth(config.oauthAccount!, f), f) };
  }
  deps.seo = { config: readSeoConfig({ BING_WEBMASTER_API_KEY: "bing-key", PAGESPEED_API_KEY: "psi-key" }), http: { fetch: f, now: () => NOW } };
  deps.dataforseo = { config: readDataForSeoConfig({ DATAFORSEO_LOGIN: "l", DATAFORSEO_PASSWORD: "p" }), http: { fetch: f, now: () => NOW } };
  const server = buildServer(deps);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

const text = (r: unknown) => (r as { content: { text: string }[] }).content[0].text;
const out = (r: unknown) => JSON.parse(text(r));

describe("more Google tools", () => {
  it("runs pivots, funnels and compatibility checks on the property", async () => {
    const calls: Call[] = [];
    const client = await connect(calls, [], ["google"]);
    const pivot = out(await client.callTool({ name: "ga_pivot_report", arguments: { row_dimensions: ["landingPage"], column_dimensions: ["deviceCategory"] } }));
    expect(pivot.rows).toEqual([{ landingPage: "/", deviceCategory: "mobile", sessions: 9 }]);
    const pv = calls.find((c) => c.url.pathname.endsWith(":runPivotReport"))!;
    expect(pv.body.pivots).toHaveLength(2);
    const funnel = out(await client.callTool({ name: "ga_funnel_report", arguments: { steps: [{ name: "Visit", page_path: "/" }, { name: "Lead", event_name: "generate_lead" }] } }));
    expect(funnel.rows).toEqual([{ funnelStepName: "1. Visit", activeUsers: 100 }]);
    expect(calls.find((c) => c.url.pathname.endsWith(":runFunnelReport"))!.url.href).toContain("/v1alpha/properties/123456789");
    const compat = out(await client.callTool({ name: "ga_check_compatibility", arguments: { dimensions: ["pagePath"], metrics: ["itemRevenue"] } }));
    expect(compat).toMatchObject({ compatible: false, incompatible_metrics: ["itemRevenue"], incompatible_dimensions: [] });
    expect((await client.callTool({ name: "ga_funnel_report", arguments: { steps: [{ name: "x", page_path: "/", event_name: "y" }, { name: "z", event_name: "q" }] } })).isError).toBe(true);
  });

  it("builds funnel steps from events or page paths", () => {
    const b = funnelBody({ dateRanges: [], steps: [{ name: "a", event_name: "form_start" }, { name: "b", page_path: "/thanks", match: "EXACT" }], open: true });
    expect(b.funnel.steps[1].filterExpression).toEqual({ funnelFieldFilter: { fieldName: "pagePath", stringFilter: { matchType: "EXACT", value: "/thanks" } } });
    expect(b.funnel.isOpenFunnel).toBe(true);
  });

  it("lists properties and reads property settings, keeping each part's error to itself", async () => {
    const client = await connect([], [], ["google"]);
    expect(out(await client.callTool({ name: "ga_list_properties", arguments: {} })).accounts).toEqual([{ account: "1", account_name: "Acme", properties: [{ property_id: "123456789", name: "Site" }] }]);
    const d = out(await client.callTool({ name: "ga_property_details", arguments: {} }));
    expect(d.settings).toMatchObject({ timeZone: "Asia/Calcutta" });
    expect(d.data_streams).toEqual([{ type: "WEB_DATA_STREAM" }]);
    expect(d.key_events.error).toMatch(/Admin API/);
    expect(d.custom_dimensions).toEqual([]);
  });

  it("inspects several URLs and refuses other sites", async () => {
    const client = await connect([], [], ["google"]);
    const r = out(await client.callTool({ name: "gsc_inspect_urls", arguments: { urls: ["https://www.shipsar.com/a", "https://www.shipsar.com/b"] } }));
    expect(r.pages.map((p: { verdict: string }) => p.verdict)).toEqual(["PASS", "NEUTRAL"]);
    expect((await client.callTool({ name: "gsc_inspect_urls", arguments: { urls: ["https://www.shipsar.com/a", "https://evil.com/x"] } })).isError).toBe(true);
  });
});

describe("more Bing tools and the Chrome UX Report", () => {
  it("reads a URL's index status, query drill-down, keywords and sitemaps", async () => {
    const calls: Call[] = [];
    const client = await connect(calls, [], []);
    const info = out(await client.callTool({ name: "bing_url_info", arguments: { url: "/services" } }));
    expect(info).toMatchObject({ url: "https://www.shipsar.com/services", index: { HttpStatus: 200, LastCrawledDate: "2025-12-12" }, traffic: { Clicks: 4 } });
    const q = out(await client.callTool({ name: "bing_query_details", arguments: { query: "app", days: 180 } }));
    expect(q.rows[0]).toMatchObject({ page: "https://www.shipsar.com/a", clicks: 2 });
    const kw = out(await client.callTool({ name: "bing_keyword_research", arguments: { keyword: "app" } }));
    expect(kw.related.map((r: { keyword: string }) => r.keyword)).toEqual(["app dev", "app cost"]);
    expect(out(await client.callTool({ name: "bing_sitemaps", arguments: {} })).sitemaps[0].Status).toBe("Success");
    expect(calls.every((c) => c.method === "GET")).toBe(true);
    expect(JSON.stringify(calls.map((c) => c.url.href))).not.toContain("bing-key\"");
  });

  it("submits URLs and sitemaps to Bing only after a dry run is turned off", async () => {
    const calls: Call[] = [];
    const log: Logged[] = [];
    const client = await connect(calls, log, []);
    const dry = out(await client.callTool({ name: "bing_submit_urls", arguments: { urls: ["/a", "https://evil.com/x"] } }));
    expect(dry).toMatchObject({ dry_run: true, urls: ["https://www.shipsar.com/a"], quota: { DailyQuota: 100 } });
    expect(dry.refused).toHaveLength(1);
    expect(calls.some((c) => c.method === "POST")).toBe(false);
    await client.callTool({ name: "bing_submit_urls", arguments: { urls: ["/a"], dry_run: false } });
    const post = calls.find((c) => c.method === "POST")!;
    expect(post.url.pathname).toBe("/webmaster/api.svc/json/SubmitUrlBatch");
    expect(post.body).toEqual({ siteUrl: "https://www.shipsar.com/", urlList: ["https://www.shipsar.com/a"] });
    await client.callTool({ name: "bing_submit_sitemap", arguments: { sitemap_url: "/sitemap.xml", dry_run: false } });
    expect(calls.at(-1)!.body).toEqual({ siteUrl: "https://www.shipsar.com/", feedUrl: "https://www.shipsar.com/sitemap.xml" });
    expect(log.map((l) => l.outcome)).toEqual(["dry_run", "applied", "applied"]);
  });

  it("reads Core Web Vitals history, and says when Chrome has too little data", async () => {
    const calls: Call[] = [];
    const client = await connect(calls, [], []);
    const r = out(await client.callTool({ name: "crux_history", arguments: {} }));
    expect(r.target).toBe("https://www.shipsar.com");
    expect(r.periods).toEqual([{ from: "2026-11-01", to: "2026-11-28" }, { from: "2026-11-08", to: "2026-12-05" }]);
    expect(r.p75_by_period).toEqual({ lcp_ms: [2400, 2600], cls: [0.05, null] });
    expect(calls[0].body).toMatchObject({ origin: "https://www.shipsar.com", formFactor: "PHONE" });
    expect(text(await client.callTool({ name: "crux_history", arguments: {} }))).not.toContain("psi-key");
    expect(out(await client.callTool({ name: "crux_history", arguments: { url: "https://www.shipsar.com/rare" } })).data).toBeNull();
  });
});

describe("more DataForSEO tools", () => {
  it("reads difficulty, a domain overview with history, a keyword gap and trends, each with its cost", async () => {
    const calls: Call[] = [];
    const client = await connect(calls, [], []);
    const kd = out(await client.callTool({ name: "keyword_difficulty", arguments: { keywords: ["A", "b"] } }));
    expect(kd.keywords).toEqual([{ keyword: "b", keyword_difficulty: 70 }, { keyword: "a", keyword_difficulty: 10 }]);
    const ov = out(await client.callTool({ name: "domain_overview", arguments: { history: true } }));
    expect(ov).toMatchObject({ domain: "shipsar.com", cost_usd: 0.03, organic: { keywords: 40, pos_1: 2, pos_21_100: 5, est_traffic: 120.5 } });
    expect(ov.history.map((h: { month: string }) => h.month)).toEqual(["2026-10", "2026-11"]);
    const gap = out(await client.callTool({ name: "keyword_gap", arguments: { competitor: "https://www.rival.in/" } }));
    expect(gap.keywords[0]).toMatchObject({ keyword: "app cost", search_volume: 900, competitor_position: 3, competitor_url: "https://rival.in/cost" });
    const gapCall = calls.find((c) => c.url.pathname.endsWith("/domain_intersection/live"))!;
    expect(gapCall.body[0]).toMatchObject({ target1: "rival.in", target2: "shipsar.com", intersections: false });
    const tr = out(await client.callTool({ name: "google_trends", arguments: { keywords: ["app", "web"] } }));
    expect(tr.points).toEqual([{ from: "2026-01-01", to: "2026-01-07", app: 50, web: 10 }]);
  });

  it("audits one page and lists referring domains", async () => {
    const client = await connect([], [], []);
    const p = out(await client.callTool({ name: "page_audit", arguments: { url: "https://rival.in/" } }));
    expect(p).toMatchObject({ onpage_score: 88.5, title: "Home", failed_checks: ["no_image_alt", "has_meta_description"] });
    const rd = out(await client.callTool({ name: "backlinks_list", arguments: { view: "referring_domains" } }));
    expect(rd.referring_domains[0]).toMatchObject({ domain: "news.in", rank: 50 });
  });
});

describe("the landing page's tool list", () => {
  it("names every registered tool exactly once", async () => {
    const { SERVICES } = await import("../src/dashboard/landing.js");
    const client = await connect([], [], ["google"]);
    const registered = (await client.listTools()).tools.map((t) => t.name).sort();
    const listed = SERVICES.flatMap((s) => s.tools).sort();
    expect(listed).toEqual(registered);
  });
});
