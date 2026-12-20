import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { FetchLike } from "../gate.js";
import { cleanLinkUrl } from "../linkbio/rules.js";
import { imageToJson, readImage } from "../pdf/writer.js";

/**
 * Fetches a report logo from an https address once, when the branding is
 * saved, and keeps it decoded in the database; building a report never
 * fetches anything. Because this server makes the request, addresses that
 * point at private or internal networks are refused, redirects aren't
 * followed, and the download is capped.
 */

export const MAX_LOGO_BYTES = 1_000_000;

/** True for addresses that aren't on the public internet (loopback, private, link-local, carrier-grade NAT, multicast…). */
export function privateAddress(ip: string): boolean {
  const v = isIP(ip);
  if (v === 4) {
    const [a, b] = ip.split(".").map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19)) || a >= 224;
  }
  if (v === 6) {
    const s = ip.toLowerCase();
    if (s === "::" || s === "::1") return true;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(s);
    if (mapped) return privateAddress(mapped[1]);
    return /^(fc|fd|fe8|fe9|fea|feb|ff)/.test(s);
  }
  return true;
}

export type Lookup = (host: string) => Promise<string[]>;
const defaultLookup: Lookup = async (host) => (await lookup(host, { all: true })).map((a) => a.address);

/** The logo, decoded and ready to store, or why it can't be used. */
export async function fetchLogo(url: string, o: { fetch?: FetchLike; lookup?: Lookup } = {}): Promise<{ json: string; source: string } | { error: string }> {
  const clean = cleanLinkUrl(url);
  if (!clean || !clean.startsWith("https://")) return { error: "The logo address must be a public https:// link to a PNG or JPEG." };
  const u = new URL(clean);
  if (u.port && u.port !== "443") return { error: "The logo address can't have a port." };
  const host = u.hostname.replace(/^\[|\]$/g, "");
  let addrs: string[];
  try {
    addrs = isIP(host) ? [host] : await (o.lookup ?? defaultLookup)(host);
  } catch {
    return { error: "That logo address's site couldn't be found." };
  }
  if (!addrs.length || addrs.some(privateAddress)) return { error: "That logo address isn't on the public internet." };
  let res: Response;
  try {
    res = await (o.fetch ?? fetch)(clean, { redirect: "manual", signal: AbortSignal.timeout(8_000), headers: { accept: "image/png,image/jpeg" } });
  } catch {
    return { error: "The logo couldn't be downloaded. Check the address." };
  }
  if (res.status >= 300 && res.status < 400) return { error: "That address redirects. Use the image's own address (open the image and copy the link)." };
  if (!res.ok) return { error: `The logo couldn't be downloaded (the site answered ${res.status}).` };
  if (Number(res.headers.get("content-length") ?? 0) > MAX_LOGO_BYTES) return { error: "The logo must be under 1 MB." };
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > MAX_LOGO_BYTES) return { error: "The logo must be under 1 MB." };
  try {
    return { json: imageToJson(readImage(buf)), source: clean };
  } catch (e) {
    return { error: (e as Error).message };
  }
}
