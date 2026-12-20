import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { newDb as newPgMem } from "pg-mem";
import { hashPassword, makeSession, SESSION_COOKIE } from "../src/dashboard/auth.js";
import { handleDashboard, type Form } from "../src/dashboard/handler.js";
import { SERVICES } from "../src/dashboard/landing.js";
import { privacyPage, readContact } from "../src/dashboard/legal.js";
import { readDashboardConfig, type DashboardConfig } from "../src/external/config.js";
import type { Mailer } from "../src/external/mail.js";
import { MemoryRedis } from "../src/external/redis.js";
import { ExternalStore, Sealer, type Db } from "../src/external/store.js";
import { fromIstInput, isOwner } from "../src/site/admin/routes.js";
import { toolDocs, toolGroups } from "../src/site/catalog.js";
import { htmlToMarkdown, inline, renderMarkdown } from "../src/site/markdown.js";
import { cleanTags, SiteStore, slugify } from "../src/site/store.js";

const SECRET = "s".repeat(40);
const KEY = "a".repeat(64);
const newDb = () => {
  const { Pool } = newPgMem().adapters.createPg();
  return new Pool() as unknown as Db;
};
const newStore = () => new ExternalStore(newDb(), new MemoryRedis(), new Sealer(KEY));

describe("markdown", () => {
  it("escapes HTML and refuses unsafe links", () => {
    const r = renderMarkdown(`## Hello <b>there</b>\n\nA [good](https://x.io/a?b=1&c=2) link, a [bad](javascript:alert(1)) one and <script>alert(1)</script>.\n\n- one **bold**\n- two *em* \`<code>\`\n\n1. first\n2. second\n\n> quoted\n\n\`\`\`\n<raw> & stuff\n\`\`\``);
    expect(r.html).toContain('<h2 id="hello-b-there-b">Hello &lt;b&gt;there&lt;/b&gt;</h2>');
    expect(r.html).toContain('<a href="https://x.io/a?b=1&amp;c=2" rel="noopener">good</a>');
    expect(r.html).not.toContain("javascript:alert(1)\"");
    expect(r.html).not.toContain('href="javascript');
    expect(r.html).not.toContain("<script>");
    expect(r.html).toContain("<ul><li>one <strong>bold</strong></li><li>two <em>em</em> <code>&lt;code&gt;</code></li></ul>");
    expect(r.html).toContain("<ol><li>first</li><li>second</li></ol>");
    expect(r.html).toContain("<blockquote><p>quoted</p></blockquote>");
    expect(r.html).toContain("<pre><code>&lt;raw&gt; &amp; stuff</code></pre>");
    expect(r.headings).toEqual([{ id: "hello-b-there-b", text: "Hello <b>there</b>" }]);
  });

  it("doesn't link protocol-relative addresses, which lead to another site", () => {
    for (const bad of ["//evil.example.com/x", "/\\evil.example.com"]) expect(renderMarkdown(`[x](${bad})`).html, bad).not.toContain("href=");
    expect(renderMarkdown("[ok](/pricing)").html).toContain('href="/pricing"');
    expect(renderMarkdown("a\u00019\u0001b").html).not.toContain("undefined");
  });

  it("takes only plain reply addresses from the contact form, so the Reply link can't add recipients", () => {
    expect(readContact({ message: "Hello there, a question", email: "x?cc=a@evil.io&body=hi@evil.io" }).ok).toBe(false);
    expect(readContact({ message: "Hello there, a question", email: "ana.b+tag@mail.acme.io" }).ok).toBe(true);
  });

  it("leaves snake_case words and attribute quotes alone", () => {
    expect(inline("use ig_profile and \"quotes\"")).toBe("use ig_profile and &quot;quotes&quot;");
    expect(inline('[x](https://a.io/" onmouseover="alert(1))')).not.toContain(' onmouseover="');
  });

  it("turns the built-in privacy policy into Markdown to start editing from", () => {
    const md = htmlToMarkdown(privacyPage({ origin: "https://app.io", legalName: "Acme", contactEmail: "hi@acme.io" }));
    expect(md).toContain("## What we store");
    expect(md).toContain("- **Your account:**");
    expect(md).toContain("[contact form](/contact)");
    expect(md).not.toContain("<");
    expect(md).not.toContain("Privacy policy</h1>");
  });

  it("makes slugs and tags", () => {
    expect(slugify("  Café: 10 Tips for Reels!  ")).toBe("cafe-10-tips-for-reels");
    expect(cleanTags("Instagram, SEO , instagram,, Reels Tips")).toEqual(["instagram", "seo", "reels tips"]);
    expect(fromIstInput("2026-12-21T10:00")).toBe("2026-12-21T04:30:00.000Z");
    expect(fromIstInput("tomorrow")).toBeNull();
  });
});

