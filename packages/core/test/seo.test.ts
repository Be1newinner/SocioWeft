import { describe, expect, it, beforeEach } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { FetchLike } from "../src/gate.js";
import { FetchGate } from "./fetchGate.js";
import { aggregateSearchRows, bingDate, crawlIssueNames } from "../src/seo/bing.js";
import { resetBingTokenCache } from "../src/seo/bingAuth.js";
import { DEFAULT_INDEXNOW_KEY, readSeoConfig } from "../src/seo/config.js";
import { AUDIT_DEFAULTS, SiteAuditor, type AuditOptions } from "../src/seo/audit.js";
import { attributes, readPage, sitemapLocs } from "../src/seo/html.js";
import { siteUrls } from "../src/seo/indexnow.js";
import { summarizePageSpeed } from "../src/seo/pagespeed.js";
import { buildServer } from "../src/tools.js";

type Call = { method: string; url: URL; body?: unknown; headers: Record<string, string> };

const NOW = Date.parse("2026-12-16T12:00:00Z");
const bingDay = (iso: string) => `/Date(${Date.parse(iso)}-0800)/`;

const page = (o: { title?: string; desc?: string; canonical?: string; schema?: boolean; robots?: string; links?: string[]; h1?: number }) => `<!DOCTYPE html><html><head>
${o.title === undefined ? "" : `<title>${o.title}</title>`}
${o.desc === undefined ? "" : `<meta name="description" content="${o.desc}">`}
${o.canonical === undefined ? "" : `<link rel="canonical" href="${o.canonical}">`}
${o.robots ? `<meta name="robots" content="${o.robots}">` : ""}
${o.schema === false ? "" : `<script type="application/ld+json">{"@context":"https://schema.org","@graph":[{"@type":"Organization"},{"@type":"BreadcrumbList"}]}</script>`}
</head><body><svg><title>icon</title></svg>${"<h1>Heading</h1>".repeat(o.h1 ?? 1)}
${(o.links ?? []).map((l) => `<a href="${l}">x</a>`).join("")}<img src="/a.png" alt="A"><img src="/b.png"></body></html>`;

const LONG_DESC = "Shipsar builds websites, apps and SaaS products for startups and businesses in Delhi, from ₹1 lakh, with clear timelines.";

