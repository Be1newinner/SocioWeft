import { LOGO_MARK } from "./brand.js";
import { brand, esc, STYLE } from "./pages.js";

/**
 * Public pages anyone can open: privacy policy, terms of service, how to
 * delete your data (Meta asks for this URL), and the contact form that
 * emails the developer. Same rules as the other pages: no scripts, inline
 * CSS, the form posts back to this app.
 *
 * The legal text describes what this app actually stores and does (see the
 * README). Set LEGAL_NAME and LEGAL_ADDRESS so the pages name the operator
 * as its registered business; have the text checked before relying on it.
 */

export const LEGAL_UPDATED = "23 December 2026";
export const DEFAULT_CONTACT_EMAIL = "info@shipsar.com";

export interface LegalOpts {
  /** The app's address, e.g. https://mcp.shipsar.com. */
  origin: string;
  /** Who runs the service (LEGAL_NAME), e.g. "Shipsar Technologies Pvt. Ltd.". */
  legalName: string;
  /** Registered address (LEGAL_ADDRESS), shown when set. */
  legalAddress?: string | null;
  /** Where contact messages go (CONTACT_EMAIL). */
  contactEmail: string;
  signedIn?: boolean;
  /** Renders the page in another frame (the public site's layout, src/site/layout.ts) instead of this file's own. */
  wrap?: (path: string, title: string, description: string, body: string) => string;
}

const DOC_STYLE = `
.doc-top{background:var(--mast);color:var(--mast-fg);border-bottom:1px solid var(--mast-line)}
.doc-top .wrap{display:flex;align-items:center;justify-content:space-between;gap:12px;min-height:64px}
.doc-top nav{display:flex;gap:6px;flex-wrap:wrap}
.doc-top nav a{color:var(--mast-soft);text-decoration:none;font-size:14px;font-weight:600;padding:8px 10px;border-radius:var(--r-sm)}
.doc-top nav a:hover,.doc-top nav a[aria-current]{color:var(--mast-fg);background:color-mix(in srgb,var(--mast-fg) 8%,transparent)}
@media (max-width:719px){.doc-top nav a.opt{display:none}}
.doc{max-width:760px;margin:0 auto;padding:40px 20px 72px}
.doc h1{font-size:clamp(30px,4.6vw,44px);margin-bottom:8px}
.doc .updated{color:var(--ink-soft);font-size:14px;margin-bottom:28px}
.doc h2{font-size:20px;margin:32px 0 10px}
.doc p,.doc li{font-size:15.5px;line-height:1.65}
.doc p+p{margin-top:12px}
.doc ul{padding-left:22px;margin:10px 0}
.doc li+li{margin-top:6px}
.doc table{margin:12px 0}
.doc .card{background:var(--surface);border:1px solid var(--line);border-radius:var(--r-lg);padding:22px;display:grid;gap:16px;margin-top:8px}
.doc textarea{font:inherit;font-size:15px;padding:10px 12px;min-height:160px;border-radius:var(--r-sm);border:1px solid var(--line-strong);background:var(--surface);color:var(--ink);width:100%;resize:vertical}
.doc textarea:focus{outline:2px solid var(--coral);outline-offset:0;border-color:transparent}
.doc .trap{position:absolute;left:-10000px;width:1px;height:1px;overflow:hidden}
.doc-foot{border-top:1px solid var(--line);padding:24px 0 36px;font-size:13.5px;color:var(--ink-soft)}
.doc-foot .wrap{display:flex;flex-wrap:wrap;gap:10px 22px;justify-content:space-between}
.doc-foot nav{display:flex;flex-wrap:wrap;gap:8px 18px}
`;

/** Links to the public pages, for every footer. */
export const LEGAL_LINKS = [
  { href: "/privacy", label: "Privacy" },
  { href: "/terms", label: "Terms" },
  { href: "/data-deletion", label: "Data deletion" },
  { href: "/contact", label: "Contact" },
];

