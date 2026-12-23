import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createHmac } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { newDb as newPgMem } from "pg-mem";
import { Engine, parseWebhook, payloadFor, type IgEvent } from "../src/automation/engine.js";
import { cleanEmail, cleanLinkUrl, cleanPhone, defaultConfig, hasKeyword, matchesText, ruleFromForm, type RuleConfig } from "../src/automation/rules.js";
import { AutomationStore } from "../src/automation/store.js";
import { automationStore, handleAutomationCron, handleMetaWebhook, readAutomationConfig, signatureOk, type AutomationConfig } from "../src/automation/webhook.js";
import { makeSession, SESSION_COOKIE } from "../src/dashboard/auth.js";
import { handleDashboard, type Form } from "../src/dashboard/handler.js";
import type { DashboardConfig } from "../src/external/config.js";
import { MemoryRedis } from "../src/external/redis.js";
import { ExternalStore, Sealer, type Db } from "../src/external/store.js";

const KEY = "a".repeat(64);
const SECRET = "s".repeat(40);
const APP_SECRET = "meta-app-secret";
const IG = "1784";
const PAGE = "page1";
const FB = "5550001";

const newDb = () => {
  const { Pool } = newPgMem().adapters.createPg();
  return new Pool() as unknown as Db;
};

interface Call {
  method: string;
  path: string;
  params: Record<string, string>;
}

/** A fake Graph API that records each call; `opts` steers its answers. */
function fakeGraph(opts: { follows?: boolean; refuseTemplates?: boolean; refuseQuickReplies?: boolean; mediaTime?: string; rateLimit?: boolean; pageWebhook?: string } = {}) {
  const calls: Call[] = [];
  const fetchImpl = async (url: string, init?: RequestInit) => {
    const u = new URL(url);
    const params: Record<string, string> = {};
    u.searchParams.forEach((v, k) => (params[k] = v));
    if (init?.body) new URLSearchParams(String(init.body)).forEach((v, k) => (params[k] = v));
    const path = u.pathname.replace(/^\/v[\d.]+/, "");
    const method = init?.method ?? "GET";
    calls.push({ method, path, params });
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });
    if (path === "/me/accounts") return json({ data: [{ id: PAGE, name: "Acme Page", access_token: "page-tok", instagram_business_account: { id: IG } }] });
    if (path === `/${PAGE}/subscribed_apps`) return json({ success: true });
    if (path === `/${PAGE}/messages`) {
      if (opts.rateLimit) return json({ error: { message: "Too many calls", code: 4 } }, 400);
      if (opts.refuseTemplates && params.message?.includes('"template"')) return json({ error: { message: "Unsupported template", code: 100 } }, 400);
      if (opts.refuseQuickReplies && params.message?.includes('"quick_replies"')) return json({ error: { message: "Text only", code: 100 } }, 400);
      const r = JSON.parse(params.recipient);
      return json({ recipient_id: r.id ?? "igsid-from-reply", message_id: `m-${calls.length}` });
    }
    if (path === `/${FB}/subscribed_apps`) return json(method === "GET" ? { data: [{ id: "mapp", subscribed_fields: ["feed", "mention"] }, { id: "other", subscribed_fields: ["leadgen"] }] } : { success: true });
    if (path === "/mapp/subscriptions") return json(method === "GET" ? { data: opts.pageWebhook ? [{ object: "page", active: true, callback_url: opts.pageWebhook, fields: [{ name: "leadgen" }] }] : [] } : { success: true });
    if (path === `/${FB}/messages`) return json({ recipient_id: JSON.parse(params.recipient).id ?? "psid1", message_id: `m-${calls.length}` });
    if (path === `/${FB}/published_posts`) return json({ data: [{ id: `${FB}_9`, message: "Page launch", created_time: "2026-12-01T00:00:00+0000", full_picture: "https://scontent.fbcdn.net/a.jpg" }] });
    if (path.endsWith("/comments") && method === "POST") return json({ id: "reply-2" });
    if (path.endsWith("/replies")) return json({ id: "reply-1" });
    if (path === `/${IG}/media`) return json({ data: [{ id: "17900000000000001", caption: "Ebook launch", media_type: "IMAGE", media_url: "https://scontent.cdninstagram.com/a.jpg", timestamp: "2026-12-01T00:00:00+0000" }] });
    if (params.fields === "timestamp") return json({ timestamp: opts.mediaTime ?? "2026-12-20T10:00:00+0000" });
    if (params.fields === "username,is_user_follow_business") return json({ username: "fan", is_user_follow_business: opts.follows ?? true });
    return json({ error: { message: `unexpected ${method} ${path}` } }, 404);
  };
  return { calls, fetchImpl, opts };
}

const sent = (calls: Call[]) => calls.filter((c) => c.path === `/${PAGE}/messages`).map((c) => ({ to: JSON.parse(c.params.recipient), message: JSON.parse(c.params.message) }));

