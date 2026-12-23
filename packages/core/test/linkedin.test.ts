import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { newDb as newPgMem } from "pg-mem";
import { hashPassword, makeSession, SESSION_COOKIE } from "../src/dashboard/auth.js";
import { handleDashboard, type Form } from "../src/dashboard/handler.js";
import type { DashboardConfig } from "../src/external/config.js";
import { MemoryRedis } from "../src/external/redis.js";
import { ExternalStore, Sealer, type Db } from "../src/external/store.js";
import type { FetchLike } from "../src/gate.js";
import { linkedinConnect } from "../src/linkedin/api.js";
import { plainText } from "../src/linkedin/data.js";
import { buildServer } from "../src/tools.js";
import { FetchGate } from "./fetchGate.js";

const SECRET = "s".repeat(40);
const APP = { clientId: "id", clientSecret: "shh" };
let now = new Date("2026-12-20T10:00:00Z");
const ms = (d: string) => Date.parse(`${d}T00:00:00Z`);

type Call = { url: string; headers: Record<string, string>; body: string };
/** LinkedIn with two Pages; `fail` makes matching paths answer that status. */
function fakeLinkedIn(calls: Call[], fail: (url: string) => number = () => 0): FetchLike {
  return async (url, init) => {
    if (url.startsWith("https://admin.example.com/")) return new Response("{}"); // the test gate
    calls.push({ url, headers: init?.headers as Record<string, string>, body: String(init?.body ?? "") });
    const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
    const bad = fail(url);
    if (bad) return json({ message: "no" }, bad);
    if (url.includes("/oauth/v2/accessToken")) return json({ access_token: "new-token", expires_in: 5_184_000 });
    if (url.includes("/organizationAcls")) return json({ elements: [{ organization: "urn:li:organization:11" }, { organizationTarget: "urn:li:organization:22" }] });
    if (url.includes("/organizations/11")) return json({ localizedName: "Acme", vanityName: "acme", localizedWebsite: "https://acme.io", staffCountRange: "SIZE_2_TO_10" });
    if (url.includes("/organizations/22")) return json({ localizedName: "Beta <b>" });
    if (url.includes("/networkSizes/")) return json({ firstDegreeSize: 900 });
    if (url.includes("/posts?")) return json({ elements: [{ id: "urn:li:share:1", commentary: "Hello \\(all\\) {hashtag|\\#|seo}", publishedAt: ms("2026-12-10"), lifecycleState: "PUBLISHED" }, { id: "urn:li:ugcPost:2", commentary: "=Quiet", publishedAt: ms("2026-12-09") }, { id: "urn:li:share:3", lifecycleState: "DRAFT" }] });
    if (url.includes("shares=List")) return json({ elements: [{ share: "urn:li:share:1", totalShareStatistics: { impressionCount: 200, clickCount: 6, likeCount: 3, commentCount: 1, shareCount: 0 } }] });
    if (url.includes("ugcPosts=List")) return json({ elements: [] });
    if (url.includes("ShareStatistics")) return json({ elements: [{ timeRange: { start: ms("2026-12-10") }, totalShareStatistics: { impressionCount: 100, clickCount: 5, likeCount: 4, commentCount: 1, shareCount: 0 } }, { timeRange: { start: ms("2026-11-10") }, totalShareStatistics: { impressionCount: 50 } }] });
    if (url.includes("FollowerStatistics") && url.includes("timeIntervals")) return json({ elements: [{ timeRange: { start: ms("2026-12-10") }, followerGains: { organicFollowerGain: 7, paidFollowerGain: 2 } }] });
    if (url.includes("FollowerStatistics")) return json({ elements: [{ followerCountsByFunction: [{ function: "urn:li:function:10", followerCounts: { organicFollowerCount: 5 } }, { function: "urn:li:function:25", followerCounts: { organicFollowerCount: 9 } }], followerCountsByStaffCountRange: [{ staffCountRange: "SIZE_10001_OR_MORE", followerCounts: { organicFollowerCount: 1 } }] }] });
    if (url.includes("organizationPageStatistics")) return json({ elements: [{ timeRange: { start: ms("2026-12-10") }, totalPageStatistics: { views: { allPageViews: { pageViews: 30 } } } }] });
    return json({}, 404);
  };
}

