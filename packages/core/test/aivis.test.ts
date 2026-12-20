import { beforeEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildServer } from "../src/tools.js";
import { newDb as newPgMem } from "pg-mem";
import { aiOverviewAnswer, estimate } from "../src/aivis/engines.js";
import { cronAuthorized, handleAiVisibilityCron } from "../src/aivis/cron.js";
import { collect, queueAccount, runAiVisibility } from "../src/aivis/job.js";
import { buildReport } from "../src/aivis/report.js";
import { handleAiVisibilityRoutes } from "../src/aivis/routes.js";
import { parseCompetitor, scoreAnswer } from "../src/aivis/score.js";
import { addDays, AiVisibilityStore, isDue, MAX_PROMPTS } from "../src/aivis/store.js";
import { MemoryRedis } from "../src/external/redis.js";
import { ExternalStore, Sealer, type Account, type Db } from "../src/external/store.js";
import type { FetchLike } from "../src/gate.js";
import type { SeoHttp } from "../src/seo/http.js";

const KEY = "a".repeat(64);
const DAY = "2026-12-20";
const newDb = () => {
  const { Pool } = newPgMem().adapters.createPg();
  return new Pool() as unknown as Db;
};

const answerFor = (prompt: string) => ({
  model: "gpt-x",
  keyword: prompt,
  markdown: `For ${prompt}, people often pick Rival Co first, then Acme Digital, then Other Agency.`,
  sources: [
    { title: "Clutch", domain: "clutch.co", url: "https://clutch.co/in/seo" },
    { title: "Acme", domain: "www.acme.com", url: "https://www.acme.com/seo" },
  ],
  brand_entities: [{ title: "Rival Co" }, { title: "Acme Digital" }],
});

const serpWithAio = {
  keyword: "best seo agency",
  items: [
    {
      type: "ai_overview",
      markdown: "Top choices include Acme and Rival Co.",
      references: [{ source: "Rival", domain: "rival.com", url: "https://rival.com/", title: "Rival" }],
      items: [{ markdown: "Acme", references: [{ domain: "acme.com", url: "https://acme.com/about", title: "About Acme" }] }],
    },
    { type: "organic", rank_group: 1, domain: "rival.com", url: "https://rival.com/" },
  ],
};

type Call = { method: string; path: string; body: any };

/** DataForSEO, faked: task_post queues, task_get answers once `ready` is true. */
function fakeDfs(calls: Call[], state: { ready: boolean; balance?: boolean; noAio?: boolean }): FetchLike {
  let n = 0;
  const keywords = new Map<string, string>();
  return async (input, init) => {
    const url = new URL(input);
    const path = url.pathname.replace("/v3", "");
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method: init?.method ?? "GET", path, body });
    const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
    if (state.balance === false) return json({ status_code: 40200, status_message: "Payment Required." }, 402);
    if (path.endsWith("/task_post")) {
      const tasks = (body as any[]).map((t) => {
        const id = `00000000-0000-0000-0000-${String(++n).padStart(12, "0")}`;
        keywords.set(id, t.keyword);
        return { id, status_code: 20100, status_message: "Task Created.", data: t };
      });
      return json({ status_code: 20000, status_message: "Ok.", cost: 0.0012 * tasks.length, tasks });
    }
    const id = path.split("/").pop()!;
    if (!state.ready) return json({ status_code: 20000, cost: 0, tasks: [{ id, status_code: 40602, status_message: "Task In Queue." }] });
    const keyword = keywords.get(id) ?? "x";
    const result = path.includes("/serp/") ? (state.noAio ? { keyword, items: [{ type: "organic" }] } : serpWithAio) : answerFor(keyword);
    return json({ status_code: 20000, cost: 0, tasks: [{ id, status_code: 20000, status_message: "Ok.", result: [result] }] });
  };
}

