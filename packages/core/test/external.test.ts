import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { checkPassword, googleConnect, googleEmail, hashPassword, makeSession, readSession, SESSION_COOKIE } from "../src/dashboard/auth.js";
import { cleanSiteUrl, handleDashboard, type Form } from "../src/dashboard/handler.js";
import { accountEnv, accountToolConfig } from "../src/external/accountEnv.js";
import { readDashboardConfig, type DashboardConfig } from "../src/external/config.js";
import type { Mailer } from "../src/external/mail.js";
import { MemoryRedis } from "../src/external/redis.js";
import { ExternalStore, Sealer, TOKEN_PREFIX, type Db } from "../src/external/store.js";
import { newDb as newPgMem } from "pg-mem";
import { currentTool, GateRefused, StoreGate } from "../src/gate.js";
import { GBP_SCOPE } from "../src/gbp/api.js";
import { GOOGLE_SCOPES } from "../src/google/auth.js";
import { presentedToken } from "../src/handler.js";

const SECRET = "s".repeat(40);
const KEY = "a".repeat(64);
/** A fresh in-memory Postgres (pg-mem) each time. */
const newDb = () => {
  const { Pool } = newPgMem().adapters.createPg();
  return new Pool() as unknown as Db;
};
const newStore = (db: Db = newDb(), redis = new MemoryRedis()) => new ExternalStore(db, redis, new Sealer(KEY));

describe("store: accounts are separate", () => {
  let store: ExternalStore;
  beforeEach(() => {
    store = newStore();
  });

  it("makes one account per email, case-insensitive, with its own IndexNow key", async () => {
    const a = await store.createAccount("Ana@Example.com", { verified: true });
    expect(a).toMatchObject({ email: "ana@example.com", verified: true, enabled: false });
    expect(await store.createAccount("ana@example.com", { verified: true })).toBeNull();
    expect((await store.connections(a!.id)).indexnow?.key).toMatch(/^[0-9a-f]{32}$/);
  });

  it("checks tokens per account; one account can't revoke another's, and unverified accounts' tokens don't work", async () => {
    const a = (await store.createAccount("a@x.com", { verified: true }))!;
    const b = (await store.createAccount("b@x.com", { verified: true }))!;
    const { token, row } = await store.createToken(a.id, "Laptop", a.email);
    expect(token.startsWith(TOKEN_PREFIX)).toBe(true);
    expect(await store.checkToken(token)).toEqual({ accountId: a.id, name: "Laptop" });
    expect(await store.listTokens(b.id)).toEqual([]);
    expect(await store.revokeToken(b.id, row.id, b.email)).toBe(false);
    expect(await store.checkToken(token)).not.toBeNull();
    const u = (await store.createAccount("u@x.com", { verified: false }))!;
    expect(await store.checkToken((await store.createToken(u.id, "x", u.email)).token)).toBeNull();
  });

  it("keeps connections encrypted, readable only with the key", async () => {
    const db = newDb();
    const s = newStore(db);
    const a = (await s.createAccount("a@x.com", { verified: true }))!;
    await s.setConnection(a.id, "dataforseo", { login: "me", password: "very-secret-password" });
    const raw = JSON.stringify((await db.query(`SELECT * FROM mcpx_connections`)).rows);
    expect(raw).not.toContain("very-secret-password");
    expect((await s.connections(a.id)).dataforseo?.password).toBe("very-secret-password");
    expect(await new ExternalStore(db, new MemoryRedis(), new Sealer("b".repeat(64))).connections(a.id)).toEqual({});
  });

  it("deletes an account with its tokens", async () => {
    const a = (await store.createAccount("a@x.com", { verified: true }))!;
    const { token } = await store.createToken(a.id, "Laptop", a.email);
    await store.deleteAccount(a.id);
    expect(await store.account(a.id)).toBeNull();
    expect(await store.checkToken(token)).toBeNull();
    expect(await store.accountIdByEmail("a@x.com")).toBeNull();
  });

  it("one-time links work once", async () => {
    const t = await store.makeOnce("verify", "acct-1", 60);
    expect(await store.useOnce("reset", t)).toBeNull();
    expect(await store.useOnce("verify", t)).toBe("acct-1");
    expect(await store.useOnce("verify", t)).toBeNull();
  });
});

