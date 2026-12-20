import { readDataForSeoConfig, type DataForSeoConfig } from "../dataforseo/client.js";
import { GoogleAccountAuth, GoogleClient } from "../google/auth.js";
import { readGoogleConfig } from "../google/config.js";
import type { GoogleDeps } from "../googleTools.js";
import { GraphClient, type MetaApp } from "../instagram/graph.js";
import type { InstagramDeps } from "../instagramTools.js";
import { readSeoConfig, type SeoConfig } from "../seo/config.js";
import type { Connections } from "./store.js";

/**
 * Turns one account's connections into the settings the tools already read
 * (the same names the env vars had), so every tool runs on that account's own
 * keys and sign-ins and never on anyone else's. Nothing is read from
 * process.env here except the app's own Google OAuth client.
 */
export function accountEnv(c: Connections, googleApp: { clientId: string; clientSecret: string } | null): NodeJS.ProcessEnv {
  const env: Record<string, string> = {};
  const set = (k: string, v: string | undefined) => {
    if (v) env[k] = v;
  };
  set("SITE_URL", c.site?.url);
  set("INDEXNOW_KEY", c.indexnow?.key);
  set("PAGESPEED_API_KEY", c.pagespeed?.apiKey);
  set("BING_WEBMASTER_API_KEY", c.bing?.apiKey);
  set("BING_SITE_URL", c.bing?.siteUrl ?? (c.site ? `${c.site.url}/` : undefined));
  set("CLARITY_API_TOKEN", c.clarity?.token);
  set("DATAFORSEO_LOGIN", c.dataforseo?.login);
  set("DATAFORSEO_PASSWORD", c.dataforseo?.password);
  set("DATAFORSEO_MARKET", c.dataforseo?.market);
  if (c.site) set("DATAFORSEO_DOMAIN", new URL(c.site.url).hostname);
  if (c.google && googleApp) {
    set("GOOGLE_OAUTH_CLIENT_ID", googleApp.clientId);
    set("GOOGLE_OAUTH_CLIENT_SECRET", googleApp.clientSecret);
    set("GOOGLE_OAUTH_REFRESH_TOKEN", c.google.refreshToken);
    set("GA4_PROPERTY_ID", c.google.ga4PropertyId);
    const sites = c.google.gscSites.length ? c.google.gscSites : c.site ? [`sc-domain:${new URL(c.site.url).hostname.replace(/^www\./, "")}`] : [];
    set("GSC_SITES", sites.join(","));
  }
  return env;
}

export interface AccountToolDeps {
  google: GoogleDeps;
  seo: SeoConfig;
  dataforseo: DataForSeoConfig;
}

/** The tools' settings for one account, with "not set up" messages that point to the settings page. */
export function accountToolConfig(c: Connections, googleApp: { clientId: string; clientSecret: string } | null): AccountToolDeps {
  const env = accountEnv(c, googleApp);
  const google = readGoogleConfig(env);
  if (!c.google) {
    const msg = googleApp
      ? "Google isn't connected for this account. On the external MCP's settings page, Connections > Google, press Connect Google."
      : "Google connections aren't available on this server yet (its Google OAuth client isn't set up).";
    google.problems = { searchConsole: msg, analytics: msg };
  } else if (!google.ga4PropertyId) {
    google.problems.analytics = "No GA4 property is set for this account. On the settings page, Connections > Google, enter the GA4 property id (Admin > Property details, a number).";
  }
  return {
    google: { config: google, oauthClient: google.oauthAccount ? new GoogleClient(new GoogleAccountAuth(google.oauthAccount)) : undefined },
    seo: readSeoConfig(env),
    dataforseo: readDataForSeoConfig(env),
  };
}

/** The ig_* tools' settings for one account: its own token and chosen Instagram account, or why they can't run. */
export function instagramDeps(c: Connections, meta: MetaApp | null, now = Date.now()): InstagramDeps {
  const ig = c.instagram;
  if (!ig) {
    return {
      problem: meta
        ? "Instagram isn't connected for this account. On the external MCP's settings page, Connections > Instagram, press Connect Instagram."
        : "Instagram connections aren't available on this server yet (its Meta app isn't set up).",
    };
  }
  if (ig.expiresAt && Date.parse(ig.expiresAt) <= now) {
    return { problem: "This account's Instagram sign-in has expired (Meta allows about 60 days). On the settings page, Connections > Instagram, press Reconnect Instagram." };
  }
  return { client: new GraphClient(ig.token, meta?.appSecret ?? null), igUserId: ig.igUserId, username: ig.username };
}