describe("AI visibility: scoring", () => {
  const tracked = { domain: "acme.com", brandNames: ["Acme"], competitors: [{ name: "Rival Co", domain: "rival.com" }, { name: "Other Agency", domain: null }, { name: "Nobody", domain: null }] };

  it("finds the brand, its place among brands named, and its cited source", () => {
    const s = scoreAnswer(answerFor("best seo agency"), tracked);
    expect(s).toMatchObject({ answered: true, brandMentioned: true, brandPosition: 2, siteCited: true, citedPosition: 2 });
    expect(s.competitors).toEqual([
      { name: "Rival Co", mentioned: true, position: 1, cited: false },
      { name: "Other Agency", mentioned: true, position: 3, cited: false },
      { name: "Nobody", mentioned: false, position: null, cited: false },
    ]);
    expect(s.citedDomains).toContain("clutch.co");
  });

  it("doesn't count a name inside another word", () => {
    const s = scoreAnswer({ markdown: "Acmeville has many agencies.", sources: [] }, tracked);
    expect(s.brandMentioned).toBe(false);
  });

  it("turns Google's AI Overview into an answer, or none", () => {
    const a = aiOverviewAnswer(serpWithAio)!;
    expect(a.model).toBe("Google AI Overview");
    const s = scoreAnswer(a, tracked);
    expect(s).toMatchObject({ brandMentioned: true, brandPosition: 1, siteCited: true });
    expect(s.competitors[0]).toMatchObject({ name: "Rival Co", position: 2, cited: true });
    expect(aiOverviewAnswer({ items: [{ type: "organic" }] })).toBeNull();
    expect(scoreAnswer(null, tracked)).toMatchObject({ answered: false, brandMentioned: false });
  });

  it("reads competitor lines", () => {
    expect(parseCompetitor("Rival Co, https://www.rival.com/x")).toEqual({ name: "Rival Co", domain: "rival.com" });
    expect(parseCompetitor("Other Agency")).toEqual({ name: "Other Agency", domain: null });
    expect(parseCompetitor("rival.com")).toEqual({ name: "rival", domain: "rival.com" });
    expect(parseCompetitor("  ")).toBeNull();
  });

  it("estimates the cost per check and per month", () => {
    expect(estimate(10, ["chatgpt", "gemini", "google_ai_overview"], 1)).toEqual({ per_check_usd: 0.036, checks_per_month: 30, per_month_usd: 1.08 });
    expect(estimate(10, ["chatgpt"], 7)).toEqual({ per_check_usd: 0.012, checks_per_month: 5, per_month_usd: 0.06 });
  });

  it("knows when a check is due", () => {
    expect(isDue(null, 7, DAY)).toBe(true);
    expect(isDue(addDays(DAY, -1), 1, DAY)).toBe(true);
    expect(isDue(addDays(DAY, -6), 7, DAY)).toBe(false);
    expect(isDue(addDays(DAY, -7), 7, DAY)).toBe(true);
  });
});

