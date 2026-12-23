import type { SeoConfig } from "./config.js";
import { readPage, sitemapLocs, type PageFacts } from "./html.js";
import type { SeoHttp } from "./http.js";

export const AUDIT_USER_AGENT = "SocioWeftSiteAudit/1.0 (+https://www.shipsar.com; SocioWeft)";

export interface AuditOptions {
  maxPages: number;
  /** Only sitemap URLs whose path starts with this. */
  pathPrefix?: string;
  /** Audit these pages instead of the sitemap. */
  urls?: string[];
  checkLinks: boolean;
  maxLinkChecks: number;
  includePages: boolean;
  /** Stop starting new fetches after this long, so the call ends inside Vercel's 60 seconds. */
  timeBudgetMs: number;
  concurrency: number;
  /** Pages with fewer words of main content than this count as thin. */
  thinWords: number;
}

export const AUDIT_DEFAULTS: AuditOptions = { maxPages: 50, checkLinks: true, maxLinkChecks: 150, includePages: false, timeBudgetMs: 45_000, concurrency: 6, thinWords: 300 };

/** Plain-language names for each kind of issue, in the order the report lists them. */
export const ISSUE_LABELS: Record<string, string> = {
  fetch_failed: "Page could not be fetched",
  not_200: "Page doesn't answer 200",
  sitemap_url_redirects: "Sitemap lists a URL that redirects",
  noindex: "Page is set to noindex",
  missing_title: "No <title>",
  multiple_titles: "More than one <title>",
  duplicate_title: "Title used on more than one page",
  title_too_long: "Title over 60 characters (Google cuts it)",
  title_too_short: "Title under 20 characters",
  missing_description: "No meta description",
  multiple_descriptions: "More than one meta description",
  duplicate_description: "Meta description used on more than one page",
  description_too_long: "Meta description over 160 characters",
  description_too_short: "Meta description under 70 characters",
  missing_canonical: "No canonical link",
  multiple_canonicals: "More than one canonical link",
  canonical_wrong_host: "Canonical isn't on the site's main address",
  canonical_elsewhere: "Canonical points to another URL",
  no_schema: "No JSON-LD schema",
  invalid_schema: "JSON-LD that doesn't parse",
  missing_h1: "No <h1>",
  multiple_h1: "More than one <h1>",
  images_without_alt: "Images with no alt attribute",
  missing_og_tags: "Open Graph tags missing (link previews on WhatsApp, LinkedIn, X)",
  og_image_not_absolute: "og:image isn't a full https URL",
  missing_twitter_card: "No twitter:card tag",
  thin_content: "Thin page: few words of main content",
  hreflang_invalid_code: "hreflang code that isn't a valid language or language-region",
  hreflang_no_self: "hreflang set with no entry for the page itself",
  hreflang_no_return: "hreflang alternate that doesn't link back",
  hreflang_broken_target: "hreflang alternate that doesn't answer 200",
  broken_internal_link: "Internal link to a broken page",
  redirecting_internal_link: "Internal link that redirects",
  orphan_page: "Sitemap page that no other page links to",
  linked_not_in_sitemap: "Page linked internally but missing from the sitemap",
};

/** A language (en), language-region (en-IN, en-US, es-419) or x-default. */
export const HREFLANG_CODE = /^(x-default|[a-z]{2,3}(-[a-z]{4})?(-([a-z]{2}|\d{3}))?)$/i;

export interface Issue {
  type: string;
  url: string;
  detail?: string;
}

interface Fetched {
  url: string;
  status: number;
  location?: string;
  html?: string;
  xRobots?: string;
  error?: string;
}

/** Lower-case host, no hash, no trailing slash (except the home page). */
export function normalize(raw: string, base?: string): string | null {
  try {
    const u = new URL(raw, base);
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    u.hash = "";
    u.hostname = u.hostname.toLowerCase();
    if (u.pathname.length > 1) u.pathname = u.pathname.replace(/\/+$/, "");
    return u.toString();
  } catch {
    return null;
  }
}

