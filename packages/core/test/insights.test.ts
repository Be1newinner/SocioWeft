import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { newDb as newPgMem } from "pg-mem";
import { hashPassword, makeSession, SESSION_COOKIE } from "../src/dashboard/auth.js";
import { handleDashboard, type Form } from "../src/dashboard/handler.js";
import type { DashboardConfig } from "../src/external/config.js";
import { MemoryRedis } from "../src/external/redis.js";
import { ExternalStore, Sealer, type Db } from "../src/external/store.js";
import type { GoogleClient } from "../src/google/auth.js";
import type { GraphClient } from "../src/instagram/graph.js";
import { barsChart, trendChart } from "../src/insights/charts.js";
import { collectInsights } from "../src/insights/data.js";
import { chunks, readRange } from "../src/insights/range.js";
import { dashboardCards, reportsPage, tablesOf, toCsv } from "../src/insights/views.js";

const SECRET = "s".repeat(40);
const KEY = "a".repeat(64);
const newDb = () => {
  const { Pool } = newPgMem().adapters.createPg();
  return new Pool() as unknown as Db;
};
const NOW = new Date("2026-12-20T10:00:00Z");
const newStore = () => new ExternalStore(newDb(), new MemoryRedis(), new Sealer(KEY), () => NOW);

describe("date ranges", () => {
  it("reads presets and custom dates, with Search Console three days behind", () => {
    const r = readRange(new URLSearchParams("range=7"), NOW);
    expect(r.main).toEqual({ start: "2026-12-13", end: "2026-12-19" });
    expect(r.gsc).toEqual({ start: "2026-12-11", end: "2026-12-17" });
    expect(r.prev(r.main)).toEqual({ start: "2026-12-06", end: "2026-12-12" });
    expect(r.compare).toBe(true);
    const c = readRange(new URLSearchParams("from=2026-11-01&to=2026-12-31&compare=none"), NOW);
    expect(c).toMatchObject({ preset: "custom", main: { start: "2026-11-01", end: "2026-12-19" }, compare: false });
    expect(readRange(new URLSearchParams("range=999"), NOW).days).toBe(28);
    expect(readRange(new URLSearchParams("from=2020-01-01&to=2026-12-19"), NOW).days).toBe(365);
    expect(chunks({ start: "2026-10-01", end: "2026-12-19" }, 30).map((x) => x.start)).toEqual(["2026-10-01", "2026-10-31", "2026-11-30"]);
  });
});

describe("charts and CSV", () => {
  it("draws lines with the period before dashed, and bars, with text summaries", () => {
    const svg = trendChart(["2026-12-01", "2026-12-02", "2026-12-03"], [{ label: "Clicks", values: [1, 5, 3] }, { label: "Before", values: [2, 2, null], kind: "prev" }], { label: "Clicks <per day>" });
    expect(svg).toContain('<path class="now"');
    expect(svg).toContain('<path class="prev"');
    expect(svg).toContain("Clicks &lt;per day&gt;: Clicks 9 in total");
    expect(trendChart([], [], { label: "x" })).toContain("No data");
    expect(barsChart(["2026-12-01", "2026-12-02"], [0, 4], { label: "Links" })).toContain("<rect");
  });

  it("writes CSV that spreadsheets can't run as formulas", () => {
    const csv = toCsv({ id: "t", section: "s", title: "T", columns: [{ key: "a", label: "Search" }, { key: "b", label: "Clicks" }], rows: [{ a: '=HYPERLINK("x")', b: 3 }, { a: "plain, with comma", b: -2 }] });
    expect(csv).toBe('Search,Clicks\r\n"\'=HYPERLINK(""x"")",3\r\n"plain, with comma",-2\r\n');
  });
});