describe("AI visibility: tracking", () => {
  let store: ExternalStore;
  let aiv: AiVisibilityStore;
  let account: Account;
  let now: number;
  let calls: Call[];
  let state: { ready: boolean; balance?: boolean; noAio?: boolean };
  let http: SeoHttp;

  beforeEach(async () => {
    now = Date.parse(`${DAY}T01:15:00Z`);
    store = new ExternalStore(newDb(), new MemoryRedis(), new Sealer(KEY), () => new Date(now));
    aiv = new AiVisibilityStore(store, () => new Date(now));
    account = (await store.createAccount("ana@acme.com", { verified: true }))!;
    await store.setConnection(account.id, "site", { url: "https://www.acme.com" });
    await store.setConnection(account.id, "dataforseo", { login: "l", password: "dfs-pass" });
    calls = [];
    state = { ready: false };
    http = { fetch: fakeDfs(calls, state), now: () => now };
    await aiv.saveSettings(account.id, { engines: ["chatgpt", "google_ai_overview"], everyDays: 1, market: "india", brandNames: ["Acme"], competitors: [{ name: "Rival Co", domain: "rival.com" }], monthlyCapUsd: null });
    await aiv.addPrompts(account.id, ["best seo agency in Delhi", "affordable seo company"]);
  });

  const job = () => runAiVisibility({ external: store, store: aiv, http, deadline: now + 45_000, clock: () => now });

  it("keeps prompts unique and within the limit", async () => {
    const r = await aiv.addPrompts(account.id, ["BEST SEO agency in delhi", "hi", "new prompt here"]);
    expect(r.added.map((p) => p.text)).toEqual(["new prompt here"]);
    expect(r.skipped.map((s) => s.why)).toEqual(["Already tracked.", "Prompts are 3 to 300 characters."]);
    const many = Array.from({ length: MAX_PROMPTS }, (_, i) => `prompt number ${i}`);
    const r2 = await aiv.addPrompts(account.id, many);
    expect((await aiv.prompts(account.id)).length).toBe(MAX_PROMPTS);
    expect(r2.skipped.at(-1)!.why).toMatch(/up to 50/);
  });

  it("does nothing while tracking is off", async () => {
    expect(await job()).toMatchObject({ queued: 0, accounts_checked: 0 });
    expect(calls).toHaveLength(0);
  });

  it("queues each prompt on each engine once a day, then scores the answers", async () => {
    await aiv.setEnabled(account.id, true);
    const first = await job();
    expect(first).toMatchObject({ queued: 4, accounts_checked: 1, cost_usd: 0.0048 });
    const posts = calls.filter((c) => c.path.endsWith("/task_post"));
    expect(posts.map((c) => c.path)).toEqual(["/ai_optimization/chat_gpt/llm_scraper/task_post", "/serp/google/organic/task_post"]);
    expect(posts[0].body[0]).toMatchObject({ keyword: "best seo agency in Delhi", location_code: 2356, force_web_search: true });
    expect(posts[1].body[0]).toMatchObject({ load_async_ai_overview: true });

    // A second run the same day queues nothing more; answers aren't ready yet.
    calls.length = 0;
    expect(await job()).toMatchObject({ queued: 0, still_pending: 4 });
    expect(calls.some((c) => c.path.endsWith("/task_post"))).toBe(false);

    state.ready = true;
    expect((await collect({ external: store, store: aiv, http, deadline: now + 10_000, clock: () => now })).collected).toBe(4);
    const checks = await aiv.checks(account.id, DAY);
    expect(checks.every((c) => c.status === "done" && c.brandMentioned)).toBe(true);
    expect(checks.find((c) => c.engine === "chatgpt")).toMatchObject({ brandPosition: 2, siteCited: true });
    expect(await aiv.monthSpend(account.id, DAY)).toBeCloseTo(0.0048, 6);

    const report = buildReport(checks, await aiv.prompts(account.id), await aiv.settings(account.id), addDays(DAY, -29));
    expect(report.totals).toMatchObject({ answers: 4, mentioned: 4, mention_rate_pct: 100 });
    expect(report.share_of_voice.find((x) => x.name === "Rival Co")).toMatchObject({ mentioned: 4 });
    expect(report.by_engine.map((e) => e.engine)).toEqual(["chatgpt", "google_ai_overview"]);

    // Next day it's due again.
    now += 86_400_000;
    expect(await job()).toMatchObject({ queued: 4 });
    expect((await store.recent(account.id)).some((e) => e.who === "AI visibility (daily)" && e.resource === "dataforseo")).toBe(true);
  });

  it("counts a search with no AI Overview as no answer", async () => {
    await aiv.setEnabled(account.id, true);
    await job();
    state.ready = true;
    state.noAio = true;
    await collect({ external: store, store: aiv, http, deadline: now + 10_000, clock: () => now });
    const aio = (await aiv.checks(account.id, DAY)).filter((c) => c.engine === "google_ai_overview");
    expect(aio.every((c) => c.status === "done" && c.answered === false)).toBe(true);
  });

  it("checks weekly accounts only every 7 days", async () => {
    await aiv.saveSettings(account.id, { ...(await aiv.settings(account.id)), everyDays: 7 });
    await aiv.setEnabled(account.id, true);
    expect(await job()).toMatchObject({ queued: 4 });
    now += 3 * 86_400_000;
    expect(await job()).toMatchObject({ queued: 0 });
    now += 4 * 86_400_000;
    expect(await job()).toMatchObject({ queued: 4 });
  });

  it("skips an account without DataForSEO, and one past its monthly cap", async () => {
    await aiv.setEnabled(account.id, true);
    await store.removeConnection(account.id, "dataforseo");
    const r = await job();
    expect(r.queued).toBe(0);
    expect(r.skipped[0].why).toMatch(/DataForSEO isn't connected/);
    expect(calls).toHaveLength(0);

    await store.setConnection(account.id, "dataforseo", { login: "l", password: "dfs-pass" });
    await aiv.saveSettings(account.id, { ...(await aiv.settings(account.id)), monthlyCapUsd: 0.001 });
    const r2 = await job();
    expect(r2.skipped[0].why).toMatch(/cap/);
    expect(calls).toHaveLength(0);
  });

  it("tries again on the next run when DataForSEO refuses everything", async () => {
    await aiv.setEnabled(account.id, true);
    state.balance = false;
    expect(await job()).toMatchObject({ queued: 0 });
    expect((await aiv.settings(account.id)).lastError).toMatch(/balance/);
    expect((await aiv.settings(account.id)).lastQueuedDay).toBeNull();
    state.balance = true;
    expect(await job()).toMatchObject({ queued: 4 });
  });

  it("never queues the same day twice, even with Check now", async () => {
    await aiv.setEnabled(account.id, true);
    expect((await queueAccount({ external: store, store: aiv, http }, await aiv.settings(account.id), true)).queued).toBe(4);
    expect((await queueAccount({ external: store, store: aiv, http }, await aiv.settings(account.id), true)).why).toMatch(/today/);
    expect(await job()).toMatchObject({ queued: 0 });
  });

  it("removes a prompt with its history", async () => {
    await aiv.setEnabled(account.id, true);
    await job();
    const [p] = await aiv.prompts(account.id);
    expect(await aiv.removePrompt(account.id, p.id)).toBe(true);
    expect((await aiv.checks(account.id, DAY)).some((c) => c.promptId === p.id)).toBe(false);
    expect(await aiv.removePrompt(account.id, p.id)).toBe(false);
  });

  it("keeps what a removed prompt's checks cost, so removing prompts can't reset the monthly cap", async () => {
    await aiv.setEnabled(account.id, true);
    await job();
    const before = await aiv.monthSpend(account.id, DAY);
    expect(before).toBeGreaterThan(0);
    for (const p of await aiv.prompts(account.id)) await aiv.removePrompt(account.id, p.id);
    expect(await aiv.monthSpend(account.id, DAY)).toBeCloseTo(before, 6);
  });

  it("records a paid retry on a day whose first try failed, instead of losing it", async () => {
    const [p] = await aiv.prompts(account.id);
    await aiv.addCheck({ accountId: account.id, promptId: p.id, engine: "chatgpt", day: DAY, taskId: null, costUsd: 0, error: "Task refused." });
    await aiv.addCheck({ accountId: account.id, promptId: p.id, engine: "chatgpt", day: DAY, taskId: "task-paid", costUsd: 0.0012 });
    const [c] = (await aiv.checks(account.id, DAY)).filter((x) => x.promptId === p.id && x.engine === "chatgpt");
    expect(c).toMatchObject({ status: "queued" });
    expect(await aiv.monthSpend(account.id, DAY)).toBeCloseTo(0.0012, 6);
    expect((await aiv.pending(10, account.id)).map((x) => x.taskId)).toContain("task-paid");
    // A queued check is never overwritten by another try.
    await aiv.addCheck({ accountId: account.id, promptId: p.id, engine: "chatgpt", day: DAY, taskId: "task-other", costUsd: 0.0012 });
    expect((await aiv.pending(10, account.id)).map((x) => x.taskId)).not.toContain("task-other");
  });

  it("doesn't free the day after a timeout, which may have been charged, so it can't pay twice", async () => {
    await aiv.setEnabled(account.id, true);
    const slow: SeoHttp = { fetch: async () => { throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" }); }, now: () => now };
    const r = await queueAccount({ external: store, store: aiv, http: slow }, await aiv.settings(account.id), true);
    expect(r.queued).toBe(0);
    expect((await aiv.settings(account.id)).lastQueuedDay).toBe(DAY);
    expect((await aiv.settings(account.id)).lastError).toMatch(/may have charged/);
    expect((await queueAccount({ external: store, store: aiv, http }, await aiv.settings(account.id), true)).why).toMatch(/today/);
    expect(calls).toHaveLength(0);
  });

  it("won't add prompts over MCP while tracking is on, so a tool call can't raise the spend the user confirmed", async () => {
    const allow = { allowGoogleRead: async () => undefined, logGoogleFailure: async () => undefined, allowExternal: async () => undefined, logExternalFailure: async () => undefined };
    const server = buildServer({ gate: allow, aiVisibility: { store: aiv, external: store, accountId: account.id, http } } as never);
    const [x, y] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "1" });
    await Promise.all([server.connect(x), client.connect(y)]);
    const call = async (args: Record<string, unknown>) => client.callTool({ name: "ai_visibility_prompts", arguments: args });
    expect((await call({ add: ["seo agency near me"] })).isError).toBeFalsy();
    await aiv.setEnabled(account.id, true);
    const refused = await call({ add: ["one more paid prompt"] });
    expect(refused.isError).toBe(true);
    expect(JSON.stringify(refused.content)).toMatch(/dashboard/);
    expect((await aiv.prompts(account.id)).map((p) => p.text)).not.toContain("one more paid prompt");
    const [p] = await aiv.prompts(account.id);
    expect((await call({ remove: [p.id] })).isError).toBeFalsy();
    await client.close();
  });

  describe("pages", () => {
    const run = async (route: string, method: string, f: Record<string, string> = {}, all: Record<string, string[]> = {}, q = "") => {
      const out: { status?: number; body?: string; to?: string } = {};
      const handled = await handleAiVisibilityRoutes(route, method, f, new URLSearchParams(q), {
        account,
        store,
        all: (k) => all[k] ?? [],
        html: (status, body) => Object.assign(out, { status, body }),
        redirect: (to) => Object.assign(out, { to }),
        http,
        now: () => new Date(now),
      });
      return { handled, ...out };
    };

    it("shows the cost before tracking is on, and turns on only at that cost", async () => {
      const page = await run("ai-visibility", "GET");
      expect(page.status).toBe(200);
      // 2 prompts × (ChatGPT + AI Overview) × 30 days
      expect(page.body).toContain("Turn on tracking at about $0.144 a month");
      expect((await run("ai-visibility/on", "POST", { estimate: "0.01" })).status).toBe(409);
      expect((await aiv.settings(account.id)).enabled).toBe(false);
      expect((await run("ai-visibility/on", "POST", { estimate: "0.144" })).to).toBe("/ai-visibility?n=on");
      expect((await aiv.settings(account.id)).enabled).toBe(true);
      expect(calls).toHaveLength(0);
    });

    it("saves settings and prompts from the forms", async () => {
      const saved = await run("ai-visibility/settings", "POST", { every_days: "7", market: "united_states", brand_names: "Acme, Acme Digital", competitors: "Rival Co, rival.com\nOther", monthly_cap: "$2" }, { engines: ["gemini", "nope"] });
      expect(saved.to).toBe("/ai-visibility?n=saved");
      expect(await aiv.settings(account.id)).toMatchObject({ engines: ["gemini"], everyDays: 7, market: "united_states", brandNames: ["Acme", "Acme Digital"], monthlyCapUsd: 2 });
      expect((await run("ai-visibility/settings", "POST", { every_days: "5", market: "india" }, { engines: [] })).status).toBe(400);
      expect((await run("ai-visibility/prompts", "POST", { prompts: "seo company near me\n\nbest seo agency in delhi" })).body).toMatch(/Added 1/);
      expect((await run("other", "GET")).handled).toBe(false);
    });

    it("refuses Check now while tracking is off", async () => {
      expect((await run("ai-visibility/check-now", "POST")).status).toBe(400);
      expect(calls).toHaveLength(0);
    });
  });
});

describe("AI visibility: cron", () => {
  it("needs the secret", () => {
    const s = "x".repeat(20);
    expect(cronAuthorized(s, `Bearer ${s}`)).toBe(true);
    expect(cronAuthorized(s, "Bearer nope")).toBe(false);
    expect(cronAuthorized("short", "Bearer short")).toBe(false);
  });

  it("refuses without CRON_SECRET or the right header", async () => {
    const store = new ExternalStore(newDb(), new MemoryRedis(), new Sealer(KEY));
    const res = (() => {
      const r: any = { status: 0, body: "" };
      r.writeHead = (s: number) => ((r.status = s), r);
      r.end = (b: string) => ((r.body = b), r);
      return r;
    })();
    await handleAiVisibilityCron({ method: "GET", headers: {} } as any, res, { store }, { secret: "" });
    expect(res.status).toBe(503);
    await handleAiVisibilityCron({ method: "GET", headers: { authorization: "Bearer wrong" } } as any, res, { store }, { secret: "y".repeat(20) });
    expect(res.status).toBe(401);
    await handleAiVisibilityCron({ method: "GET", headers: { authorization: `Bearer ${"y".repeat(20)}` } } as any, res, { store }, { secret: "y".repeat(20) });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({ queued: 0 });
  });
});