/** The gate, Google PageSpeed, Bing, IndexNow and www.shipsar.com, faked. */
function fakeWorld(calls: Call[], { adminAllows = true, indexNowStatus = 200, keyFileLive = true, bingStatus = 200, bingTokenStatus = 200 } = {}): FetchLike {
  return async (input, init) => {
    const url = new URL(input);
    const method = init?.method ?? "GET";
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const raw = init?.body ? String(init.body) : undefined;
    let body: unknown = raw;
    try {
      body = raw ? JSON.parse(raw) : undefined;
    } catch {
      // not JSON
    }
    calls.push({ method, url, body, headers });
    const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
    const html = (h: string, status = 200, extra: Record<string, string> = {}) => new Response(h, { status, headers: { "content-type": "text/html; charset=utf-8", ...extra } });

    if (url.hostname === "admin.example.com") {
      if (!adminAllows) return json({ success: false, message: "MCP access is switched off in the admin panel (Settings > MCP)." }, 403);
      return json({ success: true, data: { allowed: true } });
    }
    if (url.hostname === "www.googleapis.com") {
      return json({
        loadingExperience: {
          overall_category: "AVERAGE",
          metrics: {
            LARGEST_CONTENTFUL_PAINT_MS: { percentile: 2900, category: "AVERAGE" },
            CUMULATIVE_LAYOUT_SHIFT_SCORE: { percentile: 5, category: "FAST" },
            INTERACTION_TO_NEXT_PAINT: { percentile: 180, category: "FAST" },
          },
        },
        originLoadingExperience: { metrics: {} },
        lighthouseResult: {
          finalDisplayedUrl: url.searchParams.get("url"),
          categories: { performance: { score: url.searchParams.get("strategy") === "mobile" ? 0.62 : 0.91 }, seo: { score: 0.92, auditRefs: [{ id: "meta-description" }, { id: "image-alt" }] } },
          audits: {
            "largest-contentful-paint": { numericValue: 4123.4 },
            "cumulative-layout-shift": { numericValue: 0.0432 },
            "render-blocking-resources": { title: "Eliminate render-blocking resources", score: 0.3, details: { type: "opportunity", overallSavingsMs: 850 } },
            "unused-javascript": { title: "Reduce unused JavaScript", score: 0.5, details: { type: "opportunity", overallSavingsMs: 1200, overallSavingsBytes: 90000 } },
            "uses-http2": { title: "Fine", score: 1, details: { type: "opportunity", overallSavingsMs: 0 } },
            "meta-description": { title: "Document has a meta description", score: 1 },
            "image-alt": { title: "Image elements do not have [alt] attributes", score: 0, scoreDisplayMode: "binary" },
          },
        },
      });
    }
    if (url.hostname === "www.bing.com" && url.pathname === "/webmasters/oauth/token") {
      if (bingTokenStatus !== 200) return json({ error: "invalid_grant", error_description: "Refresh token does not match client." }, bingTokenStatus);
      return json({ access_token: "bing-access-token", token_type: "Bearer", expires_in: 3599, refresh_token: "rotated-refresh-token" });
    }
    if (url.hostname === "ssl.bing.com" || url.hostname === "www.bing.com") {
      if (url.hostname === "www.bing.com" && (init?.headers as Record<string, string>)?.authorization !== "Bearer bing-access-token") return json({ Message: "Unauthorized" }, 401);
      if (bingStatus !== 200) return json({ ErrorCode: 3, Message: "NotAuthorized" }, bingStatus);
      const m = url.pathname.split("/").pop();
      if (m === "GetQueryStats")
        return json({
          d: [
            { __type: "QueryStats", Query: "web development company delhi", Date: bingDay("2026-12-01"), Impressions: 100, Clicks: 2, AvgImpressionPosition: 9, AvgClickPosition: 4 },
            { Query: "web development company delhi", Date: bingDay("2026-12-08"), Impressions: 300, Clicks: 1, AvgImpressionPosition: 5, AvgClickPosition: 2 },
            { Query: "shipsar", Date: bingDay("2026-12-08"), Impressions: 50, Clicks: 20, AvgImpressionPosition: 1, AvgClickPosition: 1 },
            { Query: "old query", Date: bingDay("2026-01-01"), Impressions: 999, Clicks: 9, AvgImpressionPosition: 3, AvgClickPosition: 3 },
          ],
        });
      if (m === "GetRankAndTrafficStats") return json({ d: [{ Date: bingDay("2026-12-10"), Clicks: 3, Impressions: 70 }, { Date: bingDay("2026-12-09"), Clicks: 1, Impressions: 30 }] });
      if (m === "GetCrawlIssues") return json({ d: [{ Url: "https://www.shipsar.com/old", HttpCode: 404, Issues: 4, InLinks: 3 }, { Url: "http://shipsar.com/", HttpCode: 301, Issues: 1 | 16, InLinks: 0 }] });
      if (m === "GetCrawlStats") return json({ d: [{ Date: bingDay("2026-12-14"), CrawledPages: 40, CrawlErrors: 1, InIndex: 30 }, { Date: bingDay("2026-10-01"), CrawledPages: 1 }] });
      if (m === "GetUserSites") return json({ d: [{ Url: "https://www.shipsar.com/", IsVerified: true }] });
      return json({ Message: "unknown" }, 400);
    }
    if (url.hostname === "api.indexnow.org") return new Response("", { status: indexNowStatus });
    if (url.hostname === "shipsar.com") return new Response(null, { status: 308, headers: { location: `https://www.shipsar.com${url.pathname}` } });
    if (url.hostname === "www.shipsar.com") {
      if (url.pathname === `/${DEFAULT_INDEXNOW_KEY}.txt`) return keyFileLive ? new Response(DEFAULT_INDEXNOW_KEY, { status: 200, headers: { "content-type": "text/plain" } }) : html("not found", 404);
      if (url.pathname === "/sitemap.xml")
        return new Response(
          `<?xml version="1.0"?><urlset><url><loc>https://www.shipsar.com/</loc></url><url><loc>https://www.shipsar.com/services/web-development</loc></url>` +
            `<url><loc>https://www.shipsar.com/insights/a</loc></url><url><loc>https://www.shipsar.com/insights/b</loc></url>` +
            `<url><loc>https://shipsar.in/old-page</loc></url><url><loc>https://www.shipsar.com/moved</loc></url><url><loc>https://www.shipsar.com/gone</loc></url></urlset>`,
          { status: 200, headers: { "content-type": "application/xml" } },
        );
      switch (url.pathname) {
        case "/":
          return html(page({ title: "Shipsar Developers | Web and App Development in Delhi", desc: LONG_DESC, canonical: "https://www.shipsar.com", links: ["/services/web-development", "/contact", "/broken-link", "https://shipsar.com/insights/a", "#top", "mailto:hi@shipsar.com"] }));
        case "/services/web-development":
          return html(page({ title: "Web Development Company in Delhi | Shipsar", desc: LONG_DESC, canonical: "https://www.shipsar.com/services/web-development", h1: 2 }));
        case "/insights/a":
          return html(page({ title: "Same Title For Two Posts Here", desc: "Short.", canonical: "https://shipsar.com/insights/a", schema: false }));
        case "/insights/b":
          return html(page({ title: "Same Title For Two Posts Here", canonical: "https://www.shipsar.com/insights/a", robots: "noindex, follow", h1: 0 }));
        case "/moved":
          return new Response(null, { status: 308, headers: { location: "/services/web-development" } });
        case "/gone":
          return html("gone", 404);
        case "/contact":
          return new Response(null, { status: method === "HEAD" ? 200 : 200, headers: { "content-type": "text/html" } });
        case "/broken-link":
          return html("", 404);
      }
      return html("", 404);
    }
    throw new Error(`unexpected call to ${url.href}`);
  };
}