describe("collecting an account's numbers", () => {
  const posts: { url: string; body: Record<string, unknown> }[] = [];
  const google = {
    post: async (url: string, body: Record<string, unknown>) => {
      posts.push({ url, body });
      if (url.includes("searchAnalytics")) {
        const dims = (body.dimensions as string[]) ?? [];
        if (dims[0] === "date") return { rows: [{ keys: [String(body.startDate)], clicks: 4, impressions: 40, ctr: 0.1, position: 5 }] };
        if (dims[0] === "query") return { rows: [{ keys: ["=cmd"], clicks: 3, impressions: 30, ctr: 0.1, position: 4.2 }] };
        if (dims[0] === "page") return { rows: [{ keys: ["https://acme.io/a"], clicks: 2, impressions: 20, ctr: 0.1, position: 6 }] };
        return { rows: [{ clicks: 10, impressions: 100, ctr: 0.1, position: 5.5 }] };
      }
      const dims = ((body.dimensions as { name: string }[]) ?? []).map((d) => d.name);
      const mets = ((body.metrics as { name: string }[]) ?? []).map((m) => m.name);
      const head = { dimensionHeaders: dims.map((name) => ({ name })), metricHeaders: mets.map((name) => ({ name, type: "TYPE_INTEGER" })) };
      const vals = mets.map(() => ({ value: "7" }));
      if (dims[0] === "date") return { ...head, rows: [{ dimensionValues: [{ value: "20261215" }], metricValues: vals }] };
      if (dims.length) return { ...head, rows: [{ dimensionValues: [{ value: "Organic Search" }], metricValues: vals }] };
      return { ...head, rows: [{ dimensionValues: [], metricValues: vals }] };
    },
    get: async () => ({}),
  } as unknown as GoogleClient;
  const graph = {
    get: async (path: string, params: Record<string, string>) => {
      if (path === "/ig1/insights" && params.metric === "reach") return { data: [{ name: "reach", values: [{ value: 50, end_time: `${new Date(Number(params.since) * 1000 + 86_400_000).toISOString().slice(0, 10)}T08:00:00+0000` }] }] };
      if (path === "/ig1/insights") return { data: [{ name: "views", total_value: { value: 100 } }, { name: "total_interactions", total_value: { value: 9 } }] };
      if (path === "/ig1") return { followers_count: 1234 };
      if (path === "/ig1/media") return { data: [{ id: "m1", caption: "Hello <world>", media_type: "IMAGE", timestamp: "2026-12-15T10:00:00+0000", permalink: "https://www.instagram.com/p/x/", like_count: 5, comments_count: 1 }] };
      if (path === "/ig1/stories") return { data: [] };
      if (path === "/m1/insights") return { data: [{ name: "reach", values: [{ value: 77 }] }] };
      return {};
    },
  } as unknown as GraphClient;

  it("reads Search Console, GA4 and Instagram, keeps the period before, caches, and logs once", async () => {
    const store = newStore();
    const a = (await store.createAccount("ana@acme.io", { verified: true }))!;
    const sources = { site: "https://acme.io", google, gscSite: "sc-domain:acme.io", ga4PropertyId: "123", instagram: { client: graph, igUserId: "ig1", username: "acme" } };
    const r = readRange(new URLSearchParams("range=7"), NOW);
    const d = await collectInsights({ store, config: { google: null, meta: null }, accountId: a.id, sources, now: NOW }, r, true);
    expect(d.gsc.totals).toEqual({ clicks: 10, impressions: 100, ctr: 10, position: 5.5 });
    expect(d.gsc.daily).toHaveLength(7);
    expect(d.gsc.prevTotals?.clicks).toBe(10);
    expect(d.gsc.queries?.[0]).toMatchObject({ query: "=cmd", clicks: 3 });
    expect(d.ga.totals?.sessions).toBe(7);
    expect(d.ga.channels?.[0]).toMatchObject({ channel: "Organic Search", sessions: 7 });
    expect(d.instagram).toMatchObject({ followers: 1234, totals: { reach: 50, views: 100, total_interactions: 9 } });
    expect(d.instagram.posts?.[0]).toMatchObject({ id: "m1", reach: 77, likes: 5 });
    expect(d.automation.problem).toBeUndefined();
    expect(d.automation.totals?.links).toBe(0);
    expect(d.aivis.problem).toContain("AI visibility page");
    expect(d.competitors.problem).toContain("Competitors page");
    expect(d.bing?.problem).toContain("Bing");
    expect(d.crux?.problem).toContain("Set your website");

    const calls = posts.length;
    await collectInsights({ store, config: { google: null, meta: null }, accountId: a.id, sources, now: NOW }, r, true);
    expect(posts.length).toBe(calls); // cached
    expect((await store.recent(a.id, 50)).filter((e) => e.resource === "reports")).toHaveLength(1);

    const csv = toCsv(tablesOf(d).find((t) => t.id === "search-queries")!);
    expect(csv).toContain("'=cmd");
    const page = reportsPage(d, r);
    for (const s of ['id="search"', 'id="analytics"', 'id="instagram"', "Download CSV", "Hello &lt;world&gt;", "Add a Bing Webmaster Tools API key"]) expect(page).toContain(s);
    expect(dashboardCards(d)).toContain("Instagram @acme");
  });
});