const newStore = () => {
  const { Pool } = newPgMem().adapters.createPg();
  return new ExternalStore(new Pool() as unknown as Db, new MemoryRedis(), new Sealer("a".repeat(64)), () => now);
};
const connection = (over = {}) => ({ token: "tok", expiresAt: "2027-02-10T00:00:00Z", pages: [{ id: "11", name: "Acme", vanity: "acme" }, { id: "22", name: "Beta <b>" }], pageId: "11", connectedAt: "2026-12-20T00:00:00Z", ...over });

let store: ExternalStore;
let accountId: string;
let cookie: string;
let calls: Call[];
beforeEach(async () => {
  now = new Date("2026-12-20T10:00:00Z");
  calls = [];
  store = newStore();
  const a = (await store.createAccount("ana@acme.io", { verified: true, passwordHash: await hashPassword("a long enough password") }))!;
  accountId = a.id;
  cookie = `${SESSION_COOKIE}=${makeSession(SECRET, a.id, a.sessionVersion)}`;
});

async function tools(f: FetchLike, conn: ReturnType<typeof connection> | undefined = connection()) {
  const server = buildServer({ gate: new FetchGate(f), linkedin: { store, accountId, app: APP, connection: conn, fetch: f } });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "1" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
    return { error: r.isError === true, text: r.content[0].text, data: r.isError ? null : JSON.parse(r.content[0].text) };
  };
}

describe("LinkedIn sign-in", () => {
  it("lists every Page the person administers, and refuses a sign-in with none", async () => {
    const got = await linkedinConnect(APP, "https://x/cb", "code", fakeLinkedIn(calls), now.getTime());
    expect(got.pages).toEqual([{ id: "11", name: "Acme", vanity: "acme" }, { id: "22", name: "Beta <b>" }]);
    expect(got.expiresAt).toBe("2027-02-18T10:00:00.000Z");
    expect(calls[0].url).not.toContain("shh");
    expect(calls[1].headers).toMatchObject({ authorization: "Bearer new-token", "linkedin-version": "202611", "x-restli-protocol-version": "2.0.0" });
    const none: FetchLike = async (u) => new Response(JSON.stringify(u.includes("accessToken") ? { access_token: "t" } : { elements: [] }));
    await expect(linkedinConnect(APP, "https://x/cb", "c", none)).rejects.toThrow(/Super admin/);
  });
});

