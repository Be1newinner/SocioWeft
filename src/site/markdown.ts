import { esc } from "../dashboard/pages.js";

/**
 * A small, safe Markdown renderer for blog posts and page text written in
 * the admin panel. Everything is escaped first; only these come out as HTML:
 * headings (## to ####), paragraphs, lists, block quotes, fenced code, rules,
 * **bold**, *italic*, `code` and [links](https://...). Links may only be
 * http(s), mailto: or start with / or #, so a post can't carry a javascript:
 * URL. Images aren't rendered (the pages' CSP allows images from this site
 * only); an image line shows as a link instead.
 */

// A path must not start with // or /\ : browsers read those as another host.
const SAFE_URL = /^(https?:\/\/[^\s<>"']+|mailto:[^\s<>"']+|\/(?![\/\\])[^\s<>"']*|#[\w-]*)$/i;

export function safeUrl(url: string): string | null {
  const u = url.trim();
  return SAFE_URL.test(u) ? u : null;
}

/** Inline formatting on one line of already-split text. */
export function inline(text: string): string {
  // Pull out code spans first so nothing inside them is formatted.
  const codes: string[] = [];
  let s = text.replace(/`([^`\n]+)`/g, (_, c: string) => `\u0000${codes.push(c) - 1}\u0000`);
  const links: string[] = [];
  s = s.replace(/!?\[([^\]\n]{1,300})\]\(([^)\s]{1,2000})(?:\s+"[^"]*")?\)/g, (m, label: string, url: string) => {
    const ok = safeUrl(url);
    if (!ok) return m;
    const external = /^https?:/i.test(ok);
    links.push(`<a href="${esc(ok)}"${external ? ' rel="noopener"' : ""}>${emphasis(esc(label))}</a>`);
    return `\u0001${links.length - 1}\u0001`;
  });
  s = emphasis(esc(s));
  s = s.replace(/\u0001(\d+)\u0001/g, (_, i: string) => links[Number(i)]);
  return s.replace(/\u0000(\d+)\u0000/g, (_, i: string) => `<code>${esc(codes[Number(i)])}</code>`);
}

function emphasis(s: string): string {
  return s
    .replace(/\*\*(?=\S)([^*]+?)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^\w*])\*(?=\S)([^*]+?)\*(?!\w)/g, "$1<em>$2</em>")
    .replace(/(^|[^\w])_(?=\S)([^_]+?)_(?!\w)/g, "$1<em>$2</em>");
}

/** A heading's anchor id. */
export const anchor = (s: string) =>
  s
    .toLowerCase()
    .replace(/[`*_[\]()]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);

export interface Rendered {
  html: string;
  /** ## headings, for a table of contents. */
  headings: { id: string; text: string }[];
}

