import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { FetchLike } from "../src/gate.js";
import { GraphClient } from "../src/instagram/graph.js";
import type { InstagramDeps } from "../src/instagramTools.js";
import { actId, buildTargeting } from "../src/metaAdsTools.js";
import { buildServer } from "../src/tools.js";
import { FetchGate } from "./fetchGate.js";

type Call = { method: string; path: string; url: URL; body: URLSearchParams; auth?: string };
type Logged = { resource: string; outcome: string; target: string };

/** Meta's Graph API (Instagram, Page messaging, Marketing API) and the test gate, faked. */
function fakeMeta(calls: Call[], log: Logged[], { childStatus = "FINISHED" } = {}): FetchLike {
  return async (input, init) => {
    const url = new URL(input);
    const method = init?.method ?? "GET";
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
    if (url.hostname === "admin.example.com") {
      log.push(JSON.parse(String(init?.body)));
      return json({ ok: true });
    }
    const p = url.pathname.replace("/v23.0", "");
    calls.push({ method, path: p, url, body: new URLSearchParams(String(init?.body ?? "")), auth: headers.authorization });
    if (p === "/me/accounts")
      return json({ data: [{ id: "PAGE1", name: "Acme", access_token: "page-tok", instagram_business_account: { id: "17841" } }, { id: "PAGE2", access_token: "x", instagram_business_account: { id: "999" } }] });
    if (p === "/17841/stories") return json({ data: [{ id: "s1", media_type: "IMAGE" }] });
    if (p === "/17841/tags") return json({ data: [{ id: "t1", username: "fan" }], paging: { cursors: { after: "A" } } });
    if (p === "/17841/insights") {
      if (url.searchParams.get("breakdown") === "country")
        return json({ data: [{ name: "follower_demographics", total_value: { breakdowns: [{ results: [{ dimension_values: ["US"], value: 5 }, { dimension_values: ["IN"], value: 40 }] }] } }] });
      return json({ data: [{ name: "reach", total_value: { value: 100, breakdowns: [{ results: [{ dimension_values: ["REEL"], value: 70 }, { dimension_values: ["POST"], value: 30 }] }] } }] });
    }
    if (p === "/ig_hashtag_search") return json({ data: [{ id: "H1" }] });
    if (p === "/H1/top_media") return json({ data: [{ id: "hm1" }] });
    if (p === "/101" && method === "GET") return json({ id: "101", caption: "Hi", children: { data: [{ id: "k1" }] } });
    if (p === "/101" && method === "POST") return json({ success: true });
    if (p === "/101/comments" && method === "POST") return json({ id: "cm1" });
    if (p === "/555" && method === "GET") return json({ id: "555", text: "spam", username: "bot" });
    if (p === "/555" && method === "DELETE") return json({ success: true });
    if (p === "/17841/mentions") return json({ id: "mr1" });
    if (p === "/PAGE1/conversations") return json({ data: [{ id: "cv1", updated_time: "t", participants: { data: [{ id: "u1", username: "fan" }] }, messages: { data: [{ id: "msg1", message: "hello" }] } }] });
    if (p === "/cv1") return json({ messages: { data: [{ id: "msg1", message: "hello" }] } });
    if (p === "/PAGE1/messages") return json({ recipient_id: "u1", message_id: "mid1" });
    if (p === "/17841/content_publishing_limit") return json({ data: [{ quota_usage: 1, config: { quota_total: 50, quota_duration: 86400 } }] });
    if (p === "/17841/media" && method === "POST") return json({ id: `c${calls.filter((c) => c.path === "/17841/media").length}` });
    if (/^\/c\d+$/.test(p)) return json({ status_code: url.searchParams.get("fields") ? childStatus : "FINISHED" });
    if (p === "/17841/media_publish") return json({ id: "post9" });
    if (p === "/post9") return json({ permalink: "https://www.instagram.com/p/x/" });
    // Marketing API
    if (p === "/me/adaccounts") return json({ data: [{ id: "act_42", name: "Acme ads", currency: "INR" }] });
    if (p === "/act_42/campaigns" && method === "GET") return json({ data: [{ id: "301", status: "PAUSED" }], paging: { cursors: { after: "Z" }, next: "n" } });
    if (p === "/act_42/campaigns" && method === "POST") return json({ id: "302" });
    if (p === "/act_42/adsets") return json({ id: "401" });
    if (p === "/act_42/adcreatives") return json({ id: "501" });
    if (p === "/act_42/ads") return json({ id: "601" });
    if (p === "/act_42" && method === "GET") return json({ currency: "INR" });
    if (p === "/301" && method === "GET") return json({ id: "301", name: "Launch", daily_budget: "50000", account_id: "42" });
    if (p === "/301" && method === "POST") return json({ success: true });
    if (p === "/act_42/insights") return json({ data: [{ spend: "120.50", impressions: "9000" }] });
    if (p === "/search") return json({ data: [{ id: "6003", name: "Mobile apps", audience_size_lower_bound: 1000 }] });
    if (p === "/601/previews") return json({ data: [{ body: '<iframe src="https://www.facebook.com/ads/api/preview_iframe.php?d=1&amp;t=2"></iframe>' }] });
    return json({ error: { message: `unexpected ${method} ${p}` } }, 404);
  };
}

