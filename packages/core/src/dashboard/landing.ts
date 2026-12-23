import { LOGO_MARK } from "./brand.js";
import { LEGAL_LINKS } from "./legal.js";
import { brand, esc, STYLE } from "./pages.js";

/**
 * The public landing page (/ when signed out, and /about): what SocioWeft
 * does, every service and tool it gives Claude, how it keeps accounts safe,
 * the free Claude skills (github.com/shipsar/claude_skills), and who
 * it is for. Same rules as the app's pages: no scripts, inline CSS, system
 * fonts and inline SVG only (the CSP allows nothing else).
 */

export const SKILLS_REPO = "https://github.com/shipsar/claude_skills";
const CONTACT = "/contact";

type Access = "read" | "dry" | "paid";
interface Service {
  name: string;
  color: string;
  what: string;
  tools: string[];
  access: Access[];
}

/** Every service and its tools, as registered in tools.ts. */
export const SERVICES: Service[] = [
  {
    name: "Google Search Console",
    color: "#f7931e",
    what: "Clicks, impressions, CTR and position by query, page, country and device. URL inspection, one page or twenty, and sitemaps.",
    tools: ["gsc_search_analytics", "gsc_inspect_url", "gsc_inspect_urls", "gsc_list_sitemaps", "gsc_list_sites"],
    access: ["read"],
  },
  {
    name: "Google Analytics 4",
    color: "#e92d6c",
    what: "Any report by any dimension and metric, pivot tables, funnels, key events, who is on the site right now, and your properties' settings.",
    tools: ["ga_run_report", "ga_pivot_report", "ga_funnel_report", "ga_key_events", "ga_realtime", "ga_list_fields", "ga_check_compatibility", "ga_list_properties", "ga_property_details"],
    access: ["read"],
  },
  {
    name: "Instagram",
    color: "#d6249f",
    what: "Profile, posts, stories, tags, reach and audience, hashtags, competitor lookups and daily competitor tracking. Comments, mentions and Direct messages. Publish photos, reels, stories and carousels after a dry run. Which posts and links led to sales in GA4.",
    tools: [
      "ig_profile",
      "ig_media",
      "ig_media_details",
      "ig_stories",
      "ig_tagged_media",
      "ig_media_insights",
      "ig_account_insights",
      "ig_audience",
      "ig_lookup",
      "ig_competitors",
      "ig_competitor_history",
      "ig_competitor_track",
      "ig_hashtag_media",
      "ig_comments",
      "ig_comment_reply",
      "ig_comment_post",
      "ig_comment_hide",
      "ig_comment_delete",
      "ig_comments_toggle",
      "ig_mention_reply",
      "ig_conversations",
      "ig_messages",
      "ig_send_message",
      "ig_publish",
      "ig_conversions",
      "utm_link",
    ],
    access: ["read", "dry"],
  },
  {
    name: "Facebook Pages",
    color: "#1877f2",
    what: "Your Pages' posts, comments and insights. Publish or schedule text, links, photos and videos, edit or delete posts, and reply to, hide or delete comments, after a dry run.",
    tools: ["fb_pages", "fb_page_profile", "fb_posts", "fb_post_insights", "fb_page_insights", "fb_comments", "fb_publish", "fb_post_update", "fb_post_delete", "fb_comment_reply", "fb_comment_hide", "fb_comment_delete"],
    access: ["read", "dry"],
  },
  {
    name: "LinkedIn Pages",
    color: "#0a66c2",
    what: "Every LinkedIn Page you manage: impressions, engagement, new followers, visitors, posts and who follows, with a report for any dates in the last 12 months. Read only.",
    tools: ["li_pages", "li_page_profile", "li_page_insights", "li_posts", "li_audience"],
    access: ["read"],
  },
  {
    name: "Meta Ads",
    color: "#4a7cff",
    what: "Ad accounts, campaigns, ad sets, ads and their results by day, age, place or placement. Create paused campaigns and boost Instagram posts after a dry run.",
    tools: ["ads_accounts", "ads_campaigns", "ads_adsets", "ads_ads", "ads_insights", "ads_audiences", "ads_targeting_search", "ads_preview", "ads_create_campaign", "ads_create_adset", "ads_create_ad", "ads_update", "ads_set_status"],
    access: ["read", "dry"],
  },
  {
    name: "Bing Webmaster Tools",
    color: "#9d8cff",
    what: "Bing search traffic, crawl issues, backlinks, free keyword research and index status. Submit pages and sitemaps after a dry run.",
    tools: ["bing_search_stats", "bing_query_details", "bing_keyword_research", "bing_crawl_issues", "bing_url_info", "bing_backlinks", "bing_sitemaps", "bing_site_settings", "bing_list_sites", "bing_submit_urls", "bing_submit_sitemap"],
    access: ["read", "dry"],
  },
  {
    name: "DataForSEO",
    color: "#f5c451",
    what: "Keyword volume, ideas, difficulty and intent, live SERPs, rank checks, competitors and keyword gaps, top pages, Google Trends, backlinks, Business Profiles, brand mentions, whether AI answers mention you, and daily AI visibility tracking with history.",
    tools: [
      "keyword_volume",
      "keyword_ideas",
      "keyword_difficulty",
      "search_intent",
      "serp_check",
      "rank_check",
      "ranked_keywords",
      "competitors",
      "keyword_gap",
      "domain_overview",
      "top_pages",
      "google_trends",
      "page_audit",
      "backlinks_summary",
      "backlinks_list",
      "business_profile",
      "domain_technologies",
      "brand_mentions",
      "ai_answer_check",
      "ai_answer_results",
      "ai_visibility",
      "ai_visibility_prompts",
      "dataforseo_account",
      "dataforseo_find_location",
    ],
    access: ["paid", "dry"],
  },
  {
    name: "PageSpeed and Chrome UX Report",
    color: "#8fb3d9",
    what: "Core Web Vitals from real users, with six months of history, and a Lighthouse run, for mobile or desktop.",
    tools: ["pagespeed_check", "crux_history"],
    access: ["read"],
  },
  {
    name: "Microsoft Clarity",
    color: "#ef6a4c",
    what: "Rage clicks, dead clicks, scroll depth and engagement by page, device and source.",
    tools: ["clarity_insights"],
    access: ["read"],
  },
  {
    name: "Site audit and IndexNow",
    color: "#3fbf74",
    what: "Crawl your pages for titles, meta, headings, links and schema. Tell Bing and others about changed URLs.",
    tools: ["site_audit", "indexnow_submit"],
    access: ["read", "dry"],
  },
  {
    name: "Link-in-bio",
    color: "#8fb3d9",
    what: "Your own link-in-bio page for Instagram: views, clicks per link and per day, where visitors came from, devices and countries.",
    tools: ["bio_page", "bio_stats"],
    access: ["read"],
  },
  {
    name: "Google Business Profile",
    color: "#34a853",
    what: "Reviews with replies, updates on Search and Maps, and how people found and contacted the business. Replies and posts are a dry run first.",
    tools: ["gbp_locations", "gbp_reviews", "gbp_review_reply", "gbp_review_reply_delete", "gbp_posts", "gbp_post_create", "gbp_post_delete", "gbp_performance"],
    access: ["read", "dry"],
  },
  {
    name: "Rank tracker",
    color: "#f5c451",
    what: "Keywords checked on Google every day with your own DataForSEO balance: position, page, change over 7 and 30 days, and history.",
    tools: ["rank_tracked", "rank_history", "rank_track", "rank_untrack"],
    access: ["read", "dry", "paid"],
  },
];

