import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { facebookConnect, facebookDeps, type FacebookDeps } from "../src/facebook/pages.js";
import { pageInsightRange, scheduleTime } from "../src/facebookTools.js";
import type { FetchLike } from "../src/gate.js";
import { buildServer } from "../src/tools.js";
import { FetchGate } from "./fetchGate.js";

type Call = { method: string; path: string; query: URLSearchParams; body: URLSearchParams; auth?: string };
const APP = { appId: "i", appSecret: "s", configId: "c" };
const CONNECTED = { facebook: { pages: [{ id: "100", name: "Acme", token: "tok-a" }, { id: "200", name: "Beta", token: "tok-b" }], pageId: "100", connectedAt: "" } };

function fakeMeta(calls: Call[], over: (c: Call) => unknown = () => undefined): FetchLike {
  return async (input, init) => {
    const url = new URL(input);
    const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
    if (url.hostname !== "graph.facebook.com") return json({ ok: true });
    const c: Call = {
      method: init?.method ?? "GET",
      path: url.pathname.replace(/^\/v[\d.]+/, ""),
      query: url.searchParams,
      body: new URLSearchParams(String(init?.body ?? "")),
      auth: ((init?.headers ?? {}) as Record<string, string>).authorization,
    };
    calls.push(c);
    const special = over(c);
    if (special instanceof Error) throw special;
    if (special !== undefined) return json(special, (special as { error?: unknown }).error ? 400 : 200);
    if (c.path.endsWith("/published_posts"))
      return json({ data: [{ id: "100_1", message: "Hi", reactions: { summary: { total_count: 4 } }, comments: { summary: { total_count: 2 } }, shares: { count: 1 } }], paging: { cursors: { after: "CUR" }, next: "https://n" } });
    if (c.path.endsWith("/photos")) return json({ id: `ph${calls.length}`, post_id: "100_9" });
    if (c.path.endsWith("/feed")) return json({ id: "100_10" });
    if (c.path.endsWith("/videos")) return json({ id: "77" });
    if (c.path.endsWith("/insights")) return json({ data: [{ name: "page_media_view", values: [{ value: 5, end_time: "2026-12-01T08:00:00+0000" }] }] });
    if (c.path.endsWith("/comments")) return json(c.method === "POST" ? { id: "1_3" } : { data: [{ id: "1_2", message: "Nice" }] });
    return json(c.method === "GET" ? { id: c.path.slice(1), message: "Old" } : { success: true });
  };
}

async function connect(f: FetchLike, deps?: FacebookDeps) {
  const server = buildServer({ gate: new FetchGate(f), facebook: deps ?? facebookDeps(CONNECTED, APP, f) });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
    return { error: r.isError === true, text: r.content[0].text, data: r.isError ? null : JSON.parse(r.content[0].text) };
  };
}

