import { beforeEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { FetchLike } from "../src/gate.js";
import { FetchGate } from "./fetchGate.js";
import { cleanDomain, monthly, readDataForSeoConfig, sameSite, summarizeSerp } from "../src/dataforseo/client.js";
import { buildServer } from "../src/tools.js";

type Call = { method: string; url: URL; body?: any; headers: Record<string, string> };

const NOW = Date.parse("2026-12-16T12:00:00Z");
const LOGIN = "vijay@example.com";
const PASSWORD = "dfs-secret-password";

const ok = (result: unknown[], cost = 0.0101) => ({
  version: "0.1",
  status_code: 20000,
  status_message: "Ok.",
  cost,
  tasks_count: 1,
  tasks_error: 0,
  tasks: [{ id: "t1", status_code: 20000, status_message: "Ok.", cost, result_count: result.length, result }],
});

const labsItem = (keyword: string, volume: number, difficulty = 20) => ({
  keyword,
  keyword_info: {
    search_volume: volume,
    cpc: 1.25,
    competition_level: "MEDIUM",
    monthly_searches: [
      { year: 2026, month: 11, search_volume: volume },
      { year: 2026, month: 10, search_volume: volume - 10 },
    ],
  },
  keyword_properties: { keyword_difficulty: difficulty },
  search_intent_info: { main_intent: "commercial" },
});

const serpFor = (keyword: string) => ({
  keyword,
  location_code: 2356,
  check_url: "https://www.google.co.in/search?q=x",
  se_results_count: 1000,
  item_types: ["local_pack", "organic", "people_also_ask"],
  items: [
    { type: "local_pack", rank_group: 1, rank_absolute: 1, title: "Rival Tech", domain: "rival.in", rating: { value: 4.9, votes_count: 120 } },
    { type: "local_pack", rank_group: 2, rank_absolute: 2, title: "Shipsar Developers", domain: "www.shipsar.com", rating: { value: 4.7, votes_count: 63 } },
    { type: "organic", rank_group: 1, rank_absolute: 4, domain: "rival.in", url: "https://rival.in/", title: "Rival" },
    { type: "organic", rank_group: 2, rank_absolute: 5, domain: "clutch.co", url: "https://clutch.co/in/developers", title: "Top developers" },
    { type: "people_also_ask", rank_group: 1, rank_absolute: 6, items: [{ title: "How much does an app cost in India?" }] },
    { type: "organic", rank_group: 3, rank_absolute: 7, domain: "goodfirms.co", url: "https://goodfirms.co/x", title: "GoodFirms" },
    ...(keyword.includes("saas") ? [] : [{ type: "organic", rank_group: 7, rank_absolute: 11, domain: "www.shipsar.com", url: "https://www.shipsar.com/services/app-development", title: "Shipsar" }]),
  ],
});

/** The admin panel and DataForSEO, faked. */
function fakeWorld(calls: Call[], { adminAllows = true, dfsStatus = 20000, taskStatus = 20000 } = {}): FetchLike {
  return async (input, init) => {
    const url = new URL(input);
    const method = init?.method ?? "GET";
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, url, body, headers });
    const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });

    if (url.hostname === "admin.example.com") {
      if (!adminAllows) return json({ success: false, message: "MCP access is switched off in the admin panel (Settings > MCP)." }, 403);
      return json({ success: true, data: { allowed: true } });
    }
    if (url.hostname !== "api.dataforseo.com") throw new Error(`unexpected call to ${url.href}`);
    if (headers.authorization !== `Basic ${Buffer.from(`${LOGIN}:${PASSWORD}`).toString("base64")}`)
      return json({ status_code: 40100, status_message: "You are not authorized to access this resource.", tasks: [] }, 401);
    if (dfsStatus !== 20000) return json({ status_code: dfsStatus, status_message: "Payment Required.", tasks: [] }, 402);
    if (taskStatus !== 20000) return json({ ...ok([]), tasks: [{ status_code: taskStatus, status_message: "Access denied. Visit Plans and Subscriptions to activate your subscription and get access to this API." }] });
    const task = body?.[0] ?? {};
    const path = url.pathname.replace(/^\/v3/, "");
    switch (path) {
      case "/dataforseo_labs/google/keyword_overview/live":
        return json(ok([{ items: task.keywords.filter((k: string) => k !== "unknown phrase").map((k: string, i: number) => labsItem(k, 100 * (i + 1))) }]));
      case "/keywords_data/google_ads/search_volume/live":
        return json(ok(task.keywords.map((k: string) => ({ keyword: k, search_volume: 590, cpc: 2.1, competition: "HIGH", competition_index: 80, monthly_searches: [] })), 0.075));
      case "/dataforseo_labs/google/keyword_ideas/live":
      case "/dataforseo_labs/google/keyword_suggestions/live":
        return json(ok([{ total_count: 321, seed_keyword_data: path.includes("suggestions") ? labsItem(task.keyword, 1000) : null, items: [labsItem("app development company in delhi", 480, 35), labsItem("app developers near me", 2400, 50)] }]));
      case "/serp/google/organic/live/advanced":
        return json(ok([serpFor(task.keyword)], 0.002));
      case "/dataforseo_labs/google/ranked_keywords/live":
        return json(
          ok([
            {
              total_count: 2,
              metrics: { organic: { pos_1: 0, pos_2_3: 0, pos_4_10: 1, pos_11_20: 1, etv: 3.2, count: 2 } },
              items: [
                {
                  keyword_data: { keyword: "shipsar", keyword_info: { search_volume: 30 }, keyword_properties: { keyword_difficulty: 0 }, search_intent_info: { main_intent: "navigational" } },
                  ranked_serp_element: { serp_item: { rank_group: 4, url: "https://www.shipsar.com/", etv: 3.1 } },
                },
              ],
            },
          ]),
        );
      case "/dataforseo_labs/google/serp_competitors/live":
        return json(ok([{ items: [{ domain: "rival.in", keywords_count: 3, avg_position: 1.5, median_position: 1, etv: 120, visibility: 0.9 }, { domain: "www.shipsar.com", keywords_count: 1, avg_position: 7, median_position: 7, etv: 2, visibility: 0.1 }] }]));
      case "/dataforseo_labs/google/competitors_domain/live":
        return json(ok([{ items: [{ domain: "shipsar.com", intersections: 2 }, { domain: "rival.in", intersections: 2, avg_position: 3, full_domain_metrics: { organic: { count: 900, etv: 4000 } } }] }]));
      case "/backlinks/summary/live":
        return json(ok([{ target: task.target, rank: 12, backlinks: 340, referring_domains: 41, referring_main_domains: 39, referring_links_countries: { IN: 20, US: 9, "": 2 }, referring_links_tld: { com: 25, in: 10 } }], 0.02));
      case "/appendix/user_data":
        return json(ok([{ login: LOGIN, money: { balance: 49.5, total: 50, statistics: { day: { total: 0.5 } } } }], 0));
      case "/serp/google/locations/in":
        return json(
          ok(
            [
              { location_code: 2356, location_name: "India", location_type: "Country" },
              { location_code: 21177, location_name: "Delhi,India", location_type: "Union Territory" },
              { location_code: 1007751, location_name: "New Delhi,Delhi,India", location_type: "City" },
              { location_code: 9061642, location_name: "Saket,Delhi,India", location_type: "Neighborhood" },
            ],
            0,
          ),
        );
    }
    throw new Error(`unexpected DataForSEO path ${path}`);
  };
}

