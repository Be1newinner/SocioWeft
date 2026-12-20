/**
 * Small, dependency-free reading of the parts of a page an SEO audit needs.
 * Shipsar's pages are rendered on the server (Next.js), so the head and links
 * are in the HTML; nothing here runs the page's scripts.
 */

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", "#39": "'", "#x27": "'", "#x2F": "/", "#47": "/" };

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (ENTITIES[e] !== undefined) return ENTITIES[e];
    if (e[0] === "#") {
      const code = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : m;
    }
    return m;
  });
}

const clean = (s: string) => decodeEntities(s).replace(/\s+/g, " ").trim();

/** The attributes of one tag, names lower-cased. */
export function attributes(tag: string): Record<string, string> {
  const out: Record<string, string> = {};
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  const inner = tag.replace(/^<\s*[a-zA-Z0-9-]+/, "").replace(/\/?>$/, "");
  let m: RegExpExecArray | null;
  while ((m = re.exec(inner))) out[m[1].toLowerCase()] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? "");
  return out;
}

export interface PageFacts {
  title: string | null;
  titleCount: number;
  description: string | null;
  descriptionCount: number;
  canonical: string | null;
  canonicalCount: number;
  robots: string | null;
  h1Count: number;
  imagesWithoutAlt: number;
  jsonLd: { types: string[]; invalid: number };
  links: string[];
  /** Open Graph and Twitter card tags (og:title, og:image, twitter:card, …), first value of each. */
  social: Record<string, string>;
  /** <link rel="alternate" hreflang="…" href="…"> in the head. */
  hreflang: { lang: string; href: string }[];
  /** Words of visible text in <main> (or the body without header, nav, footer and aside). */
  wordCount: number;
}

/** Visible words of the page's main content: scripts, styles and site-wide header, nav and footer left out. */
export function mainWordCount(html: string): number {
  let body = /<main\b[^>]*>([\s\S]*)<\/main\s*>/i.exec(html)?.[1];
  if (body === undefined) {
    body = /<body\b[^>]*>([\s\S]*)<\/body\s*>/i.exec(html)?.[1] ?? html;
    body = body.replace(/<(header|nav|footer|aside)\b[\s\S]*?<\/\1\s*>/gi, " ");
  }
  const text = decodeEntities(
    body
      .replace(/<(script|style|noscript|svg|template|iframe)\b[\s\S]*?<\/\1\s*>/gi, " ")
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<[^>]+>/g, " "),
  );
  return (text.match(/[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu) ?? []).length;
}

function head(html: string): string {
  const end = html.search(/<\/head\s*>/i);
  return end >= 0 ? html.slice(0, end) : html;
}

function schemaTypes(node: unknown, out: Set<string>): void {
  if (Array.isArray(node)) return node.forEach((n) => schemaTypes(n, out));
  if (!node || typeof node !== "object") return;
  const obj = node as Record<string, unknown>;
  const t = obj["@type"];
  if (typeof t === "string") out.add(t);
  else if (Array.isArray(t)) t.forEach((x) => typeof x === "string" && out.add(x));
  if (obj["@graph"]) schemaTypes(obj["@graph"], out);
}

export function readPage(html: string): PageFacts {
  const h = head(html);
  // <title> in the head only: inline SVGs in the body have their own <title>.
  const titles = [...h.matchAll(/<title[^>]*>([\s\S]*?)<\/title\s*>/gi)].map((m) => clean(m[1]));
  const metas = [...h.matchAll(/<meta\b[^>]*>/gi)].map((m) => attributes(m[0]));
  const descriptions = metas.filter((a) => a.name?.toLowerCase() === "description").map((a) => clean(a.content ?? ""));
  const robots = metas
    .filter((a) => ["robots", "googlebot"].includes(a.name?.toLowerCase() ?? ""))
    .map((a) => a.content ?? "")
    .join(", ");
  const canonicals = [...h.matchAll(/<link\b[^>]*>/gi)]
    .map((m) => attributes(m[0]))
    .filter((a) => (a.rel ?? "").toLowerCase().split(/\s+/).includes("canonical"))
    .map((a) => a.href ?? "");

  const types = new Set<string>();
  let invalid = 0;
  for (const m of html.matchAll(/<script\b[^>]*type\s*=\s*["']?application\/ld\+json["']?[^>]*>([\s\S]*?)<\/script\s*>/gi)) {
    try {
      schemaTypes(JSON.parse(m[1].trim()), types);
    } catch {
      invalid++;
    }
  }

  const social: Record<string, string> = {};
  for (const a of metas) {
    const key = (a.property ?? a.name ?? "").toLowerCase();
    if ((key.startsWith("og:") || key.startsWith("twitter:")) && social[key] === undefined && a.content?.trim()) social[key] = clean(a.content);
  }
  const hreflang = [...h.matchAll(/<link\b[^>]*>/gi)]
    .map((m) => attributes(m[0]))
    .filter((a) => (a.rel ?? "").toLowerCase().split(/\s+/).includes("alternate") && a.hreflang && a.href)
    .map((a) => ({ lang: a.hreflang!.trim(), href: a.href!.trim() }));

  const imgs = [...html.matchAll(/<img\b[^>]*>/gi)].map((m) => attributes(m[0]));
  const links = [...html.matchAll(/<a\b[^>]*>/gi)].map((m) => attributes(m[0]).href).filter((x): x is string => !!x);

  return {
    title: titles[0] ?? null,
    titleCount: titles.length,
    description: descriptions[0] ?? null,
    descriptionCount: descriptions.length,
    canonical: canonicals[0] ?? null,
    canonicalCount: canonicals.length,
    robots: robots || null,
    h1Count: (html.match(/<h1[\s>]/gi) ?? []).length,
    imagesWithoutAlt: imgs.filter((a) => !("alt" in a)).length,
    jsonLd: { types: [...types].sort(), invalid },
    links,
    social,
    hreflang,
    wordCount: mainWordCount(html),
  };
}

/** <loc> values of a sitemap or sitemap index. */
export function sitemapLocs(xml: string): { urls: string[]; sitemaps: string[] } {
  const locs = (block: string) => [...block.matchAll(/<loc>\s*([\s\S]*?)\s*<\/loc>/gi)].map((m) => decodeEntities(m[1].replace(/^<!\[CDATA\[|\]\]>$/g, "").trim()));
  if (/<sitemapindex[\s>]/i.test(xml)) return { urls: [], sitemaps: locs(xml) };
  return { urls: locs(xml), sitemaps: [] };
}
