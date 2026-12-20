/**
 * What the app does, in plain words, for the public site (home, /features,
 * llms.txt). One list, so every page says the same thing.
 *
 * `live: false` marks features still in review; they show a "Coming soon"
 * label. Set `live: true` when the feature ships. Today these are the ones in
 * PR #4 (link-in-bio, and the rank tracker, Google Business Profile, PDF
 * reports and workspaces being added to it).
 */

export type AreaId = "instagram" | "search" | "reports" | "assistant" | "teams";

export interface Area {
  id: AreaId;
  name: string;
  headline: string;
  lead: string;
}

export interface Feature {
  id: string;
  area: AreaId;
  title: string;
  /** What you get, in one sentence. */
  outcome: string;
  points: string[];
  live: boolean;
}

export const AREAS: Area[] = [
  {
    id: "instagram",
    name: "Instagram",
    headline: "Post on time, answer every message, and turn comments into customers.",
    lead: "Plan your posts, reply from one inbox, and let automations send the link people ask for, while you get on with your day.",
  },
  {
    id: "search",
    name: "Search and website",
    headline: "Know where you rank and what to fix next.",
    lead: "See your Google and Bing traffic, track the keywords that matter, check your pages' speed and health, and find out whether AI answers mention you.",
  },
  {
    id: "reports",
    name: "Reports",
    headline: "See what's working, without building a spreadsheet.",
    lead: "Find the posts and links that bring sales, get a weekly summary in your inbox, and hear about problems the day they start.",
  },
  {
    id: "assistant",
    name: "Ask Claude",
    headline: "Ask a question, get an answer from your own numbers.",
    lead: "Connect Claude once and ask about any of it in plain words. Claude reads the data for you, and anything that would post, reply or spend waits for your yes.",
  },
  {
    id: "teams",
    name: "Agencies and teams",
    headline: "One login for every brand you look after.",
    lead: "Keep each client's accounts, data and people apart, and send them reports with your name on them.",
  },
];