const ACCESS: Record<Access, string> = { read: "Read only", dry: "Dry run first", paid: "Your own balance" };

interface SkillArea {
  plugin: string;
  title: string;
  skills: string[];
}

/** The plugins and skills in github.com/shipsar/claude_skills (its README). */
export const SKILL_AREAS: SkillArea[] = [
  { plugin: "web-skills", title: "Web and Next.js", skills: ["nextjs-ui-ux", "frontend-nextjs-bug-analyse", "nextjs-testing", "web-performance"] },
  { plugin: "react-native-skills", title: "React Native and Expo", skills: ["react-native-ui-ux", "react-native-humanizer-ui-ux", "frontend-expo-bug-analyse", "react-native-testing"] },
  {
    plugin: "backend-skills",
    title: "Backend",
    skills: ["backend-bug-hunter", "backend-architecture", "backend-hosting", "backend-server-ops", "senior-code-review", "backend-security-audit", "backend-testing"],
  },
  { plugin: "database-skills", title: "Databases", skills: ["postgresql-issues", "mysql-issues", "mongodb-issues", "database-testing"] },
  { plugin: "seo-skills", title: "SEO", skills: ["seo-audit"] },
  { plugin: "accessibility-skills", title: "Accessibility", skills: ["accessibility-audit"] },
  { plugin: "testing-skills", title: "Testing and QA", skills: ["testing-qa"] },
  { plugin: "workflow-skills", title: "Workflow", skills: ["spec-plan-build", "git-pr-workflow", "technical-docs"] },
  { plugin: "writing-skills", title: "Writing", skills: ["human-content-writer", "ai-content-checker"] },
  { plugin: "reviewer-skills", title: "Full-stack review", skills: ["full-stack-reviewer"] },
];

