import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { newDb as newPgMem } from "pg-mem";
import { makeSession, SESSION_COOKIE } from "../src/dashboard/auth.js";
import { handleDashboard, type Form } from "../src/dashboard/handler.js";
import type { DashboardConfig } from "../src/external/config.js";
import { MemoryRedis } from "../src/external/redis.js";
import { ExternalStore, Sealer, type Db } from "../src/external/store.js";
import type { FetchLike } from "../src/gate.js";
import { GraphClient } from "../src/instagram/graph.js";
import { fillTemplate, windowOpen } from "../src/instagram/inbox.js";
import { checkPost, parseMediaLine, publishPostNow, runPublisher, stepPost, utcToZoned, zonedToUtc, type PostForm } from "../src/automation/publisher.js";
import { cronAuthorized } from "../src/automation/publishCron.js";
import { ScheduleInboxStore, type NewPost } from "../src/automation/scheduleInboxStore.js";

const KEY = "a".repeat(64);
const SECRET = "s".repeat(40);
const newDb = () => {
  const { Pool } = newPgMem().adapters.createPg();
  return new Pool() as unknown as Db;
};

const IG = { token: "user-tok", expiresAt: null, igUserId: "17841", username: "acme", accounts: [{ id: "17841", username: "acme", page: "Acme" }], connectedAt: "2026-12-01T00:00:00Z" };

type Call = { method: string; path: string; params: URLSearchParams; body: URLSearchParams; auth?: string };

interface MetaState {
  containerStatus: string[];
  quotaUsed: number;
  lastFromPersonAt: string;
  failCreate?: { status: number; code: number; message: string };
}

/** Meta's Graph API, faked: publishing, the Page behind the account, conversations and comments. */
function fakeMeta(calls: Call[], state: MetaState): FetchLike {
  let statusCall = 0;
  let made = 0;
  return async (input, init) => {
    const url = new URL(input);
    const method = init?.method ?? "GET";
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const body = new URLSearchParams(String(init?.body ?? ""));
    const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
    const path = url.pathname.replace("/v23.0", "");
    calls.push({ method, path, params: url.searchParams, body, auth: headers.authorization });
    if (headers.authorization === "Bearer dead") return json({ error: { message: "Error validating access token", code: 190 } }, 400);
    // Publishing
    if (path === "/17841/media" && method === "POST") {
      if (state.failCreate) return json({ error: { message: state.failCreate.message, code: state.failCreate.code } }, state.failCreate.status);
      return json({ id: `c${++made}` });
    }
    if (/^\/c\d+$/.test(path) && method === "GET") return json({ status_code: state.containerStatus[Math.min(statusCall++, state.containerStatus.length - 1)] });
    if (path === "/17841/content_publishing_limit") return json({ data: [{ quota_usage: state.quotaUsed, config: { quota_total: 100 } }] });
    if (path === "/17841/media_publish") return json({ id: "post1" });
    if (path === "/post1") return json({ permalink: "https://www.instagram.com/p/abc/" });
    // The Page and its token
    if (path === "/me/accounts") return json({ data: [{ id: "page9", name: "Acme", access_token: "page-tok", instagram_business_account: { id: "17841" } }] });
    const conv = {
      id: "conv_1",
      updated_time: state.lastFromPersonAt,
      participants: { data: [{ id: "17841", username: "acme" }, { id: "igsid42", username: "Bob.Buyer" }] },
      messages: {
        data: [
          { id: "m2", message: "How much is the blue one?", created_time: state.lastFromPersonAt, from: { id: "igsid42", username: "Bob.Buyer" } },
          { id: "m1", message: "Hi! Thanks for following.", created_time: "2026-12-01T10:00:00Z", from: { id: "17841", username: "acme" } },
        ],
      },
    };
    if (path === "/page9/conversations") return json({ data: [conv] });
    if (path === "/conv_1") return json(conv);
    if (path === "/page9/messages") return json({ recipient_id: "igsid42", message_id: "mid1" });
    // Comments
    if (path === "/17841/media" && method === "GET")
      return json({
        data: [
          {
            id: "m1",
            caption: "Launch day",
            permalink: "https://www.instagram.com/p/xyz/",
            timestamp: "2026-12-20T09:00:00Z",
            comments_count: 1,
            comments: { data: [{ id: "555", text: "Price?", username: "carol", timestamp: "2026-12-20T12:00:00Z", from: { id: "c1" } }] },
          },
        ],
      });
    if (path === "/555/replies") return json({ id: "r1" });
    if (path === "/555" && method === "POST") return json({ success: true });
    return json({ error: { message: `unexpected ${method} ${path}` } }, 404);
  };
}