async function connect(fetchImpl: FetchLike, env: NodeJS.ProcessEnv = { DATAFORSEO_LOGIN: LOGIN, DATAFORSEO_PASSWORD: PASSWORD }) {
  const gate = new FetchGate(fetchImpl);
  const server = buildServer({ gate, dataforseo: { config: readDataForSeoConfig(env), http: { fetch: fetchImpl, now: () => NOW } } });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

const text = (r: unknown) => (r as { content: { text: string }[] }).content[0].text;
const out = (r: unknown) => JSON.parse(text(r));
const dfs = (calls: Call[]) => calls.filter((c) => c.url.hostname === "api.dataforseo.com");
const admin = (calls: Call[]) => calls.filter((c) => c.url.hostname === "admin.example.com");

describe("DataForSEO settings and helpers", () => {
  it("reads the login, the site's domain without www and India by default", () => {
    expect(readDataForSeoConfig({ DATAFORSEO_LOGIN: "a", DATAFORSEO_PASSWORD: "b" })).toEqual({ creds: { login: "a", password: "b" }, missing: [], domain: "shipsar.com", defaultMarket: "india" });
    expect(readDataForSeoConfig({ DATAFORSEO_LOGIN: "a" }).missing).toEqual(["DATAFORSEO_PASSWORD"]);
    expect(readDataForSeoConfig({}).creds).toBeUndefined();
    expect(readDataForSeoConfig({ DATAFORSEO_MARKET: "united_states", DATAFORSEO_DOMAIN: "https://www.Example.com/x" })).toMatchObject({ domain: "example.com", defaultMarket: "united_states" });
    expect(() => readDataForSeoConfig({ DATAFORSEO_MARKET: "mars" })).toThrow(/DATAFORSEO_MARKET/);
  });

  it("cleans domains and matches subdomains only", () => {
    expect(cleanDomain("https://WWW.shipsar.com/services")).toBe("shipsar.com");
    expect(() => cleanDomain("not a domain")).toThrow();
    expect(sameSite("www.shipsar.com", "shipsar.com")).toBe(true);
    expect(sameSite("blog.shipsar.com", "shipsar.com")).toBe(true);
    expect(sameSite("notshipsar.com", "shipsar.com")).toBe(false);
  });

  it("orders monthly volumes oldest first, last 12", () => {
    const m = Array.from({ length: 14 }, (_, i) => ({ year: 2025 + Math.floor(i / 12), month: (i % 12) + 1, search_volume: i }));
    const r = monthly(m);
    expect(r).toHaveLength(12);
    expect(r[0].month).toBe("2025-03");
    expect(r[11]).toEqual({ month: "2026-02", volume: 13 });
  });

  it("finds the site in organic results and the map pack", () => {
    const s = summarizeSerp(serpFor("app development company delhi"), "shipsar.com", 2);
    expect(s).toMatchObject({ position: 7, position_absolute: 11, url: "https://www.shipsar.com/services/app-development", features: ["local_pack", "people_also_ask"] });
    expect(s.local_pack).toMatchObject({ in_pack: true, position: 2 });
    expect(s.local_pack.entries[1]).toEqual({ position: 2, title: "Shipsar Developers", domain: "www.shipsar.com", rating: 4.7, votes: 63 });
    expect(s.organic.map((o) => o.domain)).toEqual(["rival.in", "clutch.co"]);
    expect(s.people_also_ask).toEqual(["How much does an app cost in India?"]);
    expect(summarizeSerp(serpFor("saas development"), "shipsar.com", 10).position).toBeNull();
  });
});

describe("DataForSEO tools", () => {
  let calls: Call[];
  beforeEach(() => (calls = []));

  it("says how to set up when the login is missing, and calls nobody", async () => {
    const client = await connect(fakeWorld(calls), { DATAFORSEO_LOGIN: LOGIN });
    const r = await client.callTool({ name: "keyword_volume", arguments: { keywords: ["app development"] } });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("DATAFORSEO_PASSWORD is missing");
    expect(calls).toEqual([]);
  });

  it("asks the admin panel first and calls nobody when it refuses", async () => {
    const client = await connect(fakeWorld(calls, { adminAllows: false }));
    const r = await client.callTool({ name: "serp_check", arguments: { keyword: "app development company delhi" } });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("switched off");
    expect(dfs(calls)).toEqual([]);
  });

  it("keyword_volume: Labs by default, India, sorted, with not_found and the cost; logged", async () => {
    const client = await connect(fakeWorld(calls));
    const r = out(await client.callTool({ name: "keyword_volume", arguments: { keywords: ["App Development", "web design delhi", "unknown phrase"] } }));
    expect(admin(calls)[0].body).toMatchObject({ resource: "dataforseo", outcome: "read", target: "App Development, web design delhi, unknown phrase" });
    expect(admin(calls)[0].headers["x-mcp-tool"]).toBe("keyword_volume");
    const call = dfs(calls)[0];
    expect(call.url.pathname).toBe("/v3/dataforseo_labs/google/keyword_overview/live");
    expect(call.method).toBe("POST");
    expect(call.body).toEqual([{ keywords: ["app development", "web design delhi", "unknown phrase"], location_code: 2356, language_code: "en" }]);
    expect(r.cost_usd).toBe(0.0101);
    expect(r.market).toBe("India");
    expect(r.keywords.map((k: { keyword: string }) => k.keyword)).toEqual(["web design delhi", "app development"]);
    expect(r.keywords[0]).toMatchObject({ search_volume: 200, cpc_usd: 1.25, competition: "MEDIUM", keyword_difficulty: 20, intent: "commercial" });
    expect(r.keywords[0].trend).toEqual([
      { month: "2026-10", volume: 190 },
      { month: "2026-11", volume: 200 },
    ]);
    expect(r.not_found).toEqual(["unknown phrase"]);
  });

  it("keyword_volume from Google Ads, in the US", async () => {
    const client = await connect(fakeWorld(calls));
    const r = out(await client.callTool({ name: "keyword_volume", arguments: { keywords: ["mvp development"], source: "google_ads", market: "united_states" } }));
    expect(dfs(calls)[0].url.pathname).toBe("/v3/keywords_data/google_ads/search_volume/live");
    expect(dfs(calls)[0].body[0]).toMatchObject({ location_code: 2840 });
    expect(r.keywords[0]).toMatchObject({ keyword: "mvp development", search_volume: 590, competition: "HIGH", competition_index: 80 });
    expect(r.cost_usd).toBe(0.075);
  });

  it("keyword_ideas filters by volume and difficulty; suggestions uses the first seed", async () => {
    const client = await connect(fakeWorld(calls));
    const ideas = out(await client.callTool({ name: "keyword_ideas", arguments: { seeds: ["app development company"], max_difficulty: 40, limit: 20 } }));
    expect(dfs(calls)[0].body[0]).toEqual({
      keywords: ["app development company"],
      location_code: 2356,
      language_code: "en",
      limit: 20,
      filters: [["keyword_info.search_volume", ">=", 10], "and", ["keyword_properties.keyword_difficulty", "<=", 40]],
      order_by: ["keyword_info.search_volume,desc"],
    });
    expect(ideas.total_matching).toBe(321);
    expect(ideas.keywords[0]).toMatchObject({ keyword: "app development company in delhi", search_volume: 480 });

    const sug = out(await client.callTool({ name: "keyword_ideas", arguments: { seeds: ["App Development", "ignored"], mode: "suggestions" } }));
    const call = dfs(calls)[1];
    expect(call.url.pathname).toBe("/v3/dataforseo_labs/google/keyword_suggestions/live");
    expect(call.body[0]).toMatchObject({ keyword: "app development", include_seed_keyword: true });
    expect(sug.seeds).toEqual(["App Development"]);
    expect(sug.seed).toMatchObject({ keyword: "app development", search_volume: 1000 });
  });

  it("serp_check reads mobile results at depth 20, with a city location", async () => {
    const client = await connect(fakeWorld(calls));
    const r = out(await client.callTool({ name: "serp_check", arguments: { keyword: "app development company delhi", location_code: 1007751 } }));
    expect(dfs(calls)[0].url.pathname).toBe("/v3/serp/google/organic/live/advanced");
    expect(dfs(calls)[0].body).toEqual([{ keyword: "app development company delhi", location_code: 1007751, language_code: "en", device: "mobile", depth: 20 }]);
    expect(r).toMatchObject({ domain: "shipsar.com", position: 7, cost_usd: 0.002, device: "mobile" });
    expect(r.local_pack.in_pack).toBe(true);
    expect(r.organic).toHaveLength(4);
  });

  it("rank_check runs one search per keyword and sums positions and cost", async () => {
    const client = await connect(fakeWorld(calls));
    const r = out(await client.callTool({ name: "rank_check", arguments: { keywords: ["app development company delhi", "saas development company", "app development company delhi"] } }));
    expect(dfs(calls)).toHaveLength(2);
    expect(dfs(calls).every((c) => c.body[0].depth === 30)).toBe(true);
    expect(r.summary).toEqual({ keywords: 2, top_3: 0, top_10: 1, top_20: 1, not_found: 1, failed: 0 });
    expect(r.cost_usd).toBe(0.004);
    expect(r.checked_at).toBe("2026-12-16T12:00:00.000Z");
    expect(r.results[0]).toMatchObject({ keyword: "app development company delhi", position: 7, map_pack_position: 2, top_3: ["rival.in", "clutch.co", "goodfirms.co"] });
    expect(r.results[1]).toMatchObject({ keyword: "saas development company", position: null });
  });

  it("ranked_keywords for the site by volume, with a position filter", async () => {
    const client = await connect(fakeWorld(calls));
    const r = out(await client.callTool({ name: "ranked_keywords", arguments: { max_position: 20 } }));
    expect(dfs(calls)[0].body[0]).toEqual({
      target: "shipsar.com",
      location_code: 2356,
      language_code: "en",
      limit: 50,
      order_by: ["keyword_data.keyword_info.search_volume,desc"],
      item_types: ["organic"],
      filters: [["ranked_serp_element.serp_item.rank_group", "<=", 20]],
    });
    expect(r.total_keywords).toBe(2);
    expect(r.by_position).toMatchObject({ pos_4_10: 1 });
    expect(r.keywords[0]).toEqual({ keyword: "shipsar", position: 4, url: "https://www.shipsar.com/", search_volume: 30, estimated_traffic: 3.1, difficulty: 0, intent: "navigational" });
  });

  it("competitors from keywords marks the own site; from a domain it leaves the domain out", async () => {
    const client = await connect(fakeWorld(calls));
    const byKw = out(await client.callTool({ name: "competitors", arguments: { keywords: ["App development company delhi"] } }));
    expect(dfs(calls)[0].url.pathname).toBe("/v3/dataforseo_labs/google/serp_competitors/live");
    expect(dfs(calls)[0].body[0]).toMatchObject({ keywords: ["app development company delhi"], item_types: ["organic", "local_pack"], limit: 20 });
    expect(byKw.own_domain_listed).toBe(true);
    expect(byKw.competitors[1]).toMatchObject({ domain: "www.shipsar.com", is_own_site: true, avg_position: 7 });

    const byDomain = out(await client.callTool({ name: "competitors", arguments: {} }));
    expect(dfs(calls)[1].url.pathname).toBe("/v3/dataforseo_labs/google/competitors_domain/live");
    expect(byDomain.competitors).toEqual([{ domain: "rival.in", shared_keywords: 2, avg_position_on_shared: 3, their_total_keywords: 900, their_estimated_traffic: 4000 }]);
  });

  it("backlinks_summary on a 0–100 scale with top countries", async () => {
    const client = await connect(fakeWorld(calls));
    const r = out(await client.callTool({ name: "backlinks_summary", arguments: { domain: "www.rival.in" } }));
    expect(dfs(calls)[0].body[0]).toMatchObject({ target: "rival.in", rank_scale: "one_hundred" });
    expect(r).toMatchObject({ target: "rival.in", rank: 12, backlinks: 340, referring_domains: 41, cost_usd: 0.02 });
    expect(r.top_link_countries[0]).toEqual({ IN: 20 });
  });

  it("explains a backlinks API that isn't active, and logs the failure", async () => {
    const client = await connect(fakeWorld(calls, { taskStatus: 40204 }));
    const r = await client.callTool({ name: "backlinks_summary", arguments: {} });
    expect(r.isError).toBe(true);
    expect(text(r)).toMatch(/40204.*isn't active on the account/);
    expect(admin(calls).map((c) => c.body.outcome)).toEqual(["read", "failed"]);
  });

  it("explains a wrong login and an empty balance without showing the password", async () => {
    const wrong = await connect(fakeWorld(calls), { DATAFORSEO_LOGIN: LOGIN, DATAFORSEO_PASSWORD: "wrong" });
    const r = await wrong.callTool({ name: "dataforseo_account", arguments: {} });
    expect(text(r)).toMatch(/40100.*API login and API password/);
    expect(text(r)).not.toContain("wrong");

    const broke = await connect(fakeWorld(calls, { dfsStatus: 40200 }));
    const b = await broke.callTool({ name: "keyword_volume", arguments: { keywords: ["x"] } });
    expect(text(b)).toMatch(/balance has run out/);
    expect(JSON.stringify(calls.filter((c) => c.url.hostname === "admin.example.com").map((c) => c.body))).not.toContain(PASSWORD);
  });

  it("dataforseo_account shows the balance with a GET", async () => {
    const client = await connect(fakeWorld(calls));
    const r = out(await client.callTool({ name: "dataforseo_account", arguments: {} }));
    expect(dfs(calls)[0].method).toBe("GET");
    expect(r).toEqual({ login: LOGIN, balance_usd: 49.5, total_deposited_usd: 50, spent_today_usd: 0.5, cost_usd: 0 });
  });

  it("dataforseo_find_location puts cities and neighbourhoods first", async () => {
    const client = await connect(fakeWorld(calls));
    const r = out(await client.callTool({ name: "dataforseo_find_location", arguments: { q: "delhi" } }));
    expect(r.locations.map((l: { location_code: number }) => l.location_code)).toEqual([1007751, 9061642, 21177]);
    const s = out(await client.callTool({ name: "dataforseo_find_location", arguments: { q: "Saket" } }));
    expect(s.locations).toEqual([{ location_code: 9061642, name: "Saket,Delhi,India", type: "Neighborhood" }]);
  });
});
