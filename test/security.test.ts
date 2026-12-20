import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createHmac } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { newDb as newPgMem } from "pg-mem";
import { handleAutomationCron, handleMetaWebhook, type AutomationConfig } from "../src/automation/webhook.js";
import { ScheduleInboxStore } from "../src/automation/scheduleInboxStore.js";
import { AiVisibilityStore } from "../src/aivis/store.js";
import { CompetitorStore } from "../src/competitors/store.js";
import { defaultSettings } from "../src/reports/settings.js";
import { alertEmail } from "../src/reports/email.js";
import { readUnsubscribeToken, unsubscribeFor, unsubscribeToken } from "../src/reports/unsubscribe.js";
import { ReportStore } from "../src/clientReports/store.js";
import { SiteStore } from "../src/site/store.js";
import { cronAuthorized, cronRefusal } from "../src/cronAuth.js";
import { checkPassword, hashPassword, makeSession, NEXT_COOKIE, SESSION_COOKIE } from "../src/dashboard/auth.js";
import { handleDashboard, type Form } from "../src/dashboard/handler.js";
import type { DashboardConfig } from "../src/external/config.js";
import type { Mailer } from "../src/external/mail.js";
import { MemoryRedis } from "../src/external/redis.js";
import { ExternalStore, Sealer, type Db } from "../src/external/store.js";
import { assertPublicUrl, BlockedAddress, isPrivateAddress, publicOnlyFetch, type Resolve } from "../src/seo/safeFetch.js";

/**
 * Regression and security tests from the audit: each one fails on the code
 * before its fix. They cover the unhappy paths: another account, another
 * site, a missing or short secret, a private address, a stolen session.
 */

const SECRET = "s".repeat(40);
const KEY = "a".repeat(64);
const newDb = () => {
  const { Pool } = newPgMem().adapters.createPg();
  return new Pool() as unknown as Db;
};
const newStore = (redis = new MemoryRedis()) => new ExternalStore(newDb(), redis, new Sealer(KEY));

describe("outbound requests never reach private addresses (SSRF)", () => {
  it("classifies addresses", () => {
    for (const ip of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "::1", "::", "fc00::1", "fd12:3456::1", "fe80::1", "::ffff:127.0.0.1", "::ffff:10.0.0.1", "64:ff9b::a9fe:a9fe", "64:ff9b::169.254.169.254", "::ffff:7f00:1", "not-an-ip"])
      expect(isPrivateAddress(ip), ip).toBe(true);
    for (const ip of ["8.8.8.8", "1.1.1.1", "172.32.0.1", "100.128.0.1", "2606:4700:4700::1111", "::ffff:8.8.8.8", "::ffff:808:808", "64:ff9b::808:808"]) expect(isPrivateAddress(ip), ip).toBe(false);
  });

  const resolveTo =
    (map: Record<string, string[]>): Resolve =>
    async (host) =>
      (map[host] ?? []).map((address) => ({ address }));

  it("refuses a public-looking name that points inside, and IP literals", async () => {
    const resolve = resolveTo({ "evil.example.org": ["93.184.216.34", "10.0.0.5"], "ok.example.org": ["93.184.216.34"], "meta.example.org": ["169.254.169.254"] });
    await expect(assertPublicUrl("https://evil.example.org/", resolve)).rejects.toBeInstanceOf(BlockedAddress);
    await expect(assertPublicUrl("https://meta.example.org/latest/meta-data", resolve)).rejects.toBeInstanceOf(BlockedAddress);
    await expect(assertPublicUrl("http://127.0.0.1:8080/", resolve)).rejects.toBeInstanceOf(BlockedAddress);
    await expect(assertPublicUrl("http://[::1]/", resolve)).rejects.toBeInstanceOf(BlockedAddress);
    await expect(assertPublicUrl("http://localhost/", resolve)).rejects.toBeInstanceOf(BlockedAddress);
    await expect(assertPublicUrl("file:///etc/passwd", resolve)).rejects.toBeInstanceOf(BlockedAddress);
    await expect(assertPublicUrl("https://ok.example.org/", resolve)).resolves.toBeUndefined();
  });

  it("checks every redirect hop, and leaves manual redirects to the caller", async () => {
    const resolve = resolveTo({ "site.example.org": ["93.184.216.34"], "inside.example.org": ["192.168.0.10"] });
    const calls: string[] = [];
    const inner = async (url: string) => {
      calls.push(url);
      if (url.startsWith("https://site.example.org/go")) return new Response(null, { status: 302, headers: { location: "https://inside.example.org/admin" } });
      if (url.startsWith("https://site.example.org/hop")) return new Response(null, { status: 301, headers: { location: "/final" } });
      return new Response("ok");
    };
    const f = publicOnlyFetch(inner, resolve);
    await expect(f("https://site.example.org/go")).rejects.toBeInstanceOf(BlockedAddress);
    expect(calls).toEqual(["https://site.example.org/go"]);
    expect(await (await f("https://site.example.org/hop")).text()).toBe("ok");
    expect(calls.at(-1)).toBe("https://site.example.org/final");
    const manual = await f("https://site.example.org/go", { redirect: "manual" });
    expect(manual.status).toBe(302);
  });
});