const TOOL_COUNT = SERVICES.reduce((n, s) => n + s.tools.length, 0);
const SKILL_COUNT = SKILL_AREAS.reduce((n, a) => n + a.skills.length, 0);

const GITHUB = `<svg width="18" height="18" viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z"/></svg>`;
const ARROW = `<svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 8h10M9 4l4 4-4 4" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const CHECK = `<svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10" r="9" fill="currentColor" opacity=".14"/><path d="M6 10.3l2.6 2.5L14 7.4" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

const LANDING_STYLE = `
.l-top{position:sticky;top:0;z-index:5;background:color-mix(in srgb,var(--mast) 92%,transparent);backdrop-filter:saturate(1.4) blur(10px);color:var(--mast-fg);border-bottom:1px solid var(--mast-line)}
.l-top .wrap{display:flex;align-items:center;justify-content:space-between;gap:12px;min-height:64px}
.l-nav{display:flex;align-items:center;gap:6px}
.l-nav a.link{color:var(--mast-soft);text-decoration:none;font-size:14px;font-weight:600;padding:8px 10px;border-radius:var(--r-sm)}
.l-nav a.link:hover{color:var(--mast-fg);background:color-mix(in srgb,var(--mast-fg) 8%,transparent)}
.l-top .btn{min-height:38px;padding:7px 14px}
.l-top .btn.ghost{background:transparent;color:var(--mast-fg);border-color:var(--mast-line)}
@media (max-width:899px){.l-nav a.link{display:none}}
@media (max-width:419px){.l-top .btn.ghost{display:none}}

.l-hero{background:var(--mast);color:var(--mast-fg);overflow:hidden;position:relative}
.l-hero::before{content:"";position:absolute;inset:0;background:radial-gradient(60% 70% at 85% 10%,color-mix(in srgb,var(--coral) 22%,transparent),transparent 70%),radial-gradient(50% 60% at 0% 100%,color-mix(in srgb,#9d8cff 18%,transparent),transparent 70%);pointer-events:none}
.l-hero .wrap{position:relative;display:grid;gap:40px;padding-top:56px;padding-bottom:64px}
.eyebrow{display:inline-flex;align-items:center;gap:8px;font-size:13px;font-weight:700;color:var(--mast-soft);border:1px solid var(--mast-line);border-radius:999px;padding:5px 12px 5px 8px;background:color-mix(in srgb,var(--mast-fg) 5%,transparent)}
.l-hero h1{font-size:clamp(36px,6.4vw,68px);line-height:1;letter-spacing:-.035em;margin:20px 0 18px;max-width:13ch}
.l-hero h1 em{font-style:normal;color:var(--coral)}
.l-hero .lead{font-size:clamp(16px,1.6vw,18.5px);color:var(--mast-soft);max-width:54ch;line-height:1.6}
.ctas{display:flex;flex-wrap:wrap;gap:12px;margin-top:28px}
.ctas .btn{min-height:48px;padding:12px 20px;font-size:15px}
.l-hero .btn.ghost{background:transparent;color:var(--mast-fg);border-color:var(--mast-line)}
.l-hero .btn.ghost:hover{border-color:var(--mast-soft)}
.fine{margin-top:18px;font-size:13px;color:var(--mast-soft)}
@media (min-width:960px){.l-hero .wrap{grid-template-columns:minmax(0,1.05fr) minmax(0,.95fr);align-items:center;padding-top:88px;padding-bottom:96px}}

.chat{background:var(--mast-2);border:1px solid var(--mast-line);border-radius:20px;padding:18px;display:grid;gap:14px;box-shadow:0 30px 60px -30px rgba(0,0,0,.6)}
.chat-head{display:flex;align-items:center;justify-content:space-between;font-size:12px;color:var(--mast-soft);font-weight:600}
.chat-head span{display:inline-flex;gap:6px}.chat-head i{width:9px;height:9px;border-radius:50%;background:var(--mast-line);display:block}
.bubble{border-radius:14px;padding:12px 14px;font-size:14px;line-height:1.5}
.bubble.me{background:var(--coral);color:var(--on-coral);font-weight:600;justify-self:end;max-width:88%;border-bottom-right-radius:4px}
.bubble.ai{background:color-mix(in srgb,var(--mast-fg) 6%,transparent);border:1px solid var(--mast-line);color:var(--mast-fg);border-bottom-left-radius:4px}
.calls{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:10px}
.call{font-family:var(--mono);font-size:11.5px;padding:3px 8px;border-radius:6px;background:color-mix(in srgb,var(--mast-fg) 8%,transparent);color:var(--mast-soft);display:inline-flex;align-items:center;gap:6px}
.call b{width:7px;height:7px;border-radius:50%;display:block}
.kpis{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px;margin:10px 0}
.kpi{background:color-mix(in srgb,var(--mast-fg) 5%,transparent);border-radius:10px;padding:10px}
.kpi small{display:block;font-size:11px;color:var(--mast-soft)}
.kpi strong{font-size:19px;letter-spacing:-.02em;font-variant-numeric:tabular-nums}
.kpi .up{color:var(--lamp-on);font-size:11px;font-weight:700}
.kpi .down{color:#ff9d8f;font-size:11px;font-weight:700}
.pending{display:flex;align-items:center;gap:10px;border:1px dashed var(--mast-line);border-radius:10px;padding:10px 12px;font-size:13px;color:var(--mast-soft)}
.pending .tag{background:var(--warn-bg);color:var(--warn)}
.chat-note{font-size:11.5px;color:var(--mast-soft);text-align:center}

.band{background:var(--sand);border-bottom:1px solid var(--line)}
.band ul{list-style:none;margin:0;padding:22px 0;display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:18px}
.band li{display:grid;gap:2px}
.band strong{font-size:clamp(26px,3.4vw,36px);letter-spacing:-.03em;line-height:1}
.band span{font-size:13px;color:var(--ink-soft);font-weight:600}
@media (min-width:760px){.band ul{grid-template-columns:repeat(4,minmax(0,1fr));padding:28px 0}}

.sec{padding:72px 0;scroll-margin-top:64px}
.sec+.sec{border-top:1px solid var(--line)}
.sec-head{display:grid;gap:12px;margin-bottom:36px;max-width:720px}
.kicker{font-size:13px;font-weight:800;letter-spacing:.06em;text-transform:uppercase;color:var(--coral)}
.sec h2{font-size:clamp(28px,4vw,42px);letter-spacing:-.03em}
.sec-head p{font-size:17px;color:var(--ink-soft);line-height:1.6}

.svc-grid{display:grid;gap:14px;grid-template-columns:minmax(0,1fr)}
@media (min-width:640px){.svc-grid{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media (min-width:1040px){.svc-grid{grid-template-columns:repeat(4,minmax(0,1fr))}}
.svc{background:var(--surface);border:1px solid var(--line);border-radius:var(--r-lg);padding:20px;display:flex;flex-direction:column;gap:12px;position:relative;overflow:hidden}
.svc::before{content:"";position:absolute;inset:0 0 auto 0;height:3px;background:var(--c)}
.svc h3{display:flex;align-items:center;gap:10px;font-size:16.5px}
.svc h3 i{width:12px;height:12px;border-radius:4px;background:var(--c);flex:none}
.svc p{font-size:14px;color:var(--ink-soft);line-height:1.55}
.chips{display:flex;flex-wrap:wrap;gap:5px;margin-top:auto}
.chip{font-family:var(--mono);font-size:11.5px;background:var(--sand);color:var(--ink);border-radius:6px;padding:2px 7px;word-break:normal}
.svc .badges{display:flex;flex-wrap:wrap;gap:6px}
.svc.wide{grid-column:1/-1}
@media (min-width:1040px){.svc.wide{grid-column:span 2}}

.how{display:grid;gap:32px}
@media (min-width:960px){.how{grid-template-columns:minmax(0,1fr) minmax(0,1fr);align-items:start}}
.steps-l{list-style:none;margin:0;padding:0;display:grid;gap:4px;counter-reset:s}
.steps-l li{display:grid;grid-template-columns:44px minmax(0,1fr);gap:4px 14px;padding:16px 0;border-top:1px solid var(--line);counter-increment:s}
.steps-l li:first-child{border-top:0;padding-top:0}
.steps-l li::before{content:counter(s);grid-row:span 2;display:grid;place-items:center;width:44px;height:44px;border-radius:12px;background:var(--ink);color:var(--ground);font-weight:800;font-size:17px}
.steps-l b{font-size:16px}
.steps-l span{font-size:14.5px;color:var(--ink-soft)}
.asks{background:var(--surface);border:1px solid var(--line);border-radius:var(--r-lg);padding:22px;display:grid;gap:10px}
.asks h3{font-size:15px;color:var(--ink-soft);font-weight:700;letter-spacing:0}
.ask{display:flex;gap:12px;align-items:flex-start;padding:12px 14px;border-radius:var(--r-md);background:var(--sand);font-size:14.5px;font-weight:600;line-height:1.45}
.ask::before{content:"“";font-size:26px;line-height:.8;color:var(--coral);font-weight:800}

.trust{display:grid;gap:14px;grid-template-columns:minmax(0,1fr)}
@media (min-width:640px){.trust{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media (min-width:1040px){.trust{grid-template-columns:repeat(3,minmax(0,1fr))}}
.trust div{display:grid;grid-template-columns:20px minmax(0,1fr);gap:4px 12px;align-content:start;padding:18px;border:1px solid var(--line);border-radius:var(--r-lg);background:var(--surface)}
.trust svg{color:var(--good);grid-row:span 2;margin-top:1px}
.trust b{font-size:15px}
.trust span{font-size:14px;color:var(--ink-soft)}

.skills{background:var(--mast);color:var(--mast-fg);border:1px solid var(--mast-line);border-radius:24px;padding:clamp(22px,4vw,44px);display:grid;gap:32px;position:relative;overflow:hidden}
.skills::after{content:"";position:absolute;right:-120px;top:-120px;width:340px;height:340px;border-radius:50%;background:radial-gradient(closest-side,color-mix(in srgb,var(--coral) 30%,transparent),transparent);pointer-events:none}
.skills .sec-head{margin:0;position:relative}
.skills .sec-head p{color:var(--mast-soft)}
.skills h2{color:var(--mast-fg)}
.install{position:relative;display:grid;gap:8px}
.install pre{margin:0;background:var(--mast-2);border:1px solid var(--mast-line);border-radius:var(--r-md);padding:14px 16px;font-family:var(--mono);font-size:13px;line-height:1.7;color:var(--mast-fg);overflow-x:auto;white-space:pre}
.install pre .c{color:var(--mast-soft)}
.install small{color:var(--mast-soft);font-size:12.5px}
.areas{position:relative;display:grid;gap:10px;grid-template-columns:minmax(0,1fr)}
@media (min-width:640px){.areas{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media (min-width:1040px){.areas{grid-template-columns:repeat(5,minmax(0,1fr))}}
.area{border:1px solid var(--mast-line);border-radius:var(--r-md);padding:14px;background:color-mix(in srgb,var(--mast-fg) 3%,transparent);display:grid;gap:8px;align-content:start}
.area h3{font-size:14.5px;display:flex;justify-content:space-between;gap:8px;color:var(--mast-fg)}
.area h3 span{font-size:12px;color:var(--mast-soft);font-weight:600;white-space:nowrap}
.area code{font-size:11px;color:var(--coral);word-break:normal}
.area ul{list-style:none;margin:0;padding:0;display:grid;gap:3px;font-size:12.5px;color:var(--mast-soft)}
.skills .ctas{margin-top:0;position:relative}
.skills .btn.ghost{background:transparent;color:var(--mast-fg);border-color:var(--mast-line)}

.who-grid{display:grid;gap:14px;grid-template-columns:minmax(0,1fr)}
@media (min-width:900px){.who-grid{grid-template-columns:repeat(3,minmax(0,1fr))}}
.who-card{background:var(--surface);border:1px solid var(--line);border-radius:var(--r-lg);padding:24px;display:grid;gap:10px;align-content:start}
.who-card .n{font-size:12px;font-weight:800;letter-spacing:.06em;text-transform:uppercase;color:var(--coral)}
.who-card h3{font-size:19px}
.who-card p{font-size:14.5px;color:var(--ink-soft)}
.who-card ul{margin:4px 0 0;padding-left:18px;font-size:14px;color:var(--ink-soft);display:grid;gap:4px}

.closer{text-align:center;display:grid;gap:16px;justify-items:center;padding:24px 0}
.closer h2{max-width:20ch}
.closer p{color:var(--ink-soft);max-width:52ch;font-size:17px}
.closer .ctas{justify-content:center;margin-top:8px}

.l-foot{border-top:1px solid var(--line);padding:28px 0 40px;font-size:13.5px;color:var(--ink-soft)}
.l-foot .wrap{display:flex;flex-wrap:wrap;gap:16px 28px;align-items:center;justify-content:space-between}
.l-foot nav{display:flex;flex-wrap:wrap;gap:8px 20px}
.l-foot a{color:var(--ink-soft);text-decoration:none;font-weight:600}.l-foot a:hover{color:var(--ink)}
.l-foot .brand{color:var(--ink)}.l-foot .brand span{color:var(--ink-soft)}
`;

