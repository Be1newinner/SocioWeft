import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { newDb as newPgMem } from "pg-mem";
import { hashPassword, makeSession, SESSION_COOKIE } from "../../../packages/core/src/dashboard/auth.js";
import { handleDashboard, type Form } from "../../../packages/core/src/dashboard/handler.js";
import type { DashboardConfig } from "../../../packages/core/src/external/config.js";
import type { Mailer } from "../../../packages/core/src/external/mail.js";
import { MemoryRedis } from "../../../packages/core/src/external/redis.js";
import { ExternalStore, NoSealer, Sealer, type Db } from "../../../packages/core/src/external/store.js";
import { SiteStore } from "../../../packages/core/src/site/store.js";
import { WorkspaceStore } from "../../../packages/core/src/workspaces/store.js";
import { ADMIN_SESSION_COOKIE, handleAdminApp, makeAdminSession } from "../src/app.js";
import { fromIstInput } from "../src/routes.js";

/**
 * The admin app (apps/admin) and the main app (apps/web's handler) side by
 * side on one database, as in production: what the owner changes here shows
 * on the public site there.
 */

const SECRET = "s".repeat(40);
const KEY = "a".repeat(64);

describe("India time in the publish field", () => {
  it("reads datetime-local as India time", () => {
    expect(fromIstInput("2026-01-01T09:00")).toBe("2026-01-01T03:30:00.000Z");
    expect(fromIstInput("tomorrow")).toBeNull();
  });
});

