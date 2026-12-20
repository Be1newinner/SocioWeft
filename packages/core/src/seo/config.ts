/**
 * Settings for the PageSpeed, Bing / IndexNow and site audit tools. All are
 * optional: without a key, a tool says what's missing (PageSpeed and the site
 * audit work with none).
 */
export interface SeoConfig {
  /** The site's canonical origin, e.g. https://www.shipsar.com. */
  siteOrigin: string;
  /** Hosts the site audit and IndexNow may touch. */
  siteHosts: string[];
  /** Optional Google API key for PageSpeed Insights (higher quota). */
  pagespeedKey?: string;
  /** Bing Webmaster Tools OAuth (the default Bing sign-in), from scripts/bing-sign-in.mjs. */
  bingOAuth?: { clientId: string; clientSecret: string; refreshToken: string };
  /** BING_OAUTH_* names that are missing when only some are set. */
  bingOAuthMissing: string[];
  /** Bing Webmaster Tools API key (Settings > API access): the fallback sign-in. */
  bingKey?: string;
  /** The site as it is registered in Bing Webmaster Tools. */
  bingSiteUrl: string;
  /** IndexNow key; its key file is frontend/public/<key>.txt. */
  indexNowKey: string;
  /** Microsoft Clarity Data Export API token (Clarity has no OAuth for this API). */
  clarityToken?: string;
}

/**
 * The IndexNow key whose key file is committed at
 * frontend/public/13b9c4f03a189abcf1b31a16dcae68b4.txt. IndexNow keys are
 * public by design (search engines fetch the file), so it lives in the repo.
 */
export const DEFAULT_INDEXNOW_KEY = "13b9c4f03a189abcf1b31a16dcae68b4";

export function readSeoConfig(env: NodeJS.ProcessEnv = process.env): SeoConfig {
  const origin = (env.SITE_URL?.trim() || "https://www.shipsar.com").replace(/\/+$/, "");
  const host = new URL(origin).hostname;
  const bare = host.replace(/^www\./, "");
  const key = env.INDEXNOW_KEY?.trim() || DEFAULT_INDEXNOW_KEY;
  if (!/^[A-Za-z0-9-]{8,128}$/.test(key)) throw new Error("INDEXNOW_KEY must be 8–128 letters, digits or dashes.");
  const oauth = {
    BING_OAUTH_CLIENT_ID: env.BING_OAUTH_CLIENT_ID?.trim(),
    BING_OAUTH_CLIENT_SECRET: env.BING_OAUTH_CLIENT_SECRET?.trim(),
    BING_OAUTH_REFRESH_TOKEN: env.BING_OAUTH_REFRESH_TOKEN?.trim(),
  };
  const missing = Object.entries(oauth)
    .filter(([, v]) => !v)
    .map(([k]) => k);
  return {
    siteOrigin: origin,
    siteHosts: [...new Set([bare, `www.${bare}`])],
    pagespeedKey: env.PAGESPEED_API_KEY?.trim() || undefined,
    bingOAuth: missing.length
      ? undefined
      : { clientId: oauth.BING_OAUTH_CLIENT_ID!, clientSecret: oauth.BING_OAUTH_CLIENT_SECRET!, refreshToken: oauth.BING_OAUTH_REFRESH_TOKEN! },
    bingOAuthMissing: missing.length === 3 ? [] : missing,
    bingKey: env.BING_WEBMASTER_API_KEY?.trim() || undefined,
    bingSiteUrl: env.BING_SITE_URL?.trim() || `${origin}/`,
    indexNowKey: key,
    clarityToken: env.CLARITY_API_TOKEN?.trim() || undefined,
  };
}