describe("rules", () => {
  it("matches keywords as whole words in any case, emoji anywhere, and never with an excluded word", () => {
    expect(hasKeyword("Send me the LINK please", "link")).toBe(true);
    expect(hasKeyword("linking", "link")).toBe(false);
    expect(hasKeyword("price list?", "price list")).toBe(true);
    expect(hasKeyword("want it🔥🔥", "🔥")).toBe(true);
    const m = { mode: "keywords" as const, keywords: ["link", "guide"], exclude: ["spam"] };
    expect(matchesText(m, "Guide pls")).toBe(true);
    expect(matchesText(m, "link spam")).toBe(false);
    expect(matchesText({ mode: "any", keywords: [], exclude: [] }, "anything")).toBe(true);
  });

  it("accepts only public http(s) links and real emails and phone numbers", () => {
    expect(cleanLinkUrl("https://shop.acme.io/ebook?ref=ig")).toBe("https://shop.acme.io/ebook?ref=ig");
    for (const bad of ["javascript:alert(1)", "http://localhost/x", "https://10.0.0.1/", "https://user:pw@acme.io", "https://acme.io:8080/", "acme.io"]) expect(cleanLinkUrl(bad)).toBeNull();
    expect(cleanEmail(" Ana@Example.COM ")).toBe("ana@example.com");
    expect(cleanEmail("nope")).toBeNull();
    expect(cleanPhone("+91 98765 43210")).toBe("+919876543210");
    expect(cleanPhone("12")).toBeNull();
  });

  it("reads the builder form, refusing what Instagram wouldn't take", () => {
    const form = (f: Record<string, string | string[]>) => ruleFromForm((k) => String((Array.isArray(f[k]) ? f[k][0] : f[k]) ?? ""), (k) => (f[k] === undefined ? [] : Array.isArray(f[k]) ? (f[k] as string[]) : [f[k] as string]));
    const base = { trigger: "comment", posts_mode: "all", match_mode: "keywords", keywords: "link, ebook", opening_text: "Hi {username}", opening_button: "Send it", link_text: "Here", btn1_title: "Get it", btn1_url: "https://acme.io/e" };
    const ok = form(base);
    expect("error" in ok).toBe(false);
    if (!("error" in ok)) {
      expect(ok.config.match.keywords).toEqual(["link", "ebook"]);
      expect(ok.config.link.buttons).toEqual([{ title: "Get it", url: "https://acme.io/e" }]);
      expect(ok.config.publicReplies).toEqual([]);
    }
    expect(form({ ...base, opening_button: "A label much too long for it" })).toMatchObject({ error: expect.stringMatching(/20 characters/) });
    expect(form({ ...base, opening_text: "" })).toMatchObject({ error: expect.stringMatching(/opening DM/) });
    expect(form({ ...base, keywords: "" })).toMatchObject({ error: expect.stringMatching(/keyword/) });
    expect(form({ ...base, posts_mode: "specific" })).toMatchObject({ error: expect.stringMatching(/Tick at least one post/) });
    expect(form({ ...base, btn1_url: "http://localhost" })).toMatchObject({ error: expect.stringMatching(/public address/) });
    expect(form({ ...base, followup: "1", followup_text: "x", followup_delay: "2000" })).toMatchObject({ error: expect.stringMatching(/24-hour/) });
    const dm = form({ trigger: "dm", match_mode: "any", link_text: "Hello" });
    expect(dm).toMatchObject({ trigger: "dm", config: { publicReplies: [], match: { mode: "any" } } });
  });
});

