import { firstSentence, type ToolGroup } from "./catalog.js";
import { AREAS, FAQS, featuresIn } from "./features.js";
import type { SiteCtx } from "./layout.js";
import { slugify, type Post, type SitePage } from "./store.js";

/**
 * Machine-readable files: /robots.txt, /sitemap.xml, /blog/rss.xml, and
 * /llms.txt with /llms-full.txt (https://llmstxt.org): a plain summary of
 * the site for AI assistants, the second with every MCP tool from the
 * registry.
 */

const xml = (v: unknown) => String(v ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[ch]!);

/** Paths that are signed-in app pages or machine endpoints, never for search engines. */
export const PRIVATE_PATHS = ["/admin", "/api/", "/settings", "/mcp-access", "/automation", "/authorize", "/token", "/register", "/login/google", "/connect/", "/verify", "/reset"];

export function robotsTxt(origin: string): string {
  return `User-agent: *\nAllow: /\n${PRIVATE_PATHS.map((p) => `Disallow: ${p}`).join("\n")}\n\nSitemap: ${origin}/sitemap.xml\n`;
}

export interface SitemapInput {
  posts: Post[];
  pages: SitePage[];
  /** Built-in public paths, e.g. /features. */
  staticPaths: string[];
}

export function sitemapXml(origin: string, s: SitemapInput): string {
  const urls: { loc: string; lastmod?: string }[] = s.staticPaths.map((p) => ({ loc: `${origin}${p}` }));
  const newest = s.posts[0]?.updatedAt;
  if (newest) urls.push({ loc: `${origin}/blog`, lastmod: newest });
  for (const p of s.posts) urls.push({ loc: `${origin}/blog/${p.slug}`, lastmod: p.updatedAt });
  const cats = [...new Set(s.posts.map((p) => slugify(p.category)))];
  const tags = [...new Set(s.posts.flatMap((p) => p.tags.map(slugify)))];
  for (const c of cats) urls.push({ loc: `${origin}/blog/category/${c}` });
  for (const t of tags) urls.push({ loc: `${origin}/blog/tag/${t}` });
  for (const p of s.pages) urls.push({ loc: `${origin}/pages/${p.slug}`, lastmod: p.updatedAt });
  const seen = new Set<string>();
  const body = urls
    .filter((u) => !seen.has(u.loc) && seen.add(u.loc))
    .map((u) => `<url><loc>${xml(u.loc)}</loc>${u.lastmod ? `<lastmod>${xml(u.lastmod.slice(0, 10))}</lastmod>` : ""}</url>`)
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${body}\n</urlset>\n`;
}

export function rssXml(c: SiteCtx, posts: Post[]): string {
  const items = posts
    .slice(0, 30)
    .map(
      (p) =>
        `<item><title>${xml(p.title)}</title><link>${xml(`${c.origin}/blog/${p.slug}`)}</link><guid isPermaLink="true">${xml(`${c.origin}/blog/${p.slug}`)}</guid><pubDate>${new Date(p.publishAt ?? p.createdAt).toUTCString()}</pubDate><category>${xml(p.category)}</category><description>${xml(p.summary)}</description></item>`,
    )
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom"><channel>
<title>${xml(c.settings.siteName)} blog</title><link>${xml(`${c.origin}/blog`)}</link><description>${xml(c.settings.tagline)}</description><language>en</language>
<atom:link href="${xml(`${c.origin}/blog/rss.xml`)}" rel="self" type="application/rss+xml"/>
${items}
</channel></rss>\n`;
}

const md = (s: string) => s.replace(/\s+/g, " ").trim();