describe("dashboard, reports, activity and sidebar pages", () => {
  let server: Server;
  let origin: string;
  let store: ExternalStore;

  beforeAll(async () => {
    server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      let form: Form | undefined;
      if (req.method === "POST") {
        form = {};
        for (const [k, v] of new URLSearchParams(Buffer.concat(chunks).toString())) form[k] = v;
      }
      const config: DashboardConfig = { publicUrl: origin, sessionSecret: SECRET, google: null, meta: null, secureCookies: false, ownerEmails: ["boss@acme.io"] };
      await handleDashboard(req, res, form, { store, config, mailer: null });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  beforeEach(() => {
    store = newStore();
  });
  afterAll(() => server.close());

  const get = (path: string, cookie = "") => fetch(origin + path, { redirect: "manual", headers: cookie ? { cookie } : {} });
  const signedIn = async (email = "ana@acme.io") => {
    const a = (await store.createAccount(email, { verified: true, passwordHash: await hashPassword("a long enough password") }))!;
    return { a, cookie: `${SESSION_COOKIE}=${makeSession(SECRET, a.id, a.sessionVersion)}` };
  };

  it("shows top numbers on the Dashboard with prompts to connect, and the activity log on its own page", async () => {
    const { cookie } = await signedIn();
    const dash = await (await get("/", cookie)).text();
    expect(dash).toContain("Your top numbers at a glance");
    for (const s of ["Google search", "Website visits", "Instagram", "Automations", "AI visibility", "Competitors", "Connect Google"]) expect(dash).toContain(s);
    expect(dash).not.toContain('id="activity"');
    expect(dash).toContain('href="/activity"');
    const activity = await (await get("/activity", cookie)).text();
    expect(activity).toContain('id="activity"');
    expect(activity).toContain('aria-current="page"><svg');
  });

  it("shows the Reports page for a range and offers CSV only for tables that exist", async () => {
    const { cookie } = await signedIn();
    const res = await get("/reports?range=7&compare=none", cookie);
    expect(res.status).toBe(200);
    const page = await res.text();
    for (const s of ["<h1>Reports</h1>", 'id="search"', 'id="competitors"', "7 days", 'name="from"']) expect(page).toContain(s);
    expect(page).not.toMatch(/<script(?![^>]*ld\+json)/);
    // Nothing is connected, so there are no tables to download.
    expect((await get("/reports/export.csv?range=7&table=automations-daily", cookie)).status).toBe(404);
    expect((await get("/reports/export.csv?table=nope", cookie)).status).toBe(404);
    expect((await get("/reports")).headers.get("location")).toBe("/login");
  });

  it("collapses the sidebar to icons and remembers it, coming back to the same page", async () => {
    const { cookie } = await signedIn();
    const res = await fetch(`${origin}/ui/sidebar`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", origin, referer: `${origin}/reports?range=7`, cookie }, body: "nav=min" });
    expect(res.headers.get("location")).toBe("/reports?range=7");
    const set = res.headers.get("set-cookie")!;
    expect(set).toContain("sw_nav=min");
    const page = await (await get("/settings", `${cookie}; sw_nav=min`)).text();
    expect(page).toContain('class="shell nav-mini"');
    // The page's title sits in the top bar, once, and the logo over the sidebar.
    expect(page.match(/<h1>/g)).toHaveLength(1);
    expect(page.slice(page.indexOf('class="mast topbar"'), page.indexOf('class="main"'))).toContain("<h1>");
    expect(page.slice(page.indexOf('class="sidebar"'), page.indexOf('class="sidenav"'))).toContain('class="brand"');
    expect(page).toContain('name="nav" value="full"');
    expect(await (await get("/settings", cookie)).text()).toContain('<div class="shell">');
    const away = await fetch(`${origin}/ui/sidebar`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", origin, referer: "https://evil.example/x", cookie }, body: "nav=min" });
    expect(away.headers.get("location")).toBe("/");
  });
});