describe("li_* tools", () => {
  it("read any connected Page, and read LinkedIn once for all of them", async () => {
    const run = await tools(fakeLinkedIn(calls));
    const first = await run("li_pages");
    expect(first.text).toContain("Acme");
    expect(first.data.pages.map((p: { id: string; default: boolean }) => [p.id, p.default])).toEqual([["11", true], ["22", false]]);
    expect(calls).toHaveLength(0);
    const ins = (await run("li_page_insights", { days: 28, daily: true })).data;
    expect(ins.totals).toEqual({ impressions: 100, clicks: 5, reactions: 4, comments: 1, reposts: 0, followers: 9, views: 30, engagement: 10 });
    expect(ins.period_before).toMatchObject({ impressions: 50, followers: null });
    expect(ins.daily).toHaveLength(28);
    const n = calls.length;
    expect(n).toBeLessThanOrEqual(9);
    expect((await run("li_page_profile")).data).toMatchObject({ name: "Acme", website: "https://acme.io", size: "2 to 10 people", followers: 900 });
    const posts = (await run("li_posts", { sort_by: "impressions" })).data.posts;
    expect(posts).toMatchObject([{ text: "Hello (all) #seo", impressions: 200, engagement: 5 }, { text: "=Quiet", impressions: 0, engagement: null }]);
    expect((await run("li_audience")).data).toMatchObject({ by_job_function: [{ name: "Sales", followers: 9 }, { name: "Finance", followers: 5 }], by_company_size: [{ name: "10,001 or more people" }] });
    expect(calls).toHaveLength(n);
    expect((await run("li_page_profile", { page_id: "22" })).data.name).toBe("Beta <b>");
    expect(calls.length).toBeGreaterThan(n);
    expect(await run("li_posts", { page_id: "99" })).toMatchObject({ error: true, text: expect.stringMatching(/isn't connected/) });
    expect((await run("li_page_insights", { start_date: "2024-01-01" })).text).toMatch(/last 12 months/);
  });

  it("say what LinkedIn refused, keep the older numbers, and ask again only later", async () => {
    await (await tools(fakeLinkedIn(calls)))("li_page_profile");
    now = new Date("2026-12-20T17:00:00Z");
    calls = [];
    const run = await tools(fakeLinkedIn(calls, (u) => (u.includes("ShareStatistics") || u.includes("networkSizes") ? 429 : 0)));
    const r = (await run("li_page_insights")).data;
    expect(r.totals.impressions).toBe(100);
    expect(r.followers_now).toBe(900);
    expect(r.not_available.content).toMatch(/daily call limit/);
    const n = calls.length;
    await run("li_page_insights");
    expect(calls).toHaveLength(n);
  });

  it("renew a sign-in that's about to end, and explain a missing connection", async () => {
    const conn = connection({ expiresAt: "2026-12-22T00:00:00Z", refreshToken: "r1" });
    await store.setConnection(accountId, "linkedin", conn);
    await (await tools(fakeLinkedIn(calls), conn))("li_page_profile");
    expect(calls.filter((c) => c.url.includes("accessToken"))).toHaveLength(1);
    expect(calls.at(-1)!.headers.authorization).toBe("Bearer new-token");
    expect((await store.connections(accountId)).linkedin).toMatchObject({ token: "new-token", refreshToken: "r1", pageId: "11" });
    const server = buildServer({ gate: new FetchGate(fakeLinkedIn([])), linkedin: { app: APP } });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "t", version: "1" });
    await Promise.all([server.connect(a), client.connect(b)]);
    expect(JSON.stringify(await client.callTool({ name: "li_pages", arguments: {} }))).toMatch(/press Connect LinkedIn/);
  });

  it("turns LinkedIn's text format into plain text", () => {
    expect(plainText("Hi @[Ana \\(CEO\\)](urn:li:person:x) \\_ok\\_ {hashtag|\\#|ai}")).toBe("Hi Ana (CEO) _ok_ #ai");
  });
});

describe("the LinkedIn page and connection", () => {
  let server: Server;
  let origin: string;
  let config: DashboardConfig;
  beforeAll(async () => {
    server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const form = Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString())) as Form;
      await handleDashboard(req, res, form, { store, config, mailer: null, fetch: fakeLinkedIn(calls) });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    config = { publicUrl: origin, sessionSecret: SECRET, google: null, meta: null, linkedin: APP, secureCookies: false };
  });
  afterAll(() => server.close());
  const get = (path: string, c = cookie) => fetch(origin + path, { redirect: "manual", headers: { cookie: c } });

  it("connects with a state check, shows the report for each Page, and deletes the data with the connection", async () => {
    expect(await (await get("/linkedin")).text()).toContain('href="/settings#c-linkedin"');
    const go = await get("/connect/linkedin");
    const auth = new URL(go.headers.get("location")!);
    expect(auth.origin + auth.pathname).toBe("https://www.linkedin.com/oauth/v2/authorization");
    expect(auth.searchParams.get("scope")).toBe("rw_organization_admin r_organization_social");
    expect(auth.searchParams.get("redirect_uri")).toBe(`${origin}/connect/linkedin/callback`);
    expect((await get("/connect/linkedin/callback?code=c&state=forged")).status).toBe(400);
    expect((await store.connections(accountId)).linkedin).toBeUndefined();
    const state = go.headers.get("set-cookie")!.split(";")[0];
    const back = await get(`/connect/linkedin/callback?code=c&state=${encodeURIComponent(auth.searchParams.get("state")!)}`, `${cookie}; ${state}`);
    expect(back.headers.get("location")).toBe("/settings?n=linkedin");
    expect(await (await get("/settings")).text()).toContain("2 Pages connected");

    const page = await (await get("/linkedin?range=28")).text();
    for (const s of ["<h1>LinkedIn</h1>", "Impressions", "New followers", "Hello (all) #seo", "Sales", 'href="/linkedin/22?range=28"', "Beta &lt;b&gt;"]) expect(page).toContain(s);
    expect(page).not.toContain("Beta <b>");
    const n = calls.length;
    expect((await get("/linkedin/11?range=90")).status).toBe(200);
    const csv = await (await get("/linkedin/11/export.csv?range=28&table=posts")).text();
    expect(csv).toContain("'=Quiet");
    expect(calls).toHaveLength(n);
    expect((await get("/linkedin/99")).status).toBe(404);

    const rows = async () => (await store.parts().query(`SELECT page_id FROM mcpx_linkedin_pages`)).length;
    expect(await rows()).toBe(1);
    const gone = await fetch(`${origin}/connections/linkedin/remove`, { method: "POST", redirect: "manual", headers: { cookie, origin, "content-type": "application/x-www-form-urlencoded" } });
    expect(gone.status).toBe(303);
    expect(await rows()).toBe(0);
  });
});