function shell(o: LegalOpts, path: string, title: string, description: string, body: string): string {
  if (o.wrap) return o.wrap(path, title, description, body);
  const nav = LEGAL_LINKS.map((l) => `<a${l.href === "/contact" ? "" : ' class="opt"'} href="${l.href}"${l.href === path ? ' aria-current="page"' : ""}>${l.label}</a>`).join("");
  const foot = `<footer class="doc-foot"><div class="wrap"><nav aria-label="Footer"><a href="/about">About</a>${LEGAL_LINKS.map((l) => `<a href="${l.href}">${l.label}</a>`).join("")}<a href="${o.signedIn ? "/" : "/login"}">${o.signedIn ? "Dashboard" : "Sign in"}</a></nav><span>© ${new Date().getFullYear()} ${esc(o.legalName)}</span></div></footer>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · SocioWeft</title><meta name="description" content="${esc(description)}"><link rel="canonical" href="${esc(o.origin)}${path}">
<meta name="color-scheme" content="light dark"><meta name="theme-color" content="#14213d"><link rel="icon" href="${LOGO_MARK}">
<style>${STYLE}${DOC_STYLE}</style></head><body><header class="doc-top"><div class="wrap">${brand("/about")}<nav aria-label="Pages">${nav}</nav></div></header>
<main class="doc">${body}</main>${foot}</body></html>`;
}

const who = (o: LegalOpts) => `${esc(o.legalName)}${o.legalAddress ? `, ${esc(o.legalAddress)}` : ""}`;
const mail = (o: LegalOpts) => `<a href="mailto:${esc(o.contactEmail)}">${esc(o.contactEmail)}</a>`;

