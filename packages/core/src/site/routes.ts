import type { ServerResponse } from "node:http";
import type { Mailer } from "../external/mail.js";
import type { ExternalStore } from "../external/store.js";
import { contactPage, dataDeletionPage, privacyPage, readContact, termsPage, type LegalOpts } from "../dashboard/legal.js";
import { toolGroups } from "./catalog.js";
import { pageHero, siteShell, type SiteCtx } from "./layout.js";
import { aboutPage, blogListPage, docsIndexPage, featuresPage, homePage, mcpDocsPage, notFoundPage, postPage, pricingPage, writtenPage } from "./pages.js";
import { llmsFullTxt, llmsTxt, robotsTxt, rssXml, sitemapXml } from "./seo.js";
import { SiteStore, slugify, validSlug } from "./store.js";

/**
 * The public site's routes (no sign-in): home, features, pricing, about,
 * docs, blog, pages written in the admin panel, the legal pages and the
 * contact form, robots.txt, sitemap.xml, the RSS feed and llms.txt.
 * Returns false for any other route so the app handles it.
 */

/** Built-in pages the owner can replace with their own text in the admin panel. */
export const BUILTIN_PAGES: { slug: string; title: string; note: string }[] = [
  { slug: "about", title: "About", note: "The About page." },
  { slug: "pricing", title: "Pricing", note: "The Pricing page (plans and early-access note)." },
  { slug: "privacy", title: "Privacy policy", note: "Required by Google and Meta for the app's sign-ins." },
  { slug: "terms", title: "Terms of service", note: "Required by Google and Meta for the app's sign-ins." },
  { slug: "data-deletion", title: "Data deletion", note: "Meta's data deletion instructions URL." },
];

/** Public paths for the sitemap. */
export const STATIC_PATHS = ["/", "/features", "/pricing", "/about", "/docs", "/docs/mcp", "/contact", "/privacy", "/terms", "/data-deletion"];

export interface SiteRouteCtx {
  route: string;
  method: string;
  query: URLSearchParams;
  form: Record<string, string>;
  res: ServerResponse;
  store: ExternalStore;
  mailer: Mailer | null;
  origin: string;
  /** The admin app's address (ADMIN_APP_URL), for the link in contact emails. */
  adminUrl?: string | null;
  signedIn: boolean;
  /** True when the visitor has a session cookie (the dashboard is shown at / then). */
  hasSessionCookie: boolean;
  ip: string;
  legal: Omit<LegalOpts, "wrap" | "signedIn">;
  html: (status: number, body: string) => void;
  redirect: (to: string) => void;
}

const TEXT_HEADERS = { "x-content-type-options": "nosniff", "cache-control": "public, max-age=300" };

