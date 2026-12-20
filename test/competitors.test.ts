import { describe, expect, it } from "vitest";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { newDb as newPgMem } from "pg-mem";
import { barChart, lineChart } from "../src/competitors/charts.js";
import { cronAuthorized, handleCompetitorCron } from "../src/competitors/cron.js";
import { cleanUsername, discover, DiscoveryError, metrics, postsPerWeek } from "../src/competitors/discovery.js";
import { runDailySnapshots } from "../src/competitors/job.js";
import { handleCompetitorRoutes } from "../src/competitors/routes.js";
import { CompetitorLimit, CompetitorStore, MAX_COMPETITORS } from "../src/competitors/store.js";
import { summarize } from "../src/competitors/summary.js";
import { makeSession, SESSION_COOKIE } from "../src/dashboard/auth.js";
import { handleDashboard } from "../src/dashboard/handler.js";
import type { DashboardConfig } from "../src/external/config.js";
import { MemoryRedis } from "../src/external/redis.js";
import { ExternalStore, Sealer, type Connections, type Db } from "../src/external/store.js";
import type { FetchLike } from "../src/gate.js";
import { GraphClient } from "../src/instagram/graph.js";
import type { InstagramDeps } from "../src/instagramTools.js";
import { buildServer } from "../src/tools.js";
import { FetchGate } from "./fetchGate.js";

const KEY = "a".repeat(64);
const SECRET = "s".repeat(40);
const newDb = () => {
  const { Pool } = newPgMem().adapters.createPg();
  return new Pool() as unknown as Db;
};

/** A settable clock shared by both stores. */
function clock(start = "2026-12-01T06:00:00Z") {
  let t = Date.parse(start);
  return { now: () => new Date(t), ms: () => t, set: (iso: string) => void (t = Date.parse(iso)), addDays: (n: number) => void (t += n * 86_400_000), tick: () => void (t += 60_000) };
}

function stores(c = clock()) {
  const db = newDb();
  const external = new ExternalStore(db, new MemoryRedis(), new Sealer(KEY), c.now);
  return { db, external, competitors: new CompetitorStore(external), c };
}

type Profile = { followers: number; posts?: { id: string; like_count?: number; comments_count?: number; timestamp?: string }[] };

/** Meta's business_discovery, faked: `profiles` by username; anything else is "not a business account". */
function fakeGraph(profiles: Record<string, Profile>, seen: URL[] = [], errorFor: Record<string, { code: number; message: string }> = {}): FetchLike {
  return async (input) => {
    const url = new URL(input);
    seen.push(url);
    const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
    if (url.hostname === "admin.example.com") return json({ ok: true });
    const fields = url.searchParams.get("fields") ?? "";
    const m = /^business_discovery\.username\(([^)]+)\)/.exec(fields);
    if (!m) return json({ error: { message: "unexpected", code: 100 } }, 400);
    const user = m[1];
    if (errorFor[user]) return json({ error: errorFor[user] }, 400);
    const p = profiles[user];
    if (!p) return json({ error: { message: "Invalid user id", code: 110 } }, 400);
    return json({
      business_discovery: {
        id: `ig-${user}`,
        username: user,
        name: user.toUpperCase(),
        followers_count: p.followers,
        follows_count: 10,
        media_count: 100 + (p.posts?.length ?? 0),
        media: { data: (p.posts ?? []).map((x) => ({ media_type: "IMAGE", permalink: `https://www.instagram.com/p/${x.id}/`, caption: `post ${x.id}`, ...x })) },
      },
    });
  };
}

const igFor = (f: FetchLike) => (_c: Connections): InstagramDeps => ({ client: new GraphClient("tok", "secret", f), igUserId: "17841", username: "acme" });