export function privacyPage(o: LegalOpts): string {
  return shell(
    o,
    "/privacy",
    "Privacy policy",
    "What SocioWeft stores, why, who it shares data with, and how to delete it.",
    `<h1>Privacy policy</h1><p class="updated">Last updated ${LEGAL_UPDATED}</p>
<p>SocioWeft (the "service", at ${esc(o.origin)}) is run by ${who(o)} ("we"). It lets you connect your own Google, Bing, Microsoft Clarity, DataForSEO, PageSpeed and Instagram / Meta accounts and use them from Claude or another MCP client. This policy says what we keep, why, and what you can do about it. Questions: ${mail(o)} or the <a href="/contact">contact form</a>.</p>

<h2>What we store</h2>
<ul>
<li><b>Your account:</b> your email address, whether it is confirmed, and a scrypt hash of your password (never the password itself), or your Google sign-in instead of a password.</li>
<li><b>Your settings:</b> your website address, the on/off switch, your chosen Search Console properties, GA4 property id, DataForSEO market and Instagram account.</li>
<li><b>Instagram and Facebook automation, if you turn it on:</b> your rules, and for the people they answer: their id, name or username, an email or phone number they give, tags, which steps were sent (with the start of the comment that matched) and whether a link was opened. A comment waiting to be answered is kept until it is.</li>
<li><b>Connections:</b> the keys and sign-ins you give us for each service (a Google refresh token, a Meta access token, a LinkedIn sign-in, a Bing API key, a Clarity token, DataForSEO API login and password, a Google API key). They are encrypted with AES-256-GCM and never shown again.</li>
<li><b>LinkedIn Page data, if you connect LinkedIn:</b> your Pages' details, daily totals for the last 12 months, latest posts and follower totals by group, replaced each time we read them again. We don't collect who follows, reacts or comments. Removing the LinkedIn connection deletes it.</li>
<li><b>Access tokens:</b> connector tokens and OAuth tokens for Claude are stored only as SHA-256 hashes.</li>
<li><b>Activity log:</b> your last 1,000 tool calls: when, which token or app, which tool, its arguments (for example a keyword, a URL, or a reply you approved), the target and whether it was allowed, a dry run, applied or failed. We never log keys or the data a service sends back.</li>
<li><b>Short-lived records</b> in Redis that expire on their own: rate-limit counters (minutes to an hour), and one-time links to confirm your email (24 hours) or reset your password (1 hour).</li>
<li><b>Uploaded media:</b> photos, videos and images you upload (to the post scheduler, your link-in-bio page, report branding or Business Profile posts), kept in object storage under your account. Images for public pages and posts can be seen by anyone with their link.</li>
<li><b>A session cookie</b> that keeps you signed in for 12 hours. We use no analytics, advertising or tracking cookies. The pages run no scripts, except upload buttons, which only send the file you pick to storage.</li>
</ul>

<h2>Data from your connected services</h2>
<p>When you or your AI client calls a tool, we fetch the answer from the service you connected (for example your Search Console clicks, your GA4 report, your Instagram comments or Direct messages, or your Meta ad results) and pass it straight back to that client. Apart from the saved copies listed above, we don't keep these answers, sell them, use them for advertising, or use them to train models. Your AI client (for example Claude, under your own account with its provider) receives what the tools return, under that provider's terms.</p>
<p>Tools that change something (publishing to Instagram or a Facebook Page, editing or deleting Page posts, replying to or hiding comments, sending a Direct message, submitting URLs to search engines, creating or turning on Meta ads) run only when the request says so, and default to a dry run that changes nothing.</p>
<p><b>Google:</b> SocioWeft's use and transfer of information received from Google APIs adheres to the <a href="https://developers.google.com/terms/api-services-user-data-policy" rel="noopener">Google API Services User Data Policy</a>, including the Limited Use requirements. We ask only for read-only access to Search Console and Analytics, and refuse broader access.</p>
<p><b>Meta (Instagram and Facebook):</b> we use the permissions you grant when you connect (your Instagram professional account's profile, media, insights, comments, messages and publishing, the Facebook Pages you pick with their posts, comments and insights, and your ad accounts) only to run the tools you call, and we follow the Meta Platform Terms.</p>
<p><b>LinkedIn:</b> we only read the Pages you administer, to show you their report and answer the tools you call. We never post to LinkedIn.</p>

<h2>Who else handles data</h2>
<ul>
<li>The services you connect: Google, Microsoft (Bing Webmaster Tools, Clarity), DataForSEO, Meta (Instagram, Facebook, Meta Ads) and LinkedIn. Paid DataForSEO calls are billed to your own DataForSEO account.</li>
<li>Our hosting: Vercel (the app), our own PostgreSQL database server (accounts, encrypted connections, log), Upstash (Redis) and our email provider (sign-up, reset and contact emails).</li>
<li>Anthropic (the Claude API), only when you use the post scheduler's caption helper: we send it what you wrote about the post, the caption in the form and the captions of your best recent Instagram posts, to draft captions. Nothing else goes to it.</li>
<li>Nobody else. We don't sell or rent personal data. We may disclose data if the law requires it.</li>
</ul>

<h2>Contact form</h2>
<p>When you send the <a href="/contact">contact form</a>, your message, email address and (if you give it) phone number are emailed to us and kept in the app's admin inbox so we can reply. Messages are deleted after 12 months, or sooner if you ask.</p>

<h2>How long we keep it, and deleting it</h2>
<p>We keep your account until you delete it. Removing a connection deletes its stored key or token at once. <b>Deleting your account</b> (settings page, Your account) removes your account, tokens, connections and activity log at once. See <a href="/data-deletion">how to delete your data</a>, including how to remove the app from Facebook and Google.</p>

<h2>Security</h2>
<p>Connections are encrypted, passwords and tokens are hashed, pages send a strict Content-Security-Policy, forms only work from our own pages, and sign-in is rate limited. No system is perfectly secure; tell us at ${mail(o)} if you find a problem.</p>

<h2>Your rights</h2>
<p>You can see and change your settings, export what the settings page shows, remove connections, and delete your account at any time. Depending on where you live (for example under India's Digital Personal Data Protection Act or the EU/UK GDPR) you may also ask us for a copy of your data, to correct it, or to stop processing it: write to ${mail(o)}.</p>

<h2>Children</h2>
<p>The service is for businesses and people aged 18 or over. We don't knowingly collect data from children.</p>

<h2>Changes</h2>
<p>If we change this policy we'll update the date above, and email account holders about important changes.</p>`,
  );
}