describe("admin app", () => {
  let web: Server;
  let admin: Server;
  let origin: string;
  let adminOrigin: string;
  let store: ExternalStore;
  let mail: { to: string; subject: string; text: string }[];
  const mailer: Mailer = { send: async (to, subject, text) => void mail.push({ to, subject, text }) };
  const config = (): DashboardConfig => ({ publicUrl: origin, sessionSecret: SECRET, google: null, meta: null, secureCookies: false, ownerEmails: ["boss@acme.io"], adminUrl: adminOrigin });

  const serve = (handle: (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse, form: Form | undefined) => Promise<void>) =>
    createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      let form: Form | undefined;
      if (req.method === "POST") {
        form = {};
        for (const [k, v] of new URLSearchParams(Buffer.concat(chunks).toString())) form[k] = v;
      }
      await handle(req, res, form);
    });

  beforeAll(async () => {
    web = serve((req, res, form) => handleDashboard(req, res, form, { store, config: config(), mailer }));
    // The admin app's own store reads the same database, without the encryption key.
    admin = serve((req, res, form) => handleAdminApp(req, res, form, { store: adminStore, config: config() }));
    await new Promise<void>((r) => web.listen(0, "127.0.0.1", r));
    await new Promise<void>((r) => admin.listen(0, "127.0.0.1", r));
    origin = `http://127.0.0.1:${(web.address() as AddressInfo).port}`;
    adminOrigin = `http://127.0.0.1:${(admin.address() as AddressInfo).port}`;
  });
  let adminStore: ExternalStore;
  beforeEach(() => {
    const { Pool } = newPgMem().adapters.createPg();
    const db = new Pool() as unknown as Db;
    const redis = new MemoryRedis();
    store = new ExternalStore(db, redis, new Sealer(KEY));
    adminStore = new ExternalStore(db, redis, new NoSealer());
    mail = [];
  });
  afterAll(() => {
    web.close();
    admin.close();
  });

  const req = (base: () => string) => ({
    get: (path: string, cookie = "") => fetch(base() + path, { redirect: "manual", headers: cookie ? { cookie } : {} }),
    post: (path: string, form: Record<string, string>, cookie = "", from = base()) =>
      fetch(base() + path, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", origin: from, ...(cookie ? { cookie } : {}) }, body: new URLSearchParams(form).toString() }),
  });
  const { get, post } = req(() => origin);
  const wpost = post;
  const { get: aget, post: apost } = req(() => adminOrigin);
  /** An account with its main-app cookie and an admin cookie (which only works for owners). */
  const account = async (email: string) => {
    const a = (await store.createAccount(email, { verified: true, passwordHash: await hashPassword("a long enough password") }))!;
    return { a, cookie: `${SESSION_COOKIE}=${makeSession(SECRET, a.id, a.sessionVersion)}`, admin: `${ADMIN_SESSION_COOKIE}=${makeAdminSession(SECRET, a)}` };
  };
  /** The owner, signed in to the admin app (cookie) and to the main app (web). */
  const owner = async () => {
    const o = await account("boss@acme.io");
    return { a: o.a, cookie: o.admin, web: o.cookie };
  };
  const text = async (r: Response | Promise<Response>) => (await r).text();

  it("sends owners from the main app's old /admin address to the admin app; others still get a 404", async () => {
    expect((await get("/admin")).headers.get("location")).toBe("/login");
    const ana = await account("ana@acme.io");
    expect((await get("/admin", ana.cookie)).status).toBe(404);
    expect((await post("/admin/settings", { siteName: "Hacked" }, ana.cookie)).status).toBe(404);
    const boss = await owner();
    expect((await get("/admin/users?q=ana", boss.web)).headers.get("location")).toBe(`${adminOrigin}/users?q=ana`);
    expect((await get("/admin", boss.web)).headers.get("location")).toBe(`${adminOrigin}/`);
  });

  it("keeps the admin app to owners: signed-out visitors and everyone else go to sign in", async () => {
    expect((await aget("/")).headers.get("location")).toBe("/login");
    const ana = await account("ana@acme.io");
    // A main-app session is not an admin session, even an owner's.
    expect((await aget("/", ana.cookie)).headers.get("location")).toBe("/login");
    const boss = await owner();
    expect((await aget("/", boss.web)).headers.get("location")).toBe("/login");
    // A valid admin cookie for someone who isn't an owner is refused too.
    expect((await aget("/", ana.admin)).headers.get("location")).toBe("/login");
    expect((await apost("/settings", { siteName: "Hacked" }, ana.admin)).headers.get("location")).toBe("/login?e=state");
    const page = await text(aget("/", boss.cookie));
    for (const s of ["Overview", "Blog posts", "Pages", "Messages", "Users", "Settings", "Admin log"]) expect(page).toContain(s);
    expect(page).toContain("noindex");
    expect((await apost("/settings", { siteName: "X" }, boss.cookie, "https://evil.example")).status).toBe(403);
    // Old /admin/... links still land on the right page.
    expect((await aget("/admin/posts?q=x", boss.cookie)).headers.get("location")).toBe("/posts?q=x");
  });

  it("signs owners in with their password and refuses everyone else", async () => {
    await account("boss@acme.io");
    await account("ana@acme.io");
    expect((await apost("/login", { email: "ana@acme.io", password: "a long enough password" })).headers.get("location")).toBe("/login?e=owner");
    expect((await apost("/login", { email: "boss@acme.io", password: "wrong password here" })).headers.get("location")).toBe("/login?e=wrong");
    const ok = await apost("/login", { email: "Boss@Acme.io", password: "a long enough password" });
    expect(ok.headers.get("location")).toBe("/");
    const set = ok.headers.get("set-cookie") ?? "";
    expect(set).toContain("sw_admin_session=");
    expect(set).toContain("HttpOnly");
    const cookie = set.split(";")[0];
    expect((await aget("/", cookie)).status).toBe(200);
    const out = await apost("/logout", {}, cookie);
    expect(out.headers.get("location")).toBe("/login?n=out");
    // A password change on the main app ends admin sessions too.
    const id = (await store.accountIdByEmail("boss@acme.io"))!;
    await store.setPassword(id, await hashPassword("another long password"));
    expect((await aget("/", cookie)).headers.get("location")).toBe("/login");
  });

  it("shows how many users there are and what they use", async () => {
    const { cookie } = await owner();
    const ana = await account("ana@acme.io");
    const ws = new WorkspaceStore(store);
    await ws.setProfile(ana.a.id, { kind: "agency", agencyName: "Ana Agency" });
    await store.setConnection(ana.a.id, "bing", { apiKey: "k" });
    const page = await text(aget("/", cookie));
    expect(page).toContain("Agency accounts");
    expect(page).toContain("Individual accounts");
    expect(page).toContain("Connected services");
    expect(page).toContain("Bing");
    expect(page).toContain("Background jobs");
    expect(page).toMatch(/Agency accounts<\/small><strong>1</);
    expect(page).toMatch(/Users<\/small><strong>2</);
  });

  it("has the main app's collapsible sidebar, remembered for this app", async () => {
    const { cookie } = await owner();
    const page = await text(aget("/", `${cookie}; sw_nav=min`));
    expect(page).toContain('class="shell nav-mini"');
    expect(page).toContain('for="nav-open"');
    const r = await fetch(`${adminOrigin}/ui/sidebar`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", origin: adminOrigin, referer: `${adminOrigin}/users`, cookie }, body: "nav=min" });
    expect(r.headers.get("location")).toBe("/users");
    expect(r.headers.get("set-cookie")).toContain("sw_nav=min");
  });

  it("writes, previews, schedules, publishes and deletes blog posts, and logs each change", async () => {
    const { cookie } = await owner();
    const form = { title: "Ten Reels Ideas", slug: "", summary: "Ideas that work.", body: "## First\n\nDo this.", category: "Instagram", tags: "Reels, Ideas", publishAt: "", coverUrl: "", seoTitle: "", seoDescription: "", author: "" };
    const preview = await apost("/posts/save", { ...form, action: "preview" }, cookie);
    expect(await preview.text()).toContain("Preview: not published");
    expect(await new SiteStore(store).posts()).toHaveLength(0);

    const draft = await apost("/posts/save", { ...form, action: "draft" }, cookie);
    const loc = draft.headers.get("location")!;
    expect(loc).toMatch(/^\/posts\/[0-9a-f-]{36}\?n=draft$/);
    const id = loc.split("/")[2].split("?")[0];
    expect((await get("/blog/ten-reels-ideas")).status).toBe(404);

    const sched = await apost("/posts/save", { ...form, id, action: "publish", publishAt: "2099-01-01T09:00" }, cookie);
    expect(sched.headers.get("location")).toBe(`/posts/${id}?n=scheduled`);
    expect((await get("/blog/ten-reels-ideas")).status).toBe(404);
    expect(await text(aget("/posts", cookie))).toContain("Scheduled");

    const pub = await apost("/posts/save", { ...form, id, action: "publish" }, cookie);
    expect(pub.headers.get("location")).toBe(`/posts/${id}?n=scheduled`); // keeps its scheduled time
    await apost("/posts/save", { ...form, id, action: "publish", publishAt: "2020-01-01T09:00" }, cookie);
    expect(await text(get("/blog/ten-reels-ideas"))).toContain("Ten Reels Ideas");

    const bad = await apost("/posts/save", { ...form, slug: "Not A Slug", action: "draft" }, cookie);
    expect(bad.status).toBe(400);
    const clash = await apost("/posts/save", { ...form, title: "Other", action: "draft", slug: "ten-reels-ideas" }, cookie);
    expect(await clash.text()).toContain("Another post already uses");

    expect((await apost(`/posts/${id}/delete`, { confirm: "yes" }, cookie)).headers.get("location")).toBe("/posts?n=deleted");
    expect((await get("/blog/ten-reels-ideas")).status).toBe(404);
    const log = await text(aget("/log", cookie));
    for (const s of ["post created (draft)", "post scheduled", "post published", "post deleted"]) expect(log).toContain(s);
  });

  it("lets the owner replace built-in page text, add pages and go back to the built-in text", async () => {
    const { cookie } = await owner();
    const edit = await text(aget("/pages/privacy", cookie));
    expect(edit).toContain("This is the built-in text");
    expect(edit).toContain("## What we store");
    expect(await text(apost("/pages/save", { slug: "privacy", builtin: "1", title: "Privacy", description: "Ours", body: "## Our policy\n\nShort.", published: "1", action: "preview" }, cookie))).toContain('<h2 id="our-policy">');
    expect(await text(get("/privacy"))).toContain("Limited Use"); // preview saved nothing
    await apost("/pages/save", { slug: "privacy", builtin: "1", title: "Privacy", description: "Ours", body: "## Our policy\n\nShort.", published: "1", action: "save" }, cookie);
    const priv = await text(get("/privacy"));
    expect(priv).toContain("Our policy");
    expect(priv).not.toContain("Limited Use");
    expect((await apost("/pages/privacy/delete", { confirm: "yes" }, cookie)).headers.get("location")).toBe("/pages?n=reset");
    expect(await text(get("/privacy"))).toContain("Limited Use");

    await apost("/pages/save", { slug: "press", builtin: "", title: "Press", description: "", body: "Hello press", published: "1", action: "save" }, cookie);
    expect(await text(get("/pages/press"))).toContain("Hello press");
    await apost("/pages/save", { slug: "press", builtin: "", title: "Press", description: "", body: "Hello press", action: "save" }, cookie);
    expect((await get("/pages/press")).status).toBe(404); // unpublished
  });

  it("saves contact messages for the admin inbox, still emails them, and lets the owner read and delete them", async () => {
    const sent = await post("/contact", { message: "Do you support YouTube?", email: "visitor@example.com", phone: "" });
    expect(sent.headers.get("location")).toBe("/contact?n=sent");
    expect(mail).toHaveLength(1);
    expect(mail[0].text).toContain(`${adminOrigin}/messages`);
    const { cookie } = await owner();
    expect(await text(aget("/", cookie))).toContain('<span class="count">1</span>');
    const list = await text(aget("/messages", cookie));
    const id = list.match(/\/messages\/([0-9a-f-]{36})/)![1];
    expect(await text(aget(`/messages/${id}`, cookie))).toContain("Do you support YouTube?");
    expect(await new SiteStore(store).unreadMessages()).toBe(0);
    await apost(`/messages/${id}/delete`, {}, cookie);
    expect(await new SiteStore(store).messages()).toHaveLength(0);
  });

  it("disables and enables accounts: signed out, sign-in refused, MCP off; owners can't be disabled", async () => {
    const { cookie } = await owner();
    const { a, cookie: theirs } = await account("ana@acme.io");
    await store.setEnabled(a.id, true, a.email);
    const users = await text(aget("/users", cookie));
    expect(users).toContain("ana@acme.io");
    const bossId = (await store.accountIdByEmail("boss@acme.io"))!;
    expect(users).toContain(`/users/${bossId}`);
    expect(await text(aget("/users?q=ana", cookie))).not.toContain(`/users/${bossId}`);

    expect((await apost(`/users/${a.id}/disable`, { reason: "spam" }, cookie)).headers.get("location")).toBe(`/users/${a.id}`); // no confirm
    expect((await apost(`/users/${a.id}/disable`, { reason: "spam", confirm: "yes" }, cookie)).headers.get("location")).toBe(`/users/${a.id}?n=disabled`);
    expect(await store.enabled(a.id)).toBe(false);
    expect((await get("/settings", theirs)).headers.get("location")).toBe("/login");
    expect((await post("/login", { email: "ana@acme.io", password: "a long enough password" })).headers.get("location")).toBe("/login?e=disabled");
    expect(await text(aget(`/users/${a.id}`, cookie))).toContain("spam");

    await apost(`/users/${a.id}/enable`, {}, cookie);
    expect((await post("/login", { email: "ana@acme.io", password: "a long enough password" })).headers.get("location")).toBe("/");

    expect((await apost(`/users/${bossId}/disable`, { confirm: "yes" }, cookie)).status).toBe(400);
    expect(await text(aget("/log", cookie))).toContain("account disabled");
  });

  it("refuses a new page at an address that's taken, instead of overwriting it", async () => {
    const { cookie } = await owner();
    await apost("/pages/save", { new: "1", slug: "press", title: "Press", body: "First text", published: "1", action: "save" }, cookie);
    const again = await apost("/pages/save", { new: "1", slug: "press", title: "Other", body: "Overwritten?", published: "1", action: "save" }, cookie);
    expect(again.status).toBe(400);
    expect(await text(get("/pages/press"))).toContain("First text");
    expect((await apost("/pages/save", { new: "1", slug: "new", title: "New", body: "x", published: "1", action: "save" }, cookie)).status).toBe(400);
  });

  it("refuses every admin action to a signed-in account that isn't an owner", async () => {
    const { a } = await account("ana@acme.io");
    const eve = await account("eve@other.io");
    await wpost("/contact", { message: "A message for the owner", email: "visitor@example.com" });
    const [m] = await new SiteStore(store).messages();
    for (const c of [eve.cookie, eve.admin]) {
      expect((await apost(`/users/${a.id}/disable`, { confirm: "yes" }, c)).status).toBe(303);
      expect((await apost(`/messages/${m.id}/delete`, {}, c)).status).toBe(303);
      expect((await apost("/pages/save", { new: "1", slug: "x", title: "X", body: "x", published: "1", action: "save" }, c)).status).toBe(303);
    }
    expect(await new SiteStore(store).disabled(a.id)).toBe(false);
    expect(await new SiteStore(store).messages()).toHaveLength(1);
  });

  it("an unconfirmed sign-up with the owner's email never becomes the owner's way in", async () => {
    // An attacker signs up with the owner's address and a password of their own.
    await wpost("/signup", { email: "boss@acme.io", password: "attacker's password!" });
    expect((await apost("/login", { email: "boss@acme.io", password: "attacker's password!" })).headers.get("location")).toBe("/login?e=unverified");
    const id = (await store.accountIdByEmail("boss@acme.io"))!;
    const forged = `sw_admin_session=${makeAdminSession(SECRET, (await store.account(id))!)}`;
    expect((await aget("/", forged)).status).not.toBe(200);
    // The real owner signs in with Google, which confirms the address and drops that password.
    await store.verifyByProvider(id);
    expect((await apost("/login", { email: "boss@acme.io", password: "attacker's password!" })).headers.get("location")).toBe("/login?e=wrong");
  });

  it("saves site settings that change the public pages", async () => {
    const { cookie } = await owner();
    const base = { siteName: "SocioWeft", tagline: "Grow faster.", announcement: "New: <blog>", pricingNote: "Free for now.", twitter: "", linkedin: "https://www.linkedin.com/company/x", instagram: "", github: "" };
    expect((await apost("/settings", { ...base, twitter: "javascript:alert(1)" }, cookie)).status).toBe(400);
    expect((await apost("/settings", base, cookie)).headers.get("location")).toBe("/settings?n=settings");
    const home = await text(get("/"));
    expect(home).toContain("<b>SocioWeft</b>");
    expect(home).toContain("New: &lt;blog&gt;");
    expect(home).toContain('href="https://www.linkedin.com/company/x"');
    expect(await text(get("/pricing"))).toContain("Free for now.");
    expect((await text(get("/llms.txt"))).startsWith("# SocioWeft")).toBe(true);
  });
});