describe("webhook", () => {
  it("parses comments, Live comments, messages, quick replies, story replies and mentions, and button taps", () => {
    const events = parseWebhook({
      object: "instagram",
      entry: [
        {
          id: IG,
          time: 1,
          changes: [
            { field: "comments", value: { id: "c1", text: "link", from: { id: "u1", username: "fan" }, media: { id: "m1" } } },
            { field: "live_comments", value: { id: "c2", text: "hi", from: { id: "u2" }, media: { id: "live1" } } },
            { field: "mentions", value: { id: "x" } },
          ],
          messaging: [
            { sender: { id: "u1" }, recipient: { id: IG }, timestamp: 2, message: { mid: "mid1", text: "hello", quick_reply: { payload: "sw:rule_abcdefgh:open" } } },
            { sender: { id: "u3" }, recipient: { id: IG }, message: { mid: "mid2", text: "nice", reply_to: { story: { id: "s1" } } } },
            { sender: { id: "u4" }, recipient: { id: IG }, message: { mid: "mid3", attachments: [{ type: "story_mention" }] } },
            { sender: { id: IG }, recipient: { id: "u1" }, message: { mid: "mid4", text: "ours", is_echo: true } },
            { sender: { id: "u1" }, recipient: { id: IG }, postback: { mid: "mid5", payload: "sw:rule_abcdefgh:followed" } },
          ],
        },
      ],
    });
    expect(events.map((e) => e.kind)).toEqual(["comment", "comment", "message", "message", "message", "message", "postback"]);
    expect(events[1]).toMatchObject({ live: true, commentId: "c2" });
    expect(events[2]).toMatchObject({ quickReply: "sw:rule_abcdefgh:open", echo: false });
    expect(events[3]).toMatchObject({ storyReply: true });
    expect(events[4]).toMatchObject({ storyMention: true });
    expect(events[5]).toMatchObject({ echo: true });
    expect(parseWebhook({ object: "page", entry: [] })).toEqual([]);
  });

  it("reads a Facebook Page's new comments, messages and button taps, and nothing else in its feed", () => {
    const from = { id: "u1", name: "Fan Person" };
    const events = parseWebhook({
      object: "page",
      entry: [
        {
          id: FB,
          changes: [
            { field: "feed", value: { item: "comment", verb: "add", comment_id: "9_1", post_id: `${FB}_9`, from, message: "guide" } },
            { field: "feed", value: { item: "comment", verb: "remove", comment_id: "9_1", post_id: `${FB}_9`, from } },
            { field: "feed", value: { item: "reaction", verb: "add", post_id: `${FB}_9`, from } },
          ],
          messaging: [
            { sender: { id: "psid1" }, message: { mid: "a", text: "guide" } },
            { sender: { id: FB }, message: { mid: "b", text: "ours", is_echo: true } },
            { sender: { id: "psid1" }, postback: { mid: "c", payload: "sw:rule_abcdefgh:open" } },
          ],
        },
      ],
    });
    expect(events.map((e) => e.kind)).toEqual(["comment", "message", "message", "postback"]);
    expect(events[0]).toMatchObject({ igUserId: FB, commentId: "9_1", mediaId: `${FB}_9`, text: "guide", fromUsername: "Fan Person" });
  });

  it("answers Meta's verification only with the verify token, and takes only signed deliveries", async () => {
    const store = new ExternalStore(newDb(), new MemoryRedis(), new Sealer(KEY));
    const automation: AutomationConfig = { verifyToken: "vt-123", appSecret: APP_SECRET, cronSecret: "cron-secret-0123456789", hourlyLimit: 190 };
    const d = { store, config: { publicUrl: "https://app.example.com" } as DashboardConfig, automation };
    const get = (q: string) => handleMetaWebhook({ method: "GET", url: `/api/meta-webhook?${q}`, headers: {}, rawBody: "" }, d);
    expect(await get("hub.mode=subscribe&hub.verify_token=vt-123&hub.challenge=42")).toMatchObject({ status: 200, body: "42" });
    expect((await get("hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=42")).status).toBe(403);
    const raw = JSON.stringify({ object: "instagram", entry: [] });
    const sig = `sha256=${createHmac("sha256", APP_SECRET).update(raw).digest("hex")}`;
    expect(signatureOk(raw, sig, APP_SECRET)).toBe(true);
    expect(signatureOk(`${raw} `, sig, APP_SECRET)).toBe(false);
    const post = (headers: Record<string, string>) => handleMetaWebhook({ method: "POST", url: "/api/meta-webhook", headers, rawBody: raw }, d);
    expect((await post({})).status).toBe(401);
    expect((await post({ "x-hub-signature-256": "sha256=00" })).status).toBe(401);
    expect(await post({ "x-hub-signature-256": sig })).toMatchObject({ status: 200, body: "EVENT_RECEIVED" });
    expect((await handleAutomationCron("Bearer nope", d)).status).toBe(401);
    expect(await handleAutomationCron("Bearer cron-secret-0123456789", d)).toMatchObject({ status: 200, body: JSON.stringify({ ran: 0 }) });
  });

  it("reads its settings from the environment", () => {
    expect(readAutomationConfig({ META_WEBHOOK_VERIFY_TOKEN: " vt ", META_APP_SECRET: "s", IG_AUTOMATION_HOURLY_LIMIT: "50" })).toEqual({ verifyToken: "vt", appSecret: "s", cronSecret: null, hourlyLimit: 50 });
    expect(readAutomationConfig({}).hourlyLimit).toBe(190);
  });
});

