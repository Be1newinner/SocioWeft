import { SKILLS_REPO } from "../dashboard/landing.js";
import { esc } from "../dashboard/pages.js";
import { firstSentence, type ToolGroup } from "./catalog.js";
import { AREAS, FAQS, FEATURES, featuresIn, type Feature } from "./features.js";
import { ICON, pageHero, siteShell, type SiteCtx } from "./layout.js";
import { plainText, readingMinutes, renderMarkdown } from "./markdown.js";
import { slugify, type Post, type SitePage } from "./store.js";

/**
 * The public site's pages: home, features, pricing, about, docs, blog and
 * pages written in the admin panel. Copy is plain and honest: no customer
 * counts, testimonials or logos, and features still in review say so.
 */

const SVG = {
  calendar: `<svg width="20" height="20" viewBox="0 0 18 18" aria-hidden="true"><rect x="2" y="3.5" width="14" height="12.5" rx="2" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M2 7.5h14M6 2v3M12 2v3" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>`,
  chat: `<svg width="20" height="20" viewBox="0 0 18 18" aria-hidden="true"><path d="M3 3h12v9H8l-4 3v-3H3z" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/></svg>`,
  chart: `<svg width="20" height="20" viewBox="0 0 18 18" aria-hidden="true"><path d="M2 15h14M4 12V8M8 12V4M12 12V7M16 12v-2" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>`,
  search: `<svg width="20" height="20" viewBox="0 0 18 18" aria-hidden="true"><circle cx="8" cy="8" r="5" fill="none" stroke="currentColor" stroke-width="1.7"/><path d="M12 12l4 4" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>`,
};

const soon = (f: Feature) => (f.live ? "" : `<span class="tag soon">Coming soon</span>`);

export function featureCard(f: Feature, level: "h3" | "h4" = "h4"): string {
  return `<article class="feat" id="${esc(f.id)}"><${level}>${esc(f.title)}${soon(f)}</${level}><p>${esc(f.outcome)}</p><ul>${f.points.map((p) => `<li>${ICON.check}<span>${esc(p)}</span></li>`).join("")}</ul></article>`;
}

const startCta = (c: SiteCtx, label = "Create a free account") =>
  c.signedIn ? `<a class="btn primary" href="/">Open your dashboard ${ICON.arrow}</a>` : `<a class="btn primary" href="/signup">${label} ${ICON.arrow}</a>`;

