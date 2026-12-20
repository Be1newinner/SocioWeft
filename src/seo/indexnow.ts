import type { SeoConfig } from "./config.js";
import { readJson, type SeoHttp } from "./http.js";

/** The shared IndexNow endpoint; it passes each submission on to Bing, Yandex, Seznam, Naver and the others. */
export const INDEXNOW_ENDPOINT = "https://api.indexnow.org/indexnow";

/** What IndexNow's status codes mean (indexnow.org/documentation). */
const STATUS: Record<number, string> = {
  200: "Accepted: the URLs were submitted.",
  202: "Received: IndexNow is still checking the key file, and will use the URLs once it has.",
  400: "Bad request: the format was wrong.",
  403: "Key not valid: the key file wasn't found at its address, or its contents don't match.",
  422: "Unprocessable: a URL isn't on this host, or the key doesn't match.",
  429: "Too many requests: IndexNow sees this as spam. Wait before sending again.",
};

/**
 * Checks each URL is on the site (shipsar.com or www) and puts it on the
 * canonical host, since IndexNow takes one host per submission.
 */
export function siteUrls(config: SeoConfig, urls: string[]): { urls: string[]; refused: { url: string; reason: string }[] } {
  const host = new URL(config.siteOrigin).hostname;
  const out = new Set<string>();
  const refused: { url: string; reason: string }[] = [];
  for (const raw of urls) {
    let u: URL;
    try {
      u = new URL(raw.trim(), config.siteOrigin);
    } catch {
      refused.push({ url: raw, reason: "not a URL" });
      continue;
    }
    if (!config.siteHosts.includes(u.hostname)) {
      refused.push({ url: raw, reason: `not on ${config.siteHosts.join(" or ")}` });
      continue;
    }
    if (u.pathname.startsWith("/admin") || u.pathname.startsWith("/api/")) {
      refused.push({ url: raw, reason: "admin and API paths aren't public pages" });
      continue;
    }
    u.protocol = "https:";
    u.hostname = host;
    u.hash = "";
    out.add(u.toString());
  }
  return { urls: [...out], refused };
}

export function keyLocation(config: SeoConfig): string {
  return `${config.siteOrigin}/${config.indexNowKey}.txt`;
}

/** Fetches the key file from the live site, as IndexNow will. */
export async function checkKeyFile(http: SeoHttp, config: SeoConfig): Promise<{ url: string; ok: boolean; detail: string }> {
  const url = keyLocation(config);
  try {
    const res = await http.fetch(url, { redirect: "manual", signal: AbortSignal.timeout(10_000) });
    const body = (await res.text()).trim();
    if (res.status !== 200) return { url, ok: false, detail: `answered ${res.status}; redeploy the website (frontend) so frontend/public/${config.indexNowKey}.txt is live` };
    if (body !== config.indexNowKey) return { url, ok: false, detail: "is live but doesn't contain the key" };
    return { url, ok: true, detail: "live and matches the key" };
  } catch (e) {
    return { url, ok: false, detail: `could not be fetched: ${e instanceof Error ? e.message : String(e)}` };
  }
}

/** Sends the URLs to IndexNow. Only called when dry_run is false. */
export async function submitIndexNow(http: SeoHttp, config: SeoConfig, urls: string[]): Promise<{ status: number; meaning: string; detail?: string }> {
  const res = await http.fetch(INDEXNOW_ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/json; charset=utf-8" },
    body: JSON.stringify({ host: new URL(config.siteOrigin).hostname, key: config.indexNowKey, keyLocation: keyLocation(config), urlList: urls }),
    signal: AbortSignal.timeout(20_000),
  });
  const { text } = await readJson(res);
  const meaning = STATUS[res.status] ?? `IndexNow answered ${res.status}.`;
  if (res.status !== 200 && res.status !== 202) throw new Error(`${meaning}${text ? ` (${text.slice(0, 300)})` : ""}`);
  return { status: res.status, meaning, ...(text ? { detail: text.slice(0, 300) } : {}) };
}