describe("usernames and numbers", () => {
  it("cleans usernames and profile links, and refuses the rest", () => {
    expect(cleanUsername(" @Acme.Studio ")).toBe("acme.studio");
    expect(cleanUsername("https://www.instagram.com/rival_co/?hl=en")).toBe("rival_co");
    expect(cleanUsername("instagram.com/rival")).toBe("rival");
    expect(cleanUsername("not a name")).toBeNull();
    expect(cleanUsername("a".repeat(31))).toBeNull();
    expect(cleanUsername("x){id}")).toBeNull();
  });

  it("averages engagement over the sampled posts, noting hidden likes", () => {
    const m = metrics({ followers: 1000, posts: [{ likes: 40, comments: 10 } as never, { likes: 20, comments: 10 } as never] });
    expect(m).toEqual({ postsSampled: 2, avgLikes: 30, avgComments: 10, engagementRate: 4, likesHidden: false });
    expect(metrics({ followers: 1000, posts: [{ likes: null, comments: 10 } as never] }).likesHidden).toBe(true);
    expect(metrics({ followers: 0, posts: [{ likes: 1, comments: 1 } as never] }).engagementRate).toBeNull();
    expect(metrics({ followers: 10, posts: [] }).postsSampled).toBe(0);
  });

  it("works out posts a week from post dates", () => {
    const now = Date.parse("2026-12-15T00:00:00Z");
    const posts = [1, 3, 5, 7, 9, 11, 13].map((d) => ({ postedAt: new Date(now - d * 86_400_000).toISOString() }));
    expect(postsPerWeek(posts, now)).toBe(3.8);
    expect(postsPerWeek([{ postedAt: null }], now)).toBeNull();
  });
});