export function orgJsonLd(c: SiteCtx): Record<string, unknown> {
  return { "@context": "https://schema.org", "@type": "Organization", name: c.settings.siteName, url: `${c.origin}/`, sameAs: [c.settings.twitter, c.settings.linkedin, c.settings.instagram, c.settings.github].filter((u) => /^https:\/\//.test(u)) };
}

// ---------- Home ----------
export function homePage(c: SiteCtx, latest: Post[]): string {
  const s = c.settings;
  const hero = `<section class="s-hero home-hero"><div class="wrap"><div>
      <span class="kicker">Instagram, search and reports in one place</span>
      <h1>Grow on Instagram and Google, <em>without the busywork.</em></h1>
      <p class="lead">${esc(s.tagline)} Schedule posts, answer messages, track your rankings and see what brings in sales. Then ask Claude anything about it, in plain words.</p>
      <div class="ctas">${startCta(c)}<a class="btn ghost" href="/features">See every feature</a></div>
      <p class="fine">Free while in early access. No card needed.</p>
    </div>
    <figure class="mock" style="margin:0" aria-label="An example of the dashboard">
      <div class="mock-head"><span>This week</span><span>Example</span></div>
      <div class="mock-row"><span class="dot" style="background:#f5c451">${SVG.calendar}</span><span><b>3 posts scheduled</b><small>Next: Thursday 6:30 PM, reel</small></span><span class="tag on">On time</span></div>
      <div class="mock-row"><span class="dot" style="background:#ef6a4c">${SVG.chat}</span><span><b>Comment-to-DM sent the link</b><small>To everyone who commented "price"</small></span><span class="tag on">Running</span></div>
      <div class="mock-row"><span class="dot" style="background:#8fb3d9">${SVG.search}</span><span><b>Your pricing page slipped on Google</b><small>Seen in this week's search report</small></span><span class="tag warn">Look at it</span></div>
      <div class="mock-row"><span class="dot" style="background:#3fbf74">${SVG.chart}</span><span><b>Which posts led to sales</b><small>From your Google Analytics, by post</small></span><span class="tag">Report</span></div>
      <figcaption class="mock-note">An illustration of the kind of things you'll see, not real data.</figcaption>
    </figure></div></section>`;

  const outcomes = `<section class="sec"><div class="wrap">
    <div class="sec-head center"><span class="kicker">What you can do</span><h2>Less time in five apps, more time on your business.</h2></div>
    <ul class="outcomes">
      <li><span class="ic">${SVG.calendar}</span><b>Post on time</b><span>Plan a week of posts in one sitting and let them go out by themselves.</span></li>
      <li><span class="ic">${SVG.chat}</span><b>Answer every message</b><span>One inbox, saved replies, and automations that send links for you.</span></li>
      <li><span class="ic">${SVG.search}</span><b>Climb in search</b><span>See your rankings, find what to fix, and know when something slips.</span></li>
      <li><span class="ic">${SVG.chart}</span><b>Know what brings sales</b><span>Find the posts and links that lead to sign-ups and revenue.</span></li>
    </ul></div></section>`;

  const areas = `<section class="sec alt" id="features"><div class="wrap">
    <div class="sec-head"><span class="kicker">Features</span><h2>Everything in one dashboard.</h2><p>Start with the part you need today. Everything else is there when you're ready.</p></div>
    ${AREAS.filter((a) => a.id !== "teams")
      .map(
        (a) => `<div class="area" id="area-${a.id}"><div class="area-head"><span class="kicker">${esc(a.name)}</span><h3>${esc(a.headline)}</h3><p>${esc(a.lead)}</p><p><a href="/features#${a.id}">More about ${esc(a.name.toLowerCase())} ${ICON.arrow}</a></p></div>
        <div class="feats">${featuresIn(a.id)
          .slice(0, 4)
          .map((f) => featureCard(f))
          .join("")}</div></div>`,
      )
      .join("")}
  </div></section>`;

  const how = `<section class="sec" id="how"><div class="wrap">
    <div class="sec-head center"><span class="kicker">How it works</span><h2>Up and running in minutes.</h2><p>No code and nothing to install. You can switch any part off at any time.</p></div>
    <ol class="steps3">
      <li><b>Create your account</b><span>Sign up with Google, or with an email and password.</span></li>
      <li><b>Connect what you use</b><span>Instagram and Google sign in with their own screens. Other services take a key that we store encrypted.</span></li>
      <li><b>Get to work</b><span>Schedule posts, switch on automations, read your reports, or ask Claude a question about any of it.</span></li>
    </ol></div></section>`;

  const who = `<section class="sec alt" id="who"><div class="wrap">
    <div class="sec-head center"><span class="kicker">For you or your clients</span><h2>Made for one brand or fifty.</h2></div>
    <div class="plans">
      <div class="plan"><span class="n">Individual</span><h3>For your own brand</h3><p>Creators, shop owners and small teams who look after one business.</p>
        <ul>${["Your Instagram, website and search in one place", "Automations that answer while you're busy", "A weekly summary in your inbox", "Claude can answer questions about all of it"].map((p) => `<li>${ICON.check}<span>${p}</span></li>`).join("")}</ul></div>
      <div class="plan"><span class="n">Agency</span><h3>For the brands you manage</h3><p>Agencies and freelancers who run social and search for clients.</p>
        <ul>${["A separate workspace for each client", "Team members with the right access", "Branded reports to send to clients", "Each client's keys and data kept apart"].map((p) => `<li>${ICON.check}<span>${p}</span></li>`).join("")}</ul>
        ${featuresIn("teams").some((f) => !f.live) ? `<p class="small"><span class="tag soon">Coming soon</span> Agency workspaces are in the final stages of testing.</p>` : ""}</div>
    </div></div></section>`;

  const trust = `<section class="sec" id="safe"><div class="wrap">
    <div class="sec-head"><span class="kicker">Safe by design</span><h2>Your accounts stay yours.</h2></div>
    <div class="trust">
      <div>${ICON.check}<b>Nothing posts without you</b><span>Posts and replies go out only from schedules and automations you set up, or after you say yes.</span></div>
      <div>${ICON.check}<b>Read-only Google access</b><span>We ask Google only for permission to read your Search Console and Analytics.</span></div>
      <div>${ICON.check}<b>Keys stored encrypted</b><span>Every sign-in and key is encrypted and never shown again.</span></div>
      <div>${ICON.check}<b>Each account kept apart</b><span>No account can see another's data, and we don't sell yours.</span></div>
      <div>${ICON.check}<b>A record of every action</b><span>Your activity log shows what was read or changed, and when.</span></div>
      <div>${ICON.check}<b>Leave any time</b><span>Remove a connection or delete your account and the data goes at once.</span></div>
    </div></div></section>`;

  const blog = latest.length
    ? `<section class="sec alt"><div class="wrap"><div class="sec-head"><span class="kicker">From the blog</span><h2>Guides and updates.</h2></div><div class="posts">${latest.slice(0, 3).map((p) => postCard(p, "h3")).join("")}</div><p style="margin-top:20px"><a href="/blog">All posts ${ICON.arrow}</a></p></div></section>`
    : "";

  const faq = `<section class="sec" id="faq"><div class="wrap"><div class="sec-head"><span class="kicker">Questions</span><h2>Frequently asked questions.</h2></div>
    <div class="faq">${FAQS.map((f) => `<details><summary>${esc(f.q)}</summary><p>${esc(f.a)}</p></details>`).join("")}</div>
    <div class="closer" style="margin-top:64px"><h2>Spend less time on social and search, and see more come from it.</h2><p>Create a free account, connect what you use, and have your first post scheduled in minutes.</p>
      <div class="ctas" style="justify-content:center">${startCta(c, "Get started free")}<a class="btn ghost" href="/contact">Talk to us</a></div></div>
  </div></section>`;

  const faqLd = { "@context": "https://schema.org", "@type": "FAQPage", mainEntity: FAQS.map((f) => ({ "@type": "Question", name: f.q, acceptedAnswer: { "@type": "Answer", text: f.a } })) };
  const appLd = {
    "@context": "https://schema.org",
    "@type": "SoftwareApplication",
    name: s.siteName,
    applicationCategory: "BusinessApplication",
    operatingSystem: "Web",
    url: `${c.origin}/`,
    description: s.tagline,
    offers: { "@type": "Offer", price: "0", priceCurrency: "USD", description: "Free during early access" },
    featureList: FEATURES.filter((f) => f.live).map((f) => f.title),
  };
  const siteLd = { "@context": "https://schema.org", "@type": "WebSite", name: s.siteName, url: `${c.origin}/` };
  return siteShell(c, {
    path: "/",
    title: `${s.siteName}: schedule Instagram posts, automate DMs and grow in search`,
    description: `${s.tagline} Post scheduler, Instagram inbox and comment-to-DM automation, search and site reports, and answers from Claude.`,
    main: `${hero}${outcomes}${areas}${how}${who}${trust}${blog}${faq}`,
    jsonLd: [orgJsonLd(c), siteLd, appLd, faqLd],
  });
}

// ---------- Features ----------
export function featuresPage(c: SiteCtx): string {
  const nav = `<div class="pills" style="margin-top:20px">${AREAS.map((a) => `<a class="pill" href="#${a.id}">${esc(a.name)}</a>`).join("")}</div>`;
  const body = AREAS.map(
    (a, i) => `<section class="sec${i % 2 ? " alt" : ""}" id="${a.id}"><div class="wrap"><div class="sec-head"><span class="kicker">${esc(a.name)}</span><h2>${esc(a.headline)}</h2><p>${esc(a.lead)}</p></div>
      <div class="feats">${featuresIn(a.id)
        .map((f) => featureCard(f, "h3"))
        .join("")}</div></div></section>`,
  ).join("");
  const closer = `<section class="sec"><div class="wrap"><div class="closer"><h2>Try it on your own accounts.</h2><p>It's free while we're in early access.</p><div class="ctas" style="justify-content:center">${startCta(c)}<a class="btn ghost" href="/docs/mcp">Using Claude? Read the docs</a></div></div></div></section>`;
  return siteShell(c, {
    path: "/features",
    title: "Features",
    description: "Post scheduler, Instagram inbox, comment-to-DM automation, competitor tracking, rank tracking, site health, AI visibility, reports and Claude, in one dashboard.",
    main: `${pageHero("Features", "Everything you can do", "Instagram, search, reports and Claude, in one place. Features marked coming soon are being tested and will switch on shortly.", nav)}${body}${closer}`,
    jsonLd: [orgJsonLd(c)],
  });
}

// ---------- Pricing ----------
export function pricingPage(c: SiteCtx): string {
  const plan = (name: string, title: string, text: string, points: string[], pick = false) =>
    `<div class="plan${pick ? " pick" : ""}"><span class="n">${name}</span><h3>${title}</h3><div class="price">Free <small>during early access</small></div><p>${text}</p><ul>${points.map((p) => `<li>${ICON.check}<span>${p}</span></li>`).join("")}</ul><div>${startCta(c, "Start free")}</div></div>`;
  const main = `${pageHero("Pricing", "Simple pricing", c.settings.pricingNote)}
  <section class="sec"><div class="wrap"><div class="plans">
    ${plan("Individual", "For your own brand", "Everything you need to run one brand's Instagram and search.", ["Post scheduler and inbox", "Comment-to-DM automation", "Search, website and Instagram reports", "Claude connection with your own data"], true)}
    ${plan("Agency", "For client work", "For agencies and freelancers looking after several brands.", ["Everything in Individual", "A workspace per client", "Team members and roles", "Branded client reports"])}
  </div>
  <div class="faq" style="margin-top:48px">
    <details><summary>Are there any costs at all?</summary><p>Using the app is free during early access. Some keyword and ranking lookups are paid by the data provider, DataForSEO, from your own DataForSEO balance. The cost of each one is shown before you spend it.</p></details>
    <details><summary>What happens when paid plans start?</summary><p>We'll say so on this page and by email first. Nothing is charged without your agreement.</p></details>
    <details><summary>Do you offer anything for agencies now?</summary><p>Yes. <a href="/contact">Get in touch</a> and tell us how many brands you look after.</p></details>
  </div></div></section>`;
  return siteShell(c, {
    path: "/pricing",
    title: "Pricing",
    description: `${c.settings.siteName} pricing: free while in early access, for individuals and agencies.`,
    main,
    jsonLd: [orgJsonLd(c)],
  });
}

// ---------- About ----------
export function aboutPage(c: SiteCtx): string {
  const s = c.settings;
  const main = `${pageHero("About", `About ${s.siteName}`, "We build tools that save small businesses and agencies time on social media and search.")}
  <section class="doc-body"><div class="wrap prose">
    <h2>Why we built it</h2>
    <p>Running a brand online means checking Instagram, Google Search Console, Analytics, an ads account and a handful of other tools, often every day. Each one has its own login, its own reports and its own way of hiding the one number you need.</p>
    <p>${esc(s.siteName)} brings the everyday jobs into one place: scheduling posts, answering messages, keeping an eye on search, and showing what actually leads to sales. And because AI assistants are now part of how people work, you can connect Claude and ask about all of it in plain words.</p>
    <h2>How we work</h2>
    <ul>
      <li><strong>Your accounts stay yours.</strong> We read what we need to show your reports, and only post or reply when you've set it up or said yes.</li>
      <li><strong>No surprises.</strong> Anything that costs money shows the cost first.</li>
      <li><strong>Honest numbers.</strong> Reports say what they can't measure as well as what they can.</li>
    </ul>
    <h2>Who we are</h2>
    <p>${esc(s.siteName)} is made by Shipsar, a web and software studio. Learn more at <a href="https://www.shipsar.com" rel="noopener">shipsar.com</a>.</p>
    <h2>Get in touch</h2>
    <p>Questions, ideas or a partnership? Use the <a href="/contact">contact form</a> and we'll reply by email.</p>
  </div></section>`;
  return siteShell(c, { path: "/about", title: "About", description: `What ${s.siteName} is, why we built it and how we work.`, main, jsonLd: [orgJsonLd(c)] });
}

// ---------- Docs ----------
export function docsIndexPage(c: SiteCtx, toolCount: number): string {
  const main = `${pageHero("Docs", "Documentation", "Guides for connecting your accounts and using your data in Claude.")}
  <section class="sec"><div class="wrap"><div class="posts">
    <article class="post-card"><h2><a href="/docs/mcp">Connect Claude (MCP)</a></h2><p>Add ${esc(c.settings.siteName)} to Claude as a custom connector, then use ${toolCount} tools on your own accounts. Every tool is listed with what it does.</p></article>
    <article class="post-card"><h2><a href="/features">What the app does</a></h2><p>A tour of the scheduler, inbox, automations, search tools and reports.</p></article>
    <article class="post-card"><h2><a href="${SKILLS_REPO}" rel="noopener">Free Claude skills</a></h2><p>Our open-source Agent Skills for Claude Code: building, testing, reviewing, SEO and writing. Free on GitHub.</p></article>
    <article class="post-card"><h2><a href="/llms.txt">llms.txt</a></h2><p>A short, plain-text summary of this site for AI assistants, with links to the full tool list in <a href="/llms-full.txt">llms-full.txt</a>.</p></article>
  </div></div></section>`;
  return siteShell(c, { path: "/docs", title: "Docs", description: `${c.settings.siteName} documentation: connecting Claude with MCP, and every tool it offers.`, main });
}

export function mcpDocsPage(c: SiteCtx, groups: ToolGroup[]): string {
  const total = groups.reduce((n, g) => n + g.tools.length, 0);
  const url = `${c.origin}/mcp`;
  const badge = (t: { readOnly: boolean; dryRun: boolean; paid: boolean }) =>
    [t.readOnly && !t.paid ? `<span class="tag on">Read only</span>` : "", t.dryRun ? `<span class="tag warn">Dry run first</span>` : "", t.paid ? `<span class="tag warn">Paid lookup</span>` : "", !t.readOnly && !t.dryRun ? `<span class="tag">Changes your settings</span>` : ""].join("");
  const toc = `<nav class="toc" aria-label="On this page"><b>On this page</b><ul><li><a href="#what">What it is</a></li><li><a href="#connect">Connect Claude</a></li><li><a href="#claude-code">Claude Code and other apps</a></li><li><a href="#safety">What Claude may do</a></li><li><a href="#tools">All ${total} tools</a><ul>${groups.map((g) => `<li><a href="#${slugify(g.name)}">${esc(g.name)}</a> (${g.tools.length})</li>`).join("")}</ul></li></ul></nav>`;
  const tools = groups
    .map(
      (g) => `<section class="tool-group" id="${slugify(g.name)}"><h2>${esc(g.name)}</h2><p>${esc(g.summary)}</p>${g.tools
        .map(
          (t) => `<article class="tool" id="tool-${esc(t.name)}"><h3><code>${esc(t.name)}</code>${esc(t.title)} ${badge(t)}</h3><p>${esc(t.description)}</p>${
            t.args.length
              ? `<details><summary>Arguments (${t.args.length})</summary><dl>${t.args.map((a) => `<dt>${esc(a.name)}${a.required ? " *" : ""}</dt><dd>${esc(a.description || "No description.")}</dd>`).join("")}</dl></details>`
              : ""
          }</article>`,
        )
        .join("")}</section>`,
    )
    .join("");
  const main = `${pageHero("Docs", "Connect Claude with MCP", `Use your Instagram, search, website and ads data in Claude. ${total} tools, all on your own accounts.`, `<p class="crumbs" style="margin-top:16px"><a href="/docs">Docs</a><span>/</span><span>MCP</span></p>`)}
  <section class="doc-body"><div class="wrap prose">
    ${toc}
    <h2 id="what">What it is</h2>
    <p>${esc(c.settings.siteName)} runs an MCP server: a connector that lets Claude and other AI apps use your connected accounts. Once it's added, you ask Claude in plain words ("which pages lost clicks this month?", "reply to the newest comment on my last reel") and Claude picks the right tools, reads the data and answers. Each tool works only on your own account's connections.</p>
    <p>Server address:</p>
    <pre class="codebox">${esc(url)}</pre>
    <h2 id="connect">Connect Claude</h2>
    <ol>
      <li><a href="/signup">Create an account</a> and connect the services you use on the <strong>Settings</strong> page (set your website first).</li>
      <li>On the <strong>MCP</strong> page, turn MCP access on. It starts off, and every tool call is refused while it's off.</li>
      <li>In Claude, open <strong>Settings › Connectors › Add custom connector</strong> and paste <code>${esc(url)}</code>.</li>
      <li>Claude opens a sign-in page here. Sign in and press <strong>Allow</strong>. You can disconnect the app at any time from the MCP page.</li>
    </ol>
    <h2 id="claude-code">Claude Code and other apps</h2>
    <p>Claude Code signs in the same way:</p>
    <pre class="codebox">claude mcp add --transport http ${esc(c.settings.siteName.toLowerCase().replace(/[^a-z0-9]+/g, "-"))} ${esc(url)}</pre>
    <p>Apps that can't sign in with OAuth can use a connector token from the MCP page, sent as <code>Authorization: Bearer &lt;token&gt;</code>. The server speaks Streamable HTTP and is stateless.</p>
    <h2 id="safety">What Claude may do</h2>
    <ul>
      <li><strong>Read only</strong> tools change nothing anywhere. Google access is read only.</li>
      <li><strong>Dry run first</strong> tools (posting, replying, hiding comments, sending messages, submitting URLs, ads) show exactly what would happen. Nothing happens until you agree and Claude sends <code>dry_run: false</code>.</li>
      <li><strong>Paid lookups</strong> use your own DataForSEO balance, and each answer says what it cost.</li>
      <li>Every call is recorded in your activity log, without keys or the data returned.</li>
    </ul>
    <h2 id="tools">All ${total} tools</h2>
    <p>This list is read from the server itself, so it always matches what Claude sees. Arguments marked * are required.</p>
  </div><div class="wrap">${tools}</div></section>`;
  const ld = {
    "@context": "https://schema.org",
    "@type": "TechArticle",
    headline: "Connect Claude with MCP",
    about: "Model Context Protocol server",
    url: `${c.origin}/docs/mcp`,
    publisher: { "@type": "Organization", name: c.settings.siteName },
  };
  return siteShell(c, {
    path: "/docs/mcp",
    title: "MCP docs: connect Claude and every tool",
    description: `How to add ${c.settings.siteName} to Claude as a custom connector, and what each of its ${total} MCP tools does.`,
    main,
    jsonLd: [ld],
  });
}

// ---------- Blog ----------
export const postDate = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" }) : "");

export function postCard(p: Post, level: "h2" | "h3" = "h2"): string {
  return `<article class="post-card"><div class="meta"><a href="/blog/category/${slugify(p.category)}">${esc(p.category)}</a><time datetime="${esc(p.publishAt ?? "")}">${postDate(p.publishAt)}</time><span>${readingMinutes(p.body)} min read</span></div>
    <${level}><a href="/blog/${esc(p.slug)}">${esc(p.title)}</a></${level}><p>${esc(p.summary)}</p></article>`;
}

export interface BlogListView {
  posts: Post[];
  categories: string[];
  tags: string[];
  filter?: { kind: "category" | "tag"; slug: string; label: string };
}

export function blogListPage(c: SiteCtx, v: BlogListView): string {
  const path = v.filter ? `/blog/${v.filter.kind}/${v.filter.slug}` : "/blog";
  const title = v.filter ? (v.filter.kind === "category" ? `${v.filter.label}` : `Posts tagged “${v.filter.label}”`) : "Blog";
  const pills = v.categories.length
    ? `<div class="pills" style="margin-top:20px"><a class="pill" href="/blog"${!v.filter ? ' aria-current="page"' : ""}>All</a>${v.categories.map((cat) => `<a class="pill" href="/blog/category/${slugify(cat)}"${v.filter?.kind === "category" && v.filter.slug === slugify(cat) ? ' aria-current="page"' : ""}>${esc(cat)}</a>`).join("")}</div>`
    : "";
  const list = v.posts.length ? `<div class="posts">${v.posts.map((p) => postCard(p)).join("")}</div>` : `<div class="empty">No posts here yet. Check back soon.</div>`;
  const tagCloud = v.tags.length ? `<div style="margin-top:40px"><h2 style="font-size:16px;margin-bottom:10px">Tags</h2><div class="pills">${v.tags.map((t) => `<a class="pill" href="/blog/tag/${slugify(t)}">${esc(t)}</a>`).join("")}</div></div>` : "";
  const ld = {
    "@context": "https://schema.org",
    "@type": "Blog",
    name: `${c.settings.siteName} blog`,
    url: `${c.origin}${path}`,
    blogPost: v.posts.slice(0, 20).map((p) => ({ "@type": "BlogPosting", headline: p.title, url: `${c.origin}/blog/${p.slug}`, datePublished: p.publishAt })),
  };
  return siteShell(c, {
    path,
    title,
    description: v.filter ? `${c.settings.siteName} blog: ${v.filter.label}.` : `Guides, tips and updates from ${c.settings.siteName} on Instagram, search and reporting.`,
    main: `${pageHero("Blog", title, v.filter ? `${v.posts.length} ${v.posts.length === 1 ? "post" : "posts"}.` : "Guides, tips and product updates on Instagram, search and reporting.", pills)}<section class="sec"><div class="wrap">${list}${tagCloud}</div></section>`,
    jsonLd: [ld],
  });
}

export function postPage(c: SiteCtx, p: Post, related: Post[], preview = false): string {
  const r = renderMarkdown(p.body);
  const url = `${c.origin}/blog/${p.slug}`;
  const toc = r.headings.length >= 3 ? `<nav class="toc" aria-label="In this post"><b>In this post</b><ul>${r.headings.map((h) => `<li><a href="#${esc(h.id)}">${esc(h.text)}</a></li>`).join("")}</ul></nav>` : "";
  const tags = p.tags.length ? `<div class="pills" style="margin-top:32px">${p.tags.map((t) => `<a class="pill" href="/blog/tag/${slugify(t)}">${esc(t)}</a>`).join("")}</div>` : "";
  const more = related.length ? `<section class="sec alt"><div class="wrap"><h2 style="margin-bottom:20px">Keep reading</h2><div class="posts">${related.slice(0, 3).map((x) => postCard(x, "h3")).join("")}</div></div></section>` : "";
  const ld = {
    "@context": "https://schema.org",
    "@type": "BlogPosting",
    headline: p.title,
    description: p.seoDescription || p.summary,
    datePublished: p.publishAt,
    dateModified: p.updatedAt,
    author: { "@type": "Person", name: p.author },
    publisher: { "@type": "Organization", name: c.settings.siteName },
    mainEntityOfPage: url,
    url,
    keywords: p.tags.join(", "),
    articleSection: p.category,
    wordCount: plainText(p.body).split(" ").filter(Boolean).length,
    ...(p.coverUrl ? { image: p.coverUrl } : {}),
  };
  const crumbsLd = {
    "@context": "https://schema.org",
    "@type": "BreadcrumbList",
    itemListElement: [
      { "@type": "ListItem", position: 1, name: "Blog", item: `${c.origin}/blog` },
      { "@type": "ListItem", position: 2, name: p.category, item: `${c.origin}/blog/category/${slugify(p.category)}` },
      { "@type": "ListItem", position: 3, name: p.title, item: url },
    ],
  };
  const hero = `<section class="s-hero s-hero-sm"><div class="wrap" style="max-width:800px">${preview ? `<p class="tag warn" style="margin-bottom:12px">Preview: not published</p>` : ""}<p class="crumbs"><a href="/blog">Blog</a><span>/</span><a href="/blog/category/${slugify(p.category)}">${esc(p.category)}</a></p><h1>${esc(p.title)}</h1><p class="lead">${esc(p.summary)}</p>
    <p class="meta" style="color:var(--mast-soft);margin-top:16px"><span>By ${esc(p.author)}</span><time datetime="${esc(p.publishAt ?? "")}">${postDate(p.publishAt)}</time><span>${readingMinutes(p.body)} min read</span></p></div></section>`;
  return siteShell(c, {
    path: `/blog/${p.slug}`,
    title: p.seoTitle || p.title,
    description: p.seoDescription || p.summary,
    ogType: "article",
    ogImage: p.coverUrl,
    noindex: preview,
    head: `${p.publishAt ? `<meta property="article:published_time" content="${esc(p.publishAt)}">` : ""}<meta property="article:modified_time" content="${esc(p.updatedAt)}"><meta property="article:section" content="${esc(p.category)}">${p.tags.map((t) => `<meta property="article:tag" content="${esc(t)}">`).join("")}`,
    main: `${hero}<article class="doc-body"><div class="wrap prose">${toc}${r.html}${tags}</div></article>${more}`,
    jsonLd: preview ? [] : [ld, crumbsLd],
  });
}

// ---------- Pages written in the admin panel ----------
export function writtenPage(c: SiteCtx, path: string, p: Pick<SitePage, "title" | "description" | "body" | "updatedAt">, opts: { kicker?: string; preview?: boolean } = {}): string {
  const r = renderMarkdown(p.body);
  return siteShell(c, {
    path,
    title: p.title,
    description: p.description || firstSentence(plainText(p.body)),
    noindex: opts.preview,
    main: `${pageHero(opts.kicker ?? c.settings.siteName, p.title, p.description)}<section class="doc-body"><div class="wrap prose">${opts.preview ? `<p class="tag warn">Preview: not saved</p>` : ""}<p class="updated">Last updated ${postDate(p.updatedAt)}</p>${r.html}</div></section>`,
  });
}

export function notFoundPage(c: SiteCtx, what = "page"): string {
  return siteShell(c, {
    path: "/404",
    title: "Not found",
    description: "This page doesn't exist.",
    noindex: true,
    main: `${pageHero("404", "We couldn't find that " + what, "It may have moved or never existed.", `<div class="ctas"><a class="btn primary" href="/">Go home</a><a class="btn ghost" href="/blog">Read the blog</a></div>`)}`,
  });
}
