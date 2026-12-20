import { cleanDomain, sameSite } from "../dataforseo/client.js";
import { brandCheck, summarizeAnswer } from "../dataforseo/llm.js";

/**
 * Scoring one AI answer for an account: is its brand named, where among the
 * brands the answer names, is its site cited and where among the sources,
 * and the same for each competitor it follows.
 */

export interface Competitor {
  name: string;
  domain: string | null;
}

export interface Tracked {
  /** The account's own site, e.g. acme.com. */
  domain: string;
  /** Names that count as a mention of the brand. */
  brandNames: string[];
  competitors: Competitor[];
}

export interface EntityScore {
  name: string;
  mentioned: boolean;
  /** 1 = the first brand the answer names, among the brand and its competitors. */
  position: number | null;
  cited: boolean;
}

export interface Score {
  /** False when there was no answer to score (Google showed no AI Overview). */
  answered: boolean;
  brandMentioned: boolean;
  brandPosition: number | null;
  siteCited: boolean;
  citedPosition: number | null;
  competitors: EntityScore[];
  citedDomains: string[];
  citedUrls: { url: string; title: string | null; domain: string | null }[];
  brandsNamed: string[];
  excerpt: string | null;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Where a name first appears in the text, as a whole word, or -1. */
function firstAt(text: string, names: string[]): number {
  const clean = names.map((n) => n.trim()).filter(Boolean);
  if (!clean.length) return -1;
  // \b fails next to non-word characters (e.g. "C&A"), so use look-arounds on letters and digits.
  const re = new RegExp(`(?<![\\p{L}\\p{N}])(${clean.map(escapeRe).join("|")})(?![\\p{L}\\p{N}])`, "iu");
  const m = re.exec(text);
  return m ? m.index : -1;
}

/** "Acme, acme.com" or "Acme" from a settings line; null when it holds no name. */
export function parseCompetitor(line: string): Competitor | null {
  const [rawName, rawDomain] = line.split(/[,|]/).map((s) => s.trim());
  if (!rawName) return null;
  let domain: string | null = null;
  if (rawDomain) {
    try {
      domain = cleanDomain(rawDomain);
    } catch {
      domain = null;
    }
  } else if (/^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(rawName.replace(/^https?:\/\//i, "").replace(/\/.*$/, ""))) {
    // Only a domain was given: use it for both.
    try {
      domain = cleanDomain(rawName);
    } catch {
      domain = null;
    }
  }
  const name = domain && rawName.toLowerCase().includes(domain) ? domain.split(".")[0] : rawName;
  return { name: name.slice(0, 60), domain };
}

export function scoreAnswer(answer: Record<string, any> | null, t: Tracked): Score {
  if (!answer) {
    return { answered: false, brandMentioned: false, brandPosition: null, siteCited: false, citedPosition: null, competitors: [], citedDomains: [], citedUrls: [], brandsNamed: [], excerpt: null };
  }
  const brand = brandCheck(t.domain, t.brandNames);
  const s = summarizeAnswer(answer, brand, 600);
  const text = String(answer.markdown ?? "");
  const sources = s.sources;
  const allDomains = s.cited_domains.map((d) => d.domain);

  const entities = [
    { name: brand.names[0] ?? brand.domain, names: brand.names, domain: brand.domain as string | null, you: true },
    ...t.competitors.map((c) => ({ name: c.name, names: [c.name], domain: c.domain, you: false })),
  ].map((e) => ({ ...e, at: firstAt(text, e.names) }));
  const order = entities
    .filter((e) => e.at >= 0)
    .sort((a, b) => a.at - b.at)
    .map((e) => e.name);
  const positionOf = (name: string) => {
    const i = order.indexOf(name);
    return i >= 0 ? i + 1 : null;
  };
  const brandMentioned = entities[0].at >= 0;
  return {
    answered: true,
    brandMentioned,
    brandPosition: brandMentioned ? positionOf(entities[0].name) : null,
    siteCited: s.site_cited,
    citedPosition: s.cited_position,
    competitors: entities.slice(1).map((e) => ({
      name: e.name,
      mentioned: e.at >= 0,
      position: e.at >= 0 ? positionOf(e.name) : null,
      cited: !!e.domain && allDomains.some((d) => sameSite(d, e.domain!)),
    })),
    citedDomains: allDomains.slice(0, 10),
    citedUrls: sources.slice(0, 10).map((x) => ({ url: String(x.url), title: x.title ? String(x.title) : null, domain: x.domain ? String(x.domain) : null })),
    brandsNamed: s.brands_named.slice(0, 10),
    excerpt: s.mention_excerpt ?? (s.answer_excerpt ? s.answer_excerpt.slice(0, 400) : null),
  };
}