describe("business discovery", () => {
  it("asks for the profile and latest posts on the account's own Instagram", async () => {
    const seen: URL[] = [];
    const d = await discover(new GraphClient("tok", "secret", fakeGraph({ rival: { followers: 500, posts: [{ id: "m1", like_count: 5, comments_count: 1, timestamp: "2026-12-01T10:00:00+0000" }] } }, seen)), "17841", "@Rival");
    expect(seen[0].pathname).toBe("/v23.0/17841");
    expect(seen[0].searchParams.get("fields")).toMatch(/^business_discovery\.username\(rival\)\{id,username,name,followers_count,follows_count,media_count,media\.limit\(12\)/);
    expect(seen[0].searchParams.get("appsecret_proof")).toMatch(/^[0-9a-f]{64}$/);
    expect(d).toMatchObject({ igId: "ig-rival", username: "rival", followers: 500, posts: [{ id: "m1", likes: 5, comments: 1, postedAt: "2026-12-01T10:00:00.000Z" }] });
  });

  it("says plainly when an account can't be read, the limit is reached or the sign-in expired", async () => {
    const f = fakeGraph({}, [], { busy: { code: 4, message: "Application request limit reached" }, gone: { code: 190, message: "expired" } });
    const client = new GraphClient("tok", null, f);
    await expect(discover(client, "1", "personal.one")).rejects.toMatchObject({ kind: "missing", message: expect.stringContaining("Business or Creator") });
    await expect(discover(client, "1", "busy")).rejects.toMatchObject({ kind: "limited" });
    await expect(discover(client, "1", "gone")).rejects.toMatchObject({ kind: "expired" });
    await expect(discover(client, "1", "bad name!")).rejects.toBeInstanceOf(DiscoveryError);
  });
});

describe("competitor store", () => {
  it("keeps each account's list separate, with a limit", async () => {
    const { external, competitors } = stores();
    const a = (await external.createAccount("a@x.com", { verified: true }))!;
    const b = (await external.createAccount("b@x.com", { verified: true }))!;
    const first = await competitors.add(a.id, "rival");
    expect(first.created).toBe(true);
    expect((await competitors.add(a.id, "rival")).created).toBe(false);
    expect(await competitors.list(b.id)).toEqual([]);
    expect(await competitors.get(b.id, first.competitor.id)).toBeNull();
    expect(await competitors.remove(b.id, first.competitor.id)).toBe(false);
    for (let i = 1; i < MAX_COMPETITORS; i++) await competitors.add(a.id, `r${i}`);
    await expect(competitors.add(a.id, "one.more")).rejects.toBeInstanceOf(CompetitorLimit);
    expect(await competitors.remove(a.id, first.competitor.id)).toBe(true);
    expect(await competitors.list(a.id)).toHaveLength(MAX_COMPETITORS - 1);
  });

  it("saves one snapshot a day and works out growth over 7 and 30 days", async () => {
    const { external, competitors, c } = stores();
    const a = (await external.createAccount("a@x.com", { verified: true }))!;
    const { competitor } = await competitors.add(a.id, "rival");
    const snap = async (followers: number, mediaCount: number) => {
      const d = { igId: "1", username: "rival", name: "Rival", followers, follows: 1, mediaCount, posts: [{ id: `p${c.now().toISOString().slice(0, 10)}`, caption: null, mediaType: "IMAGE", productType: "FEED", permalink: null, postedAt: c.now().toISOString(), likes: 10, comments: 2 }] };
      await competitors.record(competitor.id, d, metrics(d));
    };
    await snap(1000, 50);
    await snap(1010, 50); // same day: replaced
    expect(await competitors.history(competitor.id, "2026-01-01")).toHaveLength(1);
    c.addDays(23);
    await snap(1100, 55);
    c.addDays(7);
    await snap(1250, 60);
    const fresh = (await competitors.get(a.id, "rival"))!;
    const s = summarize(fresh, await competitors.history(competitor.id, "2026-01-01"));
    expect(s).toMatchObject({ day: "2026-12-31", followers: 1250, followers7d: 150, followers30d: 240, followers30dPct: 23.76, posts30d: 10, lastError: null });
    expect((await competitors.posts(competitor.id)).map((p) => p.id)).toEqual(["p2026-12-31", "p2026-12-24", "p2026-12-01"]);
  });

  it("offers each competitor once per day to the job", async () => {
    const { external, competitors, c } = stores();
    const a = (await external.createAccount("a@x.com", { verified: true }))!;
    const { competitor } = await competitors.add(a.id, "rival");
    expect((await competitors.due(10)).map((x) => x.id)).toEqual([competitor.id]);
    await competitors.recordError(competitor.id, "nope");
    expect(await competitors.due(10)).toEqual([]);
    c.addDays(1);
    expect(await competitors.due(10)).toHaveLength(1);
  });
});

describe("daily job", () => {
  it("snapshots every account's competitors on its own Instagram, logs once per account, and is done for the day", async () => {
    const { external, competitors, c } = stores();
    const a = (await external.createAccount("a@x.com", { verified: true }))!;
    const b = (await external.createAccount("b@x.com", { verified: true }))!;
    await external.setConnection(a.id, "instagram", { token: "tok-a", expiresAt: null, igUserId: "17841", username: "acme", accounts: [], connectedAt: c.now().toISOString() });
    await competitors.add(a.id, "rival");
    await competitors.add(a.id, "gone.private");
    await competitors.add(b.id, "rival"); // b has no Instagram connected
    const seen: URL[] = [];
    const f = fakeGraph({ rival: { followers: 800, posts: [{ id: "m1", like_count: 30, comments_count: 2 }] } }, seen);
    const clientFor = (conn: Connections): InstagramDeps => (conn.instagram ? { client: new GraphClient(conn.instagram.token, null, f), igUserId: conn.instagram.igUserId } : { problem: "Instagram isn't connected." });
    const run = () => runDailySnapshots({ external, competitors, meta: null, deadline: Date.now() + 10_000, clientFor, batch: 2 });
    expect(await run()).toEqual({ checked: 3, saved: 1, failed: 2, accounts: 2, unfinished: false });
    expect(seen).toHaveLength(2);
    const list = await competitors.list(a.id);
    const rival = list.find((x) => x.username === "rival")!;
    const gone = list.find((x) => x.username === "gone.private")!;
    expect(rival.lastSnapshotAt).not.toBeNull();
    expect(gone.lastError).toMatch(/Business or Creator/);
    expect((await competitors.list(b.id))[0].lastError).toMatch(/isn't connected/);
    expect((await external.recent(a.id)).filter((e) => e.target === "competitor snapshots")).toHaveLength(1);
    expect(await run()).toMatchObject({ checked: 0 });
    expect(seen).toHaveLength(2);
  });

  it("stops calling an account's Instagram once its hourly limit is reached", async () => {
    const { external, competitors, c } = stores();
    const a = (await external.createAccount("a@x.com", { verified: true }))!;
    for (const u of ["busy", "r1", "r2"]) {
      await competitors.add(a.id, u);
      c.tick();
    }
    const seen: URL[] = [];
    const f = fakeGraph({ r1: { followers: 1 }, r2: { followers: 1 } }, seen, { busy: { code: 17, message: "User request limit reached" } });
    const s = await runDailySnapshots({ external, competitors, meta: null, deadline: Date.now() + 10_000, clientFor: igFor(f), concurrency: 1 });
    expect(s).toMatchObject({ saved: 0, failed: 3 });
    expect(seen).toHaveLength(1);
  });

  it("keeps skipping an account that hit its hourly limit in later batches of the same run", async () => {
    const { external, competitors, c } = stores();
    const a = (await external.createAccount("a@x.com", { verified: true }))!;
    for (const u of ["busy", "r1", "r2", "r3"]) {
      await competitors.add(a.id, u);
      c.tick();
    }
    const seen: URL[] = [];
    const f = fakeGraph({ r1: { followers: 1 }, r2: { followers: 1 }, r3: { followers: 1 } }, seen, { busy: { code: 17, message: "User request limit reached" } });
    const s = await runDailySnapshots({ external, competitors, meta: null, deadline: Date.now() + 10_000, clientFor: igFor(f), concurrency: 1, batch: 1 });
    expect(s).toMatchObject({ saved: 0, failed: 4 });
    expect(seen).toHaveLength(1);
  });

  it("one account whose connections can't be read doesn't stop the run", async () => {
    const { external, competitors, c } = stores();
    const a = (await external.createAccount("a@x.com", { verified: true }))!;
    const b = (await external.createAccount("b@x.com", { verified: true }))!;
    await competitors.add(a.id, "r1");
    c.tick();
    await competitors.add(b.id, "r2");
    const realConnections = external.connections.bind(external);
    external.connections = async (id: string) => {
      if (id === a.id) throw new Error("database hiccup");
      return realConnections(id);
    };
    const s = await runDailySnapshots({ external, competitors, meta: null, deadline: Date.now() + 10_000, clientFor: igFor(fakeGraph({ r1: { followers: 1 }, r2: { followers: 2 } })) });
    expect(s).toMatchObject({ checked: 2, saved: 1, failed: 1 });
    expect((await competitors.list(a.id))[0].lastError).toMatch(/couldn't be read/);
  });

  it("checks never-tried competitors before ones already tried, so new ones aren't starved", async () => {
    const { db, external, competitors, c } = stores();
    const a = (await external.createAccount("a@x.com", { verified: true }))!;
    await competitors.add(a.id, "old");
    c.tick();
    await competitors.add(a.id, "new");
    // "old" was tried on an earlier day and is due again; "new" was never tried.
    await db.query(`UPDATE mcpx_competitors SET last_attempt_at = '2000-01-01T00:00:00.000Z' WHERE username = 'old'`);
    expect((await competitors.due(1))[0]?.username).toBe("new");
  });

  it("leaves the rest for the next run when time runs out", async () => {
    const { external, competitors } = stores();
    const a = (await external.createAccount("a@x.com", { verified: true }))!;
    await competitors.add(a.id, "r1");
    const s = await runDailySnapshots({ external, competitors, meta: null, deadline: 0, clientFor: igFor(fakeGraph({ r1: { followers: 1 } })) });
    expect(s).toMatchObject({ checked: 0, unfinished: true });
  });
});

describe("cron endpoint", () => {
  it("needs CRON_SECRET and the exact bearer header", async () => {
    expect(cronAuthorized(undefined, "Bearer x")).toBe(false);
    expect(cronAuthorized("short", "Bearer short")).toBe(false);
    expect(cronAuthorized("a-long-cron-secret-value", "Bearer a-long-cron-secret-value")).toBe(true);
    expect(cronAuthorized("a-long-cron-secret-value", "Bearer a-long-cron-secret-valuX")).toBe(false);

    const { external } = stores();
    const config = { meta: null } as unknown as DashboardConfig;
    const srv = createServer((req, res) => void handleCompetitorCron(req, res, { store: external, config }, { secret: req.headers["x-no-secret"] ? "" : "a-long-cron-secret-value", clientFor: igFor(fakeGraph({})) }));
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/api/cron/competitors`;
    try {
      expect((await fetch(url)).status).toBe(401);
      expect((await fetch(url, { headers: { authorization: "Bearer wrong" } })).status).toBe(401);
      const ok = await fetch(url, { headers: { authorization: "Bearer a-long-cron-secret-value" } });
      expect(ok.status).toBe(200);
      expect(await ok.json()).toMatchObject({ checked: 0, saved: 0 });
    } finally {
      srv.close();
    }
  });
});

describe("competitors page", () => {
  async function setup(profiles: Record<string, Profile> = { rival: { followers: 900, posts: [{ id: "m1", like_count: 50, comments_count: 4 }] } }) {
    const s = stores();
    const account = (await s.external.createAccount("ana@acme.io", { verified: true }))!;
    await s.external.setConnection(account.id, "instagram", { token: "tok", expiresAt: null, igUserId: "17841", username: "acme", accounts: [], connectedAt: s.c.now().toISOString() });
    const out: { status?: number; body?: string; to?: string } = {};
    const call = async (route: string, method: string, form: Record<string, string> = {}, q = "") => {
      Object.assign(out, { status: undefined, body: undefined, to: undefined });
      const handled = await handleCompetitorRoutes(route, method, form, new URLSearchParams(q), {
        account,
        store: s.external,
        config: { meta: null } as unknown as DashboardConfig,
        html: (status, body) => Object.assign(out, { status, body }),
        redirect: (to) => Object.assign(out, { to }),
        clientFor: igFor(fakeGraph(profiles)),
      });
      return { handled, ...out };
    };
    return { ...s, account, call };
  }

  it("adds an account with a first snapshot, shows it with charts, and removes it", async () => {
    const { call, competitors, account, external } = await setup();
    expect((await call("settings", "GET")).handled).toBe(false);
    const added = await call("competitors/add", "POST", { username: "https://instagram.com/Rival" });
    const id = (await competitors.list(account.id))[0].id;
    expect(added.to).toBe(`/competitors?n=added&c=${id}`);
    const page = await call("competitors", "GET", {}, `n=added&c=${id}`);
    expect(page.status).toBe(200);
    expect(page.body).toContain("@rival");
    expect(page.body).toContain("6%"); // (50 + 4) / 900
    expect(page.body).toContain('<svg class="chart"');
    expect(page.body).toContain('aria-current="page"><svg');
    expect(page.body).toContain("https://www.instagram.com/p/m1/");
    expect(page.body).not.toContain("<script");
    expect((await external.recent(account.id)).some((e) => e.target === "competitor @rival")).toBe(true);
    expect((await call("competitors/remove", "POST", { id })).to).toBe("/competitors?n=removed");
    expect(await competitors.list(account.id)).toEqual([]);
  });

  it("doesn't keep an account Instagram can't find, and refuses bad names", async () => {
    const { call, competitors, account } = await setup();
    const r = await call("competitors/add", "POST", { username: "@my.personal" });
    expect(r.status).toBe(400);
    expect(r.body).toContain("Business or Creator");
    expect(await competitors.list(account.id)).toEqual([]);
    expect((await call("competitors/add", "POST", { username: "<b>hi</b>" })).body).toContain("&lt;b&gt;hi&lt;/b&gt;");
  });

  it("limits refreshes to twice an hour per competitor", async () => {
    const { call, competitors, account } = await setup();
    await call("competitors/add", "POST", { username: "rival" });
    const id = (await competitors.list(account.id))[0].id;
    expect((await call("competitors/refresh", "POST", { id })).to).toBe(`/competitors?n=refreshed&c=${id}`);
    await call("competitors/refresh", "POST", { id });
    expect((await call("competitors/refresh", "POST", { id })).to).toBe(`/competitors?e=limit&c=${id}`);
  });

  it("is in the dashboard's sidebar and needs a session", async () => {
    const { external, account } = await setup();
    const config: DashboardConfig = { publicUrl: "http://127.0.0.1", sessionSecret: SECRET, google: null, meta: null, secureCookies: false };
    const srv = createServer((req, res) => void handleDashboard(req, res, undefined, { store: external, config, mailer: null }));
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    try {
      expect((await fetch(`${base}/competitors`, { redirect: "manual" })).headers.get("location")).toBe("/login");
      const res = await fetch(`${base}/competitors`, { headers: { cookie: `${SESSION_COOKIE}=${makeSession(SECRET, account.id, account.sessionVersion)}` } });
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain('href="/competitors" class="sub" aria-current="page"');
      expect(res.headers.get("content-security-policy")).toContain("default-src 'none'");
    } finally {
      srv.close();
    }
  });
});

describe("charts", () => {
  it("draws a line over days and bars largest first, escaping labels", () => {
    const line = lineChart(
      [
        { day: "2026-12-01", value: 100 },
        { day: "2026-12-02", value: null },
        { day: "2026-12-03", value: 120 },
      ],
      { label: "Followers" },
    );
    expect(line).toContain("<polyline");
    expect(line).toContain("Followers: 100 on 1 Dec, 120 on 3 Dec.");
    expect(lineChart([{ day: "2026-12-01", value: 1 }], { label: "x" })).toContain("second daily snapshot");
    const bars = barChart([{ label: "@a", value: 1 }, { label: "<x>", value: 3, you: true }, { label: "@none", value: null }], { label: "Rate" });
    expect(bars.indexOf("&lt;x&gt;")).toBeLessThan(bars.indexOf("@a"));
    expect(bars).toContain('class="bar you"');
    expect(bars).not.toContain("@none");
  });
});

describe("MCP tools", () => {
  async function connect() {
    const s = stores();
    const account = (await s.external.createAccount("a@x.com", { verified: true }))!;
    const f = fakeGraph({ rival: { followers: 2000, posts: [{ id: "m1", like_count: 100, comments_count: 20 }] } });
    const server = buildServer({ gate: new FetchGate(f), instagram: igFor(f)({}), competitors: { store: s.competitors, accountId: account.id } });
    const [x, y] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "1" });
    await Promise.all([server.connect(x), client.connect(y)]);
    return { client, ...s, account };
  }
  const data = (r: unknown) => JSON.parse((r as { content: { text: string }[] }).content[0].text);

  it("tracks an account, lists it and gives its history", async () => {
    const { client } = await connect();
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(["ig_competitors", "ig_competitor_history", "ig_competitor_track"]));
    const t = data(await client.callTool({ name: "ig_competitor_track", arguments: { username: "@rival" } }));
    expect(t).toMatchObject({ added: true, first_snapshot: { username: "rival", followers: 2000, engagementRate: 6 } });
    expect(data(await client.callTool({ name: "ig_competitors", arguments: {} }))).toMatchObject({ tracked: 1, competitors: [{ username: "rival", followers: 2000 }] });
    const h = data(await client.callTool({ name: "ig_competitor_history", arguments: { username: "rival" } }));
    expect(h.snapshots).toHaveLength(1);
    expect(h.best_posts[0]).toMatchObject({ id: "m1", likes: 100 });
    const nope = await client.callTool({ name: "ig_competitor_track", arguments: { username: "my.personal" } });
    expect(nope.isError).toBe(true);
    expect(data(await client.callTool({ name: "ig_competitor_track", arguments: { username: "rival", action: "remove" } }))).toEqual({ removed: true, username: "rival" });
  });
});