export async function handleSite(c: SiteRouteCtx): Promise<boolean> {
  const { route, method } = c;
  if (method !== "GET" && method !== "HEAD" && !(method === "POST" && route === "contact")) return false;
  const site = new SiteStore(c.store);
  const settings = await site.settings();
  const ctx: SiteCtx = { origin: c.origin, settings, signedIn: c.signedIn };
  const send = (type: string, body: string) => void c.res.writeHead(200, { "content-type": `${type}; charset=utf-8`, ...TEXT_HEADERS }).end(method === "HEAD" ? undefined : body);
  const override = async (slug: string) => {
    const p = await site.page(slug);
    return p && p.published ? p : null;
  };

  // The legal pages and contact form, in the site's frame.
  const legal: LegalOpts = {
    ...c.legal,
    signedIn: c.signedIn,
    wrap: (path, title, description, body) =>
      siteShell(ctx, {
        path,
        title,
        description,
        main: `${pageHero(path === "/contact" ? "Contact" : "Legal", title, description)}<section class="doc-body"><div class="wrap prose">${body.replace(/^\s*<h1>[\s\S]*?<\/h1>/, "")}</div></section>`,
      }),
  };

  switch (route) {
    case "":
      if (c.hasSessionCookie) return false; // signed in: the dashboard
      c.html(200, homePage(ctx, await site.livePosts()));
      return true;
    case "about": {
      const p = await override("about");
      c.html(200, p ? writtenPage(ctx, "/about", p, { kicker: "About" }) : aboutPage(ctx));
      return true;
    }
    case "pricing": {
      const p = await override("pricing");
      c.html(200, p ? writtenPage(ctx, "/pricing", p, { kicker: "Pricing" }) : pricingPage(ctx));
      return true;
    }
    case "features":
      c.html(200, featuresPage(ctx));
      return true;
    case "docs":
      c.html(200, docsIndexPage(ctx, (await toolGroups()).reduce((n, g) => n + g.tools.length, 0)));
      return true;
    case "docs/mcp":
      c.html(200, mcpDocsPage(ctx, await toolGroups()));
      return true;
    case "privacy":
    case "terms":
    case "data-deletion": {
      const p = await override(route);
      if (p) c.html(200, writtenPage(ctx, `/${route}`, p, { kicker: "Legal" }));
      else c.html(200, route === "privacy" ? privacyPage(legal) : route === "terms" ? termsPage(legal) : dataDeletionPage(legal));
      return true;
    }
    case "contact":
      return contact(c, site, legal);
    case "robots.txt":
      send("text/plain", robotsTxt(c.origin));
      return true;
    case "sitemap.xml": {
      const [posts, pages] = await Promise.all([site.livePosts(), site.pages()]);
      const builtin = new Set(BUILTIN_PAGES.map((b) => b.slug));
      send("application/xml", sitemapXml(c.origin, { posts, pages: pages.filter((p) => p.published && !builtin.has(p.slug)), staticPaths: STATIC_PATHS }));
      return true;
    }
    case "llms.txt":
      send("text/plain", llmsTxt(ctx, await toolGroups(), await site.livePosts()));
      return true;
    case "llms-full.txt":
      send("text/plain", llmsFullTxt(ctx, await toolGroups()));
      return true;
    case "rss.xml":
    case "feed":
    case "blog/feed":
      c.redirect("/blog/rss.xml");
      return true;
    case "blog/rss.xml":
      send("application/rss+xml", rssXml(ctx, await site.livePosts()));
      return true;
    case "blog":
      c.html(200, blogListPage(ctx, { posts: await site.livePosts(), ...(await facets(site)) }));
      return true;
  }

  let m = /^blog\/(category|tag)\/([a-z0-9-]{1,80})$/.exec(route);
  if (m) {
    const kind = m[1] as "category" | "tag";
    const posts = await site.livePosts(kind === "category" ? { category: m[2] } : { tag: m[2] });
    const f = await facets(site);
    const label = (kind === "category" ? f.categories : f.tags).find((x) => slugify(x) === m![2]);
    if (!label) return void c.html(404, notFoundPage(ctx, kind)), true;
    c.html(200, blogListPage(ctx, { posts, ...f, filter: { kind, slug: m[2], label } }));
    return true;
  }
  m = /^blog\/([a-z0-9-]{1,80})$/.exec(route);
  if (m) {
    const all = await site.livePosts();
    const post = all.find((p) => p.slug === m![1]);
    if (!post) return void c.html(404, notFoundPage(ctx, "post")), true;
    const related = all.filter((p) => p.id !== post.id && (p.category === post.category || p.tags.some((t) => post.tags.includes(t))));
    c.html(200, postPage(ctx, post, related));
    return true;
  }
  m = /^pages\/([a-z0-9-]{1,80})$/.exec(route);
  if (m && validSlug(m[1])) {
    const p = await override(m[1]);
    if (!p || BUILTIN_PAGES.some((b) => b.slug === m![1])) return void c.html(404, notFoundPage(ctx)), true;
    c.html(200, writtenPage(ctx, `/pages/${p.slug}`, p));
    return true;
  }
  return false;
}

async function facets(site: SiteStore): Promise<{ categories: string[]; tags: string[] }> {
  const posts = await site.livePosts();
  const count = (xs: string[]) => {
    const n = new Map<string, number>();
    for (const x of xs) n.set(x, (n.get(x) ?? 0) + 1);
    return [...n].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([x]) => x);
  };
  return { categories: count(posts.map((p) => p.category)), tags: count(posts.flatMap((p) => p.tags)).slice(0, 40) };
}

async function contact(c: SiteRouteCtx, site: SiteStore, legal: LegalOpts): Promise<boolean> {
  // Messages are saved for the admin inbox, so the form works even before email is set up.
  const canSend = true;
  if (c.method !== "POST") {
    c.html(200, contactPage(legal, { canSend, sent: c.query.get("n") === "sent" }));
    return true;
  }
  const f = c.form;
  const got = readContact(f);
  const values = { message: f.message, email: f.email, phone: f.phone };
  if (!got.ok) {
    if (got.spam) c.redirect("/contact?n=sent");
    else c.html(400, contactPage(legal, { canSend, error: got.error, values }));
    return true;
  }
  if (!(await c.store.underLimit(`contact:ip:${c.ip}`, 5, 3600)) || !(await c.store.underLimit(`contact:email:${got.email}`, 3, 3600))) {
    c.html(429, contactPage(legal, { canSend, error: "Too many messages. Wait an hour and try again, or email us.", values }));
    return true;
  }
  // Kept for the owner's admin inbox, then emailed when the server can send email.
  await site.addMessage({ email: got.email, phone: got.phone, message: got.message });
  if (c.mailer) {
    const text = `New message from the ${legal.legalName} contact form.\n\nFrom: ${got.email}\nPhone: ${got.phone ?? "not given"}\nSent: ${new Date().toISOString()}\n\n${got.message}\n\nReply to this email to answer ${got.email}. It's also in the admin app under Messages${c.adminUrl ? `: ${c.adminUrl}/messages` : "."}`;
    try {
      await c.mailer.send(legal.contactEmail, `Contact form: ${got.email}`, text, { replyTo: got.email });
    } catch (e) {
      // The message is saved, so the owner still sees it in the admin panel.
      console.error("Could not email a contact message (it is saved in the admin inbox):", e);
    }
  }
  c.redirect("/contact?n=sent");
  return true;
}