const NOW = Date.parse("2026-12-20T12:00:00Z");
const form = (o: Partial<PostForm>): PostForm => ({ kind: "image", media: "https://cdn.acme.io/a.jpg", caption: "Hello", when: "2026-12-24T18:30", timeZone: "Asia/Kolkata", shareToFeed: true, now: false, ...o });
const ig = { igUserId: "17841", username: "acme" };

describe("scheduler: times and checks", () => {
  it("reads the form's time on the chosen zone's clock", () => {
    expect(zonedToUtc("2026-12-24T18:30", "Asia/Kolkata")).toBe("2026-12-24T13:00:00.000Z");
    expect(zonedToUtc("2026-07-01T09:00", "America/New_York")).toBe("2026-07-01T13:00:00.000Z");
    expect(zonedToUtc("2026-01-01T09:00", "America/New_York")).toBe("2026-01-01T14:00:00.000Z");
    expect(utcToZoned("2026-12-24T13:00:00.000Z", "Asia/Kolkata")).toBe("2026-12-24T18:30");
    expect(zonedToUtc("not a date", "UTC")).toBeNull();
  });

  it("accepts only public https media, and tells videos from photos", () => {
    expect(parseMediaLine("https://cdn.acme.io/clip.MP4?v=2")).toEqual({ type: "video", url: "https://cdn.acme.io/clip.MP4?v=2" });
    expect(parseMediaLine("video: https://cdn.acme.io/clip")).toEqual({ type: "video", url: "https://cdn.acme.io/clip" });
    expect(parseMediaLine("https://cdn.acme.io/a.jpg")?.type).toBe("image");
    for (const bad of ["http://cdn.acme.io/a.jpg", "https://localhost/a.jpg", "https://10.0.0.1/a.jpg", "https://files.internal/a.jpg", "ftp://x.io/a"]) expect(parseMediaLine(bad)).toBeNull();
  });

  it("checks each kind against Instagram's rules", () => {
    expect(checkPost(form({}), ig, NOW)).toMatchObject({ post: { kind: "image", publishAt: "2026-12-24T13:00:00.000Z", media: [{ type: "image" }] } });
    expect(checkPost(form({ kind: "reel", media: "https://cdn.acme.io/clip" }), ig, NOW)).toMatchObject({ post: { media: [{ type: "video" }] } });
    expect(checkPost(form({ kind: "carousel" }), ig, NOW)).toMatchObject({ error: expect.stringMatching(/2 to 10/) });
    expect(checkPost(form({ kind: "carousel", media: "https://a.io/1.jpg\nhttps://a.io/2.mp4" }), ig, NOW)).toMatchObject({ post: { media: [{ type: "image" }, { type: "video" }] } });
    expect(checkPost(form({ kind: "story", caption: "no" }), ig, NOW)).toMatchObject({ error: expect.stringMatching(/stories/) });
    expect(checkPost(form({ caption: Array.from({ length: 31 }, (_, i) => `#t${i}`).join(" ") }), ig, NOW)).toMatchObject({ error: expect.stringMatching(/30 hashtags/) });
    expect(checkPost(form({ caption: "x".repeat(2201) }), ig, NOW)).toMatchObject({ error: expect.stringMatching(/2200/) });
    expect(checkPost(form({ when: "2026-12-01T10:00" }), ig, NOW)).toMatchObject({ error: expect.stringMatching(/passed/) });
    expect(checkPost(form({ when: "", now: true }), ig, NOW)).toMatchObject({ post: { publishAt: new Date(NOW).toISOString() } });
    expect(checkPost(form({ media: "http://insecure.io/a.jpg" }), ig, NOW)).toMatchObject({ error: expect.stringMatching(/public https/) });
  });
});

