import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { newDb as newPgMem } from "pg-mem";
import { makeSession, SESSION_COOKIE } from "../src/dashboard/auth.js";
import { handleDashboard, type Form } from "../src/dashboard/handler.js";
import type { DashboardConfig } from "../src/external/config.js";
import { MemoryRedis } from "../src/external/redis.js";
import { ExternalStore, Sealer, type Db } from "../src/external/store.js";
import { StoreGate } from "../src/gate.js";
import { cleanAvatarUrl, cleanBio, cleanCountry, cleanHandle, cleanLinkUrl, cleanSource, deviceOf, isBot, lastDays, referrerHost } from "../src/linkbio/rules.js";
import { BioStore, HANDLE_HOLD_DAYS } from "../src/linkbio/store.js";
import { buildServer } from "../src/tools.js";

const KEY = "a".repeat(64);
const SECRET = "s".repeat(40);
const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Instagram 300.0";
const DESKTOP = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36";

const newDb = () => {
  const { Pool } = newPgMem().adapters.createPg();
  return new Pool() as unknown as Db;
};

describe("link-in-bio rules", () => {
  it("accepts Instagram-shaped handles and refuses reserved or odd ones", () => {
    expect(cleanHandle("@Ana.Shop")).toEqual({ handle: "ana.shop" });
    for (const bad of ["ab", "a".repeat(31), "a..b", ".ana", "ana.", "an a", "ana-shop", "admin", "Ship_sar", "<b>"]) expect(cleanHandle(bad)).toHaveProperty("error");
  });

  it("only lets visitors go to http(s) links without a user name in them", () => {
    expect(cleanLinkUrl(" https://acme.io/shop?x=1 ")).toBe("https://acme.io/shop?x=1");
    expect(cleanLinkUrl("HTTP://Acme.IO")).toBe("http://acme.io/");
    for (const bad of ["javascript:alert(1)", "data:text/html,hi", "vbscript:x", "//evil.io", "https://bank.com@evil.io/", "https://u:p@acme.io", "ftp://acme.io", "http://localhost/", "https://ac me.io", `https://acme.io/${"a".repeat(2000)}`, ""])
      expect(cleanLinkUrl(bad)).toBeNull();
    expect(cleanAvatarUrl("")).toBe("");
    expect(cleanAvatarUrl("http://acme.io/me.jpg")).toBeNull();
    expect(cleanAvatarUrl("https://acme.io/me.jpg")).toBe("https://acme.io/me.jpg");
  });

  it("keeps only coarse facts about a visit", () => {
    expect(deviceOf(IPHONE)).toBe("mobile");
    expect(deviceOf("Mozilla/5.0 (iPad; CPU OS 17_0)")).toBe("tablet");
    expect(deviceOf("Mozilla/5.0 (Linux; Android 13; SM-T870)")).toBe("tablet");
    expect(deviceOf(DESKTOP)).toBe("desktop");
    expect(isBot("facebookexternalhit/1.1")).toBe(true);
    expect(isBot("Googlebot/2.1")).toBe(true);
    expect(isBot(undefined)).toBe(true);
    expect(isBot(IPHONE)).toBe(false);
    expect(referrerHost("https://l.instagram.com/?u=https%3A%2F%2Fprivate&e=secret", "mcp.shipsar.com")).toBe("instagram.com");
    expect(referrerHost("https://mcp.shipsar.com/l/ana", "mcp.shipsar.com")).toBeNull();
    expect(referrerHost("android-app://com.instagram", "mcp.shipsar.com")).toBeNull();
    expect(cleanSource("<script>")).toBeNull();
    expect(cleanSource("Instagram.com")).toBe("instagram.com");
    expect(cleanCountry("in")).toBe("IN");
    expect(cleanCountry("XX")).toBeNull();
    expect(cleanBio("Hi\r\n\r\n\r\nthere\u0007")).toBe("Hi\n\nthere");
    expect(lastDays(3, new Date("2026-12-20T05:00:00Z"))).toEqual(["2026-12-18", "2026-12-19", "2026-12-20"]);
  });
});