/** Runs fn over items, a few at a time, starting no new item once the time budget is spent. */
async function pool<T, R>(items: T[], size: number, keepGoing: () => boolean, fn: (item: T) => Promise<R>): Promise<{ done: R[]; skipped: number }> {
  const done: R[] = [];
  let next = 0;
  let skipped = 0;
  async function worker() {
    while (next < items.length) {
      if (!keepGoing()) {
        skipped = items.length - next;
        next = items.length;
        return;
      }
      const item = items[next++];
      done.push(await fn(item));
    }
  }
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, worker));
  return { done, skipped };
}

export class SiteAuditor {
  private readonly hosts: Set<string>;
  private readonly started: number;
  /** The site's main address: the configured one, or where its home page redirects (see resolveOrigin). */
  private origin: string;

  constructor(
    private readonly http: SeoHttp,
    private readonly config: SeoConfig,
    private readonly opts: AuditOptions,
  ) {
    this.hosts = new Set(config.siteHosts);
    this.started = http.now();
    this.origin = config.siteOrigin;
  }

  private inTime = () => this.http.now() - this.started < this.opts.timeBudgetMs;

  isSiteUrl(url: string): boolean {
    try {
      const u = new URL(url);
      return (u.protocol === "https:" || u.protocol === "http:") && this.hosts.has(u.hostname.toLowerCase());
    } catch {
      return false;
    }
  }

  /** The same page on shipsar.com and www.shipsar.com gives one key (on the canonical host). */
  siteKey(raw: string, base?: string): string | null {
    const n = normalize(raw, base);
    if (!n || !this.isSiteUrl(n)) return null;
    const u = new URL(n);
    const want = new URL(this.origin);
    u.protocol = want.protocol;
    u.hostname = want.hostname;
    return u.toString();
  }

  /** One request, never following redirects, and only to shipsar.com or www. */
  private async get(url: string, method: "GET" | "HEAD" = "GET"): Promise<Fetched> {
    if (!this.isSiteUrl(url)) return { url, status: 0, error: "not on the site" };
    try {
      const res = await this.http.fetch(url, {
        method,
        redirect: "manual",
        headers: { "user-agent": AUDIT_USER_AGENT, accept: method === "GET" ? "text/html,application/xml;q=0.9,*/*;q=0.8" : "*/*" },
        signal: AbortSignal.timeout(15_000),
      });
      const location = res.headers.get("location") ?? undefined;
      const type = res.headers.get("content-type") ?? "";
      const html = method === "GET" && res.status === 200 && /html|xml|text\/plain/i.test(type) ? await res.text() : undefined;
      if (html === undefined) await res.body?.cancel().catch(() => undefined);
      return { url, status: res.status, location: location ? new URL(location, url).toString() : undefined, html, xRobots: res.headers.get("x-robots-tag") ?? undefined };
    } catch (e) {
      return { url, status: 0, error: e instanceof Error ? e.message : String(e) };
    }
  }

  /** GET that follows a few redirects, each one only within the site. */
  private async getFollowing(url: string): Promise<Fetched> {
    let r = await this.get(url);
    for (let hop = 0; hop < 3 && r.status >= 300 && r.status < 400 && r.location && this.isSiteUrl(r.location); hop++) r = await this.get(r.location);
    return r;
  }

  /**
   * Sites are often saved as example.com when they live on www.example.com (or
   * the other way round). The address the home page ends up on is the one the
   * sitemap and canonicals are judged against.
   */
  private async resolveOrigin(notes: string[]) {
    const home = await this.getFollowing(`${this.config.siteOrigin}/`);
    if (home.status !== 200) return;
    const origin = new URL(home.url).origin;
    if (origin === new URL(this.config.siteOrigin).origin) return;
    this.origin = origin;
    notes.push(`${this.config.siteOrigin} redirects to ${origin}, so the audit used ${origin} as the site's main address.`);
  }

