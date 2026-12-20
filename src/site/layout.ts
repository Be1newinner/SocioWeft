import { LOGO_MARK } from "../dashboard/brand.js";
import { esc, STYLE } from "../dashboard/pages.js";
import type { SiteSettings } from "./store.js";

/**
 * The public site's frame: header with the main menu, footer with every
 * page, and the <head> with SEO, Open Graph and JSON-LD. Same rules as the
 * app's other pages: no scripts (the mobile menu is a <details>), inline CSS,
 * system fonts and inline SVG; JSON-LD is a data block, which the CSP doesn't
 * run.
 */

export interface SiteCtx {
  /** The app's own origin, for canonical links and absolute URLs. */
  origin: string;
  settings: SiteSettings;
  signedIn: boolean;
}

export interface ShellOpts {
  path: string;
  title: string;
  description: string;
  main: string;
  /** schema.org objects, each written as its own JSON-LD block. */
  jsonLd?: Record<string, unknown>[];
  ogType?: "website" | "article";
  ogImage?: string | null;
  /** For pages that shouldn't be in search results. */
  noindex?: boolean;
  /** Extra <head> tags (trusted HTML), e.g. an article's dates. */
  head?: string;
  /** Wraps main in the narrow reading column. */
  doc?: boolean;
}

export const NAV = [
  { href: "/features", label: "Features" },
  { href: "/pricing", label: "Pricing" },
  { href: "/docs", label: "Docs" },
  { href: "/blog", label: "Blog" },
  { href: "/about", label: "About" },
];

