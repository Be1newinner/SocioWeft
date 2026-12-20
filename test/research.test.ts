import { beforeEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { FetchLike } from "../src/gate.js";
import { FetchGate } from "./fetchGate.js";
import { readDataForSeoConfig } from "../src/dataforseo/client.js";
import { aiTaskBody, brandCheck, estimateCost, rollUp, summarizeAnswer } from "../src/dataforseo/llm.js";
import { HREFLANG_CODE } from "../src/seo/audit.js";
import { linkingDomains, readLinkCounts, readUrlLinks } from "../src/seo/bing.js";
import { resetBingTokenCache } from "../src/seo/bingAuth.js";
import { readClarity } from "../src/seo/clarity.js";
import { readSeoConfig } from "../src/seo/config.js";
import { mainWordCount, readPage } from "../src/seo/html.js";
import { buildServer } from "../src/tools.js";

type Call = { method: string; url: URL; body?: any; headers: Record<string, string> };

const NOW = Date.parse("2026-12-16T12:00:00Z");
const LOGIN = "vijay@example.com";
const PASSWORD = "dfs-secret-password";
const TASK_ID = "12161234-1234-0001-0000-abcdefabcdef";
const words = (n: number) => Array.from({ length: n }, (_, i) => `word${i}`).join(" ");

const chatGptAnswer = {
  keyword: "best app development company in delhi",
  model: "gpt-5",
  markdown: "Here are a few good options in Delhi:\n\n1. **Rival Tech** builds apps for startups.\n2. **Shipsar Developers** ships websites and apps from ₹1 lakh.\n",
  sources: [
    { title: "Top developers", domain: "clutch.co", url: "https://clutch.co/in/developers" },
    { title: "Shipsar", domain: "www.shipsar.com", url: "https://www.shipsar.com/services/app-development" },
  ],
  search_results: [{ domain: "www.shipsar.com", url: "https://www.shipsar.com/" }],
  brand_entities: [{ title: "Rival Tech" }, { title: "Shipsar Developers" }],
  items: [{ type: "chat_gpt_text", sources: [{ title: "Rival", domain: "rival.in", url: "https://rival.in/" }, { title: "Top developers", domain: "clutch.co", url: "https://clutch.co/in/developers" }] }],
};
const geminiAnswer = { keyword: "best app development company in delhi", model: "gemini-3", markdown: "Rival Tech and Other Co are well reviewed.", sources: [{ domain: "rival.in", url: "https://rival.in/about" }] };

const dfsOk = (tasks: unknown[], cost = 0) => ({ version: "0.1", status_code: 20000, status_message: "Ok.", cost, tasks_count: tasks.length, tasks });

/** The gate, Bing, Clarity, DataForSEO and www.shipsar.com, faked. */
function fakeWorld(calls: Call[], { clarityStatus = 200, pending = false } = {}): FetchLike {
  return async (input, init) => {
    const url = new URL(input);
    const method = init?.method ?? "GET";
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const raw = init?.body ? String(init.body) : undefined;
    let body: any = raw;
    try {
      body = raw ? JSON.parse(raw) : undefined;
    } catch {
      // not JSON
    }
    calls.push({ method, url, body, headers });
    const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
    const html = (h: string, status = 200) => new Response(h, { status, headers: { "content-type": "text/html; charset=utf-8" } });

    if (url.hostname === "admin.example.com") return json({ success: true, data: { allowed: true } });

    if (url.hostname === "www.bing.com" && url.pathname === "/webmasters/oauth/token")
      return json({ access_token: "bing-access-token", token_type: "Bearer", expires_in: 3599, refresh_token: "rotated" });
    if (url.hostname === "ssl.bing.com" || url.hostname === "www.bing.com") {
      if (url.hostname === "www.bing.com" && headers.authorization !== "Bearer bing-access-token") return json({ Message: "Unauthorized" }, 401);
      const m = url.pathname.split("/").pop();
      const page = Number(url.searchParams.get("page"));
      if (m === "GetLinkCounts")
        return json({
          d: {
            __type: "LinkCounts",
            TotalPages: 2,
            Links:
              page === 0
                ? [{ Url: "https://shipsar.com/services/saas-development", Count: 2 }, { Url: "https://shipsar.com/", Count: 5 }]
                : [{ Url: "https://shipsar.com/insights/a", Count: 1 }],
          },
        });
      if (m === "GetUrlLinks") {
        const link = url.searchParams.get("link");
        if (link === "https://shipsar.com/")
          return json({
            d: {
              TotalPages: 1,
              Details: [
                { AnchorText: "Shipsar", Url: "https://www.clutch.co/profile/shipsar" },
                { AnchorText: " web developers ", Url: "https://clutch.co/in/developers" },
                { AnchorText: "", Url: "https://goodfirms.co/company/shipsar" },
              ],
            },
          });
        if (link === "https://shipsar.com/services/saas-development")
          return json({ d: { TotalPages: 3, Details: page === 0 ? [{ AnchorText: "SaaS", Url: "https://blog.example.org/post" }] : [{ AnchorText: "saas", Url: "https://news.example.org/x" }] } });
        return json({ d: { TotalPages: 0, Details: [] } });
      }
      return json({ Message: "unknown" }, 400);
    }

    if (url.hostname === "www.clarity.ms") {
      if (headers.authorization !== "Bearer clarity-secret-token") return json({ message: "Unauthorized" }, 401);
      if (clarityStatus !== 200) return new Response("Too many requests", { status: clarityStatus });
      return json([
        { metricName: "Traffic", information: [{ totalSessionCount: "9554", totalBotSessionCount: "8369", distinctUserCount: "2000", pagesPerSessionPercentage: 1.0931, URL: "https://www.shipsar.com/" }] },
        { metricName: "RageClickCount", information: [{ sessionsCount: "12", sessionsWithMetricPercentage: 2.5, URL: "https://www.shipsar.com/contact" }] },
        { metricName: "DeadClickCount", information: [{ sessionsCount: "3", URL: "https://www.shipsar.com/" }] },
      ]);
    }

    if (url.hostname === "api.dataforseo.com") {
      if (headers.authorization !== `Basic ${Buffer.from(`${LOGIN}:${PASSWORD}`).toString("base64")}`) return json({ status_code: 40100, status_message: "Not authorized.", tasks: [] }, 401);
      const path = url.pathname.replace(/^\/v3/, "");
      const engine = path.includes("chat_gpt") ? "chatgpt" : "gemini";
      if (path.endsWith("/task_post"))
        return json(dfsOk((body as unknown[]).map((t: any, i: number) => ({ id: `${TASK_ID.slice(0, -1)}${i}`, status_code: 20100, status_message: "Task Created.", cost: 0.0012, data: t })), 0.0012 * body.length));
      if (path.endsWith("/live/advanced")) return json(dfsOk([{ id: TASK_ID, status_code: 20000, cost: 0.004, result: [engine === "chatgpt" ? chatGptAnswer : geminiAnswer] }], 0.004));
      if (path.includes("/task_get/advanced/")) {
        if (pending) return json(dfsOk([{ id: TASK_ID, status_code: 40602, status_message: "Task In Queue." }]));
        return json(dfsOk([{ id: TASK_ID, status_code: 20000, result: [engine === "chatgpt" ? chatGptAnswer : geminiAnswer] }]));
      }
      throw new Error(`unexpected DataForSEO path ${path}`);
    }

    if (url.hostname === "www.shipsar.com") {
      const og = (img = "https://www.shipsar.com/og.png") =>
        `<meta property="og:title" content="T"><meta property="og:description" content="D"><meta property="og:image" content="${img}"><meta name="twitter:card" content="summary_large_image">`;
      const head = (title: string, extra = "") =>
        `<!DOCTYPE html><html><head><title>${title}</title><meta name="description" content="A description that is long enough to pass the check for meta description length here."><link rel="canonical" href="https://www.shipsar.com${url.pathname === "/" ? "" : url.pathname}"><script type="application/ld+json">{"@type":"Organization"}</script>${extra}</head>`;
      if (url.pathname === "/sitemap.xml")
        return new Response(
          `<urlset>${["/", "/services/web-development", "/us/web-development", "/insights/orphan"].map((p) => `<url><loc>https://www.shipsar.com${p}</loc></url>`).join("")}</urlset>`,
          { status: 200, headers: { "content-type": "application/xml" } },
        );
      switch (url.pathname) {
        case "/":
          return html(
            `${head("Shipsar Developers | Web and App Development in Delhi", og())}<body><header><nav><a href="/services/web-development">Web</a><a href="/us/web-development">US</a><a href="/about">About</a></nav></header><main><h1>Shipsar</h1><p>${words(400)}</p></main><footer>${words(500)}</footer></body></html>`,
          );
        case "/services/web-development":
          return html(
            `${head(
              "Web Development Company in Delhi | Shipsar",
              `${og("/og.png")}<link rel="alternate" hreflang="en-IN" href="https://www.shipsar.com/services/web-development"><link rel="alternate" hreflang="en-US" href="/us/web-development"><link rel="alternate" hreflang="english" href="/missing-page">`,
            )}<body><h1>Web</h1><p>${words(120)}</p><script>${words(1000)}</script></body></html>`,
          );
        case "/us/web-development":
          return html(
            `${head("Web Development Company in the US | Shipsar", `${og()}<link rel="alternate" hreflang="en-US" href="https://www.shipsar.com/us/web-development">`)}<body><h1>US</h1><p>${words(350)}</p></body></html>`,
          );
        case "/insights/orphan":
          return html(`${head("A post nobody links to | Shipsar")}<body><h1>Post</h1><main>${words(500)}</main></body></html>`);
        case "/about":
          return new Response(null, { status: 200, headers: { "content-type": "text/html" } });
        case "/missing-page":
          return html("gone", 404);
      }
      return html("", 404);
    }
    throw new Error(`unexpected call to ${url.href}`);
  };
}

async function connect(fetchImpl: FetchLike, env: NodeJS.ProcessEnv) {
  const gate = new FetchGate(fetchImpl);
  let t = NOW;
  const http = { fetch: fetchImpl, now: () => (t += 10) };
  const server = buildServer({ gate, seo: { config: readSeoConfig(env), http }, dataforseo: { config: readDataForSeoConfig(env), http } });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

const text = (r: unknown) => (r as { content: { text: string }[] }).content[0].text;
const out = (r: unknown) => JSON.parse(text(r));
const admin = (calls: Call[]) => calls.filter((c) => c.url.hostname === "admin.example.com");
const dfs = (calls: Call[]) => calls.filter((c) => c.url.hostname === "api.dataforseo.com");
const DFS_ENV = { DATAFORSEO_LOGIN: LOGIN, DATAFORSEO_PASSWORD: PASSWORD };

describe("bing_backlinks", () => {
  let calls: Call[];
  beforeEach(() => {
    calls = [];
    resetBingTokenCache();
  });

  it("reads Bing's link answers", () => {
    expect(readLinkCounts({ Links: [{ Url: "https://shipsar.com/", Count: 5 }, { Url: "" }], TotalPages: 2 })).toEqual({ pages: [{ url: "https://shipsar.com/", inbound_links: 5 }], totalPages: 2 });
    const links = readUrlLinks({ Details: [{ AnchorText: " Shipsar ", Url: "https://www.clutch.co/x" }, { Url: "https://clutch.co/y" }, { Url: "https://a.org/" }] }).links;
    expect(links[0]).toEqual({ from_url: "https://www.clutch.co/x", from_domain: "clutch.co", anchor_text: "Shipsar" });
    expect(linkingDomains(links)).toEqual([{ domain: "clutch.co", links: 2 }, { domain: "a.org", links: 1 }]);
    expect(readLinkCounts(null)).toEqual({ pages: [], totalPages: 0 });
  });

  it("lists the site's linked pages, most links first, with sources for the top pages, over OAuth", async () => {
    const env = { BING_OAUTH_CLIENT_ID: "id", BING_OAUTH_CLIENT_SECRET: "bing-client-secret", BING_OAUTH_REFRESH_TOKEN: "bing-refresh-token", BING_SITE_URL: "https://shipsar.com/" };
    const client = await connect(fakeWorld(calls), env);
    const o = out(await client.callTool({ name: "bing_backlinks", arguments: { sources_for_top: 2 } }));
    expect(admin(calls)[0].body).toMatchObject({ resource: "bing", target: "https://shipsar.com/", outcome: "read" });
    expect(o).toMatchObject({ bing_sign_in: "oauth", pages_with_links: 3, total_inbound_links: 8 });
    expect(o.pages.map((p: { url: string }) => p.url)).toEqual(["https://shipsar.com/", "https://shipsar.com/services/saas-development", "https://shipsar.com/insights/a"]);
    expect(o.top_pages_sources[0]).toMatchObject({ page: "https://shipsar.com/", linking_domains: [{ domain: "clutch.co", links: 2 }, { domain: "goodfirms.co", links: 1 }] });
    expect(o.linking_domains_of_top_pages.map((d: { domain: string }) => d.domain)).toEqual(["clutch.co", "news.example.org", "blog.example.org", "goodfirms.co"]);
    const bingCalls = calls.filter((c) => c.url.pathname.startsWith("/webmaster/api.svc/"));
    expect(bingCalls.every((c) => c.url.hostname === "www.bing.com" && !c.url.searchParams.has("apikey"))).toBe(true);
    expect(bingCalls.filter((c) => c.url.pathname.endsWith("GetLinkCounts")).map((c) => c.url.searchParams.get("page"))).toEqual(["0", "1"]);
    expect(text(await client.callTool({ name: "bing_backlinks", arguments: {} }))).not.toMatch(/bing-client-secret|bing-refresh-token|bing-access-token/);
  });

  it("lists every inbound link of one page given as a path, with the API key, and notes unread Bing pages", async () => {
    const client = await connect(fakeWorld(calls), { BING_WEBMASTER_API_KEY: "bing-secret-key", BING_SITE_URL: "https://shipsar.com/" });
    const r = await client.callTool({ name: "bing_backlinks", arguments: { url: "/services/saas-development", max_pages: 2 } });
    const o = out(r);
    expect(o).toMatchObject({ bing_sign_in: "api_key", page: "https://shipsar.com/services/saas-development", inbound_links: 2 });
    expect(o.links.map((l: { anchor_text: string }) => l.anchor_text)).toEqual(["SaaS", "saas"]);
    expect(o.note).toContain("3 pages of links; 2 were read");
    const urlLinks = calls.filter((c) => c.url.pathname.endsWith("GetUrlLinks"));
    expect(urlLinks.every((c) => c.url.hostname === "ssl.bing.com" && c.url.searchParams.get("siteUrl") === "https://shipsar.com/")).toBe(true);
    expect(text(r)).not.toContain("bing-secret-key");
  });
});

describe("clarity_insights", () => {
  let calls: Call[];
  beforeEach(() => (calls = []));

  it("reads metrics as numbers and filters by name", () => {
    const m = readClarity([{ metricName: "Traffic", information: [{ totalSessionCount: "9554", URL: "/", pct: 1.5 }, { totalSessionCount: "2" }] }, { metricName: "DeadClickCount", information: [] }], 1, ["traffic"]);
    expect(m).toEqual([{ metric: "Traffic", rows: [{ totalSessionCount: 9554, URL: "/", pct: 1.5 }], row_count: 2 }]);
    expect(readClarity({ not: "a list" }, 10)).toEqual([]);
  });

  it("says how to set Clarity up when the token is missing, and calls nobody", async () => {
    const client = await connect(fakeWorld(calls), {});
    const r = await client.callTool({ name: "clarity_insights", arguments: {} });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("Connections > Microsoft Clarity");
    expect(calls).toEqual([]);
  });

  it("asks for the last days with the dimensions, logged as a read, without showing the token", async () => {
    const client = await connect(fakeWorld(calls), { CLARITY_API_TOKEN: "clarity-secret-token" });
    const r = await client.callTool({ name: "clarity_insights", arguments: { days: 2, dimensions: ["url", "device"], metrics: ["Rage", "Traffic"] } });
    const o = out(r);
    expect(admin(calls)[0].body).toMatchObject({ resource: "clarity", target: "clarity:2d:url,device", outcome: "read" });
    const c = calls.find((x) => x.url.hostname === "www.clarity.ms")!;
    expect(c.url.pathname).toBe("/export-data/api/v1/project-live-insights");
    expect(Object.fromEntries(c.url.searchParams)).toEqual({ numOfDays: "2", dimension1: "URL", dimension2: "Device" });
    expect(o.metrics.map((m: { metric: string }) => m.metric)).toEqual(["Traffic", "RageClickCount"]);
    expect(o.metrics[0].rows[0].totalSessionCount).toBe(9554);
    expect(text(r)).not.toContain("clarity-secret-token");
  });

  it("explains the daily limit, logs the failure, and never echoes the token", async () => {
    const client = await connect(fakeWorld(calls, { clarityStatus: 429 }), { CLARITY_API_TOKEN: "clarity-secret-token" });
    const r = await client.callTool({ name: "clarity_insights", arguments: {} });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("10 export calls a day");
    expect(admin(calls).at(-1)!.body).toMatchObject({ resource: "clarity", outcome: "failed" });
    expect(text(r) + JSON.stringify(admin(calls).map((x) => x.body))).not.toContain("clarity-secret-token");
  });
});

describe("AI answer check helpers", () => {
  it("builds one task per prompt, with web search for ChatGPT only", () => {
    const t = { keyword: "best app developers delhi", location_code: 2356, language_code: "en", force_web_search: true, tag: "x" };
    expect(aiTaskBody({ engine: "chatgpt", ...t })).toEqual({ keyword: "best app developers delhi", location_code: 2356, language_code: "en", force_web_search: true, tag: "x" });
    expect(aiTaskBody({ engine: "gemini", ...t })).not.toHaveProperty("force_web_search");
    expect(estimateCost(10, "queue")).toBe(0.012);
    expect(estimateCost(4, "live")).toBe(0.016);
    expect(brandCheck("https://www.shipsar.com/x", undefined)).toEqual({ domain: "shipsar.com", names: ["shipsar"] });
  });

  it("finds the brand's name and its site among the sources, and the rival domains", () => {
    const s = summarizeAnswer(chatGptAnswer, brandCheck("shipsar.com", ["Shipsar"]));
    expect(s).toMatchObject({ model: "gpt-5", brand_mentioned: true, site_cited: true, cited_position: 2, in_search_results: true, brands_named: ["Rival Tech", "Shipsar Developers"] });
    expect(s.mention_excerpt).toContain("Shipsar Developers");
    expect(s.cited_domains).toEqual([
      { domain: "clutch.co", sources: 1 },
      { domain: "shipsar.com", sources: 1 },
      { domain: "rival.in", sources: 1 },
    ]);
    const g = summarizeAnswer(geminiAnswer, brandCheck("shipsar.com", ["Shipsar"]));
    expect(g).toMatchObject({ brand_mentioned: false, site_cited: false, cited_position: null, mention_excerpt: null });
    // A word that only contains the name doesn't count.
    expect(summarizeAnswer({ markdown: "Shipsarly is not us" }, brandCheck("shipsar.com", ["Shipsar"])).brand_mentioned).toBe(false);

    const totals = rollUp([
      { engine: "chatgpt", summary: s },
      { engine: "gemini", summary: g },
      { engine: "gemini" },
    ]);
    expect(totals).toMatchObject({ answers: 2, brand_mentioned: 1, site_cited: 1, by_engine: { chatgpt: { answers: 1, site_cited: 1 }, gemini: { answers: 1, site_cited: 0 } } });
    expect(totals.most_cited_domains[0]).toEqual({ domain: "rival.in", cited_in_answers: 2 });
  });
});

describe("ai_answer_check and ai_answer_results", () => {
  let calls: Call[];
  beforeEach(() => (calls = []));
  const prompts = ["best app development company in delhi", "who builds saas products in india"];

  it("dry run (the default) estimates the cost, is logged as dry_run, and calls DataForSEO not at all", async () => {
    const client = await connect(fakeWorld(calls), DFS_ENV);
    const o = out(await client.callTool({ name: "ai_answer_check", arguments: { prompts } }));
    expect(o).toMatchObject({ dry_run: true, mode: "queue", prompt_engine_pairs: 4, estimated_cost_usd: 0.0048, engines: ["ChatGPT", "Gemini"] });
    expect(admin(calls)).toHaveLength(1);
    expect(admin(calls)[0].body).toMatchObject({ resource: "dataforseo", outcome: "dry_run" });
    expect(admin(calls)[0].headers["x-mcp-tool"]).toBe("ai_answer_check");
    expect(dfs(calls)).toEqual([]);
  });

  it("refuses more than 4 live pairs before calling anyone", async () => {
    const client = await connect(fakeWorld(calls), DFS_ENV);
    const r = await client.callTool({ name: "ai_answer_check", arguments: { prompts: [...prompts, "third prompt here"], mode: "live", dry_run: false } });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("at most 4");
    expect(calls).toEqual([]);
  });

  it("queues prompts per engine on dry_run false, then fetches the answers for free", async () => {
    const client = await connect(fakeWorld(calls), DFS_ENV);
    const q = out(await client.callTool({ name: "ai_answer_check", arguments: { prompts, dry_run: false } }));
    expect(admin(calls)[0].body).toMatchObject({ resource: "dataforseo", outcome: "read" });
    const posts = dfs(calls);
    expect(posts.map((c) => c.url.pathname).sort()).toEqual(["/v3/ai_optimization/chat_gpt/llm_scraper/task_post", "/v3/ai_optimization/gemini/llm_scraper/task_post"]);
    const gpt = posts.find((c) => c.url.pathname.includes("chat_gpt"))!;
    expect(gpt.body).toEqual(prompts.map((keyword) => ({ keyword, location_code: 2356, language_code: "en", force_web_search: true, tag: "shipsar-mcp" })));
    expect(posts.find((c) => c.url.pathname.includes("gemini"))!.body[0]).not.toHaveProperty("force_web_search");
    expect(q).toMatchObject({ mode: "queue", queued: 4, cost_usd: 0.0048 });
    expect(q.tasks[0]).toMatchObject({ engine: "chatgpt", prompt: prompts[0] });

    calls.length = 0;
    const r = out(
      await client.callTool({
        name: "ai_answer_results",
        arguments: { tasks: [{ engine: "chatgpt", task_id: TASK_ID }, { engine: "gemini", task_id: TASK_ID, prompt: prompts[0] }], brand_names: ["Shipsar"] },
      }),
    );
    expect(dfs(calls).every((c) => c.method === "GET" && c.url.pathname.includes(`/task_get/advanced/${TASK_ID}`))).toBe(true);
    expect(r).toMatchObject({ cost_usd: 0, done: 2, pending: 0, totals: { answers: 2, brand_mentioned: 1, site_cited: 1 } });
    expect(r.answers[0]).toMatchObject({ engine: "chatgpt", prompt: "best app development company in delhi", status: "done", summary: { cited_position: 2 } });
    expect(text(await client.callTool({ name: "ai_answer_check", arguments: { prompts } }))).not.toContain(PASSWORD);
  });

  it("reports answers that aren't ready as pending, and refuses a made-up task id", async () => {
    const client = await connect(fakeWorld(calls, { pending: true }), DFS_ENV);
    const r = out(await client.callTool({ name: "ai_answer_results", arguments: { tasks: [{ engine: "gemini", task_id: TASK_ID }, { engine: "chatgpt", task_id: "../../appendix/user_data/xx" }] } }));
    expect(r).toMatchObject({ done: 0, pending: 1, failed: 1 });
    expect(r.answers[1].error).toContain("isn't a DataForSEO task id");
    expect(r.next).toContain("pending");
  });

  it("answers live prompts at once, with totals and the real cost", async () => {
    const client = await connect(fakeWorld(calls), DFS_ENV);
    const o = out(await client.callTool({ name: "ai_answer_check", arguments: { prompts: [prompts[0]], mode: "live", dry_run: false } }));
    expect(dfs(calls).map((c) => c.url.pathname).sort()).toEqual(["/v3/ai_optimization/chat_gpt/llm_scraper/live/advanced", "/v3/ai_optimization/gemini/llm_scraper/live/advanced"]);
    expect(o).toMatchObject({ mode: "live", cost_usd: 0.008, totals: { answers: 2, brand_mentioned: 1, site_cited: 1 } });
  });

  it("every paid DataForSEO tool says so in its description, and the free ones don't", async () => {
    const client = await connect(fakeWorld(calls), DFS_ENV);
    const tools = (await client.listTools()).tools;
    const paid = ["keyword_volume", "keyword_ideas", "serp_check", "rank_check", "ranked_keywords", "competitors", "backlinks_summary", "ai_answer_check"];
    for (const name of paid) expect(tools.find((t) => t.name === name)!.description).toMatch(/^PAID: DataForSEO charges for every/);
    for (const name of ["ai_answer_results", "dataforseo_account", "dataforseo_find_location", "bing_backlinks", "clarity_insights", "site_audit"])
      expect(tools.find((t) => t.name === name)!.description).not.toMatch(/^PAID/);
  });
});

describe("site_audit: Open Graph, thin pages, hreflang, orphans", () => {
  let calls: Call[];
  beforeEach(() => (calls = []));

  it("reads social tags, hreflang links and main-content words", () => {
    const f = readPage(
      `<head><meta property="og:title" content="A"><meta property="og:title" content="B"><meta name="twitter:card" content="summary"><link rel="alternate" hreflang="en-IN" href="/x"><link rel="alternate" type="application/rss+xml" href="/feed"></head><body><nav>one two</nav><p>three four five</p><script>six seven</script></body>`,
    );
    expect(f.social).toEqual({ "og:title": "A", "twitter:card": "summary" });
    expect(f.hreflang).toEqual([{ lang: "en-IN", href: "/x" }]);
    expect(f.wordCount).toBe(3);
    expect(mainWordCount("<body><nav>skip</nav><main>only this <b>part</b> counts</main><footer>no</footer></body>")).toBe(4);
    expect(["en", "en-IN", "es-419", "x-default", "zh-Hant-TW"].every((c) => HREFLANG_CODE.test(c))).toBe(true);
    expect(["english", "en_IN", "e"].some((c) => HREFLANG_CODE.test(c))).toBe(false);
  });

  it("flags each new kind of issue on the right pages when the whole sitemap is read", async () => {
    const client = await connect(fakeWorld(calls), {});
    const o = out(await client.callTool({ name: "site_audit", arguments: { include_pages: true } }));
    const urlsOf = (type: string) => (o.issues.find((i: { type: string }) => i.type === type)?.pages ?? []).map((p: { url: string }) => p.url).sort();
    const detailOf = (type: string) => (o.issues.find((i: { type: string }) => i.type === type)?.pages ?? []).map((p: { detail?: string }) => p.detail);

    expect(urlsOf("missing_og_tags")).toEqual(["https://www.shipsar.com/insights/orphan"]);
    expect(urlsOf("missing_twitter_card")).toEqual(["https://www.shipsar.com/insights/orphan"]);
    expect(urlsOf("og_image_not_absolute")).toEqual(["https://www.shipsar.com/services/web-development"]);
    // Script text and the footer don't count as content.
    expect(urlsOf("thin_content")).toEqual(["https://www.shipsar.com/services/web-development"]);
    expect(detailOf("thin_content")).toEqual(["121 words"]);
    expect(urlsOf("hreflang_invalid_code")).toEqual(["https://www.shipsar.com/services/web-development"]);
    expect(urlsOf("hreflang_no_self")).toEqual([]);
    expect(detailOf("hreflang_no_return")).toEqual(["en-US: https://www.shipsar.com/us/web-development doesn't list this page"]);
    expect(detailOf("hreflang_broken_target")).toEqual(["english: https://www.shipsar.com/missing-page answered 404"]);
    expect(urlsOf("orphan_page")).toEqual(["https://www.shipsar.com/insights/orphan"]);
    expect(urlsOf("linked_not_in_sitemap")).toEqual(["https://www.shipsar.com/about"]);
    const home = o.pages.find((p: { url: string }) => p.url === "https://www.shipsar.com/");
    expect(home).toMatchObject({ internal_inlinks: 0, words: 401, og_image: "https://www.shipsar.com/og.png" });
    expect(o.pages.find((p: { url: string }) => p.url.endsWith("/us/web-development")).internal_inlinks).toBe(1);
  });

  it("skips orphan checks, with a note, when only part of the sitemap is read, and takes a thin_words setting", async () => {
    const client = await connect(fakeWorld(calls), {});
    const o = out(await client.callTool({ name: "site_audit", arguments: { max_pages: 2, thin_words: 50 } }));
    const types = o.issues.map((i: { type: string }) => i.type);
    expect(types).not.toContain("orphan_page");
    expect(types).not.toContain("linked_not_in_sitemap");
    expect(types).not.toContain("thin_content");
    expect(o.notes.join(" ")).toContain("Orphan and not-in-sitemap checks were skipped");
  });
});
