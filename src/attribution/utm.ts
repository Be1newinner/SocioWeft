/**
 * UTM tags for links that leave Instagram, so GA4 can say which post, DM
 * automation or bio link a visit (and its sign-ups and sales) came from.
 *
 * One convention for every part of SocioWeft:
 *   utm_source   instagram
 *   utm_medium   dm | bio | story | social
 *   utm_campaign post_<mediaId> when the link belongs to one post, else sw_<medium>
 *   utm_content  rule_<id> (a DM automation), link_<id> (a bio link) or a short label
 *
 * A link that already carries any utm_ parameter is left as the user wrote it.
 */

export const UTM_SOURCE = "instagram";
export const MEDIUMS = ["dm", "bio", "story", "social"] as const;
export type Medium = (typeof MEDIUMS)[number];

export interface Utm {
  source: string;
  medium: Medium;
  campaign: string;
  content?: string;
}

const MEDIA_ID = /^\d{1,40}$/;

/** A label safe in a URL and readable in GA4: lower case letters, digits, _ and -. */
export function slug(s: string, max = 60): string {
  return s
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, max);
}

/** The tags for a link with this medium, tied to a post when there is one. */
export function utmFor(medium: Medium, o: { mediaId?: string | null; content?: string | null } = {}): Utm {
  const post = o.mediaId && MEDIA_ID.test(o.mediaId) ? o.mediaId : null;
  const content = o.content ? (/^(rule|link)_[A-Za-z0-9_-]{1,60}$/.test(o.content) ? o.content : slug(o.content)) : "";
  return { source: UTM_SOURCE, medium, campaign: post ? `post_${post}` : `sw_${medium}`, ...(content ? { content } : {}) };
}

/** A DM automation's tags: its post when the rule is for exactly one. */
export function dmUtm(rule: { id: string; config: { posts: { mode: string; mediaIds: string[]; boundMediaId?: string } } }): Utm {
  const p = rule.config.posts;
  const mediaId = p.mode === "specific" && p.mediaIds.length === 1 ? p.mediaIds[0] : p.mode === "next" ? (p.boundMediaId ?? null) : null;
  return utmFor("dm", { mediaId, content: rule.id });
}

/** A link-in-bio link's tags. */
export const bioUtm = (linkId: string, mediaId?: string | null): Utm => utmFor("bio", { mediaId, content: `link_${linkId}` });

/** True when the address already has UTM tags (the user's own, which win). */
export function hasUtm(url: string): boolean {
  try {
    return [...new URL(url).searchParams.keys()].some((k) => k.toLowerCase().startsWith("utm_"));
  } catch {
    return false;
  }
}

/** The address with the tags added; unchanged if it isn't http(s) or already has UTM tags. */
export function tagUrl(url: string, utm: Utm): string {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return url;
  }
  if ((u.protocol !== "https:" && u.protocol !== "http:") || hasUtm(url)) return url;
  // Append to the query exactly as written: rewriting it through searchParams
  // re-encodes every existing parameter, which breaks signed and affiliate links.
  const tags = [["utm_source", utm.source], ["utm_medium", utm.medium], ["utm_campaign", utm.campaign], ...(utm.content ? [["utm_content", utm.content]] : [])]
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join("&");
  const query = u.search.length > 1 ? `${u.search}&${tags}` : `?${tags}`;
  return `${u.origin}${u.pathname}${query}${u.hash}`;
}

// ---------- Reading GA4 rows back ----------

/** What a GA4 session row tells us about where it came from on Instagram. */
export interface Origin {
  /** tagged: one of our links; tagged_other: UTM tags written by hand; untagged: Instagram with no tags. */
  kind: "tagged" | "tagged_other" | "untagged";
  medium: string;
  mediaId: string | null;
  ruleId: string | null;
  linkId: string | null;
  label: string | null;
}

const NOT_SET = new Set(["", "(not set)", "(none)", "(direct)", "(referral)", "(organic)", "(data not available)"]);
const clean = (v: unknown) => {
  const s = String(v ?? "").trim();
  return NOT_SET.has(s.toLowerCase()) ? "" : s;
};

/** Is this GA4 session source Instagram? (instagram, l.instagram.com, m.instagram.com, ig, IGShopping…) */
export const isInstagramSource = (source: string) => /instagram|^ig$|^igshopping$/i.test(source.trim());

/** GA4 regex for the same test (RE2, case-insensitive in the filter). */
export const INSTAGRAM_SOURCE_REGEX = "instagram|^ig$|^igshopping$";

/** Reads campaign and content back into post, rule and bio link. */
export function originOf(row: { medium?: unknown; campaign?: unknown; content?: unknown }): Origin {
  const medium = clean(row.medium).toLowerCase();
  const campaign = clean(row.campaign);
  const content = clean(row.content);
  const post = /^post_(\d{1,40})$/i.exec(campaign);
  const ours = Boolean(post) || /^sw_(dm|bio|story|social)$/i.test(campaign);
  const rule = /^(rule_[A-Za-z0-9_-]{1,60})$/.exec(content);
  const link = /^link_([A-Za-z0-9_-]{1,60})$/.exec(content);
  if (ours) {
    return { kind: "tagged", medium, mediaId: post ? post[1] : null, ruleId: rule ? rule[1] : null, linkId: link ? link[1] : null, label: !rule && !link && content ? content : null };
  }
  if (campaign || content) return { kind: "tagged_other", medium, mediaId: null, ruleId: null, linkId: null, label: campaign || content };
  return { kind: "untagged", medium, mediaId: null, ruleId: null, linkId: null, label: null };
}