describe("Facebook sign-in", () => {
  const signIn = (accounts: (after: string | null) => unknown): FetchLike => async (u) => {
    const url = new URL(u);
    return new Response(JSON.stringify(url.pathname.endsWith("access_token") ? { access_token: "user" } : accounts(url.searchParams.get("after"))));
  };

  it("keeps every ticked Page with its own token, across result pages", async () => {
    const f = signIn((after) =>
      after ? { data: [{ id: "2", name: "B", access_token: "b" }] } : { data: [{ id: "1", name: "A", access_token: "a" }, { id: "3", name: "No token" }], paging: { cursors: { after: "x" }, next: "https://n" } },
    );
    expect(await facebookConnect(APP, "https://x/cb", "code", f)).toEqual([{ id: "1", name: "A", token: "a" }, { id: "2", name: "B", token: "b" }]);
  });

  it("refuses a sign-in with no Page, and explains a missing connection", async () => {
    await expect(facebookConnect(APP, "https://x/cb", "c", signIn(() => ({ data: [] })))).rejects.toThrow(/No Facebook Page/);
    expect(facebookDeps({}, null).problem).toMatch(/aren't available/);
    expect(facebookDeps({}, APP).problem).toMatch(/Connect Facebook/);
  });
});

describe("fb_* tools", () => {
  it("reads on the right Page's own token", async () => {
    const calls: Call[] = [];
    const run = await connect(fakeMeta(calls));
    expect((await run("fb_pages")).data.pages).toEqual([{ id: "100", name: "Acme", default: true }, { id: "200", name: "Beta", default: false }]);
    expect((await run("fb_posts")).data).toMatchObject({ page: "Acme", posts: [{ id: "100_1", reactions: 4, comments: 2, shares: 1 }], next_cursor: "CUR" });
    await run("fb_posts", { page_id: "200" });
    await run("fb_comments", { post_id: "200_5" });
    expect(calls.map((c) => c.auth)).toEqual(["Bearer tok-a", "Bearer tok-b", "Bearer tok-b"]);
    const other = await run("fb_posts", { page_id: "999" });
    expect(other).toMatchObject({ error: true, text: expect.stringMatching(/isn't connected/) });
    expect(calls).toHaveLength(3);
  });

  it("gives insights by day and refuses what Facebook can't answer", async () => {
    const run = await connect(fakeMeta([]));
    expect((await run("fb_page_insights", { days: 7 })).data.metrics).toEqual({ page_media_view: [{ end: "2026-12-01", value: 5 }] });
    expect((await run("fb_page_insights", { period: "week", metrics: ["page_follows"] })).error).toBe(true);
    expect(() => pageInsightRange({ start_date: "2026-01-01", end_date: "2026-06-01", days: 28 })).toThrow(/90 days/);
    expect(() => pageInsightRange({ days: 90 })).not.toThrow();
  });

  it("changes nothing in any dry run", async () => {
    const calls: Call[] = [];
    const run = await connect(fakeMeta(calls));
    for (const [name, args] of [
      ["fb_publish", { message: "Hi" }],
      ["fb_post_update", { post_id: "100_1", message: "New" }],
      ["fb_post_delete", { post_id: "100_1" }],
      ["fb_comment_reply", { comment_id: "1_2", message: "Thanks" }],
      ["fb_comment_hide", { comment_id: "1_2" }],
      ["fb_comment_delete", { comment_id: "1_2" }],
    ] as const)
      expect((await run(name, args)).data.dry_run, name).toBe(true);
    expect(calls.every((c) => c.method === "GET")).toBe(true);
  });

  it("publishes text, one photo, several photos and a video", async () => {
    const calls: Call[] = [];
    const run = await connect(fakeMeta(calls));
    expect((await run("fb_publish", { message: "Hi", link: "https://acme.io", dry_run: false })).data).toEqual({ published: true, page: "Acme", post_id: "100_10" });
    expect(Object.fromEntries(calls[0].body)).toEqual({ message: "Hi", link: "https://acme.io" });
    await run("fb_publish", { message: "One", image_urls: ["https://c.io/a.jpg"], alt_texts: ["A cat"], dry_run: false });
    expect(calls[1]).toMatchObject({ path: "/100/photos" });
    expect(Object.fromEntries(calls[1].body)).toEqual({ url: "https://c.io/a.jpg", caption: "One", alt_text_custom: "A cat" });
    expect((await run("fb_publish", { video_url: "https://c.io/v.mp4", dry_run: false })).data.video_id).toBe("77");

    calls.length = 0;
    const at = new Date(Date.now() + 86_400_000).toISOString();
    expect((await run("fb_publish", { message: "Two", image_urls: ["https://c.io/a.jpg", "https://c.io/b.jpg"], scheduled_at: at, dry_run: false })).data).toMatchObject({ scheduled: true, scheduled_at: at });
    expect(calls.slice(0, 2).every((c) => c.body.get("published") === "false" && c.body.get("temporary") === "true" && !c.body.has("scheduled_publish_time"))).toBe(true);
    const feed = calls[2].body;
    expect(feed.get("attached_media[1]")).toMatch(/media_fbid/);
    expect(feed.get("unpublished_content_type")).toBe("SCHEDULED");
    expect(feed.get("scheduled_publish_time")).toBe(String(Math.floor(Date.parse(at) / 1000)));
  });

  it("refuses posts that can't work before calling Facebook", async () => {
    const calls: Call[] = [];
    const run = await connect(fakeMeta(calls));
    for (const args of [{}, { message: "x", link: "https://a.io", video_url: "https://a.io/v.mp4" }, { image_urls: ["http://a.io/a.jpg"] }, { message: "x", scheduled_at: "2020-01-01T00:00:00Z" }, { message: "x", alt_texts: ["y"] }])
      expect((await run("fb_publish", { ...args, dry_run: false })).error).toBe(true);
    expect(calls).toHaveLength(0);
    expect(() => scheduleTime(new Date(Date.now() + 31 * 86_400_000).toISOString())).toThrow(/30 days/);
  });

  it("moderates comments and deletes posts once dry_run is off", async () => {
    const calls: Call[] = [];
    const run = await connect(fakeMeta(calls));
    expect((await run("fb_comment_reply", { comment_id: "1_2", message: "Thanks", dry_run: false })).data.reply_id).toBe("1_3");
    expect((await run("fb_comment_hide", { comment_id: "1_2", dry_run: false })).data.hidden).toBe(true);
    expect(calls[1].body.get("is_hidden")).toBe("true");
    expect((await run("fb_post_delete", { post_id: "200_1", dry_run: false })).data.deleted).toBe(true);
    expect(calls[2]).toMatchObject({ method: "DELETE", path: "/200_1", auth: "Bearer tok-b" });
  });

  it("is honest about refusals, expired sign-ins and timeouts", async () => {
    const refused = await connect(fakeMeta([], () => ({ success: false })));
    expect((await refused("fb_post_delete", { post_id: "100_1", dry_run: false })).error).toBe(true);
    const dead = await connect(fakeMeta([], () => ({ error: { code: 190, message: "x" } })));
    expect((await dead("fb_page_profile")).text).toMatch(/Connections > Facebook Pages, press Reconnect Facebook/);
    const slow = await connect(fakeMeta([], () => new DOMException("timed out", "TimeoutError")));
    expect((await slow("fb_publish", { message: "Hi", dry_run: false })).text).toMatch(/may or may not have gone through/);
    const none = await connect(fakeMeta([]), {});
    expect((await none("fb_pages")).text).toMatch(/isn't connected/);
  });
});