export const ICON = {
  arrow: `<svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 8h10M9 4l4 4-4 4" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  check: `<svg width="18" height="18" viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10" r="9" fill="currentColor" opacity=".14"/><path d="M6 10.3l2.6 2.5L14 7.4" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  menu: `<svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true"><path d="M3 6h14M3 10h14M3 14h14" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>`,
};

/** A JSON-LD block. `<` is escaped so text can't close the script element. */
export const jsonLd = (o: Record<string, unknown>) => `<script type="application/ld+json">${JSON.stringify(o).replace(/</g, "\\u003c")}</script>`;

/** Only https links, for the owner's social profile settings. */
export const httpsOnly = (u: string) => (/^https:\/\/[^\s<>"']+$/i.test(u.trim()) ? u.trim() : null);

export function siteBrand(name: string, href = "/") {
  return `<a class="brand" href="${href}"><img src="${LOGO_MARK}" alt="" width="37" height="26"><b>${esc(name)}</b></a>`;
}

export function siteShell(c: SiteCtx, o: ShellOpts): string {
  const s = c.settings;
  const canonical = `${c.origin}${o.path === "/" ? "/" : o.path}`;
  const fullTitle = o.path === "/" ? o.title : `${o.title} · ${s.siteName}`;
  const current = (href: string) => (o.path === href || (href !== "/" && o.path.startsWith(`${href}/`)) ? ' aria-current="page"' : "");
  const links = NAV.map((n) => `<a class="link" href="${n.href}"${current(n.href)}>${n.label}</a>`).join("");
  const auth = c.signedIn ? `<a class="btn primary" href="/">Dashboard</a>` : `<a class="btn ghost" href="/login">Sign in</a><a class="btn primary" href="/signup">Get started</a>`;
  const top = `${s.announcement ? `<div class="s-note">${esc(s.announcement)}</div>` : ""}<header class="s-top"><div class="wrap">${siteBrand(s.siteName)}
    <nav class="s-nav" aria-label="Main">${links}</nav>
    <div class="s-auth">${auth}</div>
    <details class="s-menu"><summary aria-label="Menu">${ICON.menu}</summary><nav aria-label="Menu">${links}${c.signedIn ? `<a class="link" href="/">Dashboard</a>` : `<a class="link" href="/login">Sign in</a><a class="link" href="/signup">Get started</a>`}</nav></details>
  </div></header>`;
  const social = [
    ["X", s.twitter],
    ["LinkedIn", s.linkedin],
    ["Instagram", s.instagram],
    ["GitHub", s.github],
  ]
    .map(([label, url]) => [label, httpsOnly(url)] as const)
    .filter(([, url]) => url)
    .map(([label, url]) => `<a href="${esc(url)}" rel="noopener me">${label}</a>`)
    .join("");
  const col = (title: string, items: [string, string][]) => `<div><h2>${title}</h2><ul>${items.map(([href, label]) => `<li><a href="${href}">${label}</a></li>`).join("")}</ul></div>`;
  const foot = `<footer class="s-foot"><div class="wrap">
    <div class="s-foot-brand">${siteBrand(s.siteName)}<p>${esc(s.tagline)}</p>${social ? `<p class="s-social">${social}</p>` : ""}</div>
    <div class="s-cols">
      ${col("Product", [["/features", "Features"], ["/pricing", "Pricing"], ["/#how", "How it works"], [c.signedIn ? "/" : "/signup", c.signedIn ? "Dashboard" : "Create an account"]])}
      ${col("Resources", [["/docs/mcp", "MCP docs"], ["/blog", "Blog"], ["/blog/rss.xml", "RSS feed"], ["/llms.txt", "llms.txt"], ["/sitemap.xml", "Sitemap"]])}
      ${col("Company", [["/about", "About"], ["/contact", "Contact"], ["https://www.shipsar.com", "shipsar.com"]])}
      ${col("Legal", [["/privacy", "Privacy policy"], ["/terms", "Terms of service"], ["/data-deletion", "Data deletion"]])}
    </div>
    <p class="s-copy">© ${new Date().getFullYear()} ${esc(s.siteName)}. Instagram, Google, Bing and Claude are trademarks of their owners; this site isn't affiliated with them.</p>
  </div></footer>`;
  const og = [
    `<meta property="og:type" content="${o.ogType ?? "website"}">`,
    `<meta property="og:site_name" content="${esc(s.siteName)}">`,
    `<meta property="og:title" content="${esc(o.title)}">`,
    `<meta property="og:description" content="${esc(o.description)}">`,
    `<meta property="og:url" content="${esc(canonical)}">`,
    o.ogImage ? `<meta property="og:image" content="${esc(o.ogImage)}">` : "",
    `<meta name="twitter:card" content="${o.ogImage ? "summary_large_image" : "summary"}">`,
    `<meta name="twitter:title" content="${esc(o.title)}"><meta name="twitter:description" content="${esc(o.description)}">`,
  ].join("");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(fullTitle)}</title><meta name="description" content="${esc(o.description)}"><link rel="canonical" href="${esc(canonical)}">${o.noindex ? `<meta name="robots" content="noindex">` : ""}
${og}<link rel="alternate" type="application/rss+xml" title="${esc(s.siteName)} blog" href="/blog/rss.xml">
<meta name="color-scheme" content="light dark"><meta name="theme-color" content="#14213d"><link rel="icon" href="${LOGO_MARK}">${o.head ?? ""}
<style>${STYLE}${SITE_STYLE}</style>${(o.jsonLd ?? []).map(jsonLd).join("")}</head><body class="site">${top}<main id="main"${o.doc ? ' class="s-doc"' : ""}>${o.main}</main>${foot}</body></html>`;
}

/** Page heading band for inner pages. */
export const pageHero = (kicker: string, title: string, lead: string, extra = "") =>
  `<section class="s-hero s-hero-sm"><div class="wrap"><span class="kicker">${esc(kicker)}</span><h1>${esc(title)}</h1><p class="lead">${esc(lead)}</p>${extra}</div></section>`;