describe("link-in-bio store", () => {
  let store: ExternalStore;
  let bio: BioStore;
  const page = (handle: string, published = true) => ({ handle, title: "Acme", bio: "", avatarUrl: null, theme: "sand" as const, published });
  beforeEach(() => {
    const db = newDb();
    store = new ExternalStore(db, new MemoryRedis(), new Sealer(KEY));
    bio = new BioStore(store);
  });

  it("gives each handle to one account only", async () => {
    const a = (await store.createAccount("a@x.com", { verified: true }))!;
    const b = (await store.createAccount("b@x.com", { verified: true }))!;
    expect(await bio.savePage(a.id, page("acme"))).toEqual({ ok: true });
    expect(await bio.savePage(b.id, page("acme"))).toHaveProperty("error");
    expect(await bio.savePage(a.id, page("acme.shop"))).toEqual({ ok: true });
    // Renamed away, the old handle stays reserved for a, so links already posted can't reach b's page.
    expect(await bio.savePage(b.id, page("acme"))).toMatchObject({ error: expect.stringMatching(/reserved for its previous owner until/) });
    expect(await bio.movedTo("acme")).toBe("acme.shop");
  });

  it("holds a released handle for its old owner for 60 days, also after the account is deleted", async () => {
    let now = Date.parse("2026-12-20T00:00:00Z");
    const timed = new ExternalStore(newDb(), new MemoryRedis(), new Sealer(KEY), () => new Date(now));
    const b2 = new BioStore(timed, () => new Date(now));
    const a = (await timed.createAccount("a@x.com", { verified: true }))!;
    const b = (await timed.createAccount("b@x.com", { verified: true }))!;
    await b2.savePage(a.id, page("acme"));
    await b2.savePage(a.id, page("acme.shop"));
    // The old owner can take it back at any time.
    expect(await b2.savePage(a.id, page("acme"))).toEqual({ ok: true });
    await b2.savePage(a.id, page("acme.shop"));
    now += (HANDLE_HOLD_DAYS - 1) * 86_400_000;
    expect(await b2.savePage(b.id, page("acme"))).toHaveProperty("error");
    now += 2 * 86_400_000;
    expect(await b2.movedTo("acme")).toBeNull();
    expect(await b2.savePage(b.id, page("acme"))).toEqual({ ok: true });
    expect((await b2.pageByHandle("ACME"))?.accountId).toBe(b.id);

    // A deleted account's handle: held from when the deletion is first noticed.
    await b2.savePage(a.id, page("gone"));
    await timed.deleteAccount(a.id);
    expect(await b2.pageByHandle("gone")).toBeNull();
    expect(await b2.savePage(b.id, page("gone"))).toHaveProperty("error");
    now += (HANDLE_HOLD_DAYS + 1) * 86_400_000;
    expect(await b2.savePage(b.id, page("gone"))).toEqual({ ok: true });
  });

  it("keeps links per account, in order, and redirects only to a published page's shown links", async () => {
    const a = (await store.createAccount("a@x.com", { verified: true }))!;
    const b = (await store.createAccount("b@x.com", { verified: true }))!;
    await bio.savePage(a.id, page("acme", false));
    await bio.savePage(b.id, page("bravo"));
    const one = (await bio.addLink(a.id, "Shop", "https://acme.io/shop")) as { id: string };
    const two = (await bio.addLink(a.id, "Blog", "https://acme.io/blog")) as { id: string };
    expect((await bio.links(a.id)).map((l) => l.title)).toEqual(["Shop", "Blog"]);
    expect(await bio.moveLink(a.id, two.id, "up")).toBe(true);
    expect(await bio.moveLink(a.id, two.id, "up")).toBe(false);
    expect((await bio.links(a.id)).map((l) => l.title)).toEqual(["Blog", "Shop"]);
    // Another account can't change, hide, move or delete these.
    expect(await bio.updateLink(b.id, one.id, "Evil", "https://evil.io")).toBe(false);
    expect(await bio.setLinkEnabled(b.id, one.id, false)).toBe(false);
    expect(await bio.moveLink(b.id, one.id, "down")).toBe(false);
    expect(await bio.deleteLink(b.id, one.id)).toBe(false);
    // Unpublished: no redirect. Published: only under its own handle, only while shown.
    expect(await bio.linkForRedirect("acme", one.id)).toBeNull();
    await bio.savePage(a.id, page("acme"));
    expect(await bio.linkForRedirect("acme", one.id)).toEqual({ accountId: a.id, url: "https://acme.io/shop" });
    expect(await bio.linkForRedirect("bravo", one.id)).toBeNull();
    await bio.setLinkEnabled(a.id, one.id, false);
    expect(await bio.linkForRedirect("acme", one.id)).toBeNull();
    expect((await bio.links(a.id, { enabledOnly: true })).map((l) => l.title)).toEqual(["Blog"]);
  });

  it("caps links at 50", async () => {
    const a = (await store.createAccount("a@x.com", { verified: true }))!;
    for (let i = 0; i < 50; i++) await bio.addLink(a.id, `L${i}`, `https://acme.io/${i}`);
    expect(await bio.addLink(a.id, "One more", "https://acme.io/x")).toHaveProperty("error");
  });

  it("adds up views, clicks per link and per day, sources, devices and countries; deleting the account removes them", async () => {
    const a = (await store.createAccount("a@x.com", { verified: true }))!;
    await bio.savePage(a.id, page("acme"));
    const shop = (await bio.addLink(a.id, "Shop", "https://acme.io/shop")) as { id: string };
    const old = (await bio.addLink(a.id, "Old", "https://acme.io/old")) as { id: string };
    const ev = (kind: "view" | "click", linkId: string | null, referrer: string | null, device: "mobile" | "desktop" = "mobile", country: string | null = "IN") =>
      bio.record({ accountId: a.id, kind, linkId, referrer, device, country });
    for (let i = 0; i < 4; i++) await ev("view", null, "instagram.com");
    await ev("view", null, null, "desktop", null);
    await ev("click", shop.id, "instagram.com");
    await ev("click", shop.id, "instagram.com");
    await ev("click", old.id, null);
    await bio.deleteLink(a.id, old.id);
    const s = await bio.stats(a.id, 7);
    expect(s).toMatchObject({ days: 7, views: 5, clicks: 3, clickRate: 60 });
    expect(s.links).toEqual([
      { id: shop.id, title: "Shop", url: "https://acme.io/shop", enabled: true, deleted: false, clicks: 2 },
      { id: "deleted", title: "Deleted links", url: null, enabled: false, deleted: true, clicks: 1 },
    ]);
    expect(s.daily).toHaveLength(7);
    expect(s.daily[6]).toMatchObject({ views: 5, clicks: 3 });
    expect(s.referrers).toEqual([
      { key: "instagram.com", count: 4 },
      { key: "direct", count: 1 },
    ]);
    expect(s.devices[0]).toEqual({ key: "mobile", count: 4 });
    expect(s.countries).toEqual([
      { key: "IN", count: 4 },
      { key: "unknown", count: 1 },
    ]);
    await store.deleteAccount(a.id);
    expect(await bio.page(a.id)).toBeNull();
    expect((await bio.stats(a.id, 7)).views).toBe(0);
  });
});

