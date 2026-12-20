import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { FetchLike } from "../gate.js";

/**
 * Outbound requests to addresses an account can influence (its website for the
 * site audit and IndexNow's key check, and any redirect an outside service
 * sends) must never reach this server's own network. A public domain name can
 * still point at 127.0.0.1, 10.x, 169.254.169.254 (cloud metadata) and the
 * like, so the name is resolved and every address it gives is checked before
 * the request goes, and again on each redirect.
 */

export type Resolve = (host: string) => Promise<{ address: string }[]>;

const defaultResolve: Resolve = (host) => lookup(host, { all: true, verbatim: true });

const v4 = (ip: string) => ip.split(".").map(Number);

function privateV4(ip: string): boolean {
  const [a, b, c] = v4(ip);
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) || // carrier-grade NAT
    (a === 169 && b === 254) || // link-local, cloud metadata
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && c === 0) ||
    (a === 198 && (b === 18 || b === 19)) || // benchmarking
    a >= 224 // multicast and reserved
  );
}

/** True for loopback, private, link-local, CGNAT, multicast and other non-public addresses. */
export function isPrivateAddress(ip: string): boolean {
  const kind = isIP(ip);
  if (kind === 4) return privateV4(ip);
  if (kind !== 6) return true;
  const x = ip.toLowerCase().replace(/^\[|\]$/g, "");
  // IPv4 inside IPv6 (::ffff:a.b.c.d mapped, 64:ff9b::/96 NAT64), dotted or hex.
  const embedded = /^(?:(?:0*:)*:?ffff|64:ff9b:(?:0*:)*):(.+)$/.exec(x);
  if (embedded) {
    const tail = embedded[1];
    if (/^\d+\.\d+\.\d+\.\d+$/.test(tail)) return privateV4(tail);
    const hex = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(tail);
    if (hex) {
      const hi = parseInt(hex[1], 16);
      const lo = parseInt(hex[2], 16);
      return privateV4(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
    }
    return true;
  }
  if (x === "::" || x === "::1") return true;
  const first = parseInt(x.split(":")[0] || "0", 16);
  return (
    (first & 0xfe00) === 0xfc00 || // unique local fc00::/7
    (first & 0xffc0) === 0xfe80 || // link-local fe80::/10
    (first & 0xff00) === 0xff00 // multicast
  );
}

export class BlockedAddress extends Error {
  constructor(host: string) {
    super(`Refused to connect to ${host}: it isn't a public internet address.`);
    this.name = "BlockedAddress";
  }
}

/** Throws BlockedAddress unless the URL is http(s) and its host resolves only to public addresses. */
export async function assertPublicUrl(url: string, resolve: Resolve = defaultResolve): Promise<void> {
  const u = new URL(url);
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new BlockedAddress(u.protocol);
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host)) {
    if (isPrivateAddress(host)) throw new BlockedAddress(host);
    return;
  }
  if (/(^|\.)localhost$/i.test(host)) throw new BlockedAddress(host);
  let found: { address: string }[];
  try {
    found = await resolve(host);
  } catch {
    throw new Error(`Couldn't find ${host} (DNS lookup failed).`);
  }
  if (!found.length || found.some((f) => isPrivateAddress(f.address))) throw new BlockedAddress(host);
}

const MAX_REDIRECTS = 5;

/**
 * A fetch that checks every address before connecting and follows redirects
 * itself, checking each hop. A caller that asks for `redirect: "manual"` gets
 * the 3xx answer as before. (DNS could still change between the check and the
 * connection; the check stops every ordinary case.)
 */
export function publicOnlyFetch(inner: FetchLike = (u, i) => fetch(u, i), resolve: Resolve = defaultResolve): FetchLike {
  return async (url, init = {}) => {
    const follow = init.redirect === undefined || init.redirect === "follow";
    let current = url;
    let req: RequestInit = { ...init, redirect: "manual" };
    for (let hop = 0; ; hop++) {
      await assertPublicUrl(current, resolve);
      const res = await inner(current, req);
      const location = res.headers.get("location");
      if (!follow || res.status < 300 || res.status >= 400 || !location) return res;
      if (hop >= MAX_REDIRECTS) throw new Error(`Too many redirects from ${url}.`);
      await res.body?.cancel().catch(() => undefined);
      current = new URL(location, current).toString();
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && req.method && req.method !== "GET" && req.method !== "HEAD")) {
        const { body: _body, ...rest } = req;
        req = { ...rest, method: "GET" };
      }
    }
  };
}
