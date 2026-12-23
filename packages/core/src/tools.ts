import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerCompetitorTools, type CompetitorDeps } from "./competitorTools.js";
import { registerAttributionTools } from "./attributionTools.js";
import { registerAiVisibilityTools, type AiVisibilityDeps } from "./aiVisibilityTools.js";
import { defaultDataForSeoDeps, registerDataForSeoTools, type DataForSeoDeps } from "./dataforseoTools.js";
import { registerDataForSeoMoreTools } from "./dataforseoMoreTools.js";
import { currentTool, type ExternalGate } from "./gate.js";
import type { FacebookDeps } from "./facebook/pages.js";
import { registerFacebookTools } from "./facebookTools.js";
import { registerGoogleTools, type GoogleDeps } from "./googleTools.js";
import { registerLinkedInTools, type LinkedInDeps } from "./linkedinTools.js";
import { registerInstagramTools, type InstagramDeps } from "./instagramTools.js";
import { registerLinkBioTools, type BioDeps } from "./linkbioTools.js";
import { registerGbpTools, type GbpDeps } from "./gbpTools.js";
import { registerRankTools, type RankDeps } from "./rankTools.js";
import { registerMetaAdsTools } from "./metaAdsTools.js";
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
  /** The account's connected Instagram (and Meta Ads, on the same sign-in). Left out, the ig_* and ads_* tools say it isn't connected. */
  instagram?: InstagramDeps;
  /** The account's connected Facebook Pages. Left out, the fb_* tools say Facebook isn't connected. */
  facebook?: FacebookDeps;
  /** The account's connected LinkedIn Pages (read only). Left out, the li_* tools say LinkedIn isn't connected. */
  linkedin?: LinkedInDeps;
  /** This account's link-in-bio page and its counts. Left out, the bio_* tools say it isn't available. */
  bio?: BioDeps;
  /** The account's Google Business Profile connection. Left out, the gbp_* tools say it isn't connected. */
  gbp?: GbpDeps;
  /** This account's tracked keywords. Left out, the rank_* tools say they aren't available. */
  ranks?: RankDeps;
  /** This account's tracked Instagram competitors (dashboard: Insights > Competitors). Left out, the competitor tools say they aren't available. */
  competitors?: CompetitorDeps;
  /** This account's AI visibility tracking (dashboard: Insights > AI visibility). Left out, its tools say it isn't available. */
  aiVisibility?: AiVisibilityDeps;
}