export function termsPage(o: LegalOpts): string {
  return shell(
    o,
    "/terms",
    "Terms of service",
    "The terms for using SocioWeft.",
    `<h1>Terms of service</h1><p class="updated">Last updated ${LEGAL_UPDATED}</p>
<p>These terms are between you and ${who(o)} ("we") for SocioWeft at ${esc(o.origin)} (the "service"). By creating an account or using the service you agree to them. If you use it for a company, you agree for that company.</p>

<h2>The service</h2>
<p>SocioWeft connects accounts you own or manage (Google Search Console and Analytics, Bing Webmaster Tools, Microsoft Clarity, DataForSEO, PageSpeed, Instagram and Meta Ads) to Claude or another MCP client, through tools that read data and, when you ask, act for you. Features may change as these services change their APIs.</p>

<h2>Your account and tokens</h2>
<ul>
<li>Give a real email address and keep your password and connector tokens secret. Anyone with a token can use the tools on your account until you revoke it.</li>
<li>You're responsible for what's done with your account, including by AI clients you connect.</li>
<li>Only connect accounts you're allowed to use, and follow those services' own terms (Google, Microsoft, DataForSEO and Meta).</li>
</ul>

<h2>Actions, money and dry runs</h2>
<ul>
<li>Tools that publish, reply, hide or delete comments, send Direct messages, submit URLs, or create or change Meta ads default to a dry run. When you (or your AI client, on your instruction) send <code>dry_run: false</code>, the action is taken in your name and may be public or impossible to undo.</li>
<li>Paid DataForSEO tools charge your own DataForSEO balance. Meta ads you turn on spend your own ad account's budget. We're not responsible for those charges; check each dry run and your providers' billing.</li>
<li>Don't use the service to send spam, mislead people, break platform rules or the law, or message people who didn't contact you first.</li>
</ul>

<h2>Acceptable use</h2>
<p>Don't attack, overload or reverse-engineer the service, get around its limits, or use it to access accounts or data that aren't yours. We may suspend accounts that do.</p>

<h2>Fees</h2>
<p>The service is currently free. If we introduce paid plans we'll say so on the site first; nothing will be charged without your agreement.</p>

<h2>Your data</h2>
<p>Your data stays yours. Our <a href="/privacy">privacy policy</a> says what we store and how. You can remove connections or delete your account at any time.</p>

<h2>No warranty</h2>
<p>The service and the data it returns are provided "as is". Third-party data (search, analytics, SEO estimates, AI answers) can be incomplete, delayed or wrong; check it before relying on it. To the extent the law allows, we disclaim all warranties.</p>

<h2>Limits on liability</h2>
<p>To the extent the law allows, we aren't liable for indirect or consequential losses, lost profits, or actions taken or money spent through your account, and our total liability is limited to the amount you paid us in the 12 months before the claim (zero while the service is free).</p>

<h2>Ending</h2>
<p>You can stop using the service and delete your account at any time. We may suspend or end access for breach of these terms, or end the service with reasonable notice.</p>

<h2>Changes and law</h2>
<p>We may update these terms and will change the date above; for important changes we'll email account holders. These terms are governed by the laws of India, and the courts of New Delhi have jurisdiction, unless the law where you live says otherwise.</p>

<h2>Contact</h2>
<p>${mail(o)} or the <a href="/contact">contact form</a>.</p>`,
  );
}

export function dataDeletionPage(o: LegalOpts): string {
  return shell(
    o,
    "/data-deletion",
    "Delete your data",
    "How to delete your SocioWeft account and the data from Instagram, Facebook and Google connections.",
    `<h1>Delete your data</h1><p class="updated">Last updated ${LEGAL_UPDATED}</p>
<p>You can delete your data yourself at any time. Each step takes effect at once.</p>

<h2>Delete everything</h2>
<ol>
<li>Sign in at <a href="/login">${esc(o.origin)}/login</a>.</li>
<li>On the settings page, go to <b>Your account</b>, type your email to confirm, and press <b>Delete account</b>.</li>
</ol>
<p>This removes your account, connector tokens, connected apps, every stored connection (Google, Bing, Clarity, DataForSEO, PageSpeed, Instagram / Meta) and your activity log.</p>

<h2>Remove only Instagram and Meta data</h2>
<ol>
<li>On the settings page, open <b>Connections &gt; Instagram</b> and press <b>Remove</b>. This deletes the stored Meta access token and Instagram account details.</li>
<li>To stop the app's access on Meta's side too: in Facebook go to <b>Settings &amp; privacy &gt; Settings &gt; Business integrations</b> (or Apps and websites), find SocioWeft and press <b>Remove</b>.</li>
</ol>

<h2>Remove only Google data</h2>
<ol>
<li>On the settings page, open <b>Connections &gt; Google</b> and press <b>Remove</b>.</li>
<li>To stop the app's access on Google's side too, remove SocioWeft at <a href="https://myaccount.google.com/connections" rel="noopener">myaccount.google.com/connections</a>.</li>
</ol>

<h2>Can't sign in?</h2>
<p>Send a deletion request from the email address on your account to ${mail(o)} or through the <a href="/contact">contact form</a>. We'll confirm and delete the account within 30 days.</p>

<h2>What isn't stored</h2>
<p>Apart from what automation records if you turn it on, we don't keep your Instagram or Facebook posts, comments, messages, insights, ad results, or Google and Bing data: the tools fetch them when called and pass them straight to your AI client. See the <a href="/privacy">privacy policy</a>.</p>`,
  );
}