export function llmsTxt(c: SiteCtx, groups: ToolGroup[], posts: Post[]): string {
  const o = c.origin;
  const total = groups.reduce((n, g) => n + g.tools.length, 0);
  const lines = [
    `# ${c.settings.siteName}`,
    "",
    `> ${md(c.settings.tagline)} A web app for Instagram and search: post scheduling, an Instagram inbox, comment-to-DM automation, search and website reports, and an MCP server so Claude and other AI assistants can use the account's own connected data (${total} tools).`,
    "",
    "Each account connects its own Instagram (with Meta ads), Google Search Console, Google Analytics, Bing Webmaster Tools, Microsoft Clarity, PageSpeed and DataForSEO. Google access is read only. Tools that post, reply, send messages, submit URLs or change ads default to a dry run and need the user's yes; paid DataForSEO lookups use the account's own balance.",
    "",
    "## Docs",
    `- [Connect Claude with MCP](${o}/docs/mcp): server address ${o}/mcp, OAuth sign-in, safety rules and every tool with its arguments`,
    `- [Full tool list for AI assistants](${o}/llms-full.txt): every MCP tool and what it does, as plain text`,
    `- [Features](${o}/features): what the app does, by area`,
    `- [Pricing](${o}/pricing): plans for individuals and agencies`,
    "",
    "## Features",
    ...AREAS.flatMap((a) => featuresIn(a.id).map((f) => `- ${f.title}${f.live ? "" : " (coming soon)"}: ${md(f.outcome)}`)),
    "",
    "## MCP tool groups",
    ...groups.map((g) => `- [${g.name}](${o}/docs/mcp#${slugify(g.name)}): ${g.tools.length} tools. ${md(g.summary)}`),
  ];
  if (posts.length) lines.push("", "## Blog", ...posts.slice(0, 20).map((p) => `- [${p.title}](${o}/blog/${p.slug}): ${md(p.summary)}`));
  lines.push(
    "",
    "## Optional",
    `- [About](${o}/about)`,
    `- [Privacy policy](${o}/privacy)`,
    `- [Terms of service](${o}/terms)`,
    `- [Data deletion](${o}/data-deletion)`,
    `- [Contact](${o}/contact)`,
  );
  return `${lines.join("\n")}\n`;
}

export function llmsFullTxt(c: SiteCtx, groups: ToolGroup[]): string {
  const o = c.origin;
  const total = groups.reduce((n, g) => n + g.tools.length, 0);
  const out = [
    `# ${c.settings.siteName}: MCP server and tools`,
    "",
    `> ${md(c.settings.tagline)} This file lists every MCP tool the server at ${o}/mcp offers (${total} tools), read from the server's own tool registry.`,
    "",
    "## Connecting",
    `- Add ${o}/mcp as a custom connector in Claude (Settings > Connectors). The client signs in with OAuth 2.1 (PKCE S256); discovery at ${o}/.well-known/oauth-protected-resource/mcp.`,
    "- Scripts can use a connector token from the account's MCP page as `Authorization: Bearer <token>`.",
    "- The account must turn MCP access on (it starts off) and set its website; tools run only on that account's own connections.",
    "",
    "## Rules for AI assistants",
    "- Read-only tools change nothing. Google Search Console and Analytics access is read only.",
    "- Tools with a `dry_run` argument default to `dry_run: true`. Show the user exactly what would happen and send `dry_run: false` only after they agree.",
    "- Paid tools charge the account's own DataForSEO balance and return `cost_usd`. Prefer free tools first and keep lists short.",
    "- Meta ads are always created paused. Turning anything on or raising a budget spends money: state the amount and wait for the user's yes.",
    "",
  ];
  for (const g of groups) {
    out.push(`## ${g.name}`, "", md(g.summary), "");
    for (const t of g.tools) {
      const flags = [t.readOnly && !t.paid ? "read only" : "", t.dryRun ? "dry run first" : "", t.paid ? "paid" : ""].filter(Boolean).join(", ");
      out.push(`### ${t.name}${t.title && t.title !== t.name ? `: ${t.title}` : ""}`, "", md(t.description) || firstSentence(t.title), "");
      if (flags) out.push(`Access: ${flags}.`, "");
      if (t.args.length) out.push("Arguments:", ...t.args.map((a) => `- \`${a.name}\`${a.required ? " (required)" : ""}: ${md(a.description) || "no description"}`), "");
    }
  }
  out.push("## Frequently asked questions", "", ...FAQS.flatMap((f) => [`### ${f.q}`, "", f.a, ""]));
  return `${out.join("\n")}\n`;
}