describe("engine", () => {
  let clock: number;
  let store: ExternalStore;
  let auto: AutomationStore;
  let accountId: string;
  let graph: ReturnType<typeof fakeGraph>;
  let engine: Engine;

  const engineWith = (hourlyLimit = 190) =>
    new Engine({ auto, store, appSecret: APP_SECRET, publicUrl: "https://app.example.com", hourlyLimit, fetch: graph.fetchImpl, now: () => clock });

  beforeEach(async () => {
    clock = Date.parse("2026-12-20T12:00:00Z");
    const now = () => new Date(clock);
    store = new ExternalStore(newDb(), new MemoryRedis(() => clock), new Sealer(KEY), now);
    const a = (await store.createAccount("ana@acme.io", { verified: true }))!;
    accountId = a.id;
    await store.setConnection(accountId, "instagram", { token: "user-tok", expiresAt: null, igUserId: IG, username: "acme", accounts: [{ id: IG, username: "acme", page: "Acme Page" }], connectedAt: "" });
    auto = automationStore(store);
    await auto.setRoute(accountId, { igUserId: IG, username: "acme", pageId: PAGE, pageToken: "page-tok", subscribed: true });
    graph = fakeGraph();
    engine = engineWith();
  });

  const rule = async (trigger: "comment" | "dm" | "story_mention" | "live_comment", patch: Partial<RuleConfig> = {}, live = true) => {
    const config = { ...defaultConfig(trigger), ...patch };
    config.link = patch.link ?? { text: "Here you go", buttons: [{ title: "Get it", url: "https://acme.io/ebook" }] };
    const r = await auto.createRule(accountId, IG, { name: `${trigger} rule`, trigger, config });
    if (live) await auto.setRuleEnabled(accountId, r.id, true);
    return (await auto.rule(accountId, r.id))!;
  };
  const comment = (id: string, text: string, from = "u1", mediaId = "m1"): IgEvent => ({ kind: "comment", igUserId: IG, live: false, commentId: id, mediaId, text, fromId: from, fromUsername: "fan", time: 0 });
  const tap = (mid: string, payload: string, from = "u1"): IgEvent => ({ kind: "postback", igUserId: IG, igsid: from, mid, payload, time: 0 });
  const dm = (mid: string, text: string, from = "u1", extra: Partial<Extract<IgEvent, { kind: "message" }>> = {}): IgEvent => ({
    kind: "message",
    igUserId: IG,
    igsid: from,
    mid,
    text,
    quickReply: null,
    storyReply: false,
    storyMention: false,
    echo: false,
    time: 0,
    ...extra,
  });

  it("answers a matching comment once: public reply and the opening DM as a private reply with a button", async () => {
    const r = await rule("comment", { publicReplies: ["Sent you a DM {username}"] });
    await engine.handle([comment("c1", "LINK please")]);
    const reply = graph.calls.find((c) => c.path === "/c1/replies")!;
    expect(reply.params.message).toBe("Sent you a DM @fan");
    expect(reply.params.appsecret_proof).toMatch(/^[0-9a-f]{64}$/);
    const [opening] = sent(graph.calls);
    expect(opening.to).toEqual({ comment_id: "c1" });
    expect(opening.message.attachment.payload).toMatchObject({ template_type: "button", buttons: [{ type: "postback", payload: payloadFor(r.id, "open") }] });
    expect(opening.message.attachment.payload.text).toContain("@fan");

    const before = graph.calls.length;
    await engine.handle([comment("c1", "LINK please")]); // Meta retries the same comment
    await engine.handle([comment("c2", "nice post")]); // no keyword
    await engine.handle([{ ...(comment("c3", "link") as Extract<IgEvent, { kind: "comment" }>), fromId: IG }]); // the account's own reply
    await engine.handle([comment("c4", "link again")]); // the same person, once per user
    expect(graph.calls.length).toBe(before);
    expect((await auto.recentSends(accountId, IG)).map((s) => [s.step, s.status])).toContainEqual(["opening_dm", "skipped"]);
  });

  it("runs the whole flow: tap, follow check, email question, link with tracked buttons, then no follow-up once clicked", async () => {
    graph = fakeGraph({ follows: false });
    engine = engineWith();
    const r = await rule("comment", { followGate: { enabled: true, text: "Follow first", button: "I followed" }, ask: { field: "email", text: "Your email?" }, followUp: { enabled: true, delayMinutes: 30, text: "Still keen?" } });
    await engine.handle([comment("c1", "link")]);
    await engine.handle([tap("p1", payloadFor(r.id, "open"))]);
    let msgs = sent(graph.calls);
    expect(msgs.at(-1)).toMatchObject({ to: { id: "u1" }, message: { attachment: { payload: { text: "Follow first", buttons: [{ payload: payloadFor(r.id, "followed") }] } } } });

    graph.opts.follows = true;
    await engine.handle([tap("p2", payloadFor(r.id, "followed"))]);
    msgs = sent(graph.calls);
    expect(msgs.at(-1)!.message).toEqual({ text: "Your email?" });
    expect((await auto.contact(IG, "u1"))!.state).toMatchObject({ awaiting: "email", ruleId: r.id });

    await engine.handle([dm("d1", "not an email")]);
    expect(sent(graph.calls).at(-1)!.message.text).toMatch(/doesn't look like an email/);
    await engine.handle([dm("d2", "Fan@Mail.com")]);
    const c = (await auto.contact(IG, "u1"))!;
    expect(c).toMatchObject({ email: "fan@mail.com", state: null, follows: true, username: "fan" });
    const link = sent(graph.calls).at(-1)!.message.attachment.payload;
    expect(link.text).toBe("Here you go");
    const url = new URL(link.buttons[0].url);
    expect(url.origin).toBe("https://app.example.com");
    const token = url.pathname.split("/r/")[1];
    // The destination carries UTM tags for the post-to-conversion report (rule for all posts: campaign sw_dm).
    expect(await auto.click(token)).toBe(`https://acme.io/ebook?utm_source=instagram&utm_medium=dm&utm_campaign=sw_dm&utm_content=${r.id}`);
    expect(await auto.click("not-a-real-token")).toBeNull();

    clock += 31 * 60_000;
    const before = graph.calls.length;
    expect(await engine.runJobs()).toBe(1);
    expect(graph.calls.length).toBe(before); // clicked, so no follow-up
    expect((await auto.stats(accountId, IG))[r.id]).toMatchObject({ triggered: 1, openings: 1, opened: 1, links: 1, clicks: 1, collected: 1, failed: 0 });
  });

  it("follows up when the link wasn't opened, but only inside Instagram's 24-hour window", async () => {
    const r = await rule("dm", { match: { mode: "keywords", keywords: ["ebook"], exclude: [] }, followUp: { enabled: true, delayMinutes: 60, text: "Here it is again" } });
    await engine.handle([dm("d1", "can I get the ebook?", "u5")]);
    expect(sent(graph.calls).at(-1)).toMatchObject({ to: { id: "u5" }, message: { attachment: { payload: { text: "Here you go" } } } });
    clock += 61 * 60_000;
    await engine.runJobs();
    expect(sent(graph.calls).at(-1)!.message.attachment.payload.text).toBe("Here it is again");

    await engine.handle([dm("d2", "ebook", "u6")]);
    await auto.addJob(accountId, IG, "follow_up", { ruleId: r.id, igsid: "u6" }, 0);
    clock += 25 * 3_600_000;
    const before = sent(graph.calls).length;
    await engine.runJobs();
    expect(sent(graph.calls).length).toBe(before);
    expect((await auto.recentSends(accountId, IG))[0]).toMatchObject({ step: "follow_up", status: "skipped", detail: expect.stringMatching(/24-hour/) });
  });

  it("thanks story mentions, falls back to quick replies when a button template is refused, and leaves other accounts alone", async () => {
    await rule("story_mention", { link: { text: "Thanks for the mention!", buttons: [] } });
    await engine.handle([dm("s1", "", "u7", { storyMention: true })]);
    expect(sent(graph.calls).at(-1)).toMatchObject({ to: { id: "u7" }, message: { text: "Thanks for the mention!" } });

    graph = fakeGraph({ refuseTemplates: true });
    engine = engineWith();
    const r = await rule("comment");
    await engine.handle([comment("c9", "link", "u8")]);
    const last = sent(graph.calls).at(-1)!;
    expect(last.message).toMatchObject({ quick_replies: [{ payload: payloadFor(r.id, "open") }] });
    await engine.handle([dm("q1", "Send me the link", "u8", { quickReply: payloadFor(r.id, "open") })]);
    expect((await auto.stats(accountId, IG))[r.id].opened).toBe(1);

    // Text only: any reply opens the flow.
    graph.opts.refuseQuickReplies = true;
    await engine.handle([comment("c12", "link", "u10")]);
    expect(sent(graph.calls).at(-1)!.message.text).toMatch(/Reply to this message/);
    expect((await auto.contact(IG, "u10"))!.state).toMatchObject({ awaiting: "open", ruleId: r.id });
    await engine.handle([dm("q2", "yes please", "u10")]);
    expect(sent(graph.calls).at(-1)).toMatchObject({ to: { id: "u10" }, message: { attachment: { payload: { text: "Here you go" } } } });

    const count = graph.calls.length;
    await engine.handle([{ ...(comment("c10", "link") as Extract<IgEvent, { kind: "comment" }>), igUserId: "9999" }]);
    expect(graph.calls.length).toBe(count);
    await auto.setRouteEnabled(accountId, IG, false);
    await engine.handle([comment("c11", "link", "u9")]);
    expect(graph.calls.length).toBe(count);
  });

  it("runs a Facebook Page's flow with the Page's token, and stops once the Page is no longer connected", async () => {
    const connect = (pages: { id: string; name: string; token: string }[]) => store.setConnection(accountId, "facebook", { pages, pageId: FB, connectedAt: "" });
    await connect([{ id: FB, name: "Acme Page", token: "fb-tok" }]);
    await auto.setRoute(accountId, { igUserId: FB, username: "Acme Page", pageId: FB, pageToken: "old-tok", subscribed: true });
    const config = { ...defaultConfig("comment"), publicReplies: ["Sent, {username}"], followGate: { enabled: true, text: "Follow", button: "Done" }, link: { text: "Here {username}", buttons: [{ title: "Get it", url: "https://acme.io/ebook" }] } };
    const r = await auto.createRule(accountId, FB, { name: "fb", trigger: "comment", config });
    await auto.setRuleEnabled(accountId, r.id, true);
    const said = (id: string): IgEvent => ({ kind: "comment", igUserId: FB, live: false, commentId: id, mediaId: `${FB}_9`, text: "link", fromId: "commenter", fromUsername: "Fan", time: 0 });
    await engine.handle([said("9_1")]);
    expect(graph.calls.find((c) => c.path === "/9_1/comments")!.params.message).toBe("Sent, Fan");
    const out = () => graph.calls.filter((c) => c.path === `/${FB}/messages`).map((c) => JSON.parse(c.params.message));
    expect(out()[0].attachment.payload.text).toContain("Hey Fan!");
    // They tap: no follow check on Facebook, the link goes at once under their Messenger id.
    await engine.handle([{ kind: "postback", igUserId: FB, igsid: "psid1", mid: "t1", payload: payloadFor(r.id, "open"), time: 0 }]);
    expect(out()).toHaveLength(2);
    expect(out()[1].attachment.payload.text).toBe("Here Fan");
    const token = /\/r\/([\w-]+)$/.exec(out()[1].attachment.payload.buttons[0].url)![1];
    expect(await auto.click(token)).toContain("utm_source=facebook");
    // The Instagram account's rules and contacts stay apart.
    expect(await auto.contacts(accountId, IG)).toEqual([]);

    const before = graph.calls.length;
    await connect([]);
    await engine.handle([said("9_2")]);
    expect(graph.calls.length).toBe(before);
  });

  it("queues comments past the hourly limit and sends them later", async () => {
    engine = engineWith(1);
    await rule("comment", { publicReplies: [] });
    await engine.handle([comment("c1", "link", "u1"), comment("c2", "link", "u2")]);
    expect(sent(graph.calls).map((m) => m.to)).toEqual([{ comment_id: "c1" }]);
    expect((await auto.recentSends(accountId, IG))[0]).toMatchObject({ step: "opening_dm", status: "queued" });
    clock += 61 * 60_000;
    await engine.runJobs();
    expect(sent(graph.calls).map((m) => m.to)).toEqual([{ comment_id: "c1" }, { comment_id: "c2" }]);
  });

  it("binds a next-post rule to the first post published after it went live, and specific-post rules to their posts", async () => {
    graph = fakeGraph({ mediaTime: "2026-12-19T00:00:00+0000" });
    engine = engineWith();
    const r = await rule("comment", { posts: { mode: "next", mediaIds: [] }, publicReplies: [] });
    await engine.handle([comment("c1", "link", "u1", "old-post")]);
    expect(sent(graph.calls)).toEqual([]);
    graph.opts.mediaTime = "2026-12-20T13:00:00+0000";
    clock += 2 * 3_600_000;
    await engine.handle([comment("c2", "link", "u2", "new-post")]);
    expect((await auto.rule(accountId, r.id))!.config.posts.boundMediaId).toBe("new-post");
    await engine.handle([comment("c3", "link", "u3", "newer-post")]);
    expect(sent(graph.calls).map((m) => m.to)).toEqual([{ comment_id: "c2" }]);

    await auto.setRuleEnabled(accountId, r.id, false);
    await rule("comment", { posts: { mode: "specific", mediaIds: ["m7"] }, publicReplies: [] });
    await engine.handle([comment("c4", "link", "u4", "m6"), comment("c5", "link", "u5", "m7")]);
    expect(sent(graph.calls).map((m) => m.to)).toEqual([{ comment_id: "c2" }, { comment_id: "c5" }]);
  });

  it("queues a comment when Instagram asks to slow down", async () => {
    graph = fakeGraph({ rateLimit: true });
    engine = engineWith();
    await rule("comment", { publicReplies: [] });
    await engine.handle([comment("c1", "link")]);
    expect((await auto.recentSends(accountId, IG))[0]).toMatchObject({ step: "opening_dm", status: "queued" });
    graph.opts.rateLimit = false;
    clock += 16 * 60_000;
    await engine.runJobs();
    expect(sent(graph.calls).at(-1)!.to).toEqual({ comment_id: "c1" });
  });
});

describe("dashboard: sidebar and automation pages", () => {
  let server: Server;
  let origin: string;
  let store: ExternalStore;
  let graph: ReturnType<typeof fakeGraph>;

  beforeAll(async () => {
    server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      let form: Form | undefined;
      if (req.method === "POST") {
        form = {};
        for (const [k, v] of new URLSearchParams(Buffer.concat(chunks).toString())) {
          const had = form[k];
          form[k] = had === undefined ? v : Array.isArray(had) ? [...had, v] : [had, v];
        }
      }
      const config: DashboardConfig = { publicUrl: origin, sessionSecret: SECRET, google: null, meta: { appId: "mapp", appSecret: APP_SECRET, configId: "mcfg" }, metaPages: { appId: "mapp", appSecret: APP_SECRET, configId: "fbcfg" }, secureCookies: false };
      await handleDashboard(req, res, form, { store, config, mailer: null, fetch: graph.fetchImpl });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  beforeEach(() => {
    store = new ExternalStore(newDb(), new MemoryRedis(), new Sealer(KEY));
    graph = fakeGraph();
  });
  afterAll(() => server.close());

  const get = (path: string, cookie = "") => fetch(origin + path, { redirect: "manual", headers: cookie ? { cookie } : {} });
  const post = (path: string, form: Record<string, string | string[]>, cookie = "") => {
    const body = new URLSearchParams();
    for (const [k, v] of Object.entries(form)) for (const x of Array.isArray(v) ? v : [v]) body.append(k, x);
    return fetch(origin + path, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", origin, ...(cookie ? { cookie } : {}) }, body: body.toString() });
  };
  const signedIn = async (email = "ana@acme.io", withIg = true) => {
    const a = (await store.createAccount(email, { verified: true }))!;
    if (withIg) await store.setConnection(a.id, "instagram", { token: "user-tok", expiresAt: null, igUserId: IG, username: "acme", accounts: [{ id: IG, username: "acme", page: "Acme Page" }], connectedAt: "" });
    return { a, cookie: `${SESSION_COOKIE}=${makeSession(SECRET, a.id, a.sessionVersion)}` };
  };
  const ruleForm = { trigger: "comment", name: "Ebook", posts_mode: "specific", media: "17900000000000001", match_mode: "keywords", keywords: "ebook", public_reply: "1", reply1: "Check your DMs", opening_text: "Hi {username}", opening_button: "Send it", link_text: "Here", btn1_title: "Get it", btn1_url: "https://acme.io/e", once: "1", golive: "1" };

  it("has a sidebar with Dashboard, MCP, Settings and Automation > Instagram, each on its own page", async () => {
    const { cookie } = await signedIn("ana@acme.io", false);
    const pages = await Promise.all(["/", "/mcp-access", "/settings", "/automation/instagram"].map(async (p) => (await get(p, cookie)).text()));
    for (const p of pages) for (const link of ['href="/"', 'href="/mcp-access"', 'href="/settings"', 'href="/automation/instagram"', "Automation"]) expect(p).toContain(link);
    expect(pages[0]).toMatch(/href="\/" aria-current="page"/);
    expect(pages[1]).toContain("Connected apps");
    expect(pages[1]).toMatch(/href="\/mcp-access" aria-current="page"/);
    expect(pages[2]).toContain("Connections");
    expect(pages[2]).toContain("Your website");
    expect(pages[3]).toContain("Connect Instagram first");
    expect((await get("/automation", cookie)).headers.get("location")).toBe("/automation/instagram");
    expect((await post("/switch", { enabled: "1", back: "mcp" }, cookie)).headers.get("location")).toBe("/mcp-access?n=on");
  });

  it("shows Reports > Post conversions, says what's missing, and makes tracked links", async () => {
    const { cookie } = await signedIn();
    expect(await get("/conversions")).toHaveProperty("status", 303);
    const page = await get(`/conversions?url=${encodeURIComponent("https://acme.io/offer")}&medium=story&post=17900000000000001&label=Diwali`, cookie);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-security-policy")).toContain("cdninstagram.com");
    const html = await page.text();
    expect(html).toMatch(/href="\/conversions" class="sub" aria-current="page"/);
    expect(html).toContain("Google connections aren&#39;t available on this server yet"); // no Google here: the report says why
    expect(html).toContain("Ebook launch"); // the post picker lists recent posts
    expect(html).toContain("https://acme.io/offer?utm_source=instagram&amp;utm_medium=story&amp;utm_campaign=post_17900000000000001&amp;utm_content=diwali");
  });

  it("turns automation on, builds, edits, stops and deletes a rule, exports contacts, and counts link clicks", async () => {
    const { a, cookie } = await signedIn();
    expect(await (await get("/automation/instagram", cookie)).text()).toContain("Turn on automation");
    expect((await post("/automation/instagram/setup", {}, cookie)).headers.get("location")).toBe("/automation/instagram?n=on");
    expect(graph.calls.find((c) => c.method === "POST" && c.path === `/${PAGE}/subscribed_apps`)?.params.subscribed_fields).toBe("feed");
    const auto = automationStore(store);
    const route = (await auto.route(IG))!;
    expect(route).toMatchObject({ accountId: a.id, pageId: PAGE, pageToken: "page-tok", enabled: true });
    expect(JSON.stringify((await (store.parts().query(`SELECT * FROM mcpx_ig_routes`))))).not.toContain("page-tok");

    const builder = await get("/automation/instagram/new?trigger=comment", cookie);
    expect(builder.headers.get("content-security-policy")).toContain("https://*.cdninstagram.com");
    expect(builder.headers.get("content-security-policy")).not.toContain("script-src");
    const html = await builder.text();
    expect(html).toContain("Opening DM (required)");
    expect(html).toContain("Ebook launch");
    expect(html).not.toContain("<script");

    const bad = await post("/automation/instagram/new", { ...ruleForm, btn1_url: "http://localhost" }, cookie);
    expect(bad.status).toBe(400);
    expect(await bad.text()).toContain('value="Ebook"'); // what was typed stays
    expect((await post("/automation/instagram/new", ruleForm, cookie)).headers.get("location")).toBe("/automation/instagram?n=live");
    const [r] = await auto.rules(a.id, IG);
    expect(r).toMatchObject({ name: "Ebook", trigger: "comment", enabled: true, config: { posts: { mode: "specific", mediaIds: ["17900000000000001"] }, publicReplies: ["Check your DMs"] } });

    const overview = await (await get("/automation/instagram", cookie)).text();
    expect(overview).toContain("Ebook");
    expect(overview).toContain("Opening DM");

    // Another account can't see or change it.
    const other = await signedIn("bob@other.io");
    expect((await get(`/automation/instagram/rules/${r.id}`, other.cookie)).status).toBe(404);
    expect((await post(`/automation/instagram/rules/${r.id}/delete`, {}, other.cookie)).status).toBe(404);
    expect((await post("/automation/instagram/setup", {}, other.cookie)).status).toBe(409);

    expect((await post(`/automation/instagram/rules/${r.id}`, { ...ruleForm, name: "Ebook v2", trigger: "comment" }, cookie)).headers.get("location")).toBe("/automation/instagram?n=saved");
    expect((await auto.rule(a.id, r.id))!.name).toBe("Ebook v2");
    await post(`/automation/instagram/rules/${r.id}/toggle`, { enabled: "0" }, cookie);
    expect((await auto.rule(a.id, r.id))!.enabled).toBe(false);

    await auto.touchContact(a.id, IG, "u1", { username: "=cmd|fan" });
    await auto.updateContact(IG, "u1", { email: "fan@mail.com" });
    const csv = await get("/automation/instagram/contacts.csv", cookie);
    expect(csv.headers.get("content-type")).toContain("text/csv");
    const text = await csv.text();
    expect(text).toContain("'=cmd|fan");
    expect(text).toContain("fan@mail.com");
    expect(await (await get("/automation/instagram/contacts", cookie)).text()).toContain("fan@mail.com");

    const token = await auto.makeLink(a.id, IG, r.id, "u1", "https://acme.io/e");
    const click = await get(`/r/${token}`);
    expect(click.status).toBe(303);
    expect(click.headers.get("location")).toBe("https://acme.io/e");
    expect((await get("/r/unknown-token-xyz")).status).toBe(404);

    expect((await post(`/automation/instagram/rules/${r.id}/delete`, {}, cookie)).headers.get("location")).toBe("/automation/instagram?n=deleted");
    expect(await auto.rules(a.id, IG)).toEqual([]);
    expect((await post("/automation/instagram/disconnect", {}, cookie)).headers.get("location")).toBe("/automation/instagram?n=off");
    expect(await auto.route(IG)).toBeNull();
  });

  it("has a Facebook page: turns the Page's webhooks on, builds a rule for it, and offers only what Facebook has", async () => {
    vi.stubEnv("META_WEBHOOK_VERIFY_TOKEN", "verify-me");
    try {
      const { a, cookie } = await signedIn();
      const empty = await (await get("/automation/facebook", cookie)).text();
      expect(empty).toContain("Connect your Facebook Page first");
      expect(empty).toMatch(/href="\/automation\/facebook" class="sub" aria-current="page"/);
      const page = { pages: [{ id: FB, name: "Acme Page", token: "fb-tok" }], pageId: FB, connectedAt: "" };
      await store.setConnection(a.id, "facebook", page);

      // The app's Page webhooks belong to another site: left alone, and nothing is turned on.
      graph.opts.pageWebhook = "https://admin.example.com/hook";
      const refused = await post("/automation/facebook/setup", {}, cookie);
      expect(refused.status).toBe(502);
      expect(await refused.text()).toContain("admin.example.com");
      expect(graph.calls.some((c) => c.method === "POST")).toBe(false);

      graph.opts.pageWebhook = `${origin}/api/meta-webhook`;
      expect((await post("/automation/facebook/setup", {}, cookie)).headers.get("location")).toBe("/automation/facebook?n=on");
      const posted = (path: string) => graph.calls.find((c) => c.method === "POST" && c.path === path)!.params;
      expect(posted("/mapp/subscriptions")).toMatchObject({ object: "page", callback_url: `${origin}/api/meta-webhook`, verify_token: "verify-me", fields: "leadgen,feed,messages,messaging_postbacks" });
      expect(posted(`/${FB}/subscribed_apps`).subscribed_fields).toBe("feed,mention,messages,messaging_postbacks");

      const overview = await (await get("/automation/facebook", cookie)).text();
      expect(overview).toContain("Keyword in a Messenger message");
      expect(overview).not.toContain("story");
      const builder = await (await get("/automation/facebook/new?trigger=comment", cookie)).text();
      expect(builder).toContain("Page launch");
      expect(builder).not.toContain("Ask them to follow");
      expect((await post("/automation/facebook/new", { ...ruleForm, trigger: "story_reply" }, cookie)).status).toBe(400);
      expect((await post("/automation/facebook/new", { ...ruleForm, media: `${FB}_9` }, cookie)).headers.get("location")).toBe("/automation/facebook?n=live");
      const auto = automationStore(store);
      const [r] = await auto.rules(a.id, FB);
      expect(r).toMatchObject({ enabled: true, config: { posts: { mediaIds: [`${FB}_9`] } } });
      expect(await auto.rules(a.id, IG)).toEqual([]);
      expect((await get(`/automation/instagram/rules/${r.id}`, cookie)).status).toBe(404);

      const other = await signedIn("bob@other.io");
      await store.setConnection(other.a.id, "facebook", page);
      expect((await post("/automation/facebook/setup", {}, other.cookie)).status).toBe(409);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("deletes automation data with the account", async () => {
    const { a, cookie } = await signedIn();
    await post("/automation/instagram/setup", {}, cookie);
    await post("/automation/instagram/new", ruleForm, cookie);
    await post("/account/delete", { confirm: "ana@acme.io" }, cookie);
    const q = store.parts().query;
    for (const t of ["mcpx_ig_routes", "mcpx_ig_rules"]) expect(await q(`SELECT * FROM ${t} WHERE account_id = $1`, [a.id])).toEqual([]);
  });
});