export function renderMarkdown(src: string): Rendered {
  // \u0000 and \u0001 mark code and links while rendering; typed ones would render as "undefined".
  src = src.replace(/[\u0000\u0001]/g, "");
  const lines = src.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  const headings: { id: string; text: string }[] = [];
  let i = 0;
  const isBlockStart = (l: string) => /^(#{1,6}\s|```|>\s?|\s*[-*]\s+|\s*\d+[.)]\s+|(-{3,}|\*{3,})\s*$)/.test(l);
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
      continue;
    }
    // Fenced code
    if (line.startsWith("```")) {
      const body: string[] = [];
      i++;
      while (i < lines.length && !lines[i].startsWith("```")) body.push(lines[i++]);
      i++;
      out.push(`<pre><code>${esc(body.join("\n"))}</code></pre>`);
      continue;
    }
    // Headings: # is the page title, so it renders as h2 too.
    const h = /^(#{1,6})\s+(.*)$/.exec(line);
    if (h) {
      const level = Math.min(Math.max(h[1].length, 2), 4);
      const text = h[2].replace(/\s+#+\s*$/, "").trim();
      const id = anchor(text);
      if (level === 2) headings.push({ id, text: text.replace(/[`*_]/g, "") });
      out.push(`<h${level} id="${esc(id)}">${inline(text)}</h${level}>`);
      i++;
      continue;
    }
    if (/^(-{3,}|\*{3,})\s*$/.test(line)) {
      out.push("<hr>");
      i++;
      continue;
    }
    // Block quote
    if (/^>\s?/.test(line)) {
      const body: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) body.push(lines[i++].replace(/^>\s?/, ""));
      out.push(`<blockquote>${renderMarkdown(body.join("\n")).html}</blockquote>`);
      continue;
    }
    // Lists
    const ul = /^\s*[-*]\s+/;
    const ol = /^\s*\d+[.)]\s+/;
    if (ul.test(line) || ol.test(line)) {
      const ordered = ol.test(line);
      const re = ordered ? ol : ul;
      const items: string[] = [];
      while (i < lines.length && lines[i].trim()) {
        if (re.test(lines[i])) items.push(lines[i].replace(re, ""));
        else if (/^\s+\S/.test(lines[i]) && items.length) items[items.length - 1] += ` ${lines[i].trim()}`;
        else break;
        i++;
      }
      const tag = ordered ? "ol" : "ul";
      out.push(`<${tag}>${items.map((it) => `<li>${inline(it)}</li>`).join("")}</${tag}>`);
      continue;
    }
    // Paragraph: until a blank line or another block.
    const para: string[] = [];
    while (i < lines.length && lines[i].trim() && !(para.length && isBlockStart(lines[i]))) para.push(lines[i++].trim());
    out.push(`<p>${para.map(inline).join("<br>")}</p>`);
  }
  return { html: out.join("\n"), headings };
}

/** The text of some Markdown without its marks, for descriptions and feeds. */
export function plainText(src: string): string {
  return src
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^>\s?/gm, "")
    .replace(/^\s*([-*]|\d+[.)])\s+/gm, "")
    .replace(/[`*_]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export const readingMinutes = (src: string) => Math.max(1, Math.round(plainText(src).split(" ").filter(Boolean).length / 220));

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'", nbsp: " " };
const decode = (s: string) => s.replace(/&(amp|lt|gt|quot|#39|nbsp);/g, (_, e: string) => ENTITIES[e]);

/**
 * The built-in pages' HTML (src/dashboard/legal.ts) as Markdown, so the
 * admin editor starts from the current text. Handles only the tags those
 * pages use: h1 and the "Last updated" line are dropped (the page has its
 * own title), h2, p, ul, ol, li, a, b, strong, em and code are kept.
 */
export function htmlToMarkdown(html: string): string {
  let s = html
    .replace(/<h1[^>]*>[\s\S]*?<\/h1>/gi, "")
    .replace(/<p class="updated">[\s\S]*?<\/p>/gi, "")
    .replace(/<form[\s\S]*?<\/form>/gi, "")
    .replace(/<div class="alert[\s\S]*?<\/div>/gi, "");
  s = s.replace(/<a [^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, (_, href: string, text: string) => `[${text}](${decode(href)})`);
  s = s
    .replace(/<\/?(b|strong)>/gi, "**")
    .replace(/<\/?em>/gi, "*")
    .replace(/<\/?code>/gi, "`")
    .replace(/<h2[^>]*>([\s\S]*?)<\/h2>/gi, "\n\n## $1\n\n")
    .replace(/<h3[^>]*>([\s\S]*?)<\/h3>/gi, "\n\n### $1\n\n")
    .replace(/<p[^>]*>([\s\S]*?)<\/p>/gi, "\n\n$1\n\n");
  s = s.replace(/<ol[^>]*>([\s\S]*?)<\/ol>/gi, (_, inner: string) => {
    let n = 0;
    return `\n\n${inner.replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, (_m: string, li: string) => `${++n}. ${li.trim().replace(/\s*\n\s*/g, " ")}\n`)}\n`;
  });
  s = s.replace(/<ul[^>]*>([\s\S]*?)<\/ul>/gi, (_, inner: string) => `\n\n${inner.replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, (_m: string, li: string) => `- ${li.trim().replace(/\s*\n\s*/g, " ")}\n`)}\n`);
  s = s.replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, "");
  return decode(s)
    .split("\n")
    .map((l) => l.trimEnd())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