  /** Pages listed in the sitemap (following a sitemap index one level down). */
  async sitemapUrls(): Promise<{ urls: string[]; sitemaps: string[]; problems: string[] }> {
    const root = `${this.origin}/sitemap.xml`;
    const problems: string[] = [];
    const read = async (url: string) => {
      const r = await this.getFollowing(url);
      if (r.status !== 200 || !r.html) {
        problems.push(`${url} answered ${r.status || r.error}${r.location ? ` (redirects to ${r.location})` : ""}`);
        return { urls: [], sitemaps: [] };
      }
      return sitemapLocs(r.html);
    };
    const top = await read(root);
    const sitemaps = [root];
    const urls = [...top.urls];
    for (const child of top.sitemaps.slice(0, 20)) {
      if (!this.isSiteUrl(child)) {
        problems.push(`Sitemap index lists ${child}, which isn't on the site; skipped.`);
        continue;
      }
      sitemaps.push(child);
      urls.push(...(await read(child)).urls);
    }
    return { urls: [...new Set(urls)], sitemaps, problems };
  }

  async run() {
    const issues: Issue[] = [];
    const add = (type: string, url: string, detail?: string) => issues.push(detail ? { type, url, detail } : { type, url });
    const notes: string[] = [];

    await this.resolveOrigin(notes);

    // 1. Which pages.
    let candidates: string[];
    let source: string;
    if (this.opts.urls?.length) {
      source = "urls";
      candidates = this.opts.urls;
    } else {
      const sm = await this.sitemapUrls();
      source = sm.sitemaps.join(", ");
      notes.push(...sm.problems);
      candidates = sm.urls;
      // "0 issues" on 0 pages would read as a clean site.
      if (!candidates.length) throw new Error(`No pages were audited: no page URLs could be read from the sitemap. ${sm.problems.join(" ") || `${source} lists none.`} Give the pages in urls instead.`);
    }
    const offSite = candidates.filter((u) => !this.isSiteUrl(u));
    if (offSite.length) notes.push(`${offSite.length} URL(s) not on ${[...this.hosts].join(" or ")} were left out, e.g. ${offSite[0]}.`);
    let pages = candidates.filter((u) => this.isSiteUrl(u));
    if (this.opts.pathPrefix) pages = pages.filter((u) => new URL(u).pathname.startsWith(this.opts.pathPrefix!));
    const listed = pages.length;
    pages = pages.slice(0, this.opts.maxPages);

    // 2. Fetch and read each page.
    const facts = new Map<string, PageFacts>();
    const statusOf = new Map<string, Fetched>();
    const crawl = await pool(pages, this.opts.concurrency, this.inTime, async (url) => {
      const r = await this.get(url);
      statusOf.set(normalize(url)!, r);
      return r;
    });
    for (const r of crawl.done) {
      if (r.status === 0) add("fetch_failed", r.url, r.error);
      else if (r.status >= 300 && r.status < 400) add("sitemap_url_redirects", r.url, `${r.status} to ${r.location ?? "?"}`);
      else if (r.status !== 200) add("not_200", r.url, String(r.status));
      if (r.status !== 200 || !r.html) continue;
      const f = readPage(r.html);
      facts.set(r.url, f);
      this.checkPage(r, f, add);
    }

    // 3. Same title or description on more than one page.
    for (const [field, type] of [
      ["title", "duplicate_title"],
      ["description", "duplicate_description"],
    ] as const) {
      const groups = new Map<string, string[]>();
      for (const [url, f] of facts) {
        const v = f[field]?.toLowerCase();
        if (v) groups.set(v, [...(groups.get(v) ?? []), url]);
      }
      for (const [, urls] of groups) if (urls.length > 1) for (const u of urls) add(type, u, `same as ${urls.filter((x) => x !== u).slice(0, 3).join(", ")}`);
    }

    // 3b. hreflang: every alternate should answer 200 and list this page back.
    const withHreflang = [...facts.entries()].filter(([, f]) => f.hreflang.length);
    if (withHreflang.length) {
      const factsByKey = new Map<string, PageFacts>();
      for (const [url, f] of facts) factsByKey.set(this.siteKey(url)!, f);
      const hrefStatus = new Map<string, Fetched>();
      for (const [url] of facts) hrefStatus.set(this.siteKey(url)!, statusOf.get(normalize(url)!)!);
      const missing = new Set<string>();
      for (const [page, f] of withHreflang) {
        for (const alt of f.hreflang) {
          const key = this.siteKey(alt.href, page);
          if (key && !factsByKey.has(key)) missing.add(key);
        }
      }
      const toFetch = [...missing].slice(0, this.opts.maxLinkChecks);
      const got = await pool(toFetch, this.opts.concurrency, this.inTime, async (url) => {
        const r = await this.get(url);
        hrefStatus.set(url, r);
        if (r.status === 200 && r.html) factsByKey.set(url, readPage(r.html));
        return r;
      });
      if (missing.size > got.done.length) notes.push(`${missing.size - got.done.length} hreflang alternate(s) not checked (limit or time).`);
      for (const [page, f] of withHreflang) {
        const self = this.siteKey(page)!;
        const bad = f.hreflang.filter((h) => !HREFLANG_CODE.test(h.lang)).map((h) => h.lang);
        if (bad.length) add("hreflang_invalid_code", page, bad.join(", "));
        const keys = f.hreflang.map((h) => ({ lang: h.lang, key: this.siteKey(h.href, page) }));
        if (!keys.some((k) => k.key === self)) add("hreflang_no_self", page, `${f.hreflang.length} alternate(s), none for this page`);
        for (const { lang, key } of keys) {
          if (!key || key === self) continue;
          const st = hrefStatus.get(key);
          if (st && st.status !== 200) {
            add("hreflang_broken_target", page, `${lang}: ${key} answered ${st.status || st.error}`);
            continue;
          }
          const target = factsByKey.get(key);
          if (target && !target.hreflang.some((h) => this.siteKey(h.href, key) === self)) add("hreflang_no_return", page, `${lang}: ${key} doesn't list this page`);
        }
      }
    }

    // 4. Internal links: which pages link where, then check targets not already fetched.
    let linksChecked = 0;
    let linksNotChecked = 0;
    if (this.opts.checkLinks) {
      const linkedFrom = new Map<string, Set<string>>();
      for (const [page, f] of facts) {
        for (const href of f.links) {
          const target = normalize(href, page);
          if (!target || !this.isSiteUrl(target)) continue;
          const path = new URL(target).pathname;
          if (path.startsWith("/admin") || path.startsWith("/api/") || path.startsWith("/_next/") || path.startsWith("/cdn-cgi/")) continue;
          if (!linkedFrom.has(target)) linkedFrom.set(target, new Set());
          linkedFrom.get(target)!.add(page);
        }
      }
      const unknown = [...linkedFrom.keys()].filter((t) => !statusOf.has(t));
      const toCheck = unknown.slice(0, this.opts.maxLinkChecks);
      linksNotChecked = unknown.length - toCheck.length;
      const checked = await pool(toCheck, this.opts.concurrency, this.inTime, async (url) => {
        let r = await this.get(url, "HEAD");
        if (r.status === 405 || r.status === 501) r = await this.get(url, "GET");
        statusOf.set(url, r);
        return r;
      });
      linksChecked = checked.done.length;
      linksNotChecked += checked.skipped;
      for (const [target, sources] of linkedFrom) {
        const r = statusOf.get(target);
        if (!r) continue;
        const from = [...sources].slice(0, 5).join(", ") + (sources.size > 5 ? ` and ${sources.size - 5} more` : "");
        if (r.status === 0 || r.status >= 400) add("broken_internal_link", target, `${r.status || r.error}; linked from ${from}`);
        else if (r.status >= 300) add("redirecting_internal_link", target, `${r.status} to ${r.location ?? "?"}; linked from ${from}`);
      }
    }

    // 5. Orphans and linked pages missing from the sitemap, when the whole sitemap was read.
    const inlinks = new Map<string, Set<string>>();
    for (const [page, f] of facts) {
      const from = this.siteKey(page)!;
      for (const href of f.links) {
        const to = this.siteKey(href, page);
        if (!to || to === from) continue;
        if (!inlinks.has(to)) inlinks.set(to, new Set());
        inlinks.get(to)!.add(from);
      }
    }
    const wholeSitemap = !this.opts.urls?.length && !this.opts.pathPrefix && !crawl.skipped && listed === pages.length;
    if (wholeSitemap) {
      const inSitemap = new Set(pages.map((u) => this.siteKey(u)).filter((k): k is string => !!k));
      const home = this.siteKey(this.origin);
      for (const url of facts.keys()) {
        const key = this.siteKey(url)!;
        if (key !== home && !inlinks.get(key)?.size) add("orphan_page", url, "0 internal links from the other pages read");
      }
      if (this.opts.checkLinks) {
        for (const [key, from] of inlinks) {
          if (inSitemap.has(key)) continue;
          const path = new URL(key).pathname;
          if (/\.[a-z0-9]{2,5}$/i.test(path) && !/\.html?$/i.test(path)) continue;
          if (path.startsWith("/admin") || path.startsWith("/api/") || path.startsWith("/_next/") || path.startsWith("/cdn-cgi/")) continue;
          const st = statusOf.get(key) ?? statusOf.get(normalize(key)!);
          if (st?.status !== 200) continue;
          add("linked_not_in_sitemap", key, `linked from ${[...from].slice(0, 3).join(", ")}${from.size > 3 ? ` and ${from.size - 3} more` : ""}`);
        }
      }
    } else {
      notes.push(
        `Orphan and not-in-sitemap checks were skipped: they need the whole sitemap in one run (no urls or path_prefix, max_pages at least ${listed}, and no time-out).`,
      );
    }

    if (crawl.skipped) notes.push(`Stopped after ${Math.round(this.opts.timeBudgetMs / 1000)} seconds: ${crawl.skipped} page(s) not fetched. Run again with path_prefix or fewer pages.`);
    if (linksNotChecked) notes.push(`${linksNotChecked} internal link target(s) not checked (limit or time). Raise max_link_checks or narrow the audit.`);
    if (listed > pages.length) notes.push(`The sitemap lists ${listed} page(s)${this.opts.pathPrefix ? ` under ${this.opts.pathPrefix}` : ""}; this run took the first ${pages.length} (max_pages).`);

    return this.report(source, listed, crawl.done.length, facts, issues, linksChecked, notes, inlinks);
  }

