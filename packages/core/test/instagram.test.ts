import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { instagramDeps } from "../src/external/accountEnv.js";
import type { FetchLike } from "../src/gate.js";
import { appSecretProof, GraphClient, metaConnect } from "../src/instagram/graph.js";
import { insightRange, type InstagramDeps } from "../src/instagramTools.js";
import { buildServer } from "../src/tools.js";
import { FetchGate } from "./fetchGate.js";

type Call = { method: string; url: URL; body: URLSearchParams; auth?: string };

/** Meta's Graph API and the test gate, faked. */
function fakeMeta(calls: Call[], { containerStatus = ["FINISHED"] } = {}): FetchLike {
  let statusCall = 0;
  return async (input, init) => {
    const url = new URL(input);
    const method = init?.method ?? "GET";
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
    if (url.hostname === "admin.example.com") return json({ ok: true });
    calls.push({ method, url, body: new URLSearchParams(String(init?.body ?? "")), auth: headers.authorization });
    const p = url.pathname.replace("/v23.0", "");
    if (headers.authorization === "Bearer dead") return json({ error: { message: "Error validating access token", code: 190 } }, 400);
    if (p === "/17841" && url.searchParams.get("fields")?.startsWith("business_discovery"))
      return json({ business_discovery: { username: "rival", followers_count: 900, media: { data: [{ id: "m9", like_count: 4 }] } } });
    if (p === "/17841") return json({ id: "17841", username: "acme", followers_count: 1200 });
    if (p === "/17841/media" && method === "GET") return json({ data: [{ id: "m1" }], paging: { cursors: { after: "CUR" }, next: "https://next" } });
    if (p === "/17841/media" && method === "POST") return json({ id: url.searchParams.size >= 0 && calls.filter((c) => c.method === "POST").length === 1 ? "c1" : `c${calls.length}` });
    if (p === "/17841/insights") return json({ data: [{ name: "reach", total_value: { value: 5000 } }, { name: "views", total_value: { value: 9000 } }] });
    if (p === "/1/insights") return json({ data: [{ name: "reach", values: [{ value: 300 }] }] });
    if (p === "/17841/content_publishing_limit") return json({ data: [{ quota_usage: 3, config: { quota_total: 50, quota_duration: 86400 } }] });
    if (/^\/c\d+$/.test(p) && method === "GET") return json({ status_code: containerStatus[Math.min(statusCall++, containerStatus.length - 1)] });
    if (p === "/17841/media_publish") return json({ id: "post1" });
    if (p === "/post1") return json({ permalink: "https://www.instagram.com/p/abc/" });
    if (p === "/555/replies") return json({ id: "r1" });
    return json({ error: { message: `unexpected ${method} ${p}` } }, 404);
  };
}