export const FEATURES: Feature[] = [
  {
    id: "scheduler",
    area: "instagram",
    title: "Post scheduler",
    outcome: "Queue photos, reels, carousels and stories, and they go out on time by themselves.",
    points: ["Pick the day, time and time zone", "Change or cancel anything that hasn't gone out", "See what's queued, published or needs attention"],
    live: true,
  },
  {
    id: "inbox",
    area: "instagram",
    title: "One inbox for messages",
    outcome: "Read and answer your Instagram Direct messages in one place, with saved replies for the questions you get every day.",
    points: ["Unread marks, so nothing slips", "Saved replies for common questions", "Tag people as leads and keep a private note"],
    live: true,
  },
  {
    id: "comment-to-dm",
    area: "instagram",
    title: "Comment-to-DM automation",
    outcome: "When someone comments a keyword on your post, they get your link in their messages straight away.",
    points: ["Pick the posts and the words to listen for", "Reply to the comment publicly too, if you like", "Count how many people tap the link"],
    live: true,
  },
  {
    id: "captions",
    area: "instagram",
    title: "Caption and hashtag helper",
    outcome: "Get caption drafts, hashtags and the best times to post, based on how your own posts have done.",
    points: ["Three drafts to pick from or edit", "Best posting times from your own results", "Nothing is posted until you schedule it"],
    live: true,
  },
  {
    id: "link-in-bio",
    area: "instagram",
    title: "Link-in-bio page",
    outcome: "One page for your bio link, with every link you want to share, and a count of who taps what.",
    points: ["Your own address, ready in minutes", "Clicks per link, per day and per source", "No visitor's personal details stored"],
    live: true,
  },
  {
    id: "competitors",
    area: "instagram",
    title: "Competitor tracking",
    outcome: "Follow up to ten rival accounts and see how fast they grow and which of their posts land.",
    points: ["Followers and engagement saved every day", "Growth over 7 and 30 days", "Their best and latest posts in one view"],
    live: true,
  },
  {
    id: "search-traffic",
    area: "search",
    title: "Google and Bing traffic",
    outcome: "See the searches that bring people to your site, the pages they land on, and what changed this week.",
    points: ["Search Console and Google Analytics, read only", "Bing traffic, crawl problems and links", "Clicks, positions and visits by page, country and device"],
    live: true,
  },
  {
    id: "rank-tracker",
    area: "search",
    title: "Rank tracker",
    outcome: "Track where you appear on Google for the keywords you care about, with the history to show progress.",
    points: ["Positions checked every day and saved over time", "Charts that show progress at a glance", "Your keywords, your country, paid from your own data balance"],
    live: true,
  },
  {
    id: "keywords",
    area: "search",
    title: "Keyword and competitor research",
    outcome: "Find what people search for, how hard it is to rank, and which keywords your competitors win that you don't.",
    points: ["Search volume, difficulty and intent", "Keyword gaps against any competitor", "Paid lookups use your own data balance, with the cost shown"],
    live: true,
  },
  {
    id: "site-health",
    area: "search",
    title: "Site health and speed",
    outcome: "Check your pages for missing titles, broken links and slow loading, and tell search engines when pages change.",
    points: ["Page audit for titles, headings, links and schema", "Core Web Vitals from real visitors", "Send changed pages to Bing and others"],
    live: true,
  },
  {
    id: "ai-visibility",
    area: "search",
    title: "AI visibility tracking",
    outcome: "Find out whether ChatGPT, Gemini and Google's AI answers mention your brand, and watch it change over time.",
    points: ["Your own list of questions to check", "Which sources the answers cite", "A spending cap you set"],
    live: true,
  },
  {
    id: "business-profile",
    area: "search",
    title: "Google Business Profile",
    outcome: "Answer your Google reviews, publish updates and offers, and see how people find you on Search and Maps.",
    points: ["Reply to reviews from one page", "Post updates, offers and events", "Calls, directions and website taps from Search and Maps"],
    live: true,
  },
  {
    id: "conversions",
    area: "reports",
    title: "Post-to-sale report",
    outcome: "See which posts, automations and bio links led to visits, sign-ups and sales on your website.",
    points: ["Links tagged for you automatically", "Visits, key events and revenue from Google Analytics", "Says plainly what the numbers can't show"],
    live: true,
  },
  {
    id: "weekly-reports",
    area: "reports",
    title: "Weekly email and alerts",
    outcome: "A short weekly summary of search, website and Instagram in your inbox, and an email the day something breaks.",
    points: ["This week against last week", "Alerts for ranking drops, pages falling out of Google and slow pages", "Thresholds you choose"],
    live: true,
  },
  {
    id: "pdf-reports",
    area: "reports",
    title: "Branded PDF reports",
    outcome: "Send clients a clean PDF report with your own logo and colours.",
    points: ["Search, website and Instagram in one report", "Your logo and colours, not ours", "Download it, email it, or have it sent every month"],
    live: true,
  },
  {
    id: "claude",
    area: "assistant",
    title: "Your data in Claude",
    outcome: "Ask Claude about your search, website, Instagram and ads in plain words, and get answers from your own accounts.",
    points: ["Works in Claude, Claude Code and other AI apps that support MCP", "Claude asks before anything public or paid", "Every request shows in your activity log"],
    live: true,
  },
  {
    id: "ads",
    area: "assistant",
    title: "Meta ads",
    outcome: "Check how your Facebook and Instagram ads are doing, and set up new campaigns that start paused.",
    points: ["Results by day, age, place and placement", "Boost a post after a dry run", "Nothing spends money without your yes"],
    live: true,
  },
  {
    id: "workspaces",
    area: "teams",
    title: "Individual and Agency accounts",
    outcome: "Work on your own brand, or manage many clients with a workspace each and the right people in each one.",
    points: ["A workspace per client", "Invite your team and give each person the clients they look after", "Each client's data kept apart"],
    live: true,
  },
];

export const featuresIn = (area: AreaId) => FEATURES.filter((f) => f.area === area);

export interface Faq {
  q: string;
  a: string;
}

export const FAQS: Faq[] = [
  { q: "Do I need to know how to code?", a: "No. You sign up, connect your accounts with a few clicks, and use the dashboard. Connecting Claude is copying one address into Claude's settings." },
  {
    q: "Which accounts can I connect?",
    a: "Instagram professional accounts (Business or Creator, through Facebook), Meta ads, Google Search Console, Google Analytics, Bing Webmaster Tools, Microsoft Clarity, PageSpeed and DataForSEO for keyword data.",
  },
  {
    q: "Will it post or reply without asking me?",
    a: "Only what you set up yourself, like a scheduled post or a comment-to-DM automation you switched on. When Claude wants to post, reply, send or spend, it shows you exactly what would happen first and waits for your yes.",
  },
  { q: "Is my data safe?", a: "Each account is kept apart. Keys and sign-ins are encrypted, Search Console and Analytics access is read only, Google Business Profile gets its own separate connection, and you can remove a connection or delete your account at any time." },
  { q: "How much does it cost?", a: "It's free while we're in early access. Some keyword lookups use your own DataForSEO balance, and the cost of each one is shown before you spend it." },
  { q: "Can an agency use it for many clients?", a: "Yes. Agency accounts keep each client in its own workspace, with its own connections, people and reports." },
  { q: "What is MCP?", a: "The Model Context Protocol is an open standard that lets AI apps like Claude use outside tools. Our MCP server is how Claude reads your accounts. You don't need to know how it works to use it." },
];
