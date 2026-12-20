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
import { isOwner } from "../src/site/owner.js";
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

describe("public site", () => {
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

  it("saves contact messages for the admin app's inbox and still emails them", async () => {
    const sent = await post("/contact", { message: "Do you support YouTube?", email: "visitor@example.com", phone: "" });
    expect(sent.headers.get("location")).toBe("/contact?n=sent");
    expect(mail).toHaveLength(1);
    expect(mail[0].text).toContain("in the admin app under Messages");
    const [m] = await new SiteStore(store).messages();
    expect(m.message).toBe("Do you support YouTube?");
  });

  it("has no admin panel of its own: /admin is a 404 unless an owner is sent to ADMIN_APP_URL", async () => {
    expect((await get("/admin")).headers.get("location")).toBe("/login");
    const boss = await owner();
    // This server has no ADMIN_APP_URL, so there's nowhere to send the owner.
    expect((await get("/admin", boss.cookie)).status).toBe(404);
  });
});