const INSTRUCTIONS =
  "Reads outside services for this account's website (set on the external MCP's settings page, with its own connected Google, Bing, Clarity, DataForSEO and Instagram / Meta); it can't edit any website. " +
  "The gsc_* and ga_* tools read Google Search Console (about 16 months of data) and Google Analytics 4 properties this account connected, read only; they can't change anything in Google. " +
  "pagespeed_check, crux_history, site_audit, clarity_insights and the bing_* reads (bing_backlinks and bing_keyword_research included) are free and read only. " +
  "indexnow_submit, bing_submit_urls and bing_submit_sitemap send to search engines and default to dry_run: true; show the user what would be sent first. " +
  "keyword_volume, keyword_ideas, keyword_difficulty, search_intent, serp_check, rank_check, ranked_keywords, competitors, domain_overview, top_pages, keyword_gap, google_trends, page_audit, " +
  "backlinks_summary, backlinks_list, business_profile, domain_technologies, brand_mentions and ai_answer_check are PAID (DataForSEO charges this account's own DataForSEO balance per call): " +
  "use them only when the answer matters most, try the free tools first, keep lists short, and each answer gives cost_usd. ai_answer_check defaults to dry_run: true, " +
  "which spends nothing and shows the estimated cost; ask the user before sending dry_run: false. ai_answer_results and dataforseo_account are free. " +
  "The ig_* tools use this account's connected Instagram professional account: ig_profile, ig_media, ig_media_details, ig_stories, ig_tagged_media, ig_media_insights, ig_account_insights, ig_audience, ig_lookup, ig_hashtag_media, " +
  "ig_comments, ig_conversations and ig_messages only read. ig_comment_reply, ig_comment_post, ig_comment_hide, ig_comment_delete, ig_comments_toggle, ig_mention_reply, ig_send_message and ig_publish act as that account " +
  "(publicly, or in someone's Direct messages) and default to dry_run: true; show the user exactly what would happen and send dry_run: false only once they agree. " +
  "The fb_* tools use this account's connected Facebook Pages (fb_pages lists them; page_id picks one): fb_pages, fb_page_profile, fb_posts, fb_post_insights, fb_page_insights and fb_comments only read. " +
  "fb_publish, fb_post_update, fb_post_delete, fb_comment_reply, fb_comment_hide and fb_comment_delete act publicly as the Page and default to dry_run: true; show the user the Page and exactly what would happen, and send dry_run: false only once they agree. " +
  "The li_* tools read this account's LinkedIn Pages and change nothing (li_pages lists every Page it manages; page_id picks one): li_page_profile, li_page_insights, li_posts and li_audience. " +
  "Their numbers are read at most every few hours, because LinkedIn limits calls per day; data_from says when. " +
  "The ads_* tools use the same Meta sign-in as Instagram for Meta (Facebook and Instagram) ads: ads_accounts, ads_campaigns, ads_adsets, ads_ads, ads_insights, ads_audiences, ads_targeting_search and ads_preview only read. " +
  "ads_create_campaign, ads_create_adset, ads_create_ad, ads_update and ads_set_status default to dry_run: true; new campaigns, ad sets and ads are always created paused. " +
  "Turning anything ACTIVE or raising a budget spends the ad account's money: say the amount and currency and wait for the user's yes before dry_run: false. Ads money is in the currency's smallest unit (cents, paise). " +
  "ig_competitors and ig_competitor_history read the rival Instagram accounts this account tracks, from daily snapshots saved by the app (followers, growth, engagement, latest posts); " +
  "ig_competitor_track adds or removes a tracked account in this app's own list and posts nothing. " +
  "ig_conversions reads GA4 (read only) for the visits, key events and revenue that Instagram posts, DM automations and bio links led to, by their UTM tags; utm_link adds those tags to a link and makes no outside call. " +
  "ai_visibility reads this account's saved AI visibility checks (how often ChatGPT, Gemini and Google AI Overviews name the brand for its tracked prompts) and is free; " +
  "ai_visibility_prompts adds or removes tracked prompts in this app's list, spends nothing now, and tracking is turned on only on the dashboard.";

/** The external MCP: Google, Bing, PageSpeed and CrUX, IndexNow, site audit, Clarity, DataForSEO, Instagram, Facebook Pages, LinkedIn Pages and Meta Ads. */
export function buildServer(deps: Deps): McpServer {
  const server = new McpServer({ name: "socioweft", version: "0.5.0" }, { instructions: INSTRUCTIONS });

  // Every call runs with its tool name in scope, so the activity log can name it.
  const register = server.registerTool.bind(server) as (...a: unknown[]) => unknown;
  (server as unknown as { registerTool: (...a: unknown[]) => unknown }).registerTool = (name: unknown, config: unknown, cb: unknown) =>
    register(name, config, (...args: unknown[]) => currentTool.run(String(name), () => (cb as (...a: unknown[]) => unknown)(...args)));

  registerGoogleTools(server, deps.gate, deps.google);
  registerSeoTools(server, deps.gate, deps.seo ?? defaultSeoDeps());
  const dataforseo = deps.dataforseo ?? defaultDataForSeoDeps();
  registerDataForSeoTools(server, deps.gate, dataforseo);
  registerDataForSeoMoreTools(server, deps.gate, dataforseo);
  registerInstagramTools(server, deps.gate, deps.instagram ?? {});
  registerFacebookTools(server, deps.gate, deps.facebook ?? {});
  registerLinkedInTools(server, deps.gate, deps.linkedin ?? {});
  registerMetaAdsTools(server, deps.gate, deps.instagram ?? {});
  registerLinkBioTools(server, deps.gate, deps.bio);
  registerGbpTools(server, deps.gate, deps.gbp ?? {});
  registerRankTools(server, deps.gate, deps.ranks);
  registerCompetitorTools(server, deps.gate, deps.competitors, deps.instagram ?? {});
  registerAttributionTools(server, deps.gate, deps.google, deps.instagram ?? {});
  registerAiVisibilityTools(server, deps.gate, deps.aiVisibility);
  return server;
}