export const SITE_STYLE = `
.site{background:var(--ground)}
.s-note{background:var(--coral);color:var(--on-coral);text-align:center;font-size:14px;font-weight:700;padding:8px 20px}
.s-top{position:sticky;top:0;z-index:5;background:color-mix(in srgb,var(--mast) 94%,transparent);backdrop-filter:saturate(1.4) blur(10px);color:var(--mast-fg);border-bottom:1px solid var(--mast-line)}
.s-top .wrap{display:flex;align-items:center;gap:16px;min-height:64px}
.s-top .brand{margin-right:auto}
.s-nav{display:none;align-items:center;gap:2px}
.s-nav a.link,.s-menu a.link{color:var(--mast-soft);text-decoration:none;font-size:14.5px;font-weight:600;padding:8px 12px;border-radius:var(--r-sm)}
.s-nav a.link:hover,.s-nav a[aria-current]{color:var(--mast-fg);background:color-mix(in srgb,var(--mast-fg) 8%,transparent)}
.s-auth{display:flex;gap:8px}
.s-top .btn{min-height:38px;padding:7px 14px}
.s-top .btn.ghost{background:transparent;color:var(--mast-fg);border-color:var(--mast-line)}
.s-menu{position:relative}
.s-menu summary{list-style:none;cursor:pointer;display:grid;place-items:center;width:40px;height:40px;border-radius:var(--r-sm);border:1px solid var(--mast-line)}
.s-menu summary::-webkit-details-marker{display:none}
.s-menu nav{position:absolute;right:0;top:48px;background:var(--mast-2);border:1px solid var(--mast-line);border-radius:var(--r-md);padding:8px;display:grid;min-width:200px;box-shadow:0 20px 40px -20px rgba(0,0,0,.6)}
@media (max-width:599px){.s-auth .btn.ghost{display:none}}
@media (min-width:900px){.s-nav{display:flex}.s-menu{display:none}}

.kicker{font-size:13px;font-weight:800;letter-spacing:.06em;text-transform:uppercase;color:var(--coral)}
.lead{font-size:clamp(16px,1.6vw,19px);line-height:1.6}
.s-hero{background:var(--mast);color:var(--mast-fg);position:relative;overflow:hidden}
.s-hero::before{content:"";position:absolute;inset:0;background:radial-gradient(60% 70% at 85% 0%,color-mix(in srgb,var(--coral) 20%,transparent),transparent 70%),radial-gradient(50% 60% at 0% 100%,color-mix(in srgb,#9d8cff 16%,transparent),transparent 70%);pointer-events:none}
.s-hero .wrap{position:relative;padding-top:56px;padding-bottom:64px}
.s-hero h1{font-size:clamp(36px,6vw,64px);line-height:1.02;letter-spacing:-.035em;margin:16px 0 18px;max-width:16ch}
.s-hero h1 em{font-style:normal;color:var(--coral)}
.s-hero .lead{color:var(--mast-soft);max-width:58ch}
.s-hero-sm .wrap{padding-top:48px;padding-bottom:48px}
.s-hero-sm h1{font-size:clamp(32px,4.6vw,48px)}
.s-hero .btn.ghost{background:transparent;color:var(--mast-fg);border-color:var(--mast-line)}
.ctas{display:flex;flex-wrap:wrap;gap:12px;margin-top:28px}
.ctas .btn{min-height:48px;padding:12px 20px;font-size:15px}
.fine{margin-top:16px;font-size:13.5px;color:var(--mast-soft)}
.home-hero .wrap{display:grid;gap:40px}
@media (min-width:980px){.home-hero .wrap{grid-template-columns:minmax(0,1.05fr) minmax(0,.95fr);align-items:center;padding-top:88px;padding-bottom:96px}}

.mock{background:var(--mast-2);border:1px solid var(--mast-line);border-radius:20px;padding:18px;display:grid;gap:12px;box-shadow:0 30px 60px -30px rgba(0,0,0,.6)}
.mock-head{display:flex;justify-content:space-between;align-items:center;font-size:12.5px;color:var(--mast-soft);font-weight:700}
.mock-row{display:flex;align-items:center;gap:12px;padding:12px;border-radius:12px;background:color-mix(in srgb,var(--mast-fg) 5%,transparent);border:1px solid var(--mast-line);font-size:14px}
.mock-row b{display:block;font-size:14px}.mock-row small{display:block;color:var(--mast-soft);font-size:12.5px}
.mock-row .dot{width:34px;height:34px;border-radius:10px;flex:none;display:grid;place-items:center;font-weight:800;color:#14213d}
.mock-row .tag{margin-left:auto}
.mock-note{font-size:11.5px;color:var(--mast-soft);text-align:center}

.sec{padding:80px 0;scroll-margin-top:64px}
.sec.alt{background:var(--surface);border-top:1px solid var(--line);border-bottom:1px solid var(--line)}
.sec-head{display:grid;gap:12px;margin-bottom:40px;max-width:720px}
.sec-head.center{margin-left:auto;margin-right:auto;text-align:center;justify-items:center}
.sec h2{font-size:clamp(28px,4vw,42px);letter-spacing:-.03em}
.sec-head p{font-size:17px;color:var(--ink-soft);line-height:1.6}

.outcomes{list-style:none;margin:0;padding:0;display:grid;gap:14px;grid-template-columns:minmax(0,1fr)}
@media (min-width:640px){.outcomes{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media (min-width:1040px){.outcomes{grid-template-columns:repeat(4,minmax(0,1fr))}}
.outcomes li{background:var(--surface);border:1px solid var(--line);border-radius:var(--r-lg);padding:22px;display:grid;gap:8px;align-content:start}
.outcomes .ic{width:40px;height:40px;border-radius:12px;display:grid;place-items:center;background:color-mix(in srgb,var(--coral) 14%,transparent);color:var(--coral)}
.outcomes b{font-size:17px}.outcomes span{color:var(--ink-soft);font-size:14.5px}

.area{display:grid;gap:28px;padding:56px 0;border-top:1px solid var(--line);scroll-margin-top:64px}
.area:first-child{border-top:0;padding-top:0}
@media (min-width:960px){.area{grid-template-columns:minmax(0,.9fr) minmax(0,1.1fr);gap:48px}}
.area-head{display:grid;gap:12px;align-content:start}
.area-head h3{font-size:clamp(24px,3vw,32px);letter-spacing:-.025em}
.area-head p{color:var(--ink-soft);font-size:16px}
.feats{display:grid;gap:12px;grid-template-columns:minmax(0,1fr)}
@media (min-width:640px){.feats{grid-template-columns:repeat(2,minmax(0,1fr))}}
.feat{background:var(--surface);border:1px solid var(--line);border-radius:var(--r-lg);padding:20px;display:grid;gap:8px;align-content:start}
.sec.alt .feat{background:var(--ground)}
.feat h4{margin:0;font-size:16.5px;display:flex;flex-wrap:wrap;gap:8px;align-items:center;justify-content:space-between}
.feat p{color:var(--ink-soft);font-size:14.5px}
.feat ul{margin:4px 0 0;padding:0;list-style:none;display:grid;gap:6px;font-size:14px}
.feat li{display:flex;gap:8px;align-items:flex-start}.feat li svg{color:var(--good);flex:none;margin-top:2px}

.steps3{list-style:none;margin:0;padding:0;display:grid;gap:14px;counter-reset:s}
@media (min-width:900px){.steps3{grid-template-columns:repeat(3,minmax(0,1fr))}}
.steps3 li{counter-increment:s;background:var(--surface);border:1px solid var(--line);border-radius:var(--r-lg);padding:24px;display:grid;gap:8px;align-content:start}
.steps3 li::before{content:counter(s);display:grid;place-items:center;width:40px;height:40px;border-radius:12px;background:var(--ink);color:var(--ground);font-weight:800}
.steps3 b{font-size:17px}.steps3 span{color:var(--ink-soft);font-size:14.5px}

.plans{display:grid;gap:16px;grid-template-columns:minmax(0,1fr)}
@media (min-width:860px){.plans{grid-template-columns:repeat(2,minmax(0,1fr))}}
.plan{background:var(--surface);border:1px solid var(--line);border-radius:20px;padding:28px;display:grid;gap:14px;align-content:start}
.plan.pick{border:2px solid var(--coral)}
.plan .n{font-size:13px;font-weight:800;letter-spacing:.06em;text-transform:uppercase;color:var(--coral)}
.plan h3{font-size:24px}.plan .price{font-size:32px;font-weight:800;letter-spacing:-.03em}
.plan .price small{font-size:14px;font-weight:600;color:var(--ink-soft);letter-spacing:0}
.plan p{color:var(--ink-soft)}
.plan ul{margin:0;padding:0;list-style:none;display:grid;gap:8px;font-size:14.5px}
.plan li{display:flex;gap:8px}.plan li svg{color:var(--good);flex:none;margin-top:2px}

.trust{display:grid;gap:12px;grid-template-columns:minmax(0,1fr)}
@media (min-width:640px){.trust{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media (min-width:1040px){.trust{grid-template-columns:repeat(3,minmax(0,1fr))}}
.trust div{display:grid;grid-template-columns:20px minmax(0,1fr);gap:4px 12px;padding:18px;border:1px solid var(--line);border-radius:var(--r-lg);background:var(--surface)}
.trust svg{color:var(--good);grid-row:span 2}
.trust b{font-size:15px}.trust span{font-size:14px;color:var(--ink-soft)}

.faq{max-width:800px;display:grid;gap:10px}
.faq details{background:var(--surface);border:1px solid var(--line);border-radius:var(--r-md);padding:0 18px}
.faq summary{cursor:pointer;font-weight:700;font-size:16px;padding:16px 0;list-style-position:outside}
.faq details p{padding:0 0 16px;color:var(--ink-soft)}

.closer{background:var(--mast);color:var(--mast-fg);border-radius:24px;padding:clamp(28px,5vw,56px);text-align:center;display:grid;gap:14px;justify-items:center}
.closer h2{color:var(--mast-fg);max-width:22ch}
.closer p{color:var(--mast-soft);max-width:54ch;font-size:17px}
.closer .btn.ghost{background:transparent;color:var(--mast-fg);border-color:var(--mast-line)}
.soon{background:var(--warn-bg);color:var(--warn)}

.s-doc .wrap{max-width:800px}
.prose{font-size:16.5px;line-height:1.7}
.prose h2{font-size:24px;margin:36px 0 12px;scroll-margin-top:80px}
.prose h3{font-size:19px;margin:28px 0 10px}.prose h4{font-size:16.5px;margin:24px 0 8px}
.prose p,.prose ul,.prose ol,.prose blockquote,.prose pre{margin:0 0 16px}
.prose ul,.prose ol{padding-left:24px}.prose li+li{margin-top:6px}
.prose blockquote{border-left:3px solid var(--coral);padding:4px 0 4px 16px;color:var(--ink-soft)}
.prose pre{background:var(--mast);color:var(--mast-fg);border-radius:var(--r-md);padding:14px 16px;overflow-x:auto;font-size:13.5px}
.prose pre code{color:inherit;word-break:normal;white-space:pre}
.prose code{background:var(--sand);padding:1px 5px;border-radius:4px}
.prose hr{border:0;border-top:1px solid var(--line);margin:28px 0}
.prose table{margin:12px 0 18px}
.doc-body{padding:40px 0 72px}
.doc-body .updated{color:var(--ink-soft);font-size:14px;margin-bottom:24px}
.doc-body .card{background:var(--surface);border:1px solid var(--line);border-radius:var(--r-lg);padding:22px;display:grid;gap:16px;margin-top:8px}
.doc-body textarea{font:inherit;font-size:15px;padding:10px 12px;min-height:160px;border-radius:var(--r-sm);border:1px solid var(--line-strong);background:var(--surface);color:var(--ink);width:100%;resize:vertical}
.doc-body .trap{position:absolute;left:-10000px;width:1px;height:1px;overflow:hidden}

.posts{display:grid;gap:16px;grid-template-columns:minmax(0,1fr)}
@media (min-width:760px){.posts{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media (min-width:1100px){.posts{grid-template-columns:repeat(3,minmax(0,1fr))}}
.post-card{background:var(--surface);border:1px solid var(--line);border-radius:var(--r-lg);padding:22px;display:grid;gap:10px;align-content:start}
.post-card h2,.post-card h3{font-size:19px;letter-spacing:-.015em}
.post-card h2 a,.post-card h3 a{color:inherit;text-decoration:none}.post-card h2 a:hover,.post-card h3 a:hover{text-decoration:underline}
.post-card p{color:var(--ink-soft);font-size:14.5px}
.meta{display:flex;flex-wrap:wrap;gap:6px 14px;font-size:13px;color:var(--ink-soft)}
.meta a{color:inherit}
.pills{display:flex;flex-wrap:wrap;gap:6px}
.pill{display:inline-flex;font-size:12.5px;font-weight:700;padding:4px 10px;border-radius:999px;background:var(--sand);color:var(--ink);text-decoration:none}
.pill[aria-current]{background:var(--coral);color:var(--on-coral)}
.crumbs{font-size:13.5px;color:var(--mast-soft);display:flex;flex-wrap:wrap;gap:6px}
.crumbs a{color:inherit}
.toc{background:var(--surface);border:1px solid var(--line);border-radius:var(--r-md);padding:14px 18px;margin:0 0 28px;font-size:14.5px}
.toc ul{margin:6px 0 0;padding-left:18px}

.tool-group{padding:28px 0;border-top:1px solid var(--line);scroll-margin-top:80px}
.tool-group h2{font-size:22px}
.tool-group>p{color:var(--ink-soft);margin:6px 0 14px}
.tool{border:1px solid var(--line);border-radius:var(--r-md);background:var(--surface);padding:14px 16px;display:grid;gap:6px;margin-top:10px}
.tool h3{display:flex;flex-wrap:wrap;gap:8px;align-items:center;font-size:15px}
.tool h3 code{font-size:13.5px;background:var(--sand);padding:2px 7px;border-radius:5px;word-break:normal}
.tool p{font-size:14.5px;color:var(--ink-soft)}
.tool details{font-size:13.5px}
.tool details summary{cursor:pointer;color:var(--link);font-weight:600}
.tool dl{margin:8px 0 0;display:grid;grid-template-columns:minmax(120px,auto) minmax(0,1fr);gap:4px 14px}
.tool dt{font-family:var(--mono);font-size:12.5px}.tool dd{margin:0;color:var(--ink-soft)}
.codebox{background:var(--mast);color:var(--mast-fg);border-radius:var(--r-md);padding:14px 16px;font-family:var(--mono);font-size:13.5px;overflow-x:auto;white-space:pre;margin:0 0 16px}

.s-foot{background:var(--surface);border-top:1px solid var(--line);padding:48px 0 32px;font-size:14px;color:var(--ink-soft)}
.s-foot .wrap{display:grid;gap:28px}
@media (min-width:900px){.s-foot .wrap{grid-template-columns:minmax(0,1fr) minmax(0,2fr)}}
.s-foot-brand{display:grid;gap:10px;align-content:start}.s-foot-brand .brand{color:var(--ink)}
.s-social{display:flex;flex-wrap:wrap;gap:12px}
.s-cols{display:grid;gap:20px;grid-template-columns:repeat(2,minmax(0,1fr))}
@media (min-width:640px){.s-cols{grid-template-columns:repeat(4,minmax(0,1fr))}}
.s-cols h2{font-size:13px;font-weight:800;letter-spacing:.06em;text-transform:uppercase;color:var(--ink);margin-bottom:10px}
.s-cols ul{list-style:none;margin:0;padding:0;display:grid;gap:8px}
.s-foot a{color:var(--ink-soft);text-decoration:none;font-weight:600}.s-foot a:hover{color:var(--ink)}
.s-copy{grid-column:1/-1;border-top:1px solid var(--line);padding-top:18px;font-size:12.5px}
`;