describe("scheduled jobs need a real CRON_SECRET", () => {
  it("refuses when unset or short (503), wrong (401), and compares without throwing on any length", () => {
    expect(cronRefusal(undefined, "Bearer x", "job")?.status).toBe(503);
    expect(cronRefusal("short", "Bearer short", "job")?.status).toBe(503);
    expect(cronRefusal("a-long-enough-secret", "Bearer nope", "job")?.status).toBe(401);
    expect(cronRefusal("a-long-enough-secret", undefined, "job")?.status).toBe(401);
    expect(cronRefusal("a-long-enough-secret", "Bearer a-long-enough-secret", "job")).toBeNull();
    expect(cronAuthorized("a-long-enough-secret", "Bearer a-long-enough-secret" + "x".repeat(500))).toBe(false);
    expect(cronAuthorized("a-long-enough-secret", ["Bearer a-long-enough-secret"])).toBe(false);
  });

  it("the automation job refuses a short secret instead of accepting it", async () => {
    const store = newStore();
    const config: DashboardConfig = { publicUrl: "https://app.example.org", sessionSecret: SECRET, google: null, meta: null, secureCookies: true };
    const automation: AutomationConfig = { verifyToken: "vt", appSecret: "app-secret", cronSecret: "abc", hourlyLimit: 190 };
    expect((await handleAutomationCron("Bearer abc", { store, config, automation })).status).toBe(503);
  });
});

describe("Meta webhook", () => {
  const store = newStore();
  const config: DashboardConfig = { publicUrl: "https://app.example.org", sessionSecret: SECRET, google: null, meta: null, secureCookies: true };
  const automation: AutomationConfig = { verifyToken: "verify-token-1", appSecret: "app-secret", cronSecret: null, hourlyLimit: 190 };
  const d = { store, config, automation };

  it("echoes only a plain challenge, never markup", async () => {
    const get = (challenge: string) => handleMetaWebhook({ method: "GET", url: `/api/meta-webhook?hub.mode=subscribe&hub.verify_token=verify-token-1&hub.challenge=${encodeURIComponent(challenge)}`, headers: {}, rawBody: "" }, d);
    expect(await get("1158201444")).toMatchObject({ status: 200, body: "1158201444" });
    expect((await get("<script>alert(1)</script>")).status).toBe(403);
    const wrong = await handleMetaWebhook({ method: "GET", url: "/api/meta-webhook?hub.mode=subscribe&hub.verify_token=nope&hub.challenge=1", headers: {}, rawBody: "" }, d);
    expect(wrong.status).toBe(403);
  });

  it("refuses unsigned, wrongly signed and re-signed-with-another-secret bodies", async () => {
    const raw = JSON.stringify({ object: "instagram", entry: [] });
    const sign = (secret: string) => `sha256=${createHmac("sha256", secret).update(raw).digest("hex")}`;
    const post = (sig?: string) => handleMetaWebhook({ method: "POST", url: "/api/meta-webhook", headers: sig ? { "x-hub-signature-256": sig } : {}, rawBody: raw }, d);
    expect((await post()).status).toBe(401);
    expect((await post(sign("another-secret"))).status).toBe(401);
    expect((await post(sign("app-secret").replace("sha256=", "sha1="))).status).toBe(401);
    expect((await post(sign("app-secret"))).status).toBe(200);
    expect((await handleMetaWebhook({ method: "POST", url: "/", headers: {}, rawBody: raw }, { ...d, automation: { ...automation, appSecret: null } })).status).toBe(503);
  });
});