describe("link-in-bio pages and clicks", () => {
  let server: Server;
  let origin: string;
  let db: Db;
  let store: ExternalStore;
  let bio: BioStore;

  beforeAll(async () => {
    server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      let form: Form | undefined;
      if (req.method === "POST") {
        form = {};
        for (const [k, v] of new URLSearchParams(Buffer.concat(chunks).toString())) form[k] = v;
      }
      const config: DashboardConfig = { publicUrl: origin, sessionSecret: SECRET, google: null, meta: null, secureCookies: false };
      await handleDashboard(req, res, form, { store, config, mailer: null });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  beforeEach(() => {
    db = newDb();
    store = new ExternalStore(db, new MemoryRedis(), new Sealer(KEY));
    bio = new BioStore(store);
  });
  afterAll(() => server.close());

  const get = (path: string, headers: Record<string, string> = {}) => fetch(origin + path, { redirect: "manual", headers: { "user-agent": IPHONE, ...headers } });
  const post = (path: string, form: Record<string, string>, cookie: string) =>
    fetch(origin + path, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", origin, cookie }, body: new URLSearchParams(form).toString() });
  const signedIn = async (email = "ana@acme.io") => {
    const a = (await store.createAccount(email, { verified: true }))!;
    return { a, cookie: `${SESSION_COOKIE}=${makeSession(SECRET, a.id, a.sessionVersion)}` };
  };
  const events = async () => (await db.query<Record<string, unknown>>(`SELECT * FROM mcpx_bio_events ORDER BY id`)).rows;

  it("builds a page in the editor (in the sidebar) and checks what it saves", async () => {
    const { a, cookie } = await signedIn();
    expect((await get("/links")).status).toBe(303); // signed out
    const editor = await (await get("/links", { cookie })).text();
    expect(editor).toMatch(/href="\/links"[^>]*aria-current="page"/);
    expect(editor).toContain("Create page");
    expect((await get("/", { cookie }).then((r) => r.text()))).toContain(`href="/links"`);

    expect((await post("/links/page", { handle: "admin", title: "Acme" }, cookie)).status).toBe(400);
    expect((await post("/links/page", { handle: "acme", title: "Acme", avatar: "http://acme.io/me.jpg" }, cookie)).status).toBe(400);
    const saved = await post("/links/page", { handle: "@Acme", title: "Acme Store", bio: "Hand-made <things>", avatar: "", theme: "ink", published: "1" }, cookie);
    expect(saved.headers.get("location")).toBe("/links?n=created");
    expect(await bio.page(a.id)).toMatchObject({ handle: "acme", title: "Acme Store", theme: "ink", published: true });

    const other = await signedIn("bo@bravo.io");
    expect((await post("/links/page", { handle: "acme", title: "Bravo" }, other.cookie)).status).toBe(409);

    expect((await post("/links/add", { title: "Shop", url: "javascript:alert(1)" }, cookie)).status).toBe(400);
    expect((await post("/links/add", { title: "Shop", url: "https://acme.io/shop" }, cookie)).headers.get("location")).toBe("/links?n=added#links");
    const [link] = await bio.links(a.id);
    // Another account's editor can't touch it.
    expect((await post("/links/update", { id: link.id, title: "Evil", url: "https://evil.io" }, other.cookie)).status).toBe(404);
    expect((await post("/links/delete", { id: link.id }, other.cookie)).status).toBe(404);
    expect((await bio.links(a.id))[0].url).toBe("https://acme.io/shop");
    // Forms from other sites are refused.
    const cross = await fetch(origin + "/links/add", { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", origin: "https://evil.example.com", cookie }, body: "title=x&url=https://evil.io" });
    expect(cross.status).toBe(403);
    expect((await store.recent(a.id, 10)).some((e) => e.resource === "link-in-bio")).toBe(true);
  });

  it("shows the public page with escaped text, its own CSP, and the visitor's source carried to each link", async () => {
    const { a, cookie } = await signedIn();
    await post("/links/page", { handle: "acme", title: "Acme <Store>", bio: "Hi", published: "1" }, cookie);
    await post("/links/add", { title: "Shop \"now\"", url: "https://acme.io/shop" }, cookie);
    const hidden = (await bio.addLink(a.id, "Secret", "https://acme.io/secret")) as { id: string };
    await bio.setLinkEnabled(a.id, hidden.id, false);
    const [shop] = await bio.links(a.id);

    const res = await get("/l/acme", { referer: "https://l.instagram.com/?u=x" });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy")).toContain("img-src https: data:");
    expect(res.headers.get("content-security-policy")).not.toContain("script-src");
    const html = await res.text();
    expect(html).toContain("Acme &lt;Store&gt;");
    expect(html).toContain(`href="/l/acme/${shop.id}?s=instagram.com"`);
    expect(html).toContain("Shop &quot;now&quot;");
    expect(html).not.toContain("Secret");
    expect((await get("/l/ACME")).headers.get("location")).toBe("/l/acme");

    await post("/links/page", { handle: "acme", title: "Acme" }, cookie); // unpublish
    expect((await get("/l/acme")).status).toBe(404);
    expect((await get(`/l/acme/${shop.id}`)).status).toBe(404);
    expect((await get("/l/nobody")).status).toBe(404);
  });

  it("counts a click and redirects only to the page's own saved link, never to a URL in the request", async () => {
    const { a, cookie } = await signedIn();
    const b = await signedIn("bo@bravo.io");
    await post("/links/page", { handle: "acme", title: "Acme", published: "1" }, cookie);
    await post("/links/page", { handle: "bravo", title: "Bravo", published: "1" }, b.cookie);
    await post("/links/add", { title: "Shop", url: "https://acme.io/shop" }, cookie);
    await post("/links/add", { title: "Bravo site", url: "https://bravo.io/" }, b.cookie);
    const [shop] = await bio.links(a.id);
    const [bravo] = await bio.links(b.a.id);

    await get("/l/acme", { referer: "https://www.instagram.com/acme/", "x-vercel-ip-country": "in", "x-forwarded-for": "203.0.113.9" });
    const click = await get(`/l/acme/${shop.id}?s=instagram.com&url=https://evil.io&next=https://evil.io`, { "x-forwarded-for": "203.0.113.9" });
    expect(click.status).toBe(302);
    // Tagged for the post-to-sale report, which reads link_<id> back as this bio link.
    expect(click.headers.get("location")).toBe(`https://acme.io/shop?utm_source=instagram&utm_medium=bio&utm_campaign=sw_bio&utm_content=link_${shop.id}`);
    expect(click.headers.get("cache-control")).toBe("no-store");
    // A link that already has its own UTM tags keeps them as written.
    await post("/links/add", { title: "Sale", url: "https://acme.io/sale?utm_source=newsletter&utm_medium=email" }, cookie);
    const sale = (await bio.links(a.id)).find((l) => l.title === "Sale")!;
    // Asked as a bot, so the click counts checked below stay as they are.
    expect((await get(`/l/acme/${sale.id}`, { "user-agent": "Googlebot/2.1" })).headers.get("location")).toBe("https://acme.io/sale?utm_source=newsletter&utm_medium=email");
    // Another page's link under this handle, a made-up id, or a path trick: no redirect.
    expect((await get(`/l/acme/${bravo.id}`)).status).toBe(404);
    expect((await get("/l/acme/AAAAAAAAAAAA")).status).toBe(404);
    expect((await get("/l/acme/https:")).status).toBe(404);

    const rows = await events();
    expect(rows.map((r) => [r.kind, r.link_id, r.referrer, r.device, r.country])).toEqual([
      ["view", null, "instagram.com", "mobile", "IN"],
      ["click", shop.id, "instagram.com", "mobile", null],
    ]);
    // No IP address or user agent is stored anywhere.
    const raw = JSON.stringify(rows);
    expect(raw).not.toContain("203.0.113.9");
    expect(raw).not.toContain("iPhone");
  });

  it("doesn't count bots, link previews or prefetches, and rate limits clicks per visitor", async () => {
    const { a, cookie } = await signedIn();
    await post("/links/page", { handle: "acme", title: "Acme", published: "1" }, cookie);
    await post("/links/add", { title: "Shop", url: "https://acme.io/shop" }, cookie);
    const [shop] = await bio.links(a.id);
    expect((await get("/l/acme", { "user-agent": "facebookexternalhit/1.1" })).status).toBe(200);
    expect((await get(`/l/acme/${shop.id}`, { "user-agent": "Googlebot/2.1" })).status).toBe(302);
    expect((await get("/l/acme", { "sec-purpose": "prefetch" })).status).toBe(200);
    expect(await events()).toHaveLength(0);

    for (let i = 0; i < 15; i++) expect((await get(`/l/acme/${shop.id}`, { "x-forwarded-for": "198.51.100.1" })).status).toBe(302);
    expect((await events()).length).toBe(10);
    await get(`/l/acme/${shop.id}`, { "x-forwarded-for": "198.51.100.2" });
    expect((await events()).length).toBe(11);
  });

  it("shows the counts in the editor", async () => {
    const { a, cookie } = await signedIn();
    await post("/links/page", { handle: "acme", title: "Acme", published: "1" }, cookie);
    await post("/links/add", { title: "Shop", url: "https://acme.io/shop" }, cookie);
    const [shop] = await bio.links(a.id);
    await get("/l/acme", { referer: "https://instagram.com/" });
    await get(`/l/acme/${shop.id}?s=instagram.com`);
    const page = await (await get("/links?days=7", { cookie })).text();
    expect(page).toContain("Visits and clicks");
    expect(page).toMatch(/<b>1<\/b><span>Page views<\/span>/);
    expect(page).toMatch(/<b>1<\/b><span>Link clicks<\/span>/);
    expect(page).toContain("100%");
    expect(page).toContain("instagram.com");
  });
});

describe("bio_* tools", () => {
  async function connect(store: ExternalStore, accountId: string, origin = "https://mcp.example.com") {
    const server = buildServer({ gate: new StoreGate(store, accountId, "Claude", "Set this account's website first."), bio: { store: new BioStore(store), accountId, origin } });
    const [x, y] = InMemoryTransport.createLinkedPair();
    await server.connect(x);
    const client = new Client({ name: "t", version: "1" });
    await client.connect(y);
    return client;
  }
  const out = (r: unknown) => JSON.parse((r as { content: { text: string }[] }).content[0].text);
  const text = (r: unknown) => (r as { content: { text: string }[] }).content[0].text;

  it("reads the page and its stats, behind the account's switch but without needing a website", async () => {
    const db = newDb();
    const store = new ExternalStore(db, new MemoryRedis(), new Sealer(KEY));
    const bio = new BioStore(store);
    const a = (await store.createAccount("a@x.com", { verified: true }))!;
    const client = await connect(store, a.id);

    expect(text(await client.callTool({ name: "bio_page", arguments: {} }))).toMatch(/no link-in-bio page yet/);
    await bio.savePage(a.id, { handle: "acme", title: "Acme", bio: "", avatarUrl: null, theme: "sand", published: true });
    const shop = (await bio.addLink(a.id, "Shop", "https://acme.io/shop")) as { id: string };
    await bio.record({ accountId: a.id, kind: "view", linkId: null, referrer: "instagram.com", device: "mobile", country: "IN" });
    await bio.record({ accountId: a.id, kind: "click", linkId: shop.id, referrer: "instagram.com", device: "mobile", country: "IN" });

    expect(text(await client.callTool({ name: "bio_stats", arguments: {} }))).toMatch(/switched off/);
    await store.setEnabled(a.id, true, a.email);
    expect(out(await client.callTool({ name: "bio_page", arguments: {} }))).toMatchObject({ url: "https://mcp.example.com/l/acme", published: true, links: [{ id: shop.id, text: "Shop", url: "https://acme.io/shop", shown: true }] });
    const s = out(await client.callTool({ name: "bio_stats", arguments: { days: 7 } }));
    expect(s).toMatchObject({ handle: "acme", views: 1, clicks: 1, click_rate_percent: 100 });
    expect(s.links[0]).toMatchObject({ id: shop.id, clicks: 1 });
    const one = out(await client.callTool({ name: "bio_stats", arguments: { link_id: shop.id } }));
    expect(one).toMatchObject({ link: { id: shop.id, clicks: 1 }, page_views: 1 });
    expect((await store.recent(a.id, 20)).filter((e) => e.resource === "link-in-bio" && e.tool === "bio_stats" && e.outcome === "read")).toHaveLength(2);
  });
});