async function connect(calls: Call[], log: Logged[], ig?: Partial<InstagramDeps>, opts?: { childStatus?: string }) {
  const f = fakeMeta(calls, log, opts);
  const deps: InstagramDeps = { client: new GraphClient("tok", "app-secret", f), igUserId: "17841", username: "acme", sleep: async () => {}, ...ig };
  const server = buildServer({ gate: new FetchGate(f), instagram: deps });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

const text = (r: unknown) => (r as { content: { text: string }[] }).content[0].text;
const data = (r: unknown) => JSON.parse(text(r));
const writes = (calls: Call[]) => calls.filter((c) => c.method !== "GET");

describe("more Instagram reads", () => {
  it("reads one post, stories, tagged posts, audience and a hashtag", async () => {
    const calls: Call[] = [];
    const client = await connect(calls, []);
    const m = data(await client.callTool({ name: "ig_media_details", arguments: { media_id: "101" } }));
    expect(m).toEqual({ id: "101", caption: "Hi", children: [{ id: "k1" }] });
    expect(data(await client.callTool({ name: "ig_stories", arguments: {} }))).toEqual({ stories: [{ id: "s1", media_type: "IMAGE" }] });
    expect(data(await client.callTool({ name: "ig_tagged_media", arguments: {} }))).toEqual({ posts: [{ id: "t1", username: "fan" }], next_cursor: null });
    const aud = data(await client.callTool({ name: "ig_audience", arguments: { breakdown: "country" } }));
    expect(aud.rows).toEqual([{ country: "IN", value: 40 }, { country: "US", value: 5 }]);
    const audCall = calls.find((c) => c.url.searchParams.get("metric") === "follower_demographics")!;
    expect(audCall.url.searchParams.get("timeframe")).toBeNull();
    const tag = data(await client.callTool({ name: "ig_hashtag_media", arguments: { hashtag: "#delhi" } }));
    expect(tag).toMatchObject({ hashtag: "delhi", hashtag_id: "H1", posts: [{ id: "hm1" }] });
    expect(writes(calls)).toEqual([]);
  });

  it("splits account insights by a breakdown", async () => {
    const client = await connect([], []);
    const r = data(await client.callTool({ name: "ig_account_insights", arguments: { days: 7, metrics: ["reach"], breakdown: "media_product_type" } }));
    expect(r.by).toEqual({ reach: { REEL: 70, POST: 30 } });
  });
});

describe("Instagram comments, mentions and messages", () => {
  it("only acts after a dry run is turned off, and logs each as dry_run then applied", async () => {
    const calls: Call[] = [];
    const log: Logged[] = [];
    const client = await connect(calls, log);
    const dry = data(await client.callTool({ name: "ig_comment_delete", arguments: { comment_id: "555" } }));
    expect(dry).toMatchObject({ dry_run: true, would_delete: { id: "555", text: "spam" } });
    for (const [name, args] of [
      ["ig_comment_post", { media_id: "1", message: "Thanks all" }],
      ["ig_comments_toggle", { media_id: "1", enabled: false }],
      ["ig_mention_reply", { media_id: "1", message: "Thank you!" }],
      ["ig_send_message", { recipient_id: "77", text: "Hello" }],
    ] as const) {
      expect(data(await client.callTool({ name, arguments: args })).dry_run).toBe(true);
    }
    expect(writes(calls)).toEqual([]);
    expect(log.every((l) => l.outcome === "dry_run")).toBe(true);

    expect(data(await client.callTool({ name: "ig_comment_delete", arguments: { comment_id: "555", dry_run: false } }))).toEqual({ comment_id: "555", deleted: true });
    expect(calls.at(-1)).toMatchObject({ method: "DELETE", path: "/555" });
    expect(data(await client.callTool({ name: "ig_comment_post", arguments: { media_id: "101", message: "Thanks all", dry_run: false } }))).toEqual({ commented: true, comment_id: "cm1" });
    await client.callTool({ name: "ig_comments_toggle", arguments: { media_id: "101", enabled: false, dry_run: false } });
    expect(calls.at(-1)!.body.get("comment_enabled")).toBe("false");
    await client.callTool({ name: "ig_mention_reply", arguments: { media_id: "1", comment_id: "2", message: "Thank you!", dry_run: false } });
    expect(Object.fromEntries(calls.at(-1)!.body)).toEqual({ media_id: "1", comment_id: "2", message: "Thank you!" });
    expect(log.filter((l) => l.outcome === "applied")).toHaveLength(4);
  });

  it("reads and sends Direct messages on the linked Page's own token", async () => {
    const calls: Call[] = [];
    const client = await connect(calls, []);
    const cv = data(await client.callTool({ name: "ig_conversations", arguments: {} }));
    expect(cv.conversations[0]).toEqual({ id: "cv1", updated_time: "t", participants: [{ id: "u1", username: "fan" }], last_message: { id: "msg1", message: "hello" } });
    const convCall = calls.find((c) => c.path === "/PAGE1/conversations")!;
    expect(convCall.auth).toBe("Bearer page-tok");
    expect(convCall.url.searchParams.get("platform")).toBe("instagram");
    expect(data(await client.callTool({ name: "ig_messages", arguments: { conversation_id: "cv1" } })).messages).toHaveLength(1);

    const sent = data(await client.callTool({ name: "ig_send_message", arguments: { reply_to_comment_id: "555", text: "Sent you the link!", dry_run: false } }));
    expect(sent.sent).toBe(true);
    const post = calls.find((c) => c.path === "/PAGE1/messages")!;
    expect(post.auth).toBe("Bearer page-tok");
    expect(JSON.parse(post.body.get("recipient")!)).toEqual({ comment_id: "555" });
    expect(JSON.parse(post.body.get("message")!)).toEqual({ text: "Sent you the link!" });
    expect((await client.callTool({ name: "ig_send_message", arguments: { text: "no recipient" } })).isError).toBe(true);
  });
});

describe("ig_publish kinds", () => {
  it("publishes a story and a mixed carousel", async () => {
    const calls: Call[] = [];
    const client = await connect(calls, []);
    const story = data(await client.callTool({ name: "ig_publish", arguments: { kind: "story", video_url: "https://cdn.acme.io/s.mp4", dry_run: false } }));
    expect(story).toMatchObject({ published: true, kind: "story" });
    expect(calls.find((c) => c.path === "/17841/media")!.body.get("media_type")).toBe("STORIES");

    calls.length = 0;
    const r = data(
      await client.callTool({
        name: "ig_publish",
        arguments: { kind: "carousel", items: [{ image_url: "https://cdn.acme.io/a.jpg" }, { video_url: "https://cdn.acme.io/b.mp4" }], caption: "Both", collaborators: ["@pal"], dry_run: false },
      }),
    );
    expect(r).toMatchObject({ published: true, kind: "carousel" });
    const posts = calls.filter((c) => c.path === "/17841/media");
    expect(posts.map((c) => c.body.get("media_type"))).toEqual([null, "VIDEO", "CAROUSEL"]);
    expect(posts[2].body.get("collaborators")).toBe('["pal"]');
  });

  it("hands back a carousel whose videos are still processing", async () => {
    const client = await connect([], [], {}, { childStatus: "IN_PROGRESS" });
    const r = data(
      await client.callTool({ name: "ig_publish", arguments: { kind: "carousel", items: [{ video_url: "https://cdn.acme.io/a.mp4" }, { image_url: "https://cdn.acme.io/b.jpg" }], dry_run: false } }),
    );
    expect(r).toMatchObject({ published: false, status: "IN_PROGRESS" });
    expect(r.child_ids).toHaveLength(2);
  });
});

describe("Meta Ads tools", () => {
  it("reads accounts, campaigns, insights, targeting and previews, logged as meta-ads", async () => {
    const calls: Call[] = [];
    const log: Logged[] = [];
    const client = await connect(calls, log);
    expect(data(await client.callTool({ name: "ads_accounts", arguments: {} })).ad_accounts).toEqual([{ id: "act_42", name: "Acme ads", currency: "INR" }]);
    const cmp = data(await client.callTool({ name: "ads_campaigns", arguments: { parent_id: "42", status: ["ACTIVE"] } }));
    expect(cmp).toMatchObject({ parent: "act_42", campaigns: [{ id: "301" }], next_cursor: "Z" });
    expect(calls.at(-1)!.url.searchParams.get("effective_status")).toBe('["ACTIVE"]');
    const ins = data(await client.callTool({ name: "ads_insights", arguments: { object_id: "act_42", since: "2026-12-01", until: "2026-12-10", breakdowns: ["age"] } }));
    expect(ins.rows).toEqual([{ spend: "120.50", impressions: "9000" }]);
    expect(JSON.parse(calls.at(-1)!.url.searchParams.get("time_range")!)).toEqual({ since: "2026-12-01", until: "2026-12-10" });
    expect(calls.at(-1)!.url.searchParams.get("date_preset")).toBeNull();
    expect(data(await client.callTool({ name: "ads_targeting_search", arguments: { q: "apps" } })).results[0].id).toBe("6003");
    expect(calls.at(-1)!.url.searchParams.get("type")).toBe("adinterest");
    expect(data(await client.callTool({ name: "ads_preview", arguments: { ad_id: "601" } })).preview_url).toBe("https://www.facebook.com/ads/api/preview_iframe.php?d=1&t=2");
    expect(log.every((l) => l.resource === "meta-ads" && l.outcome === "read")).toBe(true);
    expect(writes(calls)).toEqual([]);
  });

  it("shows the budget in a dry run and creates everything paused", async () => {
    const calls: Call[] = [];
    const client = await connect(calls, []);
    const dry = data(await client.callTool({ name: "ads_set_status", arguments: { object_id: "301", status: "ACTIVE" } }));
    expect(dry).toMatchObject({ dry_run: true, item: { daily_budget: "50000", currency: "INR" }, would_set_status: "ACTIVE" });
    expect(dry.warning).toMatch(/charged/);
    expect(writes(calls)).toEqual([]);

    const c = data(await client.callTool({ name: "ads_create_campaign", arguments: { ad_account_id: "42", name: "Launch", objective: "OUTCOME_ENGAGEMENT", dry_run: false } }));
    expect(c).toEqual({ created: true, campaign_id: "302", status: "PAUSED" });
    expect(calls.at(-1)!.body.get("status")).toBe("PAUSED");
    expect(calls.at(-1)!.body.get("special_ad_categories")).toBe("[]");

    const s = data(
      await client.callTool({ name: "ads_create_adset", arguments: { ad_account_id: "act_42", campaign_id: "302", name: "IN 18-35", daily_budget: 50000, countries: ["IN"], age_max: 35, interest_ids: ["6003"], dry_run: false } }),
    );
    expect(s.adset_id).toBe("401");
    expect(JSON.parse(calls.at(-1)!.body.get("targeting")!)).toMatchObject({ geo_locations: { countries: ["IN"] }, age_max: 35, flexible_spec: [{ interests: [{ id: "6003" }] }], publisher_platforms: ["instagram"] });

    const ad = data(await client.callTool({ name: "ads_create_ad", arguments: { ad_account_id: "42", adset_id: "401", name: "Boost", instagram_media_id: "101", call_to_action: "LEARN_MORE", link: "https://acme.io", dry_run: false } }));
    expect(ad).toEqual({ created: true, ad_id: "601", creative_id: "501", status: "PAUSED" });
    const creative = calls.find((x) => x.path === "/act_42/adcreatives")!;
    expect(Object.fromEntries(creative.body)).toMatchObject({ object_id: "PAGE1", instagram_user_id: "17841", source_instagram_media_id: "101" });
    expect(calls.at(-1)!.body.get("status")).toBe("PAUSED");

    await client.callTool({ name: "ads_set_status", arguments: { object_id: "301", status: "PAUSED", dry_run: false } });
    expect(calls.at(-1)).toMatchObject({ method: "POST", path: "/301" });
  });

  it("refuses bad requests before calling Meta, and says how to connect", async () => {
    const calls: Call[] = [];
    const client = await connect(calls, []);
    expect((await client.callTool({ name: "ads_update", arguments: { object_id: "301" } })).isError).toBe(true);
    expect((await client.callTool({ name: "ads_create_adset", arguments: { ad_account_id: "42", campaign_id: "1", name: "x", lifetime_budget: 100, countries: ["IN"], dry_run: false } })).isError).toBe(true);
    expect(calls).toEqual([]);
    const none = await connect([], [], { client: undefined, problem: "Instagram isn't connected for this account." });
    expect(text(await none.callTool({ name: "ads_accounts", arguments: {} }))).toMatch(/ads_management/);
    expect(actId("42")).toBe("act_42");
    expect(() => buildTargeting({ countries: [], location_keys: [], age_min: 18, age_max: 65, genders: [], interest_ids: [], custom_audience_ids: [], platforms: ["instagram"] })).toThrow(/country/);
  });
});