describe("rate limits", () => {
  it("a counter that lost its expiry gets one back instead of locking the key out for good", async () => {
    const redis = new MemoryRedis();
    const store = newStore(redis);
    // As if the EXPIRE after the first INCR never happened.
    for (let i = 0; i < 5; i++) await redis.cmd(["INCR", "mcpx:limit:login:ip:1.2.3.4"]);
    expect(await redis.cmd(["TTL", "mcpx:limit:login:ip:1.2.3.4"])).toBe(-1);
    expect(await store.underLimit("login:ip:1.2.3.4", 3, 900)).toBe(false);
    expect(await redis.cmd<number>(["TTL", "mcpx:limit:login:ip:1.2.3.4"])).toBeGreaterThan(0);
  });

  it("counts per key, and resets after the window", async () => {
    let now = 1_000_000;
    const redis = new MemoryRedis(() => now);
    const store = newStore(redis);
    expect(await store.underLimit("k", 2, 60)).toBe(true);
    expect(await store.underLimit("k", 2, 60)).toBe(true);
    expect(await store.underLimit("k", 2, 60)).toBe(false);
    expect(await store.underLimit("other", 2, 60)).toBe(true);
    now += 61_000;
    expect(await store.underLimit("k", 2, 60)).toBe(true);
  });
});