describe("tool catalog", () => {
  it("lists every registered tool once, grouped like the landing page", async () => {
    const docs = await toolDocs();
    const groups = await toolGroups();
    expect(docs.length).toBeGreaterThan(80);
    expect(groups.flatMap((g) => g.tools.map((t) => t.name)).sort()).toEqual(docs.map((d) => d.name).sort());
    for (const s of SERVICES) for (const t of s.tools) expect(docs.some((d) => d.name === t)).toBe(true);
    const publish = docs.find((d) => d.name === "ig_publish")!;
    expect(publish).toMatchObject({ dryRun: true });
    expect(docs.find((d) => d.name === "keyword_volume")!.paid).toBe(true);
    expect(docs.find((d) => d.name === "gsc_search_analytics")!.readOnly).toBe(true);
  });
});

describe("page layout", () => {
  it("stacks every section: heading and description above the content, never beside it", async () => {
    const { STYLE } = await import("../src/dashboard/pages.js");
    const panelRules = STYLE.split("}").filter((r) => /\.panel\s*\{/.test(r));
    expect(panelRules.length).toBeGreaterThan(0);
    for (const r of panelRules) expect(r).toContain("grid-template-columns:minmax(0,1fr)");
    expect(STYLE).not.toMatch(/\.panel\{grid-template-columns:\d+px/);
  });
});

describe("owner check", () => {
  it("reads OWNER_EMAILS and needs a confirmed email", () => {
    const config = readDashboardConfig({ OWNER_EMAILS: " Boss@Acme.io, , other@acme.io " });
    expect(config.ownerEmails).toEqual(["boss@acme.io", "other@acme.io"]);
    expect(isOwner(config, { email: "boss@acme.io", verified: true })).toBe(true);
    expect(isOwner(config, { email: "boss@acme.io", verified: false })).toBe(false);
    expect(isOwner(config, { email: "ana@acme.io", verified: true })).toBe(false);
    expect(isOwner(readDashboardConfig({}), { email: "boss@acme.io", verified: true })).toBe(false);
  });
});

describe("public site and admin panel", () => {
  let server: Server;
  let origin: string;
  let store: ExternalStore;
  let mail: { to: string; subject: string; text: string }[];
  const mailer: Mailer = { send: async (to, subject, text) => void mail.push({ to, subject, text }) };

  beforeAll(async () => {
    server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      let form: Form | undefined;
      if (req.method === "POST") {
        form = {};
        for (const [k, v] of new URLSearchParams(Buffer.concat(chunks).toString())) form[k] = v;
      }
      const config: DashboardConfig = { publicUrl: origin, sessionSecret: SECRET, google: null, meta: null, secureCookies: false, ownerEmails: ["boss@acme.io"] };
      await handleDashboard(req, res, form, { store, config, mailer });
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
  const post = (path: string, form: Record<string, string>, cookie = "", from = origin) =>
    fetch(origin + path, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", origin: from, ...(cookie ? { cookie } : {}) }, body: new URLSearchParams(form).toString() });
  const account = async (email: string) => {
    const a = (await store.createAccount(email, { verified: true, passwordHash: await hashPassword("a long enough password") }))!;
    return { a, cookie: `${SESSION_COOKIE}=${makeSession(SECRET, a.id, a.sessionVersion)}` };
  };
  const owner = () => account("boss@acme.io");
  const text = async (r: Response | Promise<Response>) => (await r).text();
  const scriptsOtherThanJsonLd = (html: string) => (html.match(/<script(?![^>]*application\/ld\+json)/g) ?? []).length;

  it("serves the public pages with SEO tags and no scripts", async () => {
    for (const path of ["/", "/features", "/pricing", "/about", "/docs", "/docs/mcp", "/blog", "/privacy", "/terms", "/data-deletion", "/contact"]) {
      const res = await get(path);
      expect(res.status, path).toBe(200);
      const html = await res.text();
      expect(html, path).toContain('<link rel="canonical"');
      expect(html, path).toContain('property="og:title"');
      expect(scriptsOtherThanJsonLd(html), path).toBe(0);
      expect(res.headers.get("content-security-policy")).toContain("default-src 'none'");
    }
    const home = await text(get("/"));
    expect(home).toContain('"@type":"SoftwareApplication"');
    expect(home).toContain('"@type":"FAQPage"');
    expect(home).not.toContain("Coming soon"); // every listed feature has shipped
    expect(await text(get("/privacy"))).toContain("Limited Use");
  });

  it("documents every MCP tool, also in llms.txt and llms-full.txt", async () => {
    const docs = await toolDocs();
    const page = await text(get("/docs/mcp"));
    const full = await text(get("/llms-full.txt"));
    for (const d of docs) {
      expect(page).toContain(`id="tool-${d.name}"`);
      expect(full).toContain(`### ${d.name}`);
    }
    expect(page).toContain(`${origin}/mcp`);
    const llms = await get("/llms.txt");
    expect(llms.headers.get("content-type")).toContain("text/plain");
    const body = await llms.text();
    expect(body.startsWith("# SocioWeft\n\n> ")).toBe(true);
    expect(body).toContain(`(${origin}/docs/mcp)`);
    expect(body).toContain("## MCP tool groups");
  });

  it("writes robots.txt, and a sitemap and RSS feed with only live posts", async () => {
    const site = new SiteStore(store);
    const base = { summary: "A short summary.", body: "## Hi\n\nText.", category: "Instagram Tips", tags: ["reels", "growth"], coverUrl: null, seoTitle: null, seoDescription: null, author: "Team" };
    await site.savePost({ ...base, slug: "live-post", title: "Live post", status: "published", publishAt: new Date(Date.now() - 60_000).toISOString() });
    await site.savePost({ ...base, slug: "draft-post", title: "Draft post", status: "draft", publishAt: null });
    await site.savePost({ ...base, slug: "later-post", title: "Later post", status: "published", publishAt: new Date(Date.now() + 86_400_000).toISOString() });
    await site.savePage({ slug: "media-kit", title: "Media kit", description: "", body: "Hello", published: true, updatedBy: "x" });

    const robots = await text(get("/robots.txt"));
    expect(robots).toContain("Disallow: /admin");
    expect(robots).toContain(`Sitemap: ${origin}/sitemap.xml`);
    const map = await text(get("/sitemap.xml"));
    for (const u of ["/blog/live-post", "/blog/category/instagram-tips", "/blog/tag/reels", "/pages/media-kit", "/docs/mcp", "/features"]) expect(map).toContain(`${origin}${u}<`);
    expect(map).not.toContain("draft-post");
    expect(map).not.toContain("later-post");
    const rss = await text(get("/blog/rss.xml"));
    expect(rss).toContain("<title>Live post</title>");
    expect(rss).not.toContain("Later post");

    const blog = await text(get("/blog"));
    expect(blog).toContain("Live post");
    expect(blog).not.toContain("Draft post");
    const post = await text(get("/blog/live-post"));
    expect(post).toContain('"@type":"BlogPosting"');
    expect(post).toContain('<meta property="article:tag" content="reels">');
    expect(post).toContain('<h2 id="hi">Hi</h2>');
    expect((await get("/blog/draft-post")).status).toBe(404);
    expect((await get("/blog/later-post")).status).toBe(404);
    expect(await text(get("/blog/category/instagram-tips"))).toContain("Live post");
    expect(await text(get("/blog/tag/growth"))).toContain("Live post");
    expect((await get("/blog/tag/nothing")).status).toBe(404);
    expect(await text(get("/pages/media-kit"))).toContain("Media kit");
    expect((await get("/pages/privacy")).status).toBe(404);
  });

  it("keeps the admin panel to owners: others see a 404, signed-out visitors go to sign in", async () => {
    expect((await get("/admin")).headers.get("location")).toBe("/login");
    const { cookie } = await account("ana@acme.io");
    expect((await get("/admin", cookie)).status).toBe(404);
    expect((await post("/admin/settings", { siteName: "Hacked" }, cookie)).status).toBe(404);
    const boss = await owner();
    const page = await text(get("/admin", boss.cookie));
    for (const s of ["Overview", "Blog posts", "Pages", "Messages", "Users", "Settings", "Admin log"]) expect(page).toContain(s);
    expect(page).toContain("noindex");
    expect((await post("/admin/settings", { siteName: "X" }, boss.cookie, "https://evil.example")).status).toBe(403);
  });

  it("writes, previews, schedules, publishes and deletes blog posts, and logs each change", async () => {
    const { cookie } = await owner();
    const form = { title: "Ten Reels Ideas", slug: "", summary: "Ideas that work.", body: "## First\n\nDo this.", category: "Instagram", tags: "Reels, Ideas", publishAt: "", coverUrl: "", seoTitle: "", seoDescription: "", author: "" };
    const preview = await post("/admin/posts/save", { ...form, action: "preview" }, cookie);
    expect(await preview.text()).toContain("Preview: not published");
    expect(await new SiteStore(store).posts()).toHaveLength(0);

    const draft = await post("/admin/posts/save", { ...form, action: "draft" }, cookie);
    const loc = draft.headers.get("location")!;
    expect(loc).toMatch(/^\/admin\/posts\/[0-9a-f-]{36}\?n=draft$/);
    const id = loc.split("/")[3].split("?")[0];
    expect((await get("/blog/ten-reels-ideas")).status).toBe(404);

    const sched = await post("/admin/posts/save", { ...form, id, action: "publish", publishAt: "2099-01-01T09:00" }, cookie);
    expect(sched.headers.get("location")).toBe(`/admin/posts/${id}?n=scheduled`);
    expect((await get("/blog/ten-reels-ideas")).status).toBe(404);
    expect(await text(get("/admin/posts", cookie))).toContain("Scheduled");

    const pub = await post("/admin/posts/save", { ...form, id, action: "publish" }, cookie);
    expect(pub.headers.get("location")).toBe(`/admin/posts/${id}?n=scheduled`); // keeps its scheduled time
    await post("/admin/posts/save", { ...form, id, action: "publish", publishAt: "2020-01-01T09:00" }, cookie);
    expect(await text(get("/blog/ten-reels-ideas"))).toContain("Ten Reels Ideas");

    const bad = await post("/admin/posts/save", { ...form, slug: "Not A Slug", action: "draft" }, cookie);
    expect(bad.status).toBe(400);
    const clash = await post("/admin/posts/save", { ...form, title: "Other", action: "draft", slug: "ten-reels-ideas" }, cookie);
    expect(await clash.text()).toContain("Another post already uses");

    expect((await post(`/admin/posts/${id}/delete`, { confirm: "yes" }, cookie)).headers.get("location")).toBe("/admin/posts?n=deleted");
    expect((await get("/blog/ten-reels-ideas")).status).toBe(404);
    const log = await text(get("/admin/log", cookie));
    for (const s of ["post created (draft)", "post scheduled", "post published", "post deleted"]) expect(log).toContain(s);
  });

  it("lets the owner replace built-in page text, add pages and go back to the built-in text", async () => {
    const { cookie } = await owner();
    const edit = await text(get("/admin/pages/privacy", cookie));
    expect(edit).toContain("This is the built-in text");
    expect(edit).toContain("## What we store");
    expect(await text(post("/admin/pages/save", { slug: "privacy", builtin: "1", title: "Privacy", description: "Ours", body: "## Our policy\n\nShort.", published: "1", action: "preview" }, cookie))).toContain('<h2 id="our-policy">');
    expect(await text(get("/privacy"))).toContain("Limited Use"); // preview saved nothing
    await post("/admin/pages/save", { slug: "privacy", builtin: "1", title: "Privacy", description: "Ours", body: "## Our policy\n\nShort.", published: "1", action: "save" }, cookie);
    const priv = await text(get("/privacy"));
    expect(priv).toContain("Our policy");
    expect(priv).not.toContain("Limited Use");
    expect((await post("/admin/pages/privacy/delete", { confirm: "yes" }, cookie)).headers.get("location")).toBe("/admin/pages?n=reset");
    expect(await text(get("/privacy"))).toContain("Limited Use");

    await post("/admin/pages/save", { slug: "press", builtin: "", title: "Press", description: "", body: "Hello press", published: "1", action: "save" }, cookie);
    expect(await text(get("/pages/press"))).toContain("Hello press");
    await post("/admin/pages/save", { slug: "press", builtin: "", title: "Press", description: "", body: "Hello press", action: "save" }, cookie);
    expect((await get("/pages/press")).status).toBe(404); // unpublished
  });

  it("saves contact messages for the admin inbox, still emails them, and lets the owner read and delete them", async () => {
    const sent = await post("/contact", { message: "Do you support YouTube?", email: "visitor@example.com", phone: "" });
    expect(sent.headers.get("location")).toBe("/contact?n=sent");
    expect(mail).toHaveLength(1);
    expect(mail[0].text).toContain("/admin/messages");
    const { cookie } = await owner();
    expect(await text(get("/admin", cookie))).toContain('<span class="count">1</span>');
    const list = await text(get("/admin/messages", cookie));
    const id = list.match(/\/admin\/messages\/([0-9a-f-]{36})/)![1];
    expect(await text(get(`/admin/messages/${id}`, cookie))).toContain("Do you support YouTube?");
    expect(await new SiteStore(store).unreadMessages()).toBe(0);
    await post(`/admin/messages/${id}/delete`, {}, cookie);
    expect(await new SiteStore(store).messages()).toHaveLength(0);
  });

  it("disables and enables accounts: signed out, sign-in refused, MCP off; owners can't be disabled", async () => {
    const { cookie } = await owner();
    const { a, cookie: theirs } = await account("ana@acme.io");
    await store.setEnabled(a.id, true, a.email);
    const users = await text(get("/admin/users", cookie));
    expect(users).toContain("ana@acme.io");
    const bossId = (await store.accountIdByEmail("boss@acme.io"))!;
    expect(users).toContain(`/admin/users/${bossId}`);
    expect(await text(get("/admin/users?q=ana", cookie))).not.toContain(`/admin/users/${bossId}`);

    expect((await post(`/admin/users/${a.id}/disable`, { reason: "spam" }, cookie)).headers.get("location")).toBe(`/admin/users/${a.id}`); // no confirm
    expect((await post(`/admin/users/${a.id}/disable`, { reason: "spam", confirm: "yes" }, cookie)).headers.get("location")).toBe(`/admin/users/${a.id}?n=disabled`);
    expect(await store.enabled(a.id)).toBe(false);
    expect((await get("/settings", theirs)).headers.get("location")).toBe("/login");
    expect((await post("/login", { email: "ana@acme.io", password: "a long enough password" })).headers.get("location")).toBe("/login?e=disabled");
    expect(await text(get(`/admin/users/${a.id}`, cookie))).toContain("spam");

    await post(`/admin/users/${a.id}/enable`, {}, cookie);
    expect((await post("/login", { email: "ana@acme.io", password: "a long enough password" })).headers.get("location")).toBe("/");

    expect((await post(`/admin/users/${bossId}/disable`, { confirm: "yes" }, cookie)).status).toBe(400);
    expect(await text(get("/admin/log", cookie))).toContain("account disabled");
  });

  it("refuses a new page at an address that's taken, instead of overwriting it", async () => {
    const { cookie } = await owner();
    await post("/admin/pages/save", { new: "1", slug: "press", title: "Press", body: "First text", published: "1", action: "save" }, cookie);
    const again = await post("/admin/pages/save", { new: "1", slug: "press", title: "Other", body: "Overwritten?", published: "1", action: "save" }, cookie);
    expect(again.status).toBe(400);
    expect(await text(get("/pages/press"))).toContain("First text");
    expect((await post("/admin/pages/save", { new: "1", slug: "new", title: "New", body: "x", published: "1", action: "save" }, cookie)).status).toBe(400);
  });

  it("refuses every admin action to a signed-in account that isn't an owner", async () => {
    const { a } = await account("ana@acme.io");
    const { cookie: theirs } = await account("eve@other.io");
    await post("/contact", { message: "A message for the owner", email: "visitor@example.com" });
    const [m] = await new SiteStore(store).messages();
    expect((await post(`/admin/users/${a.id}/disable`, { confirm: "yes" }, theirs)).status).toBe(404);
    expect((await post(`/admin/messages/${m.id}/delete`, {}, theirs)).status).toBe(404);
    expect((await post("/admin/pages/save", { new: "1", slug: "x", title: "X", body: "x", published: "1", action: "save" }, theirs)).status).toBe(404);
    expect(await new SiteStore(store).disabled(a.id)).toBe(false);
    expect(await new SiteStore(store).messages()).toHaveLength(1);
  });

  it("an unconfirmed sign-up with the owner's email never becomes the owner's way in", async () => {
    // An attacker signs up with the owner's address and a password of their own.
    await post("/signup", { email: "boss@acme.io", password: "attacker's password!" });
    const id = (await store.accountIdByEmail("boss@acme.io"))!;
    const unconfirmed = `${SESSION_COOKIE}=${makeSession(SECRET, id, (await store.account(id))!.sessionVersion)}`;
    expect((await get("/admin", unconfirmed)).status).not.toBe(200);
    // The real owner signs in with Google, which confirms the address and drops that password.
    await store.verifyByProvider(id);
    expect((await post("/login", { email: "boss@acme.io", password: "attacker's password!" })).headers.get("location")).toBe("/login?e=wrong");
    expect((await get("/admin", unconfirmed)).status).not.toBe(200);
  });

  it("saves site settings that change the public pages", async () => {
    const { cookie } = await owner();
    const base = { siteName: "SocioWeft", tagline: "Grow faster.", announcement: "New: <blog>", pricingNote: "Free for now.", twitter: "", linkedin: "https://www.linkedin.com/company/x", instagram: "", github: "" };
    expect((await post("/admin/settings", { ...base, twitter: "javascript:alert(1)" }, cookie)).status).toBe(400);
    expect((await post("/admin/settings", base, cookie)).headers.get("location")).toBe("/admin/settings?n=settings");
    const home = await text(get("/"));
    expect(home).toContain("<b>SocioWeft</b>");
    expect(home).toContain("New: &lt;blog&gt;");
    expect(home).toContain('href="https://www.linkedin.com/company/x"');
    expect(await text(get("/pricing"))).toContain("Free for now.");
    expect((await text(get("/llms.txt"))).startsWith("# SocioWeft")).toBe(true);
  });
});