describe("each account's tools use only its own connections", () => {
  it("maps connections to the tools' settings and never falls back to the server's env", () => {
    process.env.DATAFORSEO_LOGIN = "shipsar-own";
    const env = accountEnv({ site: { url: "https://www.acme.io" }, bing: { apiKey: "bk" }, indexnow: { key: "0123456789abcdef" } }, null);
    expect(env).toMatchObject({ SITE_URL: "https://www.acme.io", BING_WEBMASTER_API_KEY: "bk", BING_SITE_URL: "https://www.acme.io/", INDEXNOW_KEY: "0123456789abcdef", DATAFORSEO_DOMAIN: "www.acme.io" });
    expect(env.DATAFORSEO_LOGIN).toBeUndefined();
    const tools = accountToolConfig({ site: { url: "https://www.acme.io" } }, { clientId: "c", clientSecret: "s" });
    expect(tools.dataforseo.creds).toBeUndefined();
    expect(tools.dataforseo.domain).toBe("acme.io");
    expect(tools.seo.siteOrigin).toBe("https://www.acme.io");
    expect(tools.google.config.problems.searchConsole).toMatch(/Connect Google/);
    delete process.env.DATAFORSEO_LOGIN;
  });

  it("uses the account's Google sign-in and properties", () => {
    const tools = accountToolConfig({ site: { url: "https://acme.io" }, google: { refreshToken: "rt", gscSites: ["sc-domain:acme.io"], ga4PropertyId: "123", connectedAt: "" } }, { clientId: "c", clientSecret: "s" });
    expect(tools.google.config.oauthAccount).toMatchObject({ clientId: "c", refreshToken: "rt" });
    expect(tools.google.config.gscSites).toEqual(["sc-domain:acme.io"]);
    expect(tools.google.config.ga4PropertyId).toBe("123");
    expect(tools.google.config.problems).toEqual({});
  });

  it("accepts only public websites", () => {
    expect(cleanSiteUrl("https://www.Acme.io/some/page")).toBe("https://www.acme.io");
    for (const bad of ["http://localhost", "http://127.0.0.1", "http://10.0.0.5", "https://intranet.corp", "https://a.local", "ftp://acme.io", "https://acme.io:8443", "https://user:pw@acme.io", "nonsense"]) {
      expect(cleanSiteUrl(bad)).toBeNull();
    }
  });
});

describe("gate", () => {
  it("refuses while off or without a website, logging to the account; allows and logs while on", async () => {
    const store = newStore();
    const a = (await store.createAccount("a@x.com", { verified: true }))!;
    const entry = { resource: "bing" as const, target: "https://acme.io/", params: { days: 28 }, outcome: "read" as const };
    const run = (g: StoreGate) => currentTool.run("bing_search_stats", () => g.allowExternal(entry));
    await expect(run(new StoreGate(store, a.id, "Laptop"))).rejects.toThrow(/switched off/);
    await store.setEnabled(a.id, true, a.email);
    await expect(run(new StoreGate(store, a.id, "Laptop", "Set this account's website first"))).rejects.toThrow(/website/);
    await run(new StoreGate(store, a.id, "Laptop"));
    const log = await store.recent(a.id);
    expect(log.slice(0, 3).map((e) => e.outcome)).toEqual(["read", "blocked", "applied"]);
    expect(log[0]).toMatchObject({ who: "Laptop", tool: "bing_search_stats", params: { days: 28 } });
    expect(GateRefused).toBeDefined();
  });
});

describe("MCP endpoint", () => {
  let server: Server;
  let base: string;
  let store: ExternalStore;
  beforeAll(async () => {
    const { handleMcp, setDepsForTests } = await import("../src/handler.js");
    store = newStore();
    setDepsForTests({ store, config: { publicUrl: null, sessionSecret: SECRET, google: null, meta: null, secureCookies: false }, mailer: null });
    server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const raw = Buffer.concat(chunks).toString();
      await handleMcp(req, res, raw ? JSON.parse(raw) : undefined);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  });
  afterAll(() => server.close());

  const post = (url: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers }, body: JSON.stringify(body) });
  const list = { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} };
  const call = (name: string, args: object) => ({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } });

  it("refuses no token, unknown tokens and admin panel tokens (401)", async () => {
    expect((await post(base, list)).status).toBe(401);
    expect((await post(base, list, { authorization: "Bearer shp_mcpx_wrong" })).status).toBe(401);
    expect((await post(`${base}?key=shp_mcp_admin-token`, list)).status).toBe(401);
  });

  it("lists only the external tools, as bearer or ?key=", async () => {
    const a = (await store.createAccount("list@x.com", { verified: true }))!;
    const { token } = await store.createToken(a.id, "Laptop", a.email);
    for (const res of [await post(base, list, { authorization: `Bearer ${token}` }), await post(`${base}?key=${token}`, list)]) {
      expect(res.status).toBe(200);
      const names = (await res.json()).result.tools.map((t: { name: string }) => t.name);
      expect(names).toContain("gsc_search_analytics");
      expect(names.some((n: string) => /^(create|update|get|list)_(insight|service|faq|project)|purge/.test(n))).toBe(false);
    }
  });

  it("refuses tools until the account's switch is on and its website is set, then runs on the account's settings", async () => {
    const a = (await store.createAccount("run@x.com", { verified: true }))!;
    const auth = { authorization: `Bearer ${(await store.createToken(a.id, "Laptop", a.email)).token}` };
    const text = async (tool: string) => (await (await post(base, call(tool, {}), auth)).json()).result.content[0].text as string;
    expect(await text("site_audit")).toMatch(/switched off/);
    await store.setEnabled(a.id, true, a.email);
    expect(await text("site_audit")).toMatch(/website first/);
    await store.setConnection(a.id, "site", { url: "https://acme.io" });
    expect(await text("dataforseo_account")).toMatch(/DataForSEO isn't connected for this account/);
    expect(await text("gsc_list_sites")).toMatch(/Google (isn't connected|connections aren't available)/);
    expect((await store.recent(a.id)).map((e) => e.outcome).slice(0, 3)).toEqual(["blocked", "applied", "blocked"]);
  });

  it("takes OAuth access tokens in the header only, for this server's /mcp only, and points clients to sign-in", async () => {
    const res = await post(base, list);
    expect(res.headers.get("www-authenticate")).toContain(`resource_metadata="${base.replace(/\/mcp$/, "")}/.well-known/oauth-protected-resource/mcp"`);
    const a = (await store.createAccount("oauth@x.com", { verified: true }))!;
    const code = { accountId: a.id, clientId: "c1", redirectUri: "https://claude.ai/cb", codeChallenge: "x".repeat(43), scope: "mcp" };
    const mine = await store.issueGrant({ ...code, resource: base }, "Claude");
    expect((await post(base, list, { authorization: `Bearer ${mine.access_token}` })).status).toBe(200);
    expect((await post(`${base}?key=${mine.access_token}`, list)).status).toBe(401);
    const other = await store.issueGrant({ ...code, resource: "https://elsewhere.example/mcp" }, "Claude");
    expect((await post(base, list, { authorization: `Bearer ${other.access_token}` })).status).toBe(401);
    for (const g of await store.listGrants(a.id)) await store.revokeGrant(a.id, g.id, a.email);
    expect((await post(base, list, { authorization: `Bearer ${mine.access_token}` })).status).toBe(401);
  });

  it("presentedToken reads a bearer token or ?key=", () => {
    expect(presentedToken({ headers: { authorization: "Bearer abc" }, url: "/mcp" })).toBe("abc");
    expect(presentedToken({ headers: {}, url: "/mcp?key=abc" })).toBe("abc");
    expect(presentedToken({ headers: { authorization: "Bearer " }, url: "/mcp?key=" })).toBeNull();
  });
});