describe("web app: accounts, sessions and forms", () => {
  let server: Server;
  let origin: string;
  let store: ExternalStore;
  let mail: { to: string; subject: string; text: string }[];
  const mailer: Mailer = { send: async (to, subject, text) => void mail.push({ to, subject, text }) };
  // Google answers with an ID token for the email passed as the code.
  const googleFetch = async (_url: string, init?: RequestInit) => {
    const body = new URLSearchParams(String(init?.body));
    const claims = { iss: "accounts.google.com", aud: "cid", exp: 2e9, email: body.get("code"), email_verified: true };
    return new Response(JSON.stringify({ id_token: `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s` }));
  };

  beforeAll(async () => {
    server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      let form: Form | undefined;
      if (req.method === "POST") {
        form = {};
        for (const [k, v] of new URLSearchParams(Buffer.concat(chunks).toString())) form[k] = v;
      }
      const config: DashboardConfig = { publicUrl: origin, sessionSecret: SECRET, google: { clientId: "cid", clientSecret: "cs" }, meta: null, secureCookies: false };
      await handleDashboard(req, res, form, { store, config, mailer, fetch: googleFetch });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  beforeEach(() => {
    store = newStore();
    mail = [];
  });
  afterAll(() => server.close());

  const get = (path: string, cookie = "") => fetch(origin + path, { redirect: "manual", headers: cookie ? { cookie } : {} });
  const post = (path: string, form: Record<string, string>, cookie = "", headers: Record<string, string> = { origin }) =>
    fetch(origin + path, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", ...headers, ...(cookie ? { cookie } : {}) }, body: new URLSearchParams(form).toString() });
  const sessionFor = async (email: string, password?: string) => {
    const a = (await store.createAccount(email, { verified: true, ...(password ? { passwordHash: await hashPassword(password) } : {}) }))!;
    return { a, cookie: `${SESSION_COOKIE}=${makeSession(SECRET, a.id, a.sessionVersion)}` };
  };
  const googleSignIn = async (email: string) => {
    const start = await get("/login/google");
    const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
    return get(`/login/google/callback?code=${encodeURIComponent(email)}&state=${state}`, start.headers.get("set-cookie")!.split(";")[0]);
  };

  it("drops a password set by an unconfirmed sign-up when Google proves the address (pre-account hijacking)", async () => {
    // An attacker signs up with the victim's address and a password of their own, and never confirms it.
    await post("/signup", { email: "victim@acme.io", password: "attacker's password!" });
    const id = (await store.accountIdByEmail("victim@acme.io"))!;
    expect((await store.account(id))?.verified).toBe(false);
    // Later the real owner signs in with Google.
    expect((await googleSignIn("victim@acme.io")).headers.get("location")).toBe("/");
    const a = (await store.account(id))!;
    expect(a.verified).toBe(true);
    expect(a.hasPassword).toBe(false);
    expect(await checkPassword("attacker's password!", await store.passwordHash(id))).toBe(false);
    expect((await post("/login", { email: "victim@acme.io", password: "attacker's password!" })).headers.get("location")).toBe("/login?e=wrong");
  });

  it("keeps the password of an account that was already confirmed when it signs in with Google", async () => {
    const { a } = await sessionFor("ana@acme.io", "a long enough password");
    await googleSignIn("ana@acme.io");
    expect(await checkPassword("a long enough password", await store.passwordHash(a.id))).toBe(true);
  });

  it("needs the current password to change it, so a stolen session can't take the account over", async () => {
    const { a, cookie } = await sessionFor("ana@acme.io", "a long enough password");
    expect((await post("/password", { password: "attacker new password", confirm: "attacker new password" }, cookie)).status).toBe(400);
    expect((await post("/password", { current: "a wrong old password", password: "attacker new password", confirm: "attacker new password" }, cookie)).status).toBe(400);
    expect(await checkPassword("a long enough password", await store.passwordHash(a.id))).toBe(true);
    const ok = await post("/password", { current: "a long enough password", password: "my new long password", confirm: "my new long password" }, cookie);
    expect(ok.headers.get("location")).toBe("/settings?n=password");
    expect(await (await get("/settings", (ok.headers.get("set-cookie") ?? "").split(";")[0])).text()).toContain('name="current"');
  });

  it("lets a Google-only account set a first password without a current one", async () => {
    const { a, cookie } = await sessionFor("g@acme.io");
    const page = await (await get("/settings", cookie)).text();
    expect(page).not.toContain('name="current"');
    expect((await post("/password", { password: "my first long password", confirm: "my first long password" }, cookie)).headers.get("location")).toBe("/settings?n=password");
    expect(await checkPassword("my first long password", await store.passwordHash(a.id))).toBe(true);
  });

  it("refuses form posts without proof they came from the app (CSRF)", async () => {
    const { a, cookie } = await sessionFor("ana@acme.io", "a long enough password");
    expect((await post("/switch", { enabled: "1" }, cookie, {})).status).toBe(403);
    expect((await post("/switch", { enabled: "1" }, cookie, { "sec-fetch-site": "cross-site" })).status).toBe(403);
    expect((await post("/switch", { enabled: "1" }, cookie, { "sec-fetch-site": "same-site", origin })).status).toBe(403);
    expect((await post("/switch", { enabled: "1" }, cookie, { origin: "null" })).status).toBe(403);
    expect((await store.account(a.id))?.enabled).toBe(false);
    expect((await post("/switch", { enabled: "1" }, cookie, { "sec-fetch-site": "same-origin" })).status).toBe(303);
    expect((await store.account(a.id))?.enabled).toBe(true);
  });

  it("goes back only to an approval on this app after signing in (no open redirect)", async () => {
    await sessionFor("ana@acme.io", "a long enough password");
    const login = (next: string) => fetch(origin + "/login", { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", origin, cookie: `${NEXT_COOKIE}=${encodeURIComponent(next)}` }, body: "email=ana%40acme.io&password=a+long+enough+password" });
    for (const evil of ["https://evil.example.com/", "//evil.example.com/authorize?x", "/\\evil.example.com", "javascript:alert(1)"]) expect((await login(evil)).headers.get("location"), evil).toBe("/");
    expect((await login("/authorize?client_id=x")).headers.get("location")).toBe("/authorize?client_id=x");
  });

  it("refuses a forged, expired or other-version session", async () => {
    const { a } = await sessionFor("ana@acme.io", "a long enough password");
    const forged = `${SESSION_COOKIE}=${makeSession("x".repeat(40), a.id, a.sessionVersion)}`;
    const expired = `${SESSION_COOKIE}=${makeSession(SECRET, a.id, a.sessionVersion, Date.now() - 13 * 3600_000)}`;
    const oldVersion = `${SESSION_COOKIE}=${makeSession(SECRET, a.id, a.sessionVersion - 1)}`;
    for (const c of [forged, expired, oldVersion]) expect((await get("/settings", c)).headers.get("location")).toBe("/login");
  });

  it("sends security headers on pages and redirects", async () => {
    const page = await get("/login");
    expect(page.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(page.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(page.headers.get("x-content-type-options")).toBe("nosniff");
    expect(page.headers.get("x-frame-options")).toBe("DENY");
    expect((await get("/settings")).headers.get("cache-control")).toBe("no-store");
  });

  it("escapes what an account typed when showing it back (stored XSS)", async () => {
    const { cookie } = await sessionFor("ana@acme.io", "a long enough password");
    const page = await (await post("/tokens", { name: `<img src=x onerror=alert(1)>"` }, cookie)).text();
    expect(page).not.toContain("<img src=x onerror");
    expect(page).toContain("&lt;img src=x onerror=alert(1)&gt;&quot;");
  });

  it("unsubscribes with one click from a signed link, from a mail app's POST, without signing in", async () => {
    const { a } = await sessionFor("ana@acme.io", "a long enough password");
    await store.saveReportSettings(a.id, { ...defaultSettings(), weekly: { enabled: true, weekday: 1 }, alerts: { ...defaultSettings().alerts, enabled: true } }, a.email);
    const unsub = unsubscribeFor({ publicUrl: origin, sessionSecret: SECRET }, { accountId: a.id, kind: "weekly", email: "" })!;
    const path = new URL(unsub.url).pathname + new URL(unsub.url).search;
    // Opening the link (a mail scanner, or a person) only asks.
    const page = await get(path);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("Stop the weekly report?");
    expect((await store.reports(a.id)).settings.weekly.enabled).toBe(true);
    // The mail app's one-click POST comes from its own servers: no Origin, no cookie.
    const click = await fetch(origin + path, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "List-Unsubscribe=One-Click" });
    expect(click.status).toBe(200);
    const after = (await store.reports(a.id)).settings;
    expect(after.weekly.enabled).toBe(false);
    expect(after.alerts.enabled).toBe(true); // only the kind in the link
    expect((await fetch(origin + path, { method: "POST" })).status).toBe(200); // again: still fine
  });

  it("refuses a forged or altered unsubscribe link", async () => {
    const { a } = await sessionFor("ana@acme.io", "a long enough password");
    await store.saveReportSettings(a.id, { ...defaultSettings(), alerts: { ...defaultSettings().alerts, enabled: true } }, a.email);
    const forged = unsubscribeToken("x".repeat(40), { accountId: a.id, kind: "alerts", email: "" });
    expect((await fetch(`${origin}/unsubscribe?t=${forged}`, { method: "POST" })).status).toBe(400);
    const real = unsubscribeToken(SECRET, { accountId: a.id, kind: "weekly", email: "" });
    const swapped = real.replace(".weekly.", ".alerts.");
    expect((await fetch(`${origin}/unsubscribe?t=${swapped}`, { method: "POST" })).status).toBe(400);
    expect((await store.reports(a.id)).settings.alerts.enabled).toBe(true);
  });

  it("takes one address off a client's monthly report list, and stops it when none are left", async () => {
    const { a } = await sessionFor("ana@acme.io", "a long enough password");
    const reports = new ReportStore(store);
    await reports.saveSchedule(a.id, ["client@acme.io", "ceo@acme.io"], true);
    const linkFor = (email: string) => new URL(unsubscribeFor({ publicUrl: origin, sessionSecret: SECRET }, { accountId: a.id, kind: "client", email })!.url);
    const one = linkFor("CEO@acme.io");
    await fetch(origin + one.pathname + one.search, { method: "POST" });
    expect(await reports.schedule(a.id)).toMatchObject({ recipients: ["client@acme.io"], enabled: true });
    const two = linkFor("client@acme.io");
    await fetch(origin + two.pathname + two.search, { method: "POST" });
    expect(await reports.schedule(a.id)).toMatchObject({ recipients: [], enabled: false });
  });

  it("one account can't remove or refresh another account's competitor", async () => {
    const ana = await sessionFor("ana@acme.io", "a long enough password");
    const bob = await sessionFor("bob@other.io", "a long enough password");
    const competitors = new CompetitorStore(store);
    const { competitor } = await competitors.add(ana.a.id, "rival.brand");
    expect((await post("/competitors/remove", { id: competitor.id }, bob.cookie)).headers.get("location")).toBe("/competitors?e=missing");
    expect((await post("/competitors/refresh", { id: competitor.id }, bob.cookie)).headers.get("location")).toBe("/competitors?e=missing");
    expect(await competitors.get(ana.a.id, "rival.brand")).not.toBeNull();
  });
});

describe("store isolation for scheduled posts", () => {
  it("one account can't cancel or publish another account's post", async () => {
    const store = newStore();
    const a = (await store.createAccount("a@x.io", { verified: true }))!;
    const b = (await store.createAccount("b@x.io", { verified: true }))!;
    const posts = new ScheduleInboxStore(store);
    const p = await posts.addPost(a.id, { igUserId: "1784", igUsername: "acme", kind: "image", media: [{ type: "image", url: "https://cdn.example.org/a.jpg" }], caption: "hi", shareToFeed: true, publishAt: new Date(Date.now() + 86_400_000).toISOString(), timeZone: "Asia/Kolkata" } as never);
    expect(await posts.cancelPost(b.id, p.id)).toBe(false);
    expect(await posts.publishNow(b.id, p.id)).toBe(false);
    expect(await posts.cancelPost(a.id, p.id)).toBe(true);
  });
});

describe("accounts the owner disabled", () => {
  it("drop out of every background job: posts, competitors, AI visibility, reports", async () => {
    const store = newStore();
    const a = (await store.createAccount("a@x.io", { verified: true }))!;
    const b = (await store.createAccount("b@x.io", { verified: true }))!;
    const posts = new ScheduleInboxStore(store);
    const competitors = new CompetitorStore(store);
    const aiv = new AiVisibilityStore(store);
    const soon = new Date(Date.now() + 60_000).toISOString();
    for (const acct of [a, b]) {
      await posts.addPost(acct.id, { igUserId: `ig-${acct.id}`, igUsername: "x", kind: "image", media: [{ type: "image", url: "https://cdn.example.org/a.jpg" }], caption: "hi", shareToFeed: true, publishAt: soon, timeZone: "UTC" } as never);
      await competitors.add(acct.id, "rival");
      await aiv.saveSettings(acct.id, { engines: ["chatgpt"], everyDays: 1, market: "india", brandNames: ["X"], competitors: [], monthlyCapUsd: null });
      await aiv.setEnabled(acct.id, true);
      await store.saveReportSettings(acct.id, { ...defaultSettings(), weekly: { enabled: true, weekday: 1 }, alerts: { ...defaultSettings().alerts, enabled: true } }, acct.email);
    }
    const accountsIn = async () => ({
      posts: new Set((await posts.duePosts(3600)).map((p) => p.accountId)),
      competitors: new Set((await competitors.due(50)).map((c) => c.accountId)),
      aivis: new Set((await aiv.candidates("2999-01-01", 50)).map((x) => x.accountId)),
      weekly: new Set(await store.dueReports("weekly", new Date(), 50)),
      alerts: new Set(await store.dueReports("alerts", new Date(), 50)),
    });
    for (const set of Object.values(await accountsIn())) expect([...set].sort()).toEqual([a.id, b.id].sort());
    await new SiteStore(store).disableAccount(b.id, "owner@x.io", "spam");
    expect(await store.disabled(b.id)).toBe(true);
    for (const [job, set] of Object.entries(await accountsIn())) expect([...set], job).toEqual([a.id]);
    await new SiteStore(store).enableAccount(b.id);
    expect((await accountsIn()).competitors.has(b.id)).toBe(true);
  });
});

describe("unsubscribe tokens", () => {
  it("round-trip, and fail with another secret or any change", () => {
    const t = unsubscribeToken(SECRET, { accountId: "acct-1", kind: "client", email: "Client@Acme.io" });
    expect(readUnsubscribeToken(SECRET, t)).toEqual({ accountId: "acct-1", kind: "client", email: "client@acme.io" });
    expect(readUnsubscribeToken("y".repeat(40), t)).toBeNull();
    expect(readUnsubscribeToken(SECRET, t.slice(0, -2) + "xx")).toBeNull();
    expect(readUnsubscribeToken(SECRET, t.replace("acct-1", "acct-2"))).toBeNull();
    expect(readUnsubscribeToken(null, t)).toBeNull();
    expect(readUnsubscribeToken(SECRET, "")).toBeNull();
  });

  it("puts the link in alert emails' footer", () => {
    const mail = alertEmail("acme.io", [{ kind: "indexing", text: "A page dropped out" }], "https://app.example.org", "https://app.example.org/unsubscribe?t=abc");
    expect(mail.text).toContain("one click, no sign-in needed: https://app.example.org/unsubscribe?t=abc");
  });
});