function serviceCard(s: Service, wide = false): string {
  return `<article class="svc${wide ? " wide" : ""}" style="--c:${s.color}">
    <h3><i aria-hidden="true"></i>${esc(s.name)}</h3>
    <div class="badges">${s.access.map((a) => `<span class="tag${a === "read" ? " on" : " warn"}">${ACCESS[a]}</span>`).join("")}</div>
    <p>${esc(s.what)}</p>
    <div class="chips">${s.tools.map((t) => `<span class="chip">${esc(t)}</span>`).join("")}</div>
  </article>`;
}

export interface LandingOpts {
  /** The app's own address, for the canonical link and the MCP URL shown. */
  origin: string;
  signedIn: boolean;
}

export function landingPage(o: LandingOpts): string {
  const title = "SocioWeft: search, analytics and Instagram tools for Claude";
  const description = `Connect Google Search Console, Analytics, Bing, Clarity, DataForSEO, PageSpeed, Instagram and Meta Ads to Claude: ${TOOL_COUNT} tools on your own accounts, plus ${SKILL_COUNT} free Claude skills on GitHub.`;
  const start = o.signedIn ? `<a class="btn primary" href="/">Open your dashboard</a>` : `<a class="btn primary" href="/signup">Create a free account ${ARROW}</a>`;

  const top = `<header class="l-top"><div class="wrap">${brand("/about")}
    <nav class="l-nav" aria-label="Main"><a class="link" href="#tools">Tools</a><a class="link" href="#how">How it works</a><a class="link" href="#skills">Skills</a><a class="link" href="#partners">Partners</a>
    ${o.signedIn ? `<a class="btn primary" href="/">Dashboard</a>` : `<a class="btn ghost" href="/login">Sign in</a><a class="btn primary" href="/signup">Get started</a>`}</nav></div></header>`;

  const hero = `<section class="l-hero"><div class="wrap"><div>
      <span class="eyebrow"><span class="lamp on" aria-hidden="true"></span>An MCP server and free skills for Claude</span>
      <h1>Your marketing data, <em>inside Claude.</em></h1>
      <p class="lead">SocioWeft connects Claude to your own Search Console, Analytics, Bing, Clarity, DataForSEO, PageSpeed and Instagram. Ask in plain words. Claude reads the numbers, and anything that would change something waits for your yes.</p>
      <div class="ctas">${start}<a class="btn ghost" href="${SKILLS_REPO}" rel="noopener">${GITHUB}Claude skills on GitHub</a></div>
      <p class="fine">Free to sign up. Works with Claude, Claude Code and any MCP client.</p>
    </div>
    <figure class="chat" style="margin:0" aria-label="An example conversation in Claude">
      <div class="chat-head"><span><i></i><i></i><i></i></span>Claude, with SocioWeft</div>
      <p class="bubble me">How did Instagram and Google do for us last month? Draft a reply to the top new comment.</p>
      <div class="bubble ai">
        <div class="calls"><span class="call"><b style="background:#d6249f"></b>ig_account_insights</span><span class="call"><b style="background:#f7931e"></b>gsc_search_analytics</span><span class="call"><b style="background:#e92d6c"></b>ga_run_report</span></div>
        Instagram reach rose on the back of two reels; organic search held steady while one page slipped.
        <div class="kpis"><div class="kpi"><small>IG reach</small><strong>48.2k</strong> <span class="up">▲ 31%</span></div><div class="kpi"><small>Search clicks</small><strong>6,904</strong> <span class="up">▲ 4%</span></div><div class="kpi"><small>/pricing</small><strong>#7.4</strong> <span class="down">▼ 2.1</span></div></div>
        <div class="pending"><span class="tag">Dry run</span><span><span class="mono" style="font-size:12px">ig_comment_reply</span> is ready. Post it?</span></div>
      </div>
      <figcaption class="chat-note">Example conversation. Numbers are illustrative.</figcaption>
    </figure></div></section>`;

  const band = `<section class="band" aria-label="At a glance"><div class="wrap"><ul>
    <li><strong>${TOOL_COUNT}</strong><span>tools for Claude</span></li>
    <li><strong>${SERVICES.length}</strong><span>services you connect</span></li>
    <li><strong>${SKILL_COUNT}</strong><span>free Claude skills on GitHub</span></li>
    <li><strong>0</strong><span>shared keys: each account uses its own</span></li></ul></div></section>`;

  const tools = `<section class="sec" id="tools"><div class="wrap">
    <div class="sec-head"><span class="kicker">Tools</span><h2>Everything Claude can reach, on your accounts.</h2><p>Connect a service once on your dashboard. Claude then calls these tools with your token, and every call lands in your activity log.</p></div>
    <div class="svc-grid">${SERVICES.map((s, i) => serviceCard(s, s.tools.length > 8 || i >= SERVICES.length - 2)).join("")}</div></div></section>`;

  const how = `<section class="sec" id="how"><div class="wrap">
    <div class="sec-head"><span class="kicker">How it works</span><h2>Set up in five minutes.</h2><p>No code. Your dashboard walks you through it, and you can switch everything off with one button.</p></div>
    <div class="how"><ol class="steps-l">
      <li><b>Create a free account</b><span>Sign in with Google, or with an email and password.</span></li>
      <li><b>Connect your services</b><span>Google and Instagram sign in with their own consent screens. Bing, Clarity, DataForSEO and PageSpeed take an API key, stored encrypted.</span></li>
      <li><b>Make a connector token</b><span>One per place you use Claude. Add <span class="mono">${esc(o.origin)}/mcp</span> as a custom connector in Claude, or in Claude Code.</span></li>
      <li><b>Ask Claude</b><span>Claude picks the tools, shows its work, and asks before anything public or paid.</span></li>
    </ol>
    <div class="asks"><h3>Things people ask</h3>
      <p class="ask">Which pages lost clicks in Search Console this month, and what changed on them?</p>
      <p class="ask">Compare reach of our last ten reels and tell me what the best ones have in common.</p>
      <p class="ask">Which keywords does our competitor rank for that we don't? Keep it under a dollar.</p>
      <p class="ask">Audit the homepage, fix list first, then send the updated URLs to IndexNow.</p>
      <p class="ask">Do AI answers mention us when people ask for the best agency in our city?</p>
    </div></div></div></section>`;

  const trust = `<section class="sec" id="trust"><div class="wrap">
    <div class="sec-head"><span class="kicker">Safe by design</span><h2>Your data stays yours.</h2><p>Every account is separate: its own connections, tokens, switch and log. Nothing is shared between accounts or with us.</p></div>
    <div class="trust">
      <div>${CHECK}<b>Keys encrypted at rest</b><span>Every key and sign-in is sealed with AES-256-GCM and never shown again.</span></div>
      <div>${CHECK}<b>Read-only Google</b><span>Only the Search Console and Analytics read scopes. A grant with more is refused.</span></div>
      <div>${CHECK}<b>Dry run before any change</b><span>Publishing, replying, hiding comments, IndexNow and paid checks show what would happen first.</span></div>
      <div>${CHECK}<b>One switch, off by default</b><span>Tools refuse every call until you turn access on, and stop the moment you turn it off.</span></div>
      <div>${CHECK}<b>Every call logged</b><span>Tool, arguments and result for the last 1,000 calls. Never keys, never the data returned.</span></div>
      <div>${CHECK}<b>Tokens you can revoke</b><span>Each connector has its own token, kept only as a hash. Revoke one and it stops at once.</span></div>
    </div></div></section>`;

  const skills = `<section class="sec" id="skills"><div class="wrap"><div class="skills">
    <div class="sec-head"><span class="kicker">Claude skills</span><h2>${SKILL_COUNT} Claude skills, free on GitHub.</h2><p>The playbooks we use to build, test and review software, as Agent Skills for Claude. Each one loads only when it's needed, so installing many costs little context.</p></div>
    <div class="install"><pre><span class="c"># In Claude Code: add the marketplace, then any plugin</span>
claude plugin marketplace add shipsar/claude_skills
claude plugin install web-skills@shipsar-skills</pre><small>Or copy a skill folder into <span class="mono">~/.claude/skills/</span>, or zip one and upload it on claude.ai under Skills.</small></div>
    <div class="areas">${SKILL_AREAS.map(
      (a) => `<div class="area"><h3>${esc(a.title)}<span>${a.skills.length} ${a.skills.length === 1 ? "skill" : "skills"}</span></h3><code>${esc(a.plugin)}</code><ul>${a.skills.map((s) => `<li>${esc(s)}</li>`).join("")}</ul></div>`,
    ).join("")}</div>
    <div class="ctas"><a class="btn primary" href="${SKILLS_REPO}" rel="noopener">${GITHUB}Browse the repo</a><a class="btn ghost" href="${SKILLS_REPO}/blob/main/CONTRIBUTING.md" rel="noopener">Contribute a skill</a></div>
  </div></div></section>`;

  const partners = `<section class="sec" id="partners"><div class="wrap">
    <div class="sec-head"><span class="kicker">Who it's for</span><h2>Built for teams, agencies and partners.</h2></div>
    <div class="who-grid">
      <div class="who-card"><span class="n">Companies</span><h3>Your numbers, one question away</h3><p>Marketing, founders and developers ask Claude instead of opening five dashboards.</p><ul><li>A token per person or tool</li><li>Activity log for every call</li><li>Off switch for the whole account</li></ul></div>
      <div class="who-card"><span class="n">Agencies</span><h3>One account per client</h3><p>Keep each client's Google, Instagram and keys apart, with their own log and tokens.</p><ul><li>No keys shared between clients</li><li>Paid DataForSEO calls bill the client's balance</li><li>Dry runs before anything public</li></ul></div>
      <div class="who-card"><span class="n">Integration partners</span><h3>Build on an open standard</h3><p>SocioWeft speaks the Model Context Protocol over HTTP, so it works with any MCP client. Want your service connected, or our skills in your product?</p><ul><li>Streamable HTTP, stateless, bearer tokens</li><li>Skills are plain folders anyone can install</li><li><a href="${CONTACT}">Talk to us about an integration</a></li></ul></div>
    </div>
    <div class="closer"><h2>Give Claude your data, not your passwords.</h2><p>Sign up free, connect what you use, and ask your first question in minutes.</p>
      <div class="ctas">${start}<a class="btn" href="${CONTACT}">Talk to us</a></div></div>
  </div></section>`;

  const foot = `<footer class="l-foot"><div class="wrap">${brand("/about")}<nav aria-label="Footer">
    <a href="${o.signedIn ? "/" : "/login"}">${o.signedIn ? "Dashboard" : "Sign in"}</a><a href="#tools">Tools</a><a href="${SKILLS_REPO}" rel="noopener">Skills on GitHub</a>${LEGAL_LINKS.map((l) => `<a href="${l.href}">${l.label}</a>`).join("")}</nav>
    <span>© ${new Date().getFullYear()} SocioWeft</span></div></footer>`;

  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><meta name="description" content="${esc(description)}"><link rel="canonical" href="${esc(o.origin)}/about">
<meta property="og:type" content="website"><meta property="og:title" content="${esc(title)}"><meta property="og:description" content="${esc(description)}"><meta property="og:url" content="${esc(o.origin)}/about"><meta name="twitter:card" content="summary">
<meta name="color-scheme" content="light dark"><meta name="theme-color" content="#14213d"><link rel="icon" href="${LOGO_MARK}">
<style>${STYLE}${LANDING_STYLE}</style></head><body>${top}<main>${hero}${band}${tools}${how}${trust}${skills}${partners}</main>${foot}</body></html>`;
}