describe("sign-in helpers", () => {
  const config: DashboardConfig = { publicUrl: "https://mcp.example.org", sessionSecret: SECRET, google: { clientId: "cid", clientSecret: "cs" }, meta: null, secureCookies: true };

  it("hashes passwords with scrypt", async () => {
    const h = await hashPassword("correct horse battery");
    expect(await checkPassword("correct horse battery", h)).toBe(true);
    expect(await checkPassword("wrong", h)).toBe(false);
    expect(await checkPassword("anything", null)).toBe(false);
  });

  it("signs sessions with the account and version, and refuses forged or expired ones", () => {
    const s = makeSession(SECRET, "acct-1", 3, 0);
    expect(readSession(SECRET, s, 1000)).toEqual({ accountId: "acct-1", version: 3 });
    expect(readSession(SECRET, s, 13 * 3600_000)).toBeNull();
    expect(readSession("x".repeat(40), s, 1000)).toBeNull();
    expect(readSession(SECRET, s.replace(/.$/, (c) => (c === "A" ? "B" : "A")), 1000)).toBeNull();
  });

  it("checks Google's ID token, and that a connection holds exactly the two read-only scopes", async () => {
    const idToken = (claims: object) => `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s`;
    const answer = (body: object) => async () => new Response(JSON.stringify(body));
    const good = { iss: "https://accounts.google.com", aud: "cid", exp: 2e9, email: "Ana@Example.com", email_verified: true };
    expect(await googleEmail(config, "c", answer({ id_token: idToken(good) }), 1e12)).toBe("ana@example.com");
    await expect(googleEmail(config, "c", answer({ id_token: idToken({ ...good, aud: "x" }) }), 1e12)).rejects.toThrow(/another app/);
    await expect(googleEmail(config, "c", answer({ id_token: idToken({ ...good, email_verified: false }) }), 1e12)).rejects.toThrow(/confirm/);
    expect(await googleConnect(config, "c", answer({ refresh_token: "rt", scope: GOOGLE_SCOPES.join(" ") }))).toBe("rt");
    await expect(googleConnect(config, "c", answer({ refresh_token: "rt", scope: GOOGLE_SCOPES[0] }))).rejects.toThrow(/both boxes/);
    await expect(googleConnect(config, "c", answer({ refresh_token: "rt", scope: `${GOOGLE_SCOPES.join(" ")} https://www.googleapis.com/auth/drive` }))).rejects.toThrow(/more than/);
  });

  it("reads its settings from the environment", () => {
    expect(readDashboardConfig({ DASHBOARD_URL: "https://mcp.example.org/", SESSION_SECRET: "short" })).toMatchObject({ publicUrl: "https://mcp.example.org", sessionSecret: null, google: null, secureCookies: true });
  });
});