describe("scheduler: publishing", () => {
  let db: Db;
  let store: ExternalStore;
  let automation: ScheduleInboxStore;
  let accountId: string;
  let now = NOW;
  const newPost = (o: Partial<NewPost> = {}): NewPost => ({ igUserId: "17841", igUsername: "acme", kind: "image", media: [{ type: "image", url: "https://cdn.acme.io/a.jpg" }], caption: "Hi", shareToFeed: true, publishAt: new Date(now).toISOString(), timeZone: "Asia/Kolkata", ...o });
  const setup = async (state: Partial<MetaState> = {}) => {
    const calls: Call[] = [];
    const meta = fakeMeta(calls, { containerStatus: ["FINISHED"], quotaUsed: 3, lastFromPersonAt: "2026-12-20T11:00:00Z", ...state });
    const deps = { automation, store, meta: { appId: "a", appSecret: "s", configId: "c" }, client: (t: string) => new GraphClient(t, "s", meta), now: () => now };
    return { calls, deps };
  };

  beforeEach(async () => {
    now = NOW;
    db = newDb();
    store = new ExternalStore(db, new MemoryRedis(), new Sealer(KEY), () => new Date(now));
    accountId = (await store.createAccount("ana@acme.io", { verified: true }))!.id;
    await store.setConnection(accountId, "instagram", IG);
    automation = new ScheduleInboxStore(store, () => new Date(now));
  });

  it("publishes a due photo: container, quota check, publish, permalink", async () => {
    const { calls, deps } = await setup();
    const p = await automation.addPost(accountId, newPost());
    expect(await runPublisher(deps)).toMatchObject({ published: 1 });
    const saved = (await automation.post(accountId, p.id))!;
    expect(saved).toMatchObject({ status: "published", mediaId: "post1", permalink: "https://www.instagram.com/p/abc/" });
    const create = calls.find((c) => c.path === "/17841/media")!;
    expect(create.body.get("image_url")).toBe("https://cdn.acme.io/a.jpg");
    expect(create.auth).toBe("Bearer user-tok");
    expect(calls.map((c) => c.path)).toContain("/17841/content_publishing_limit");
    expect((await store.recent(accountId)).some((e) => e.who === "scheduler" && e.outcome === "applied")).toBe(true);
  });

  it("prepares a reel early, then publishes it at its time", async () => {
    const { calls, deps } = await setup({ containerStatus: ["IN_PROGRESS", "FINISHED"] });
    const p = await automation.addPost(accountId, newPost({ kind: "reel", media: [{ type: "video", url: "https://cdn.acme.io/r.mp4" }], publishAt: new Date(now + 10 * 60_000).toISOString() }));
    expect(await runPublisher(deps)).toMatchObject({ waiting: 1 });
    expect((await automation.post(accountId, p.id))!).toMatchObject({ status: "processing", containerId: "c1" });
    expect(calls.find((c) => c.path === "/17841/media")!.body.get("media_type")).toBe("REELS");
    expect(await runPublisher(deps)).toMatchObject({ waiting: 1 }); // processed, but not its time yet
    expect((await automation.post(accountId, p.id))!.note).toMatch(/goes out at its time/);
    expect(calls.some((c) => c.path === "/17841/media_publish")).toBe(false);
    now += 11 * 60_000;
    expect(await runPublisher(deps)).toMatchObject({ published: 1 });
  });

  it("leaves posts more than 20 minutes away alone", async () => {
    const { calls, deps } = await setup();
    await automation.addPost(accountId, newPost({ publishAt: new Date(now + 3600_000).toISOString() }));
    expect(await runPublisher(deps)).toMatchObject({ published: 0, waiting: 0 });
    expect(calls).toHaveLength(0);
  });

  it("makes each carousel item, then the carousel", async () => {
    const { calls, deps } = await setup();
    await automation.addPost(accountId, newPost({ kind: "carousel", media: [{ type: "image", url: "https://a.io/1.jpg" }, { type: "video", url: "https://a.io/2.mp4" }] }));
    expect(await runPublisher(deps)).toMatchObject({ published: 1 });
    const creates = calls.filter((c) => c.path === "/17841/media" && c.method === "POST");
    expect(creates.map((c) => c.body.get("is_carousel_item"))).toEqual(["true", "true", null]);
    expect(creates[1].body.get("media_type")).toBe("VIDEO");
    expect(creates[2].body.get("children")).toBe("c1,c2");
  });

  it("waits while the 24-hour publishing limit is used up", async () => {
    const { calls, deps } = await setup({ quotaUsed: 100 });
    const p = await automation.addPost(accountId, newPost());
    expect(await runPublisher(deps)).toMatchObject({ waiting: 1 });
    expect((await automation.post(accountId, p.id))!.note).toMatch(/limit of 100/);
    expect(calls.some((c) => c.path === "/17841/media_publish")).toBe(false);
  });

  it("fails a post Instagram can't use, with the reason, and an expired sign-in", async () => {
    const { deps } = await setup({ containerStatus: ["ERROR"] });
    const p = await automation.addPost(accountId, newPost());
    expect(await runPublisher(deps)).toMatchObject({ failed: 1 });
    expect((await automation.post(accountId, p.id))!.error).toMatch(/couldn't use the media/);

    await store.setConnection(accountId, "instagram", { ...IG, expiresAt: new Date(now - 1000).toISOString() });
    const q = await automation.addPost(accountId, newPost());
    await runPublisher(deps);
    expect((await automation.post(accountId, q.id))!.error).toMatch(/expired/);
  });

  it("retries a passing error, then gives up after three tries", async () => {
    const { deps } = await setup({ failCreate: { status: 500, code: 2, message: "Service temporarily unavailable" } });
    const p = await automation.addPost(accountId, newPost());
    await runPublisher(deps);
    expect((await automation.post(accountId, p.id))!).toMatchObject({ status: "queued", attempts: 1 });
    await runPublisher(deps);
    await runPublisher(deps);
    expect((await automation.post(accountId, p.id))!.status).toBe("failed");
  });

  it("counts a container Instagram already published as published, and never runs a post twice at once", async () => {
    const { calls, deps } = await setup({ containerStatus: ["PUBLISHED"] });
    const p = await automation.addPost(accountId, newPost());
    await automation.savePost(p.id, { status: "processing", containerId: "c7" });
    expect(await automation.claim(p.id)).toBe(true);
    expect(await runPublisher(deps)).toMatchObject({ published: 0 }); // held by the claim
    await automation.savePost(p.id, {});
    expect(await runPublisher(deps)).toMatchObject({ published: 1 });
    expect(calls.some((c) => c.path === "/17841/media_publish")).toBe(false);
  });

  it("publishes now from the dashboard, waiting briefly for Instagram", async () => {
    const { deps } = await setup({ containerStatus: ["IN_PROGRESS", "FINISHED"] });
    const p = await automation.addPost(accountId, newPost());
    expect(await publishPostNow(accountId, p.id, deps, async () => {})).toBe("published");
  });
});

describe("inbox helpers and the cron's lock", () => {
  it("knows when the 24-hour window is open and fills saved replies", () => {
    expect(windowOpen("2026-12-20T11:00:00Z", NOW)).toBe(true);
    expect(windowOpen("2026-12-19T11:00:00Z", NOW)).toBe(false);
    expect(windowOpen(null, NOW)).toBe(false);
    expect(fillTemplate("Hi {username}, the price is ₹999.", "bob")).toBe("Hi bob, the price is ₹999.");
  });

  it("runs the cron only with the secret", () => {
    const secret = "c".repeat(32);
    expect(cronAuthorized({ headers: { authorization: `Bearer ${secret}` } }, secret)).toBe(true);
    expect(cronAuthorized({ headers: { authorization: "Bearer nope" } }, secret)).toBe(false);
    expect(cronAuthorized({ headers: {} }, secret)).toBe(false);
    expect(cronAuthorized({ headers: { authorization: "Bearer short" } }, "short")).toBe(false);
  });
});

describe("dashboard: scheduler and inbox pages", () => {
  let server: Server;
  let origin = "";
  let store: ExternalStore;
  let calls: Call[];
  let state: MetaState;

  beforeAll(async () => {
    server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      let f: Form | undefined;
      if (req.method === "POST") {
        f = {};
        for (const [k, v] of new URLSearchParams(Buffer.concat(chunks).toString())) f[k] = v;
      }
      const config: DashboardConfig = { publicUrl: origin, sessionSecret: SECRET, google: null, meta: { appId: "mapp", appSecret: "msecret", configId: "mcfg" }, secureCookies: false };
      await handleDashboard(req, res, f, { store, config, mailer: null, fetch: fakeMeta(calls, state) });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  beforeEach(() => {
    store = new ExternalStore(newDb(), new MemoryRedis(), new Sealer(KEY));
    calls = [];
    state = { containerStatus: ["FINISHED"], quotaUsed: 0, lastFromPersonAt: new Date(Date.now() - 3600_000).toISOString() };
  });
  afterAll(() => server.close());

  const get = (path: string, cookie: string) => fetch(origin + path, { redirect: "manual", headers: { cookie } });
  const post = (path: string, body: Record<string, string>, cookie: string) =>
    fetch(origin + path, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", origin, cookie }, body: new URLSearchParams(body).toString() });
  const signedIn = async (email = "ana@acme.io", connected = true) => {
    const a = (await store.createAccount(email, { verified: true }))!;
    if (connected) await store.setConnection(a.id, "instagram", IG);
    return { a, cookie: `${SESSION_COOKIE}=${makeSession(SECRET, a.id, a.sessionVersion)}` };
  };
  const later = () => {
    const d = new Date(Date.now() + 3 * 86_400_000);
    return utcToZoned(d.toISOString(), "Asia/Kolkata");
  };

  it("asks to connect Instagram first", async () => {
    const { cookie } = await signedIn("x@acme.io", false);
    const page = await (await get("/automation/instagram/scheduler", cookie)).text();
    expect(page).toContain("Connect Instagram first");
    expect(page).toContain(`href="/automation/instagram/scheduler" class="sub" aria-current="page"`);
    expect((await get("/automation/instagram/scheduler", "")).headers.get("location")).toBe("/login");
  });

  it("schedules, shows on the calendar, changes and cancels a post", async () => {
    const { a, cookie } = await signedIn();
    const when = later();
    const res = await post("/automation/instagram/scheduler/save", { kind: "image", media: "https://cdn.acme.io/a.jpg", caption: "Big launch #sale", when, tz: "Asia/Kolkata", now: "0" }, cookie);
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toMatch(/n=scheduled/);
    const automation = new ScheduleInboxStore(store);
    const [p] = await automation.pending(a.id);
    expect(p).toMatchObject({ kind: "image", caption: "Big launch #sale", status: "queued", publishAt: zonedToUtc(when, "Asia/Kolkata") });
    const page = await (await get(`/automation/instagram/scheduler?m=${p.publishAt.slice(0, 7)}`, cookie)).text();
    expect(page).toContain("Big launch #sale");
    expect(page).toContain(`edit=${p.id}`);

    expect((await post("/automation/instagram/scheduler/save", { id: p.id, kind: "image", media: "https://cdn.acme.io/b.jpg", caption: "Changed", when, tz: "Asia/Kolkata", now: "0" }, cookie)).headers.get("location")).toMatch(/n=changed/);
    expect((await automation.post(a.id, p.id))!.media[0].url).toBe("https://cdn.acme.io/b.jpg");

    // Another account can't touch it.
    const other = await signedIn("eve@acme.io");
    expect((await post("/automation/instagram/scheduler/cancel", { id: p.id }, other.cookie)).status).toBe(409);
    expect((await post("/automation/instagram/scheduler/cancel", { id: p.id }, cookie)).headers.get("location")).toMatch(/n=cancelled/);
    expect((await automation.post(a.id, p.id))!.status).toBe("cancelled");
  });

  it("shows what's wrong with a post and keeps what was typed", async () => {
    const { cookie } = await signedIn();
    const res = await post("/automation/instagram/scheduler/save", { kind: "carousel", media: "https://cdn.acme.io/a.jpg", caption: "Keep me", when: later(), tz: "Asia/Kolkata", now: "0" }, cookie);
    expect(res.status).toBe(400);
    const page = await res.text();
    expect(page).toContain("2 to 10");
    expect(page).toContain("Keep me");
  });

  it("publishes now", async () => {
    const { a, cookie } = await signedIn();
    const res = await post("/automation/instagram/scheduler/save", { kind: "image", media: "https://cdn.acme.io/a.jpg", caption: "", when: "", tz: "Asia/Kolkata", now: "1" }, cookie);
    expect(res.headers.get("location")).toMatch(/n=published/);
    expect((await new ScheduleInboxStore(store).recentPublished(a.id))[0].permalink).toBe("https://www.instagram.com/p/abc/");
  });

  it("lists conversations with an unread mark, opens one and answers from the Page", async () => {
    const { cookie } = await signedIn();
    const list = await (await get("/automation/instagram/inbox", cookie)).text();
    expect(list).toContain("@Bob.Buyer");
    expect(list).toContain("How much is the blue one?");
    expect(list).toContain(`class="badge">1<`);
    const open = await (await get("/automation/instagram/inbox?c=conv_1", cookie)).text();
    expect(open).toContain("Thanks for following");
    expect(open).not.toContain(`class="badge"`); // opened, so read
    expect(calls.find((c) => c.path === "/page9/conversations")!.auth).toBe("Bearer page-tok");

    const sent = await post("/automation/instagram/inbox/send", { c: "conv_1", text: "It's ₹999." }, cookie);
    expect(sent.headers.get("location")).toMatch(/n=sent/);
    const msg = calls.find((c) => c.path === "/page9/messages")!;
    expect(JSON.parse(msg.body.get("recipient")!)).toEqual({ id: "igsid42" });
    expect(JSON.parse(msg.body.get("message")!)).toEqual({ text: "It's ₹999." });
  });

  it("doesn't read the whole list again when moving between messages, but does on Refresh", async () => {
    const { cookie } = await signedIn();
    const reads = (path: string) => calls.filter((c) => c.path === path).length;
    await get("/automation/instagram/inbox", cookie);
    await get("/automation/instagram/inbox?c=conv_1", cookie);
    const again = await (await get("/automation/instagram/inbox?c=conv_1", cookie)).text();
    expect(again).toContain("How much is the blue one?");
    expect([reads("/me/accounts"), reads("/page9/conversations"), reads("/conv_1")]).toEqual([1, 1, 2]);
    await get("/automation/instagram/inbox", cookie);
    expect([reads("/me/accounts"), reads("/page9/conversations")]).toEqual([1, 2]);
    // Another account never sees what was kept for this one.
    await get("/automation/instagram/inbox?c=conv_1", (await signedIn("eve@acme.io")).cookie);
    expect([reads("/me/accounts"), reads("/page9/conversations")]).toEqual([2, 3]);
  });

  it("refuses to answer after the 24-hour window", async () => {
    const { cookie } = await signedIn();
    state.lastFromPersonAt = new Date(Date.now() - 30 * 3600_000).toISOString();
    const res = await post("/automation/instagram/inbox/send", { c: "conv_1", text: "Late" }, cookie);
    expect(res.status).toBe(409);
    expect(await res.text()).toContain("within 24 hours");
    expect(calls.some((c) => c.path === "/page9/messages")).toBe(false);
  });

  it("answers with a saved reply, and tags a lead", async () => {
    const { a, cookie } = await signedIn();
    expect((await post("/automation/instagram/inbox/replies/save", { title: "Price", body: "Hi {username}, it's ₹999." }, cookie)).headers.get("location")).toMatch(/n=reply/);
    const automation = new ScheduleInboxStore(store);
    const [saved] = await automation.savedReplies(a.id);
    await post("/automation/instagram/inbox/send", { c: "conv_1", text: "", reply_id: saved.id }, cookie);
    expect(JSON.parse(calls.find((c) => c.path === "/page9/messages")!.body.get("message")!)).toEqual({ text: "Hi Bob.Buyer, it's ₹999." });

    await post("/automation/instagram/inbox/contact", { key: "Bob.Buyer", status: "qualified", tags: "Wholesale, mumbai, wholesale", note: "Wants 50", back: "/automation/instagram/inbox?c=conv_1" }, cookie);
    expect((await automation.contacts(a.id, ["bob.buyer"])).get("bob.buyer")).toEqual({ key: "bob.buyer", status: "qualified", tags: ["wholesale", "mumbai"], note: "Wants 50" });
    const filtered = await (await get("/automation/instagram/inbox?status=qualified&tag=mumbai", cookie)).text();
    expect(filtered).toContain("@Bob.Buyer");
    expect(await (await get("/automation/instagram/inbox?status=customer", cookie)).text()).toContain("No conversation matches");
  });

  it("answers comments publicly or by DM, and hides them", async () => {
    const { cookie } = await signedIn();
    const page = await (await get("/automation/instagram/inbox?tab=comments", cookie)).text();
    expect(page).toContain("Price?");
    expect(page).toContain(">New<");
    expect(await (await get("/automation/instagram/inbox?tab=comments", cookie)).text()).not.toContain(">New<");
    expect((await post("/automation/instagram/inbox/comment", { comment: "555", username: "carol", text: "Check your DMs", how: "public" }, cookie)).headers.get("location")).toMatch(/n=replied/);
    expect(calls.find((c) => c.path === "/555/replies")!.body.get("message")).toBe("Check your DMs");
    await post("/automation/instagram/inbox/comment", { comment: "555", username: "carol", text: "It's ₹999", how: "private" }, cookie);
    expect(JSON.parse(calls.find((c) => c.path === "/page9/messages")!.body.get("recipient")!)).toEqual({ comment_id: "555" });
    await post("/automation/instagram/inbox/hide", { comment: "555", hide: "1" }, cookie);
    expect(calls.find((c) => c.path === "/555" && c.method === "POST")!.body.get("hide")).toBe("true");
    expect((await post("/automation/instagram/inbox/comment", { comment: "../x", text: "hi" }, cookie)).status).toBe(400);
  });
});
