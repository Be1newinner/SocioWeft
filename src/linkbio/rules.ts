/**
 * Link-in-bio rules with no I/O, so they're easy to test: what a handle, a
 * link and a page may hold, and how a visit is reduced to coarse, non
 * identifying facts (device kind, referring site) before anything is kept.
 */

export const MAX_LINKS = 50;
export const MAX_LINK_TITLE = 80;
export const MAX_URL = 2000;
export const MAX_PAGE_TITLE = 60;
export const MAX_BIO = 300;
/** Click history is kept this long; older events are trimmed. */
export const KEEP_DAYS = 400;

export const THEMES = ["sand", "ink", "coral"] as const;
export type Theme = (typeof THEMES)[number];

/** Handles that would be confusing or look official. */
const RESERVED = new Set([
  "admin", "administrator", "api", "app", "about", "contact", "help", "support", "login", "logout", "signup", "settings", "account",
  "privacy", "terms", "security", "shipsar", "socioweft", "official", "staff", "team", "root", "www", "mail", "mcp", "links", "null", "undefined",
]);

/**
 * A handle: 3 to 30 of a-z, 0-9, dot and underscore, lower-cased; no dot at
 * either end and no two dots in a row (Instagram's own shape). Returns the
 * clean handle or an error message.
 */
export function cleanHandle(input: string): { handle: string } | { error: string } {
  const h = input.trim().replace(/^@/, "").toLowerCase();
  if (h.length < 3 || h.length > 30) return { error: "The handle must be 3 to 30 characters." };
  if (!/^[a-z0-9._]+$/.test(h)) return { error: "Use only letters, numbers, dots and underscores in the handle." };
  if (h.startsWith(".") || h.endsWith(".") || h.includes("..")) return { error: "The handle can't start or end with a dot, or have two dots in a row." };
  if (RESERVED.has(h.replace(/[._]/g, ""))) return { error: "That handle is reserved. Pick another." };
  return { handle: h };
}

/**
 * A link a visitor may be sent to: http or https only, an ordinary host name,
 * no user name or password in it (https://bank.com@evil.example tricks
 * people), at most 2,000 characters. Returns the URL as the browser would
 * write it, or null.
 */
export function cleanLinkUrl(input: string): string | null {
  const raw = input.trim();
  if (!raw || raw.length > MAX_URL || /[\s\u0000-\u001f\u007f]/.test(raw)) return null;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  if (u.username || u.password) return null;
  const host = u.hostname.toLowerCase();
  if (!host || (!host.includes(".") && !host.startsWith("["))) return null;
  const out = u.toString();
  return out.length <= MAX_URL ? out : null;
}

/** An avatar picture: https only (the page is served over https), or empty for none. */
export function cleanAvatarUrl(input: string): string | null {
  if (!input.trim()) return "";
  const u = cleanLinkUrl(input);
  return u && u.startsWith("https://") ? u : null;
}

/** Plain one-line text: control characters dropped, spaces collapsed, cut to max. */
export function cleanLine(input: string, max: number): string {
  return input.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

/** The bio may keep line breaks (at most 4 lines). */
export function cleanBio(input: string): string {
  return input
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((l) => cleanLine(l, MAX_BIO))
    .filter((l, i, all) => l || (i > 0 && all[i - 1]))
    .slice(0, 4)
    .join("\n")
    .trim()
    .slice(0, MAX_BIO);
}

/** Link ids are random and URL safe. */
export const LINK_ID = /^[A-Za-z0-9_-]{8,32}$/;

export type Device = "mobile" | "tablet" | "desktop" | "other";

const BOT = /bot|crawl|spider|slurp|preview|facebookexternalhit|embedly|quora link|whatsapp|telegrambot|discordbot|skypeuripreview|headless|curl|wget|python-requests|httpclient|axios|node-fetch|go-http/i;

/** Link previews, crawlers and scripts aren't counted as visits. */
export function isBot(userAgent: string | undefined): boolean {
  return !userAgent || BOT.test(userAgent);
}

/** Only the kind of device is kept, never the user agent itself. */
export function deviceOf(userAgent: string | undefined): Device {
  const ua = userAgent ?? "";
  if (/ipad|tablet|kindle|silk|playbook|(android(?!.*mobile))/i.test(ua)) return "tablet";
  if (/mobi|iphone|ipod|android|blackberry|opera mini|iemobile|windows phone/i.test(ua)) return "mobile";
  if (/windows|macintosh|mac os x|linux|cros|x11/i.test(ua)) return "desktop";
  return "other";
}

/**
 * The site a visitor came from, as a host name only ("instagram.com"): the
 * path and query can carry personal details, so they are never kept. Our own
 * host and anything that isn't http(s) count as direct.
 */
export function referrerHost(referer: string | undefined, ownHost: string): string | null {
  if (!referer) return null;
  try {
    const u = new URL(referer);
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    const host = u.hostname.toLowerCase().replace(/^(www|m|l|lm|mobile)\./, "");
    if (!host || host === ownHost.toLowerCase().replace(/^www\./, "")) return null;
    return cleanSource(host);
  } catch {
    return null;
  }
}

/** The source carried from the page to a click (?s=): a host-like word, or null. */
export function cleanSource(input: string | null | undefined): string | null {
  const s = (input ?? "").trim().toLowerCase();
  return /^[a-z0-9.-]{1,100}$/.test(s) && /[a-z0-9]/.test(s) ? s : null;
}

/** A two-letter country code from the host's geo header (Vercel's x-vercel-ip-country), or null. */
export function cleanCountry(input: string | string[] | undefined): string | null {
  const c = (Array.isArray(input) ? input[0] : input)?.trim().toUpperCase() ?? "";
  return /^[A-Z]{2}$/.test(c) && c !== "XX" ? c : null;
}

/** The UTC day of a time, YYYY-MM-DD (events are grouped by it). */
export const dayOf = (d: Date) => d.toISOString().slice(0, 10);

/** The days from `days - 1` days ago to today, oldest first. */
export function lastDays(days: number, now: Date): string[] {
  const out: string[] = [];
  for (let i = days - 1; i >= 0; i--) out.push(dayOf(new Date(now.getTime() - i * 86_400_000)));
  return out;
}

/** A range in days the stats accept. */
export const clampDays = (n: unknown, fallback = 30) => {
  const v = Math.floor(Number(n));
  return Number.isFinite(v) && v >= 1 ? Math.min(v, 365) : fallback;
};