async function connect(fetchImpl: FetchLike, env: NodeJS.ProcessEnv = { BING_WEBMASTER_API_KEY: "bing-secret-key", PAGESPEED_API_KEY: "psi-secret-key" }) {
  const gate = new FetchGate(fetchImpl);
  let t = NOW;
  const server = buildServer({ gate, seo: { config: readSeoConfig(env), http: { fetch: fetchImpl, now: () => (t += 10) } } });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

const text = (r: unknown) => (r as { content: { text: string }[] }).content[0].text;
const out = (r: unknown) => JSON.parse(text(r));
const adminCalls = (calls: Call[]) => calls.filter((c) => c.url.hostname === "admin.example.com");

describe("settings", () => {
  it("defaults to www.shipsar.com, both hosts, and the committed IndexNow key", () => {
    const c = readSeoConfig({});
    expect(c).toMatchObject({ siteOrigin: "https://www.shipsar.com", bingSiteUrl: "https://www.shipsar.com/", indexNowKey: DEFAULT_INDEXNOW_KEY });
    expect(c.siteHosts.sort()).toEqual(["shipsar.com", "www.shipsar.com"]);
    expect(c.bingKey).toBeUndefined();
    expect(() => readSeoConfig({ INDEXNOW_KEY: "bad key!" })).toThrow(/INDEXNOW_KEY/);
  });
});

describe("pagespeed_check", () => {
  let calls: Call[];
  beforeEach(() => (calls = []));

  it("asks the gate first, then runs mobile and desktop with the API key", async () => {
    const client = await connect(fakeWorld(calls));
    const r = out(await client.callTool({ name: "pagespeed_check", arguments: { url: "https://www.shipsar.com/" } }));
    expect(calls[0].url.pathname).toBe("/api/mcp/external");
    expect(calls[0].body).toMatchObject({ resource: "pagespeed", target: "https://www.shipsar.com/", outcome: "read" });
    expect(calls[0].headers["x-mcp-tool"]).toBe("pagespeed_check");
    const psi = calls.filter((c) => c.url.hostname === "www.googleapis.com");
    expect(psi.map((c) => c.url.searchParams.get("strategy")).sort()).toEqual(["desktop", "mobile"]);
    expect(psi[0].url.searchParams.get("key")).toBe("psi-secret-key");
    expect(psi[0].url.searchParams.getAll("category")).toEqual(["performance", "seo", "accessibility", "best-practices"]);

    const mobile = r.results.find((x: { strategy: string }) => x.strategy === "mobile");
    expect(mobile.scores.performance).toBe(62);
    expect(mobile.lab).toMatchObject({ lcp_ms: 4123, cls: 0.043 });
    expect(mobile.field_page).toEqual({
      overall: "AVERAGE",
      metrics: { lcp_ms: { p75: 2900, rating: "AVERAGE" }, cls: { p75: 0.05, rating: "FAST" }, inp_ms: { p75: 180, rating: "FAST" } },
    });
    expect(mobile.field_origin).toBeNull();
    expect(mobile.opportunities.map((o: { id: string }) => o.id)).toEqual(["unused-javascript", "render-blocking-resources"]);
    expect(mobile.failing_seo_audits).toEqual([{ id: "image-alt", title: "Image elements do not have [alt] attributes" }]);
    expect(text(await client.callTool({ name: "pagespeed_check", arguments: { url: "https://www.shipsar.com/" } }))).not.toContain("psi-secret-key");
  });

  it("calls Google with no key when none is set, and calls nobody when the gate refuses", async () => {
    const client = await connect(fakeWorld(calls), {});
    await client.callTool({ name: "pagespeed_check", arguments: { url: "https://www.shipsar.com/", strategy: "mobile" } });
    expect(calls.find((c) => c.url.hostname === "www.googleapis.com")!.url.searchParams.has("key")).toBe(false);

    calls.length = 0;
    const off = await connect(fakeWorld(calls, { adminAllows: false }));
    const r = await off.callTool({ name: "pagespeed_check", arguments: { url: "https://www.shipsar.com/" } });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("switched off");
    expect(calls.every((c) => c.url.hostname === "admin.example.com")).toBe(true);
  });

  it("summarizes a page with no field data", () => {
    const s = summarizePageSpeed("desktop", "https://x.test/", { lighthouseResult: { categories: {}, audits: {} } });
    expect(s.field_page).toBeNull();
    expect(s.scores.performance).toBeNull();
  });
});

describe("Bing tools", () => {
  let calls: Call[];
  beforeEach(() => {
    calls = [];
    resetBingTokenCache();
  });

  it("adds up weekly query rows over the period and keeps Bing's positions, weighted", () => {
    const rows = aggregateSearchRows(
      [
        { Query: "a", Date: bingDay("2026-12-01"), Impressions: 100, Clicks: 2, AvgImpressionPosition: 9, AvgClickPosition: 4 },
        { Query: "a", Date: bingDay("2026-12-08"), Impressions: 300, Clicks: 1, AvgImpressionPosition: 5, AvgClickPosition: 2 },
      ],
      "2026-11-01",
    );
    expect(rows).toEqual([{ key: "a", clicks: 3, impressions: 400, ctr: 0.0075, avg_impression_position: 6, avg_click_position: 3.3 }]);
    expect(bingDate("/Date(1765497600000-0800)/")).toBe("2025-12-12");
    expect(crawlIssueNames(1 | 16)).toEqual(["301 redirect", "blocked by robots.txt"]);
  });

  it("reads top queries for the site, logged, without showing the API key", async () => {
    const client = await connect(fakeWorld(calls));
    const r = await client.callTool({ name: "bing_search_stats", arguments: { report: "queries", days: 90 } });
    const o = out(r);
    expect(adminCalls(calls)[0].body).toMatchObject({ resource: "bing", target: "https://www.shipsar.com/", outcome: "read" });
    const bing = calls.find((c) => c.url.hostname === "ssl.bing.com")!;
    expect(bing.url.pathname).toBe("/webmaster/api.svc/json/GetQueryStats");
    expect(bing.url.searchParams.get("siteUrl")).toBe("https://www.shipsar.com/");
    expect(o.rows.map((x: { query: string }) => x.query)).toEqual(["web development company delhi", "shipsar"]);
    expect(o.rows[0]).toMatchObject({ clicks: 3, impressions: 400 });
    expect(text(r)).not.toContain("bing-secret-key");
  });

  it("reads daily traffic, crawl issues with names, and the site list", async () => {
    const client = await connect(fakeWorld(calls));
    const traffic = out(await client.callTool({ name: "bing_search_stats", arguments: { report: "traffic", days: 30 } }));
    expect(traffic.total).toEqual({ clicks: 4, impressions: 100 });
    expect(traffic.days.map((d: { date: string }) => d.date)).toEqual(["2026-12-09", "2026-12-10"]);

    const crawl = out(await client.callTool({ name: "bing_crawl_issues", arguments: { days: 30 } }));
    expect(crawl.issues).toEqual([
      { url: "https://www.shipsar.com/old", http_code: 404, issues: ["4xx error"], inbound_links: 3 },
      { url: "http://shipsar.com/", http_code: 301, issues: ["301 redirect", "blocked by robots.txt"], inbound_links: 0 },
    ]);
    expect(crawl.crawl_stats).toEqual([{ Date: "2026-12-14", CrawledPages: 40, CrawlErrors: 1, InIndex: 30 }]);

    const sites = out(await client.callTool({ name: "bing_list_sites", arguments: {} }));
    expect(sites).toMatchObject({ configured_site_found: true, configured_site_verified: true });
  });

  it("says how to set Bing up when the key is missing, and explains a refused key without echoing it", async () => {
    const none = await connect(fakeWorld(calls), {});
    const r = await none.callTool({ name: "bing_crawl_issues", arguments: {} });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("Connections > Bing Webmaster Tools");
    expect(calls).toHaveLength(0);

    const bad = await connect(fakeWorld(calls, { bingStatus: 400 }));
    const r2 = await bad.callTool({ name: "bing_list_sites", arguments: {} });
    expect(r2.isError).toBe(true);
    expect(text(r2)).toContain("NotAuthorized");
    expect(text(r2)).not.toContain("bing-secret-key");
    expect(adminCalls(calls).at(-1)!.body).toMatchObject({ resource: "bing", outcome: "failed" });
    expect(JSON.stringify(adminCalls(calls).at(-1)!.body)).not.toContain("bing-secret-key");
  });
});

describe("Bing OAuth sign-in (default) with the API key as fallback", () => {
  let calls: Call[];
  beforeEach(() => {
    calls = [];
    resetBingTokenCache();
  });
  const OAUTH = { BING_OAUTH_CLIENT_ID: "bing-client-id", BING_OAUTH_CLIENT_SECRET: "bing-client-secret", BING_OAUTH_REFRESH_TOKEN: "bing-refresh-token" };
  const secrets = ["bing-client-secret", "bing-refresh-token", "bing-access-token", "bing-secret-key"];
  const tokenCalls = () => calls.filter((c) => c.url.pathname === "/webmasters/oauth/token");
  const apiCalls = (host: string) => calls.filter((c) => c.url.hostname === host && c.url.pathname.startsWith("/webmaster/api.svc/"));

  it("reads the OAuth settings, and notes which are missing when only some are set", () => {
    expect(readSeoConfig(OAUTH).bingOAuth).toEqual({ clientId: "bing-client-id", clientSecret: "bing-client-secret", refreshToken: "bing-refresh-token" });
    expect(readSeoConfig({}).bingOAuthMissing).toEqual([]);
    const partial = readSeoConfig({ BING_OAUTH_CLIENT_ID: "x" });
    expect(partial.bingOAuth).toBeUndefined();
    expect(partial.bingOAuthMissing).toEqual(["BING_OAUTH_CLIENT_SECRET", "BING_OAUTH_REFRESH_TOKEN"]);
  });

  it("uses OAuth when it is set, even with an API key, and reuses the access token", async () => {
    const client = await connect(fakeWorld(calls), { ...OAUTH, BING_WEBMASTER_API_KEY: "bing-secret-key" });
    const sites = out(await client.callTool({ name: "bing_list_sites", arguments: {} }));
    expect(sites).toMatchObject({ configured_site_found: true, bing_sign_in: "oauth" });
    const q = await client.callTool({ name: "bing_search_stats", arguments: { report: "queries" } });
    expect(out(q).bing_sign_in).toBe("oauth");

    expect(tokenCalls()).toHaveLength(1);
    expect(Object.fromEntries(new URLSearchParams(String(tokenCalls()[0].body)))).toEqual({
      client_id: "bing-client-id",
      client_secret: "bing-client-secret",
      refresh_token: "bing-refresh-token",
      grant_type: "refresh_token",
    });
    expect(apiCalls("ssl.bing.com")).toHaveLength(0);
    for (const c of apiCalls("www.bing.com")) {
      expect(c.headers.authorization).toBe("Bearer bing-access-token");
      expect(c.url.searchParams.has("apikey")).toBe(false);
    }
    for (const sec of secrets) expect(text(q) + JSON.stringify(adminCalls(calls).map((c) => c.body))).not.toContain(sec);
  });

  it("falls back to the API key when Bing refuses the OAuth sign-in, and says so", async () => {
    const client = await connect(fakeWorld(calls, { bingTokenStatus: 400 }), { ...OAUTH, BING_WEBMASTER_API_KEY: "bing-secret-key" });
    const r = await client.callTool({ name: "bing_list_sites", arguments: {} });
    const o = out(r);
    expect(o).toMatchObject({ configured_site_found: true, bing_sign_in: "api_key" });
    expect(o.bing_sign_in_note).toMatch(/OAuth sign-in failed.*invalid_grant|Refresh token does not match client/);
    expect(o.bing_sign_in_note).toContain("bing-sign-in.mjs");
    expect(apiCalls("ssl.bing.com")).toHaveLength(1);
    expect(adminCalls(calls).at(-1)!.body).toMatchObject({ resource: "bing", outcome: "read" });
    for (const sec of secrets) expect(text(r)).not.toContain(sec);
  });

  it("without an API key, a refused OAuth sign-in is an error that says to sign in again", async () => {
    const client = await connect(fakeWorld(calls, { bingTokenStatus: 400 }), OAUTH);
    const r = await client.callTool({ name: "bing_crawl_issues", arguments: {} });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("scripts/bing-sign-in.mjs");
    expect(adminCalls(calls).at(-1)!.body).toMatchObject({ resource: "bing", outcome: "failed" });
    for (const sec of secrets) expect(text(r) + JSON.stringify(adminCalls(calls).at(-1)!.body)).not.toContain(sec);
  });

  it("names the missing OAuth settings, and uses the API key meanwhile when there is one", async () => {
    const partial = await connect(fakeWorld(calls), { BING_OAUTH_CLIENT_ID: "bing-client-id" });
    const r = await partial.callTool({ name: "bing_list_sites", arguments: {} });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("BING_OAUTH_CLIENT_SECRET, BING_OAUTH_REFRESH_TOKEN missing");
    expect(calls).toHaveLength(0);

    const withKey = await connect(fakeWorld(calls), { BING_OAUTH_CLIENT_ID: "bing-client-id", BING_WEBMASTER_API_KEY: "bing-secret-key" });
    const o = out(await withKey.callTool({ name: "bing_list_sites", arguments: {} }));
    expect(o).toMatchObject({ bing_sign_in: "api_key" });
    expect(o.bing_sign_in_note).toContain("only partly set up");
  });
});

describe("indexnow_submit", () => {
  let calls: Call[];
  beforeEach(() => (calls = []));
  const config = readSeoConfig({});

  it("keeps only shipsar.com pages and puts them on the www host", () => {
    const r = siteUrls(config, ["/insights/a", "https://shipsar.com/services/web-development#x", "https://example.com/", "https://www.shipsar.com/admin/x", "http://www.shipsar.com/insights/a"]);
    expect(r.urls).toEqual(["https://www.shipsar.com/insights/a", "https://www.shipsar.com/services/web-development"]);
    expect(r.refused.map((x) => x.url)).toEqual(["https://example.com/", "https://www.shipsar.com/admin/x"]);
  });

  it("dry run (the default) checks the live key file and sends nothing to IndexNow", async () => {
    const client = await connect(fakeWorld(calls));
    const o = out(await client.callTool({ name: "indexnow_submit", arguments: { urls: ["/insights/a"] } }));
    expect(o).toMatchObject({ dry_run: true, key_file: { ok: true }, urls: ["https://www.shipsar.com/insights/a"], key_location: `https://www.shipsar.com/${DEFAULT_INDEXNOW_KEY}.txt` });
    expect(adminCalls(calls)[0].body).toMatchObject({ resource: "indexnow", outcome: "dry_run", target: "www.shipsar.com" });
    expect(calls.some((c) => c.url.hostname === "api.indexnow.org")).toBe(false);
  });

  it("warns in the dry run when the key file isn't live yet", async () => {
    const client = await connect(fakeWorld(calls, { keyFileLive: false }));
    const o = out(await client.callTool({ name: "indexnow_submit", arguments: { urls: ["/insights/a"] } }));
    expect(o.key_file.ok).toBe(false);
    expect(o.next).toContain("key file");
  });

  it("submits on dry_run false, logged as applied, with host, key and key location", async () => {
    const client = await connect(fakeWorld(calls, { indexNowStatus: 202 }));
    const o = out(await client.callTool({ name: "indexnow_submit", arguments: { urls: ["https://www.shipsar.com/insights/a", "/insights/b"], dry_run: false } }));
    expect(o).toMatchObject({ submitted: true, indexnow: { status: 202 } });
    expect(adminCalls(calls)[0].body).toMatchObject({ resource: "indexnow", outcome: "applied" });
    const sent = calls.find((c) => c.url.hostname === "api.indexnow.org")!;
    expect(sent.method).toBe("POST");
    expect(sent.body).toEqual({
      host: "www.shipsar.com",
      key: DEFAULT_INDEXNOW_KEY,
      keyLocation: `https://www.shipsar.com/${DEFAULT_INDEXNOW_KEY}.txt`,
      urlList: ["https://www.shipsar.com/insights/a", "https://www.shipsar.com/insights/b"],
    });
  });

  it("reports IndexNow's refusal and logs it as failed", async () => {
    const client = await connect(fakeWorld(calls, { indexNowStatus: 403 }));
    const r = await client.callTool({ name: "indexnow_submit", arguments: { urls: ["/insights/a"], dry_run: false } });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("Key not valid");
    expect(adminCalls(calls).at(-1)!.body).toMatchObject({ outcome: "failed", resource: "indexnow" });
  });

  it("refuses when no URL is on the site, before calling anyone", async () => {
    const client = await connect(fakeWorld(calls));
    const r = await client.callTool({ name: "indexnow_submit", arguments: { urls: ["https://example.com/"], dry_run: false } });
    expect(r.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });
});

describe("HTML reading", () => {
  it("reads head tags, ignores SVG titles, and finds JSON-LD types in a graph", () => {
    const f = readPage(page({ title: "A &amp; B", desc: "D", canonical: "https://www.shipsar.com/x", links: ["/a", "/b"] }));
    expect(f).toMatchObject({ title: "A & B", titleCount: 1, description: "D", canonical: "https://www.shipsar.com/x", h1Count: 1, imagesWithoutAlt: 1 });
    expect(f.jsonLd).toEqual({ types: ["BreadcrumbList", "Organization"], invalid: 0 });
    expect(f.links).toEqual(["/a", "/b"]);
    expect(readPage(`<head><script type="application/ld+json">{bad</script></head>`).jsonLd.invalid).toBe(1);
    expect(attributes(`<meta name='robots' content="noindex">`)).toEqual({ name: "robots", content: "noindex" });
  });

  it("reads a sitemap index and a URL set", () => {
    expect(sitemapLocs(`<sitemapindex><sitemap><loc>https://www.shipsar.com/s1.xml</loc></sitemap></sitemapindex>`)).toEqual({ urls: [], sitemaps: ["https://www.shipsar.com/s1.xml"] });
    expect(sitemapLocs(`<urlset><url><loc>https://www.shipsar.com/?a=1&amp;b=2</loc></url></urlset>`).urls).toEqual(["https://www.shipsar.com/?a=1&b=2"]);
  });
});

describe("site_audit", () => {
  let calls: Call[];
  beforeEach(() => (calls = []));

  it("crawls the sitemap, only on shipsar.com, and reports each kind of issue with its pages", async () => {
    const client = await connect(fakeWorld(calls));
    const o = out(await client.callTool({ name: "site_audit", arguments: { include_pages: true } }));
    expect(adminCalls(calls)[0].body).toMatchObject({ resource: "site-audit", outcome: "read", target: "https://www.shipsar.com" });
    expect(calls.every((c) => ["admin.example.com", "www.shipsar.com", "shipsar.com"].includes(c.url.hostname))).toBe(true);
    expect(calls.some((c) => c.url.hostname === "shipsar.in")).toBe(false);

    expect(o.pages_listed).toBe(6);
    expect(o.pages_read).toBe(4);
    const urlsOf = (type: string) => (o.issues.find((i: { type: string }) => i.type === type)?.pages ?? []).map((p: { url: string }) => p.url).sort();
    expect(urlsOf("sitemap_url_redirects")).toEqual(["https://www.shipsar.com/moved"]);
    expect(urlsOf("not_200")).toEqual(["https://www.shipsar.com/gone"]);
    expect(urlsOf("noindex")).toEqual(["https://www.shipsar.com/insights/b"]);
    expect(urlsOf("duplicate_title")).toEqual(["https://www.shipsar.com/insights/a", "https://www.shipsar.com/insights/b"]);
    expect(urlsOf("missing_description")).toEqual(["https://www.shipsar.com/insights/b"]);
    expect(urlsOf("description_too_short")).toEqual(["https://www.shipsar.com/insights/a"]);
    expect(urlsOf("canonical_wrong_host")).toEqual(["https://www.shipsar.com/insights/a"]);
    expect(urlsOf("canonical_elsewhere")).toEqual(["https://www.shipsar.com/insights/b"]);
    expect(urlsOf("no_schema")).toEqual(["https://www.shipsar.com/insights/a"]);
    expect(urlsOf("missing_h1")).toEqual(["https://www.shipsar.com/insights/b"]);
    expect(urlsOf("multiple_h1")).toEqual(["https://www.shipsar.com/services/web-development"]);
    expect(urlsOf("broken_internal_link")).toEqual(["https://www.shipsar.com/broken-link"]);
    expect(urlsOf("redirecting_internal_link")).toEqual(["https://shipsar.com/insights/a"]);
    // The home page's canonical (no trailing slash) is the page itself.
    expect(urlsOf("canonical_elsewhere")).not.toContain("https://www.shipsar.com/");
    expect(o.notes.join(" ")).toContain("not on");
    expect(o.schema_types_found).toMatchObject({ Organization: 3, BreadcrumbList: 3 });
    expect(o.pages).toHaveLength(4);
    // Links to fetched pages aren't fetched again; the rest are checked with HEAD.
    const heads = calls.filter((c) => c.method === "HEAD").map((c) => c.url.href).sort();
    expect(heads).toEqual(["https://shipsar.com/insights/a", "https://www.shipsar.com/broken-link", "https://www.shipsar.com/contact"]);
  });

  it("takes a page cap and a path prefix, and never fetches other sites given as URLs", async () => {
    const client = await connect(fakeWorld(calls));
    const o = out(await client.callTool({ name: "site_audit", arguments: { path_prefix: "/insights", max_pages: 1, check_links: false } }));
    expect(o.pages_listed).toBe(2);
    expect(o.pages_fetched).toBe(1);
    expect(o.notes.join(" ")).toContain("first 1");

    calls.length = 0;
    const o2 = out(await client.callTool({ name: "site_audit", arguments: { urls: ["https://example.com/", "https://www.shipsar.com/insights/a"], check_links: false } }));
    expect(o2.pages_read).toBe(1);
    expect(calls.some((c) => c.url.hostname === "example.com")).toBe(false);
  });

  it("follows the site's redirect to www when the account saved the address without it", async () => {
    const http = { fetch: fakeWorld(calls), now: Date.now };
    const audit = (o: Partial<AuditOptions> = {}) => new SiteAuditor(http, readSeoConfig({ SITE_URL: "https://shipsar.com" }), { ...AUDIT_DEFAULTS, ...o }).run();
    const o = await audit();
    expect(o.pages_listed).toBe(6);
    expect(o.pages_read).toBe(4);
    // Only the canonical that really is on the redirecting host is wrong.
    expect(o.issues.find((i) => i.type === "canonical_wrong_host")?.pages.map((p) => p.url)).toEqual(["https://www.shipsar.com/insights/a"]);
    expect(o.notes.join(" ")).toContain("https://shipsar.com redirects to https://www.shipsar.com");
    const one = await audit({ urls: ["https://www.shipsar.com/services/web-development"], checkLinks: false });
    expect(one.summary).not.toHaveProperty("canonical_wrong_host");
  });

  it("fails instead of reporting 0 issues when the sitemap can't be read, and never follows a redirect off the site", async () => {
    const world = fakeWorld(calls);
    const fetch: FetchLike = async (input, init) =>
      new URL(input).pathname === "/sitemap.xml" ? new Response(null, { status: 302, headers: { location: "https://evil.example/sitemap.xml" } }) : world(input, init);
    await expect(new SiteAuditor({ fetch, now: Date.now }, readSeoConfig({}), AUDIT_DEFAULTS).run()).rejects.toThrow(/No pages were audited.*302/);
    expect(calls.some((c) => c.url.hostname === "evil.example")).toBe(false);
  });

  it("calls nothing when the gate refuses", async () => {
    const client = await connect(fakeWorld(calls, { adminAllows: false }));
    const r = await client.callTool({ name: "site_audit", arguments: {} });
    expect(r.isError).toBe(true);
    expect(calls.every((c) => c.url.hostname === "admin.example.com")).toBe(true);
  });
});