describe("web app", () => {
  let server: Server;
  let origin: string;
  let store: ExternalStore;
  let mail: { to: string; subject: string; text: string; replyTo?: string }[];
  const mailer: Mailer = { send: async (to, subject, text, opts) => void mail.push({ to, subject, text, ...(opts?.replyTo ? { replyTo: opts.replyTo } : {}) }) };
  /** Whether Google has approved the project for the Business Profile APIs. */
  let gbpApproved = false;
  const googleFetch = async (url: string, init?: RequestInit) => {
    // Meta: code -> short token -> long-lived token -> the Pages with their Instagram accounts.
    if (url.startsWith("https://graph.facebook.com/")) {
      const u = new URL(url);
      if (u.pathname.endsWith("/oauth/access_token"))
        return new Response(JSON.stringify(u.searchParams.get("grant_type") === "fb_exchange_token" ? { access_token: "long-tok", expires_in: 5_184_000 } : { access_token: "short-tok" }));
      if (u.pathname.endsWith("/me/accounts"))
        return new Response(JSON.stringify({ data: [{ id: "501", access_token: "page-tok-1", name: "Acme Page", instagram_business_account: { id: "1784", username: "acme" } }, { name: "No IG" }, { id: "502", access_token: "page-tok-2", name: "Acme Shop", instagram_business_account: { id: "1785", username: "acme.shop" } }] }));
    }
    if (url.startsWith("https://mybusiness")) {
      if (!gbpApproved) return new Response(JSON.stringify({ error: { message: "Quota exceeded" } }), { status: 429 });
      return new Response(JSON.stringify(url.includes("/locations") ? { locations: [{ name: "locations/2", title: "Acme Store" }] } : { accounts: [{ name: "accounts/1" }] }));
    }
    const body = new URLSearchParams(String(init?.body));
    if (body.get("grant_type") === "refresh_token") return new Response(JSON.stringify({ access_token: "at", expires_in: 3600, scope: GBP_SCOPE }));
    if (body.get("redirect_uri")!.endsWith("/connect/gbp/callback")) return new Response(JSON.stringify({ refresh_token: "rt-gbp", scope: GBP_SCOPE }));
    if (body.get("redirect_uri")!.endsWith("/connect/google/callback")) return new Response(JSON.stringify({ refresh_token: "rt-1", scope: GOOGLE_SCOPES.join(" ") }));
    const claims = { iss: "accounts.google.com", aud: "cid", exp: 2e9, email: body.get("code"), email_verified: true };
    return new Response(JSON.stringify({ id_token: `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s` }));
  };

  beforeAll(async () => {
    server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      let form: Form | undefined;
      if (req.method === "POST" && String(req.headers["content-type"]).includes("json")) form = JSON.parse(Buffer.concat(chunks).toString()) as Form;
      else if (req.method === "POST") {
        form = {};
        for (const [k, v] of new URLSearchParams(Buffer.concat(chunks).toString())) {
          const had = form[k];
          form[k] = had === undefined ? v : Array.isArray(had) ? [...had, v] : [had, v];
        }
      }
      const config: DashboardConfig = { publicUrl: origin, sessionSecret: SECRET, google: { clientId: "cid", clientSecret: "cs" }, meta: { appId: "mapp", appSecret: "msecret", configId: "mcfg" }, metaPages: { appId: "mapp", appSecret: "msecret", configId: "fbcfg" }, secureCookies: false };
      await handleDashboard(req, res, form, { store, config, mailer, fetch: googleFetch, listGoogleSites: async () => ["sc-domain:acme.io", "https://blog.acme.io/"] });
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
  const post = (path: string, form: Record<string, string | string[]>, cookie = "", from = origin) => {
    const body = new URLSearchParams();
    for (const [k, v] of Object.entries(form)) for (const x of Array.isArray(v) ? v : [v]) body.append(k, x);
    return fetch(origin + path, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", origin: from, ...(cookie ? { cookie } : {}) }, body: body.toString() });
  };
  const sessionFrom = (res: Response) => (res.headers.get("set-cookie") ?? "").match(new RegExp(`${SESSION_COOKIE}=[^;]+`))![0];
  const linkIn = (text: string) => new URL(text.match(/https?:\/\/\S+/)![0]);
  const signedIn = async (email = "ana@acme.io") => {
    const a = (await store.createAccount(email, { verified: true, passwordHash: await hashPassword("a long enough password") }))!;
    return { a, cookie: `${SESSION_COOKIE}=${makeSession(SECRET, a.id, a.sessionVersion)}` };
  };

  it("signs up with email: confirm link, then sign in", async () => {
    const page = await (await post("/signup", { email: "Ana@Acme.io", password: "a long enough password" })).text();
    expect(page).toContain("Check your email");
    expect(mail).toHaveLength(1);
    expect((await post("/login", { email: "ana@acme.io", password: "a long enough password" })).headers.get("location")).toBe("/login?e=unverified");
    const link = linkIn(mail[0].text);
    expect((await get(link.pathname + link.search)).headers.get("location")).toBe("/login?n=verified");
    expect((await get(link.pathname + link.search)).headers.get("location")).toBe("/login?e=link");
    const login = await post("/login", { email: "ana@acme.io", password: "a long enough password" });
    expect(login.headers.get("location")).toBe("/");
    expect((await get("/", sessionFrom(login))).status).toBe(200);
  });

  it("answers sign-up the same for a taken email, and tells the owner instead", async () => {
    await signedIn();
    const page = await (await post("/signup", { email: "ana@acme.io", password: "another long password" })).text();
    expect(page).toContain("Check your email");
    expect(mail[0].subject).toMatch(/tried to sign up/);
    expect(await checkPassword("a long enough password", await store.passwordHash((await store.accountIdByEmail("ana@acme.io"))!))).toBe(true);
  });

  it("resets a forgotten password with a one-time link, signing out old sessions", async () => {
    const { cookie } = await signedIn();
    await post("/forgot", { email: "ana@acme.io" });
    const link = linkIn(mail[0].text);
    const t = link.searchParams.get("t")!;
    expect((await post("/reset", { t, password: "brand new password!", confirm: "brand new password!" })).headers.get("location")).toBe("/login?n=reset");
    expect((await get("/", cookie)).headers.get("location")).toBe("/login");
    expect((await post("/login", { email: "ana@acme.io", password: "brand new password!" })).headers.get("location")).toBe("/");
    expect((await post("/reset", { t, password: "again new password", confirm: "again new password" })).headers.get("location")).toBe("/login?e=link");
  });

  it("signs up and in with Google", async () => {
    const start = await get("/login/google");
    const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
    const stateCookie = start.headers.get("set-cookie")!.split(";")[0];
    expect((await get(`/login/google/callback?code=new@acme.io&state=forged`, stateCookie)).headers.get("location")).toBe("/login?e=state");
    const cb = await get(`/login/google/callback?code=new@acme.io&state=${state}`, stateCookie);
    expect(cb.headers.get("location")).toBe("/");
    const id = await store.accountIdByEmail("new@acme.io");
    expect((await store.account(id!))?.verified).toBe(true);
  });

  it("refuses posts from another site", async () => {
    const { a, cookie } = await signedIn();
    expect((await post("/switch", { enabled: "1" }, cookie, "https://evil.example.com")).status).toBe(403);
    expect((await store.account(a.id))?.enabled).toBe(false);
  });

  it("sets the website (public only), switch and tokens for this account alone", async () => {
    const { a, cookie } = await signedIn();
    const other = await signedIn("bob@other.io");
    expect((await post("/site", { url: "http://localhost:3000" }, cookie)).status).toBe(400);
    expect((await post("/site", { url: "https://www.acme.io/home" }, cookie)).headers.get("location")).toBe("/settings?n=site");
    expect((await store.connections(a.id)).site).toEqual({ url: "https://www.acme.io" });
    await post("/switch", { enabled: "1" }, cookie);
    expect((await store.account(a.id))?.enabled).toBe(true);
    expect((await store.account(other.a.id))?.enabled).toBe(false);
    const made = await (await post("/tokens", { name: "Laptop" }, cookie)).text();
    const token = made.match(/value="(shp_mcpx_[^"]+)"/)![1];
    expect(await store.checkToken(token)).toEqual({ accountId: a.id, name: "Laptop" });
    expect(await (await get("/mcp-access", cookie)).text()).not.toContain(token);
    const [row] = await store.listTokens(a.id);
    expect((await post("/tokens/revoke", { id: row.id }, other.cookie)).status).toBe(404);
    expect((await post("/tokens/revoke", { id: row.id }, cookie)).headers.get("location")).toBe("/mcp-access?n=revoked");
  });

  it("saves this account's weekly report and alert settings under Settings", async () => {
    const { a, cookie } = await signedIn();
    const other = await signedIn("bob@other.io");
    await post("/site", { url: "https://www.acme.io" }, cookie);
    expect(await (await get("/settings", cookie)).text()).toContain("Reports &amp; alerts");
    const form = { weekly: "1", weekday: "4", alerts: "1", rankings: "1", rank_drop: "5", rank_min_impressions: "200", psi_min: "60", psi_drop: "10", pages: "https://www.acme.io/pricing" };
    expect((await post("/reports", form, cookie)).headers.get("location")).toBe("/settings?n=reports#reports");
    const saved = (await store.reports(a.id)).settings;
    expect(saved).toMatchObject({ weekly: { enabled: true, weekday: 4 }, alerts: { enabled: true, rankings: { dropPositions: 5 }, indexing: { enabled: false }, pages: ["https://www.acme.io/pricing"] } });
    expect((await store.reports(other.a.id)).settings.weekly.enabled).toBe(false);
    expect((await post("/reports", { ...form, pages: "https://not-mine.com/" }, cookie)).status).toBe(400);
    // Nothing connected yet, so the report isn't sent and says why.
    const tried = await post("/reports/test", {}, cookie);
    expect(tried.status).toBe(502);
    expect(await tried.text()).toContain("connect Google or Instagram first");
  });

  it("saves key connections encrypted and never shows them back", async () => {
    const { a, cookie } = await signedIn();
    await post("/connections/dataforseo", { login: "me@acme.io", password: "dfs-secret-1", market: "united_states" }, cookie);
    await post("/connections/bing", { apiKey: "bing-secret-2" }, cookie);
    const c = await store.connections(a.id);
    expect(c.dataforseo).toEqual({ login: "me@acme.io", password: "dfs-secret-1", market: "united_states" });
    const page = await (await get("/settings", cookie)).text();
    expect(page).not.toContain("dfs-secret-1");
    expect(page).not.toContain("bing-secret-2");
    await post("/connections/bing/remove", {}, cookie);
    expect((await store.connections(a.id)).bing).toBeUndefined();
  });

  it("connects Google with only the read-only scopes, then saves the chosen properties", async () => {
    const { a, cookie } = await signedIn();
    await post("/site", { url: "https://acme.io" }, cookie);
    const start = await get("/connect/google", cookie);
    const auth = new URL(start.headers.get("location")!);
    expect(auth.searchParams.get("scope")).toBe(GOOGLE_SCOPES.join(" "));
    expect(auth.searchParams.get("access_type")).toBe("offline");
    const both = `${cookie}; ${start.headers.get("set-cookie")!.split(";")[0]}`;
    expect((await get(`/connect/google/callback?code=x&state=${auth.searchParams.get("state")}`, both)).headers.get("location")).toBe("/settings?n=google");
    expect((await store.connections(a.id)).google).toMatchObject({ refreshToken: "rt-1", gscSites: ["sc-domain:acme.io"], available: ["sc-domain:acme.io", "https://blog.acme.io/"] });
    await post("/connections/google/settings", { gsc: ["https://blog.acme.io/", "sc-domain:acme.io", "sc-domain:not-mine.com"], ga4: "4123" }, cookie);
    expect((await store.connections(a.id)).google).toMatchObject({ gscSites: ["https://blog.acme.io/", "sc-domain:acme.io"], ga4PropertyId: "4123" });
    expect((await post("/connections/google/settings", { ga4: "G-ABC123" }, cookie)).status).toBe(400);
  });

  it("connects Business Profile and says why Google lists no locations, until a refresh works", async () => {
    gbpApproved = false;
    const { a, cookie } = await signedIn();
    const start = await get("/connect/gbp", cookie);
    const state = new URL(start.headers.get("location")!).searchParams.get("state");
    const back = await get(`/connect/gbp/callback?code=c&state=${state}`, `${cookie}; ${start.headers.get("set-cookie")!.split(";")[0]}`);
    expect(back.headers.get("location")).toBe("/business?n=connected-no-list");
    expect((await store.connections(a.id)).gbp).toMatchObject({ refreshToken: "rt-gbp", locations: [] });
    const reason = "Business Profile answered 429: Quota exceeded";
    expect(await (await get("/business?n=connected-no-list", cookie)).text()).toContain(reason);
    const failed = await post("/business/refresh", {}, cookie);
    expect(failed.status).toBe(502);
    expect((await failed.text()).split(reason)).toHaveLength(2); // shown once

    gbpApproved = true;
    expect((await post("/business/refresh", {}, cookie)).headers.get("location")).toBe("/business?n=refreshed");
    const page = await (await get("/business", cookie)).text();
    expect(page).toContain("Acme Store");
    expect(page).not.toContain(reason);
  });

  it("connects Instagram through Meta's business login, stores the token encrypted, and switches accounts", async () => {
    const { a, cookie } = await signedIn();
    expect(await (await get("/settings", cookie)).text()).toContain("Connect Instagram");
    const start = await get("/connect/instagram", cookie);
    const auth = new URL(start.headers.get("location")!);
    expect(auth.origin).toBe("https://www.facebook.com");
    expect(auth.searchParams.get("config_id")).toBe("mcfg");
    expect(auth.searchParams.get("redirect_uri")).toBe(`${origin}/connect/instagram/callback`);
    const both = `${cookie}; ${start.headers.get("set-cookie")!.split(";")[0]}`;
    expect((await get(`/connect/instagram/callback?code=c&state=wrong`, both)).status).toBe(400);
    expect((await get(`/connect/instagram/callback?code=c&state=${auth.searchParams.get("state")}`, both)).headers.get("location")).toBe("/settings?n=instagram");
    const ig = (await store.connections(a.id)).instagram!;
    expect(ig).toMatchObject({ token: "long-tok", igUserId: "1784", username: "acme", accounts: [{ id: "1784" }, { id: "1785" }] });
    expect(Date.parse(ig.expiresAt!) - Date.now()).toBeGreaterThan(59 * 86_400_000);
    const page = await (await get("/settings", cookie)).text();
    expect(page).toContain("@acme");
    expect(page).not.toContain("long-tok");
    await post("/connections/instagram/settings", { ig: "1785" }, cookie);
    expect((await store.connections(a.id)).instagram).toMatchObject({ igUserId: "1785", username: "acme.shop" });
    expect((await post("/connections/instagram/settings", { ig: "999" }, cookie)).status).toBe(400);
    await post("/connections/instagram/remove", {}, cookie);
    expect((await store.connections(a.id)).instagram).toBeUndefined();
  });

  it("connects Facebook Pages with their own login, keeps only Page tokens, and switches Pages", async () => {
    const { a, cookie } = await signedIn();
    expect(await (await get("/settings", cookie)).text()).toContain("Connect Facebook");
    const start = await get("/connect/facebook", cookie);
    const auth = new URL(start.headers.get("location")!);
    expect(auth.searchParams.get("config_id")).toBe("fbcfg");
    expect(auth.searchParams.get("redirect_uri")).toBe(`${origin}/connect/facebook/callback`);
    const both = `${cookie}; ${start.headers.get("set-cookie")!.split(";")[0]}`;
    const state = auth.searchParams.get("state");
    expect((await get(`/connect/facebook/callback?code=c&state=wrong`, both)).status).toBe(400);
    // A state from the Facebook flow doesn't finish the Instagram one.
    expect((await get(`/connect/instagram/callback?code=c&state=${state}`, both)).status).toBe(400);
    expect((await get(`/connect/facebook/callback?code=c&state=${state}`, both)).headers.get("location")).toBe("/settings?n=facebook");
    const fb = (await store.connections(a.id)).facebook!;
    expect(fb).toMatchObject({ pageId: "501", pages: [{ id: "501", token: "page-tok-1" }, { id: "502", token: "page-tok-2" }] });
    expect(JSON.stringify(fb)).not.toContain("long-tok");
    expect(await (await get("/settings", cookie)).text()).not.toContain("page-tok");
    await post("/connections/facebook/settings", { page: "502" }, cookie);
    expect((await store.connections(a.id)).facebook!.pageId).toBe("502");
    expect((await post("/connections/facebook/settings", { page: "999" }, cookie)).status).toBe(400);
    await post("/connections/facebook/remove", {}, cookie);
    expect((await store.connections(a.id)).facebook).toBeUndefined();
  });

  it("runs the OAuth flow: discovery, registration, sign-in, consent, PKCE code, rotating refresh tokens", async () => {
    const meta = await (await get("/.well-known/oauth-protected-resource/mcp")).json();
    expect(meta).toMatchObject({ resource: `${origin}/mcp`, authorization_servers: [origin] });
    const as = await (await get("/.well-known/oauth-authorization-server")).json();
    expect(as).toMatchObject({ issuer: origin, token_endpoint: `${origin}/token`, code_challenge_methods_supported: ["S256"] });

    const postJson = (path: string, body: unknown) => fetch(origin + path, { method: "POST", headers: { "content-type": "application/json", origin: "https://claude.ai" }, body: JSON.stringify(body) });
    expect((await postJson("/register", { redirect_uris: ["javascript:alert(1)"] })).status).toBe(400);
    expect((await postJson("/register", { redirect_uris: ["http://evil.example/cb"] })).status).toBe(400);
    const reg = await postJson("/register", { client_name: "Claude", redirect_uris: ["https://claude.ai/api/mcp/auth_callback"], token_endpoint_auth_method: "none" });
    expect(reg.status).toBe(201);
    const { client_id } = await reg.json();

    const verifier = "v".repeat(50);
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const q = new URLSearchParams({ response_type: "code", client_id, redirect_uri: "https://claude.ai/api/mcp/auth_callback", code_challenge: challenge, code_challenge_method: "S256", state: "st8", resource: `${origin}/mcp` });

    // Not signed in: to the sign-in page, then back to the approval.
    const out = await get(`/authorize?${q}`);
    expect(out.headers.get("location")).toBe("/login");
    const next = out.headers.get("set-cookie")!.match(/mcpx_next=[^;]+/)![0];
    await store.createAccount("ana@acme.io", { verified: true, passwordHash: await hashPassword("a long enough password") });
    const login = await post("/login", { email: "ana@acme.io", password: "a long enough password" }, next);
    expect(login.headers.get("location")).toBe(`/authorize?${q}`);
    const cookie = sessionFrom(login);

    // Bad requests: unknown client and unregistered redirect never redirect; no PKCE goes back with an error.
    expect((await get(`/authorize?${new URLSearchParams({ ...Object.fromEntries(q), client_id: "nope" })}`, cookie)).status).toBe(400);
    expect((await get(`/authorize?${new URLSearchParams({ ...Object.fromEntries(q), redirect_uri: "https://evil.example/cb" })}`, cookie)).status).toBe(400);
    const noPkce = new URLSearchParams(q);
    noPkce.delete("code_challenge");
    expect((await get(`/authorize?${noPkce}`, cookie)).headers.get("location")).toMatch(/^https:\/\/claude\.ai\/api\/mcp\/auth_callback\?.*error=invalid_request/);

    const consent = await get(`/authorize?${q}`, cookie);
    expect(await consent.text()).toContain("Allow Claude?");
    expect(consent.headers.get("content-security-policy")).toContain("form-action 'self' https://claude.ai");
    const denied = new URL((await post("/authorize", { ...Object.fromEntries(q), decision: "deny" }, cookie)).headers.get("location")!);
    expect(denied.searchParams.get("error")).toBe("access_denied");
    const back = new URL((await post("/authorize", { ...Object.fromEntries(q), decision: "allow" }, cookie)).headers.get("location")!);
    expect(back.origin + back.pathname).toBe("https://claude.ai/api/mcp/auth_callback");
    expect(back.searchParams.get("state")).toBe("st8");
    expect(back.searchParams.get("iss")).toBe(origin);
    const code = back.searchParams.get("code")!;

    const token = (form: Record<string, string>) => fetch(`${origin}/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(form).toString() });
    const exchange = { grant_type: "authorization_code", code, client_id, redirect_uri: "https://claude.ai/api/mcp/auth_callback", code_verifier: verifier };
    expect((await token({ ...exchange, client_id: "other" })).status).toBe(401);
    const first = await token(exchange);
    expect(first.status).toBe(200);
    const t1 = await first.json();
    expect(t1).toMatchObject({ token_type: "Bearer", expires_in: 3600, scope: "mcp" });
    expect(await store.checkAccessToken(t1.access_token)).toMatchObject({ name: "Claude", resource: `${origin}/mcp` });
    expect((await token(exchange)).status).toBe(400); // a code works once

    const t2 = await (await token({ grant_type: "refresh_token", refresh_token: t1.refresh_token, client_id })).json();
    expect(t2.refresh_token).not.toBe(t1.refresh_token);
    expect(await store.checkAccessToken(t1.access_token)).toBeNull();
    // Reusing an old refresh token means it leaked: the whole grant is revoked.
    expect((await token({ grant_type: "refresh_token", refresh_token: t1.refresh_token, client_id })).status).toBe(400);
    expect(await store.checkAccessToken(t2.access_token)).toBeNull();
    expect((await token({ grant_type: "refresh_token", refresh_token: t2.refresh_token, client_id })).status).toBe(400);
  });

  it("rejects a wrong PKCE verifier, and lists and disconnects connected apps", async () => {
    const { a, cookie } = await signedIn();
    const c = await store.registerClient({ name: "Claude", redirectUris: ["https://claude.ai/cb"], authMethod: "client_secret_post" });
    const challenge = createHash("sha256").update("r".repeat(43)).digest("base64url");
    const code = await store.putCode({ accountId: a.id, clientId: c.clientId, redirectUri: "https://claude.ai/cb", codeChallenge: challenge, scope: "mcp", resource: `${origin}/mcp` });
    const token = (form: Record<string, string>) => fetch(`${origin}/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(form).toString() });
    expect((await token({ grant_type: "authorization_code", code, client_id: c.clientId, client_secret: "wrong", code_verifier: "r".repeat(43) })).status).toBe(401);
    const code2 = await store.putCode({ accountId: a.id, clientId: c.clientId, redirectUri: "https://claude.ai/cb", codeChallenge: challenge, scope: "mcp", resource: `${origin}/mcp` });
    expect((await token({ grant_type: "authorization_code", code: code2, client_id: c.clientId, client_secret: c.clientSecret!, code_verifier: "s".repeat(43) })).status).toBe(400);
    const code3 = await store.putCode({ accountId: a.id, clientId: c.clientId, redirectUri: "https://claude.ai/cb", codeChallenge: challenge, scope: "mcp", resource: `${origin}/mcp` });
    const ok = await (await token({ grant_type: "authorization_code", code: code3, client_id: c.clientId, client_secret: c.clientSecret!, code_verifier: "r".repeat(43) })).json();
    const page = await (await get("/mcp-access", cookie)).text();
    expect(page).toContain("Connected apps");
    expect(page).not.toContain(ok.access_token);
    const [g] = await store.listGrants(a.id);
    expect((await post("/apps/revoke", { id: g.id }, cookie)).headers.get("location")).toBe("/mcp-access?n=appgone");
    expect(await store.checkAccessToken(ok.access_token)).toBeNull();
  });

  it("changes the password (other sessions end) and deletes the account", async () => {
    const { a, cookie } = await signedIn();
    const res = await post("/password", { current: "a long enough password", password: "my new long password", confirm: "my new long password" }, cookie);
    expect(res.headers.get("location")).toBe("/settings?n=password");
    expect((await get("/", cookie)).headers.get("location")).toBe("/login");
    const fresh = sessionFrom(res);
    expect((await get("/", fresh)).status).toBe(200);
    expect((await post("/account/delete", { confirm: "wrong@acme.io" }, fresh)).status).toBe(400);
    expect((await post("/account/delete", { confirm: "ana@acme.io" }, fresh)).headers.get("location")).toBe("/login?n=deleted");
    expect(await store.account(a.id)).toBeNull();
  });

  it("shows the public home page to visitors, and the dashboard to signed-in accounts", async () => {
    const res = await get("/");
    expect(res.status).toBe(200);
    const page = await res.text();
    for (const s of ["Post scheduler", "Comment-to-DM automation", "/features", "/docs", "/signup"]) expect(page).toContain(s);
    expect(page).not.toContain("noindex");
    expect(await (await get("/about")).text()).toContain("Why we built it");
    const { cookie } = await signedIn();
    expect(await (await get("/about", cookie)).text()).toContain(">Dashboard</a>");
    expect(await (await get("/", cookie)).text()).toContain("Connections");
  });

  it("shows the privacy, terms and data deletion pages to anyone, linked from the landing page", async () => {
    for (const [path, words] of [
      ["/privacy", "Limited Use"],
      ["/terms", "dry run"],
      ["/data-deletion", "Business integrations"],
    ] as const) {
      const res = await get(path);
      expect(res.status).toBe(200);
      const page = await res.text();
      expect(page).toContain(words);
      expect(page).toContain("info@shipsar.com");
      expect(page).not.toContain("<script");
    }
    const landing = await (await get("/about")).text();
    for (const path of ["/privacy", "/terms", "/data-deletion", "/contact"]) expect(landing).toContain(`href="${path}"`);
  });

  it("emails contact messages to the developer with the visitor as reply-to, and stops spam", async () => {
    expect(await (await get("/contact")).text()).toContain('name="message"');
    const sent = await post("/contact", { message: "Can you add YouTube analytics?", email: "Visitor@Example.com", phone: "+91 98765 43210" });
    expect(sent.headers.get("location")).toBe("/contact?n=sent");
    expect(mail).toEqual([{ to: "info@shipsar.com", subject: "Contact form: visitor@example.com", text: expect.stringContaining("Can you add YouTube analytics?"), replyTo: "visitor@example.com" }]);
    expect(mail[0].text).toContain("+91 98765 43210");

    const bad = await post("/contact", { message: "short", email: "nope" });
    expect(bad.status).toBe(400);
    expect(await bad.text()).toContain("at least 10 characters");
    expect((await post("/contact", { message: "Buy cheap followers now", email: "bot@spam.io", website: "x" })).headers.get("location")).toBe("/contact?n=sent");
    expect((await post("/contact", { message: "Hello from elsewhere", email: "a@b.io" }, "", "https://evil.example")).status).toBe(403);
    for (let i = 0; i < 3; i++) await post("/contact", { message: `Second question ${i}`, email: "visitor@example.com" });
    expect((await post("/contact", { message: "One more question", email: "visitor@example.com" })).status).toBe(429);
    expect(mail).toHaveLength(3);
  });

  it("sends security headers and escapes what it shows", async () => {
    const { cookie } = await signedIn();
    await post("/tokens", { name: "<script>alert(1)</script>" }, cookie);
    const res = await get("/activity", cookie);
    expect(res.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    const page = await res.text();
    expect(page).not.toContain("<script>alert(1)</script>");
    expect(page).toContain("&lt;script&gt;");
  });
});