export interface ContactView {
  error?: string | null;
  sent?: boolean;
  /** Values to fill back in after an error. */
  values?: { message?: string; email?: string; phone?: string };
  /** False when the server can't send email. */
  canSend: boolean;
}

export function contactPage(o: LegalOpts, v: ContactView): string {
  const val = v.values ?? {};
  const err = v.error ? `<div class="alert error" role="alert"><span>${esc(v.error)}</span></div>` : "";
  const body = v.sent
    ? `<div class="alert ok" role="status"><span>Thanks, your message was sent. We'll reply by email, usually within two working days.</span></div><p><a href="/about">Back to SocioWeft</a></p>`
    : `${err}${v.canSend ? "" : `<div class="alert error" role="alert"><span>The form can't send messages right now. Please email ${esc(o.contactEmail)} instead.</span></div>`}
<form class="card" method="post" action="/contact">
  <label class="field">Your question or message<textarea name="message" required minlength="10" maxlength="5000">${esc(val.message)}</textarea></label>
  <div class="fields">
    <label class="field">Email, for our reply<input type="email" name="email" required maxlength="200" autocomplete="email" value="${esc(val.email)}"></label>
    <label class="field">Phone <span class="hint">(optional)</span><input type="tel" name="phone" maxlength="30" autocomplete="tel" value="${esc(val.phone)}"></label>
  </div>
  <div class="trap" aria-hidden="true"><label>Leave this empty<input type="text" name="website" tabindex="-1" autocomplete="off"></label></div>
  <p class="small soft">We use these details only to answer you (see the <a href="/privacy">privacy policy</a>).</p>
  <div><button class="btn primary" type="submit"${v.canSend ? "" : " disabled"}>Send message</button></div>
</form>`;
  return shell(
    o,
    "/contact",
    "Contact the developer",
    "Questions, problems or ideas about SocioWeft: send a message and we'll reply by email.",
    `<h1>Contact the developer</h1><p class="updated">Questions, a problem, a data request or an integration idea: write to us and we'll reply by email. You can also email ${mail(o)}.</p>${body}`,
  );
}

/** Checks a contact form. Returns the cleaned values, or the first problem. */
export function readContact(f: Record<string, string>): { ok: true; message: string; email: string; phone: string | null } | { ok: false; error: string; spam?: boolean } {
  if ((f.website ?? "").trim()) return { ok: false, error: "Refused.", spam: true };
  const message = (f.message ?? "").replace(/\r\n/g, "\n").trim();
  const email = (f.email ?? "").trim().toLowerCase();
  const phone = (f.phone ?? "").trim();
  if (message.length < 10) return { ok: false, error: "Please write a little more (at least 10 characters)." };
  if (message.length > 5000) return { ok: false, error: "Please keep the message under 5,000 characters." };
  if (email.length > 200 || !/^[a-z0-9._%+-]{1,64}@[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/i.test(email)) return { ok: false, error: "Enter a valid email address so we can reply." };
  if (phone && !/^\+?[0-9 ()-]{6,25}$/.test(phone)) return { ok: false, error: "Enter the phone number with digits, spaces, +, - or brackets only, or leave it empty." };
  return { ok: true, message, email, phone: phone || null };
}
