import { parseServiceAccount, type GoogleAccountCreds, type ServiceAccount } from "./auth.js";

/** Search Console properties this server may read when GSC_SITES isn't set. */
export const DEFAULT_GSC_SITES = ["sc-domain:shipsar.com", "sc-domain:shipsar.in"];

export interface GoogleConfig {
  account?: ServiceAccount;
  /**
   * A Google account (Gmail) sign-in, when all three GOOGLE_OAUTH_* vars are
   * set. Search Console and GA4 then both use it instead of the service account.
   */
  oauthAccount?: GoogleAccountCreds;
  /** Numeric GA4 property id, when GA4_PROPERTY_ID is set. */
  ga4PropertyId?: string;
  /** The Search Console properties tools may read; the first is the default. */
  gscSites: string[];
  /** Why a part isn't usable, said back to the caller by the tools that need it. */
  problems: { searchConsole?: string; analytics?: string };
}

/**
 * Google settings are optional: without them the content tools still work and
 * the Google tools answer with what's missing.
 */
export function readGoogleConfig(env: NodeJS.ProcessEnv = process.env): GoogleConfig {
  const problems: GoogleConfig["problems"] = {};

  const oauth = [env.GOOGLE_OAUTH_CLIENT_ID?.trim(), env.GOOGLE_OAUTH_CLIENT_SECRET?.trim(), env.GOOGLE_OAUTH_REFRESH_TOKEN?.trim()];
  const oauthMissing = ["GOOGLE_OAUTH_CLIENT_ID", "GOOGLE_OAUTH_CLIENT_SECRET", "GOOGLE_OAUTH_REFRESH_TOKEN"].filter((_, i) => !oauth[i]);
  let oauthAccount: GoogleAccountCreds | undefined;
  if (!oauthMissing.length) {
    oauthAccount = { clientId: oauth[0]!, clientSecret: oauth[1]!, refreshToken: oauth[2]!, email: env.GOOGLE_OAUTH_EMAIL?.trim() || undefined };
  } else if (oauthMissing.length < oauth.length) {
    problems.searchConsole = problems.analytics = `The Google account sign-in is half set: ${oauthMissing.join(", ")} missing on the MCP server's Vercel project (see mcp-server/README.md).`;
  }

  let account: ServiceAccount | undefined;
  const raw = env.GOOGLE_SERVICE_ACCOUNT_JSON?.trim();
  if (raw) {
    try {
      account = parseServiceAccount(raw);
    } catch (e) {
      // Only a problem when nothing else can sign in.
      if (!oauthAccount) problems.searchConsole = problems.analytics = (e as Error).message;
    }
  } else if (!oauthAccount && !problems.searchConsole) {
    const missing = "Neither GOOGLE_SERVICE_ACCOUNT_JSON nor the GOOGLE_OAUTH_* sign-in is set on the MCP server's Vercel project (see mcp-server/README.md, Google set-up).";
    problems.searchConsole = missing;
    problems.analytics = missing;
  }

  let ga4PropertyId: string | undefined;
  const ga = env.GA4_PROPERTY_ID?.trim().replace(/^properties\//, "");
  if (!ga) problems.analytics ??= "GA4_PROPERTY_ID is not set on the MCP server's Vercel project. It's the number under Admin > Property details in Google Analytics (not the G- measurement id).";
  else if (!/^\d+$/.test(ga)) problems.analytics ??= `GA4_PROPERTY_ID must be the numeric property id (Admin > Property details), not "${ga.slice(0, 30)}".`;
  else ga4PropertyId = ga;

  const sites = (env.GSC_SITES ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  return { account, oauthAccount, ga4PropertyId, gscSites: sites.length ? sites : DEFAULT_GSC_SITES, problems };
}