  private checkPage(r: Fetched, f: PageFacts, add: (type: string, url: string, detail?: string) => void) {
    const url = r.url;
    const robots = `${f.robots ?? ""}, ${r.xRobots ?? ""}`.toLowerCase();
    if (/\bnoindex\b|\bnone\b/.test(robots)) add("noindex", url, [f.robots && `meta robots "${f.robots}"`, r.xRobots && `X-Robots-Tag "${r.xRobots}"`].filter(Boolean).join("; "));

    if (!f.title) add("missing_title", url);
    else {
      if (f.title.length > 60) add("title_too_long", url, `${f.title.length} chars: ${f.title}`);
      if (f.title.length < 20) add("title_too_short", url, `${f.title.length} chars: ${f.title}`);
    }
    if (f.titleCount > 1) add("multiple_titles", url, String(f.titleCount));

    if (!f.description) add("missing_description", url);
    else {
      if (f.description.length > 160) add("description_too_long", url, `${f.description.length} chars`);
      if (f.description.length < 70) add("description_too_short", url, `${f.description.length} chars: ${f.description}`);
    }
    if (f.descriptionCount > 1) add("multiple_descriptions", url, String(f.descriptionCount));

    if (!f.canonical) add("missing_canonical", url);
    else {
      const canonical = normalize(f.canonical, url);
      const want = new URL(this.origin);
      if (!canonical) add("canonical_wrong_host", url, f.canonical);
      else {
        const c = new URL(canonical);
        if (c.protocol !== want.protocol || c.hostname !== want.hostname) add("canonical_wrong_host", url, canonical);
        // Same page on another host is canonical_wrong_host only; elsewhere means another page.
        const onCanonicalHost = (u: string) => {
          const x = new URL(u);
          x.protocol = want.protocol;
          x.hostname = want.hostname;
          return x.toString();
        };
        if (onCanonicalHost(canonical) !== onCanonicalHost(normalize(url)!)) add("canonical_elsewhere", url, canonical);
      }
    }
    if (f.canonicalCount > 1) add("multiple_canonicals", url, String(f.canonicalCount));

    if (f.jsonLd.types.length === 0 && f.jsonLd.invalid === 0) add("no_schema", url);
    if (f.jsonLd.invalid) add("invalid_schema", url, `${f.jsonLd.invalid} block(s)`);
    if (f.h1Count === 0) add("missing_h1", url);
    if (f.h1Count > 1) add("multiple_h1", url, String(f.h1Count));
    if (f.imagesWithoutAlt) add("images_without_alt", url, String(f.imagesWithoutAlt));

    const og = ["og:title", "og:description", "og:image"].filter((k) => !f.social[k]);
    if (og.length) add("missing_og_tags", url, og.join(", "));
    if (f.social["og:image"] && !/^https:\/\//i.test(f.social["og:image"])) add("og_image_not_absolute", url, f.social["og:image"]);
    if (!f.social["twitter:card"]) add("missing_twitter_card", url);
    const noindexed = /\bnoindex\b|\bnone\b/.test(robots);
    if (!noindexed && f.wordCount < this.opts.thinWords) add("thin_content", url, `${f.wordCount} words`);
  }

  private report(
    source: string,
    listed: number,
    fetched: number,
    facts: Map<string, PageFacts>,
    issues: Issue[],
    linksChecked: number,
    notes: string[],
    inlinks: Map<string, Set<string>>,
  ) {
    const order = Object.keys(ISSUE_LABELS);
    const byType = new Map<string, Issue[]>();
    for (const i of issues) byType.set(i.type, [...(byType.get(i.type) ?? []), i]);
    const grouped = [...byType.entries()]
      .sort(([a], [b]) => order.indexOf(a) - order.indexOf(b))
      .map(([type, list]) => ({
        type,
        label: ISSUE_LABELS[type] ?? type,
        count: list.length,
        pages: list.slice(0, 50).map(({ url, detail }) => (detail ? { url, detail } : { url })),
        ...(list.length > 50 ? { more: list.length - 50 } : {}),
      }));
    const schemaCounts = new Map<string, number>();
    for (const f of facts.values()) for (const t of f.jsonLd.types) schemaCounts.set(t, (schemaCounts.get(t) ?? 0) + 1);
    return {
      source,
      pages_listed: listed,
      pages_fetched: fetched,
      pages_read: facts.size,
      internal_links_checked: linksChecked,
      seconds: Math.round((this.http.now() - this.started) / 100) / 10,
      issue_count: issues.length,
      summary: Object.fromEntries(grouped.map((g) => [g.type, g.count])),
      issues: grouped,
      schema_types_found: Object.fromEntries([...schemaCounts.entries()].sort((a, b) => b[1] - a[1])),
      notes,
      ...(this.opts.includePages
        ? {
            pages: [...facts.entries()].map(([url, f]) => ({
              url,
              title: f.title,
              description: f.description,
              canonical: f.canonical,
              robots: f.robots,
              h1: f.h1Count,
              schema: f.jsonLd.types,
              links: f.links.length,
              internal_inlinks: inlinks.get(this.siteKey(url)!)?.size ?? 0,
              words: f.wordCount,
              og_image: f.social["og:image"] ?? null,
              hreflang: f.hreflang,
            })),
          }
        : {}),
    };
  }
}
