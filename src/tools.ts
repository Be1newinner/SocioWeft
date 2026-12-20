import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { defaultDataForSeoDeps, registerDataForSeoTools, type DataForSeoDeps } from "./dataforseoTools.js";
import { currentTool, type ExternalGate } from "./gate.js";
import { registerGoogleTools, type GoogleDeps } from "./googleTools.js";
import { registerInstagramTools, type InstagramDeps } from "./instagramTools.js";
import { defaultSeoDeps, registerSeoTools, type SeoDeps } from "./seoTools.js";

export interface Deps {
  /** Allows and logs every outside call (the external MCP's switch and activity log). */
  gate: ExternalGate;
  /** Search Console and GA4 (read only). Left out, the Google tools say they aren't set up. */
  google?: GoogleDeps;
  /** PageSpeed, Bing, IndexNow and the site audit. Left out, settings come from the environment. */
  seo?: SeoDeps;
  /** DataForSEO keyword, SERP, competitor and backlink data. Left out, settings come from the environment. */
  dataforseo?: DataForSeoDeps;
  /** The account's connected Instagram. Left out, the ig_* tools say it isn't connected. */
  instagram?: InstagramDeps;
}

const INSTRUCTIONS =
  "Reads outside services for this account's website (set on the external MCP's settings page, with its own connected Google, Bing, Clarity, DataForSEO and Instagram); it can't edit any website. " +
  "The gsc_* and ga_* tools read Google Search Console (about 16 months of data) and Google Analytics 4 properties this account connected, read only; they can't change anything in Google. " +
  "pagespeed_check, bing_* (bing_backlinks included), site_audit and clarity_insights are free and read only. indexnow_submit sends URLs to IndexNow (Bing and others) and defaults to dry_run: true; show the user what would be sent first. " +
  "keyword_volume, keyword_ideas, serp_check, rank_check, ranked_keywords, competitors, backlinks_summary and ai_answer_check are PAID (DataForSEO charges this account's own DataForSEO balance per call): " +
  "use them only when the answer matters most, try the free tools first, keep lists short, and each answer gives cost_usd. ai_answer_check defaults to dry_run: true, " +
  "which spends nothing and shows the estimated cost; ask the user before sending dry_run: false. ai_answer_results and dataforseo_account are free. " +
  "The ig_* tools use this account's connected Instagram professional account: ig_profile, ig_media, ig_media_insights, ig_account_insights, ig_lookup and ig_comments only read. " +
  "ig_comment_reply, ig_comment_hide and ig_publish act publicly as that account and default to dry_run: true; show the user exactly what would happen and send dry_run: false only once they agree.";

/** The external MCP: Google, Bing, PageSpeed, IndexNow, site audit, Clarity, DataForSEO and Instagram. */
export function buildServer(deps: Deps): McpServer {
  const server = new McpServer({ name: "shipsar-external", version: "0.4.0" }, { instructions: INSTRUCTIONS });

  // Every call runs with its tool name in scope, so the activity log can name it.
  const register = server.registerTool.bind(server) as (...a: unknown[]) => unknown;
  (server as unknown as { registerTool: (...a: unknown[]) => unknown }).registerTool = (name: unknown, config: unknown, cb: unknown) =>
    register(name, config, (...args: unknown[]) => currentTool.run(String(name), () => (cb as (...a: unknown[]) => unknown)(...args)));

  registerGoogleTools(server, deps.gate, deps.google);
  registerSeoTools(server, deps.gate, deps.seo ?? defaultSeoDeps());
  registerDataForSeoTools(server, deps.gate, deps.dataforseo ?? defaultDataForSeoDeps());
  registerInstagramTools(server, deps.gate, deps.instagram ?? {});
  return server;
}