async function connect(fetchImpl: FetchLike, ig?: Partial<InstagramDeps>) {
  const deps: InstagramDeps = { client: new GraphClient("tok", "app-secret", fetchImpl), igUserId: "17841", username: "acme", sleep: async () => {}, ...ig };
  const server = buildServer({ gate: new FetchGate(fetchImpl), instagram: deps });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

const text = (r: unknown) => (r as { content: { text: string }[] }).content[0].text;
const data = (r: unknown) => JSON.parse(text(r));

describe("Meta sign-in", () => {
  it("trades the code for a long-lived token and lists only Pages with an Instagram account", async () => {
    const seen: string[] = [];
    const f: FetchLike = async (u, init) => {
      seen.push(u);
      const url = new URL(u);
      if (url.pathname.endsWith("/oauth/access_token"))
        return new Response(JSON.stringify(url.searchParams.get("grant_type") ? { access_token: "long", expires_in: 100 } : { access_token: "short" }));
      expect((init?.headers as Record<string, string>).authorization).toBe("Bearer long");
      expect(url.searchParams.get("appsecret_proof")).toBe(appSecretProof("long", "sec"));
      return new Response(JSON.stringify({ data: [{ name: "P", instagram_business_account: { id: "1", username: "u" } }, { name: "Q" }] }));
    };
    const got = await metaConnect({ appId: "id", appSecret: "sec", configId: "cfg" }, "https://x/cb", "code", f, 0);
    expect(got).toEqual({ token: "long", expiresAt: new Date(100_000).toISOString(), accounts: [{ id: "1", username: "u", page: "P" }] });
    expect(seen.every((u) => !u.includes("access_token=long"))).toBe(true);
  });

  it("refuses a sign-in with no Instagram professional account", async () => {
    const f: FetchLike = async (u) => new Response(JSON.stringify(u.includes("oauth") ? { access_token: "t" } : { data: [{ name: "Page only" }] }));
    await expect(metaConnect({ appId: "i", appSecret: "s", configId: "c" }, "https://x/cb", "c", f)).rejects.toThrow(/Business or Creator/);
  });

  it("explains a missing, expired or unavailable connection", () => {
    expect(instagramDeps({}, null).problem).toMatch(/aren't available/);
    expect(instagramDeps({}, { appId: "i", appSecret: "s", configId: "c" }).problem).toMatch(/Connect Instagram/);
    const ig = { token: "t", expiresAt: "2020-01-01T00:00:00Z", igUserId: "1", username: "u", accounts: [], connectedAt: "2019-12-01T00:00:00Z" };
    expect(instagramDeps({ instagram: ig }, null).problem).toMatch(/expired/);
    expect(instagramDeps({ instagram: { ...ig, expiresAt: null } }, null).client).toBeDefined();
  });
});

describe("ig_* tools", () => {
  it("reads the profile, posts and insights with the token in a header", async () => {
    const calls: Call[] = [];
    const client = await connect(fakeMeta(calls));
    expect(data(await client.callTool({ name: "ig_profile", arguments: {} }))).toMatchObject({ username: "acme", followers_count: 1200 });
    expect(data(await client.callTool({ name: "ig_media", arguments: { limit: 5 } }))).toEqual({ posts: [{ id: "m1" }], next_cursor: "CUR" });
    expect(data(await client.callTool({ name: "ig_media_insights", arguments: { media_id: "1" } }))).toEqual({ media_id: "1", metrics: { reach: 300 } });
    const acct = data(await client.callTool({ name: "ig_account_insights", arguments: { days: 7, metrics: ["reach", "views"] } }));
    expect(acct.metrics).toEqual({ reach: 5000, views: 9000 });
    expect(calls.every((c) => c.auth === "Bearer tok" && !c.url.search.includes("tok&"))).toBe(true);
    const ins = calls.find((c) => c.url.pathname.endsWith("/17841/insights"))!;
    expect(ins.url.searchParams.get("metric_type")).toBe("total_value");
  });

  it("looks up another business account by username", async () => {
    const calls: Call[] = [];
    const client = await connect(fakeMeta(calls));
    const r = data(await client.callTool({ name: "ig_lookup", arguments: { username: "@rival", posts: 3 } }));
    expect(r).toMatchObject({ username: "rival", followers_count: 900, media: [{ id: "m9" }] });
    expect(calls[0].url.searchParams.get("fields")).toContain("business_discovery.username(rival)");
    expect((await client.callTool({ name: "ig_lookup", arguments: { username: "bad name)" } })).isError).toBe(true);
  });

  it("keeps insight ranges within Instagram's 30 days", () => {
    expect(() => insightRange({ start_date: "2026-01-01", end_date: "2026-03-01", days: 28 })).toThrow(/30 days/);
    const r = insightRange({ days: 7 }, Date.parse("2026-02-08T00:00:00Z"));
    expect(r.until - r.since).toBe(7 * 86400);
  });

  it("replies and publishes only after a dry run is turned off", async () => {
    const calls: Call[] = [];
    const client = await connect(fakeMeta(calls));
    const dry = data(await client.callTool({ name: "ig_publish", arguments: { kind: "image", image_url: "https://cdn.acme.io/a.jpg", caption: "Hi" } }));
    expect(dry).toMatchObject({ dry_run: true, quota: { used: 3, total: 50, window_hours: 24 } });
    expect(data(await client.callTool({ name: "ig_comment_reply", arguments: { comment_id: "555", message: "Thanks!" } })).dry_run).toBe(true);
    expect(calls.some((c) => c.method === "POST")).toBe(false);

    const done = data(await client.callTool({ name: "ig_publish", arguments: { kind: "image", image_url: "https://cdn.acme.io/a.jpg", caption: "Hi", dry_run: false } }));
    expect(done).toEqual({ published: true, kind: "image", media_id: "post1", permalink: "https://www.instagram.com/p/abc/" });
    const create = calls.find((c) => c.method === "POST" && c.url.pathname.endsWith("/17841/media"))!;
    expect(create.body.get("image_url")).toBe("https://cdn.acme.io/a.jpg");
    expect(calls.find((c) => c.url.pathname.endsWith("/media_publish"))!.body.get("creation_id")).toBe("c1");
    expect(data(await client.callTool({ name: "ig_comment_reply", arguments: { comment_id: "555", message: "Thanks!", dry_run: false } }))).toEqual({ replied: true, reply_id: "r1" });
    expect((await client.callTool({ name: "ig_publish", arguments: { kind: "image", image_url: "http://insecure/a.jpg" } })).isError).toBe(true);
  });

  it("hands back a still-processing reel to finish later", async () => {
    const client = await connect(fakeMeta([], { containerStatus: ["IN_PROGRESS"] }));
    const r = data(await client.callTool({ name: "ig_publish", arguments: { kind: "reel", video_url: "https://cdn.acme.io/v.mp4", dry_run: false } }));
    expect(r).toMatchObject({ published: false, status: "IN_PROGRESS", container_id: "c1" });
  });

  it("says how to fix an expired or missing connection", async () => {
    const dead = await connect(fakeMeta([]), { client: new GraphClient("dead", null, fakeMeta([])) });
    expect(text(await dead.callTool({ name: "ig_profile", arguments: {} }))).toMatch(/Reconnect Instagram/);
    const none = await connect(fakeMeta([]), { client: undefined, problem: "Instagram isn't connected for this account." });
    expect(text(await none.callTool({ name: "ig_profile", arguments: {} }))).toMatch(/isn't connected/);
  });
});
