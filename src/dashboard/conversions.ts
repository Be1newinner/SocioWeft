import type { ServerResponse } from "node:http";
import { conversionReport, instagramLookup, KEY_EVENT, LIMITS_NOTE, type Scope } from "../attribution/report.js";
import { hasUtm, MEDIUMS, tagUrl, utmFor, type Medium } from "../attribution/utm.js";
import { recentMedia, type MediaItem } from "../automation/messenger.js";
import { automationStore } from "../automation/webhook.js";
import { accountToolConfig } from "../external/accountEnv.js";
import type { DashboardConfig } from "../external/config.js";
import type { Account, ExternalStore } from "../external/store.js";
import type { FetchLike } from "../gate.js";
import { GraphClient } from "../instagram/graph.js";
import { alert, appShell, APP, esc, field } from "./pages.js";

/**
 * Reports > Post conversions: which Instagram posts, DM automations and bio
 * links led to visits, key events and revenue in the account's GA4 (read
 * only), and a form that makes tracked links. Plain HTML, no scripts.
 */

export interface ConversionsCtx {
  res: ServerResponse;
  route: string;
  method: string;
  query: URLSearchParams;
  account: Account;
  store: ExternalStore;
  config: DashboardConfig;
  fetch?: FetchLike;
  html: (res: ServerResponse, status: number, body: string, headers?: Record<string, string>) => void;
  /** The page CSP with Instagram's image hosts added to img-src (post thumbnails). */
  cspWithInstagramImages: string;
}

export const CONVERSIONS_PATH = "/conversions";
const RANGES = [7, 28, 90] as const;

const STYLE = `<style>
.kpis4{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px}
.kpis4 div{background:var(--surface);border:1px solid var(--line);border-radius:var(--r-md);padding:12px 14px}
.kpis4 b{display:block;font-size:24px;font-variant-numeric:tabular-nums}
.kpis4 small{color:var(--ink-soft);font-size:13px}
.filters{display:flex;flex-wrap:wrap;gap:10px;align-items:end}
.filters .field{min-width:140px}
.post{display:flex;gap:10px;align-items:center;min-width:220px}
.post img,.post .ph{width:44px;height:44px;border-radius:6px;object-fit:cover;background:var(--sand);flex:none}
.post span{overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;font-size:13px}
td.n,th.n{text-align:right;font-variant-numeric:tabular-nums}
.note{font-size:13px;color:var(--ink-soft)}
.out{font-family:ui-monospace,monospace;font-size:13px}
</style>`;

const fmt = (n: number | null | undefined, d = 0) => (n === null || n === undefined ? "–" : n.toLocaleString("en-IN", { maximumFractionDigits: d }));
const money = (n: number, cur?: string) => (cur ? `${cur} ${fmt(n, 2)}` : fmt(n, 2));
const MEDIUM_LABEL: Record<string, string> = { dm: "DM automation", bio: "Bio link", story: "Story link", social: "Post link", "hand-tagged": "Tagged by hand" };

type Report = Awaited<ReturnType<typeof conversionReport>>;

function shell(c: ConversionsCtx, main: string): string {
  return appShell({ account: c.account, active: "reports-conversions", title: `Post conversions · ${APP}`, main: `${STYLE}${main}` });
}

const head = `<div class="pagehead"><div><p class="small soft" style="margin:0 0 4px">Reports</p><h1>Post conversions</h1><p>Which Instagram posts, DM automations and bio links brought visits, key events and sales to your site, from your GA4 property (read only).</p></div></div>`;

function filters(days: number, keyEvent: string, scope: Scope): string {
  const opt = (v: string, label: string, sel: boolean) => `<option value="${v}"${sel ? " selected" : ""}>${label}</option>`;
  return `<form class="filters" method="get" action="${CONVERSIONS_PATH}">
    ${field("Period", `<select name="days">${RANGES.map((d) => opt(String(d), `Last ${d} days`, d === days)).join("")}</select>`)}
    ${field("Key event", `<input name="key_event" maxlength="40" pattern="[A-Za-z][A-Za-z0-9_]*" value="${esc(keyEvent)}" placeholder="All key events">`, "e.g. purchase, sign_up")}
    ${field("Credit", `<select name="scope">${opt("session", "Each visit's source", scope === "session")}${opt("first_user", "First source of each user", scope === "first_user")}</select>`)}
    <button class="btn" type="submit">Show</button></form>`;
}

function postCell(p: { media_id: string; caption?: string; permalink?: string; thumb?: string | null }): string {
  const img = p.thumb && /^https:\/\//.test(p.thumb) ? `<img src="${esc(p.thumb)}" alt="" loading="lazy">` : `<span class="ph"></span>`;
  const text = esc(p.caption || `Post ${p.media_id}`);
  const label = p.permalink && /^https:\/\/(www\.)?instagram\.com\//.test(p.permalink) ? `<a href="${esc(p.permalink)}" rel="noopener noreferrer" target="_blank">${text}</a>` : text;
  return `<div class="post">${img}<span>${label}</span></div>`;
}

function reportHtml(r: Report, ruleNames: Map<string, string>): string {
  const cur = typeof (r as { currency?: string }).currency === "string" ? (r as { currency?: string }).currency : undefined;
  const t = r.totals;
  const share = t.instagram.sessions ? Math.round((t.tagged.sessions / t.instagram.sessions) * 100) : 0;
  const kpis = `<div class="kpis4">
    <div><small>Visits from Instagram</small><b>${fmt(t.instagram.sessions)}</b></div>
    <div><small>Key events</small><b>${fmt(t.instagram.key_events)}</b></div>
    <div><small>Revenue</small><b>${money(t.instagram.revenue, cur)}</b></div>
    <div><small>Visits we can trace to a post or link</small><b>${share}%</b></div></div>`;
  const nums = (n: { sessions: number; key_events: number; revenue: number }) => `<td class="n">${fmt(n.sessions)}</td><td class="n">${fmt(n.key_events)}</td><td class="n">${money(n.revenue, cur)}</td>`;
  const posts = r.by_post.length
    ? `<div class="table"><table><thead><tr><th>Post</th><th>Via</th><th class="n">Visits</th><th class="n">Key events</th><th class="n">Revenue</th><th class="n">Reach</th><th class="n">Revenue per 1,000 reached</th></tr></thead><tbody>${r.by_post
        .map((p) => `<tr><td>${postCell(p)}</td><td>${esc(p.mediums.map((m) => MEDIUM_LABEL[m] ?? m).join(", "))}</td>${nums(p)}<td class="n">${fmt(p.reach)}</td><td class="n">${p.revenue_per_1k_reach === null || p.revenue_per_1k_reach === undefined ? "–" : money(p.revenue_per_1k_reach, cur)}</td></tr>`)
        .join("")}</tbody></table></div>`
    : `<div class="empty">No visits were traced to a post yet. Tie a DM automation to one post, or make a tracked link for a post below.</div>`;
  const name = (s: Report["by_source"][number]) =>
    s.rule_id ? `Automation: ${ruleNames.get(s.rule_id) ?? s.rule_id}` : s.link_id ? `Bio link ${s.link_id}` : s.label ? s.label : (MEDIUM_LABEL[s.medium] ?? s.medium);
  const sources = r.by_source.length
    ? `<div class="table"><table><thead><tr><th>Link</th><th>Type</th><th class="n">Visits</th><th class="n">Key events</th><th class="n">Revenue</th></tr></thead><tbody>${r.by_source
        .map((s) => `<tr><td>${esc(name(s))}</td><td>${esc(MEDIUM_LABEL[s.medium] ?? s.medium)}</td>${nums(s)}</tr>`)
        .join("")}</tbody></table></div>`
    : `<div class="empty">No tagged visits yet. Links in DM automations are tagged from now on; links made below are tagged too.</div>`;
  const untagged = t.untagged.sessions
    ? `<p class="note">${fmt(t.untagged.sessions)} visits from Instagram had no tags (${esc(r.untagged_by_medium.map((m) => `${m.medium}: ${fmt(m.sessions)}`).join(", "))}), with ${fmt(t.untagged.key_events)} key events and ${money(t.untagged.revenue, cur)} revenue. Those can't be traced to a post.</p>`
    : "";
  const gaNotes = [(r as { thresholds?: string }).thresholds, (r as { other_row?: string }).other_row, (r as { instagram?: string }).instagram].filter(Boolean) as string[];
  return `${kpis}
    <section class="panel"><header><h2>By post</h2><p>Visits, key events and revenue credited to each post through its tagged links.</p></header><div class="body">${posts}</div></section>
    <section class="panel"><header><h2>By DM automation and link</h2></header><div class="body">${sources}${untagged}${gaNotes.map((n) => `<p class="note">${esc(n)}</p>`).join("")}</div></section>`;
}

function linkBuilder(media: MediaItem[] | null, q: URLSearchParams): string {
  const url = (q.get("url") ?? "").trim().slice(0, 2000);
  const medium = ((MEDIUMS as readonly string[]).includes(q.get("medium") ?? "") ? q.get("medium") : "story") as Medium;
  const post = /^\d{1,40}$/.test(q.get("post") ?? "") ? q.get("post")! : "";
  const label = (q.get("label") ?? "").slice(0, 60);
  let out = "";
  if (url) {
    if (!/^https?:\/\/[^\s]+$/i.test(url)) out = alert("error", "The link must start with https:// or http://.");
    else if (hasUtm(url)) out = alert("ok", "This link already has utm_ tags, so it stays as it is.");
    else out = field("Your tracked link", `<input class="out" readonly value="${esc(tagUrl(url, utmFor(medium, { mediaId: post || null, content: label || null })))}">`, "Copy it into your story link sticker, bio or message");
  }
  const posts = media?.length
    ? `<select name="post"><option value="">Not tied to a post</option>${media.map((m) => `<option value="${esc(m.id)}"${m.id === post ? " selected" : ""}>${esc((m.caption || m.id).slice(0, 60))}</option>`).join("")}</select>`
    : `<input name="post" inputmode="numeric" pattern="[0-9]*" maxlength="40" value="${esc(post)}" placeholder="Instagram media id (optional)">`;
  const mediumOpts = MEDIUMS.map((m) => `<option value="${m}"${m === medium ? " selected" : ""}>${esc(MEDIUM_LABEL[m])}</option>`).join("");
  return `<section class="panel" id="link"><header><h2>Make a tracked link</h2><p>Adds the tags this report reads. Links in your DM automations are tagged for you.</p></header><div class="body">
    <form method="get" action="${CONVERSIONS_PATH}#link" style="display:grid;gap:10px">
      ${field("Link", `<input name="url" type="url" maxlength="2000" required value="${esc(url)}" placeholder="https://yoursite.com/offer">`)}
      <div class="filters">${field("Where it goes", `<select name="medium">${mediumOpts}</select>`)}${field("Post", posts)}${field("Label", `<input name="label" maxlength="60" value="${esc(label)}" placeholder="optional, e.g. diwali-story">`)}</div>
      <div><button class="btn primary" type="submit">Make link</button></div>
    </form>${out}</div></section>`;
}

const limitsHtml = `<section class="panel"><header><h2>What these numbers can't show</h2></header><div class="body"><ul class="note" style="margin:0;padding-left:18px;display:grid;gap:6px">${LIMITS_NOTE.map((l) => `<li>${esc(l)}</li>`).join("")}</ul></div></section>`;

/** Handles /conversions; false when the route isn't this page. */
export async function handleConversions(c: ConversionsCtx): Promise<boolean> {
  if (c.route !== CONVERSIONS_PATH.slice(1) || c.method !== "GET") return false;
  const days = (RANGES as readonly number[]).includes(Number(c.query.get("days"))) ? Number(c.query.get("days")) : 28;
  const keyEvent = KEY_EVENT.test(c.query.get("key_event") ?? "") ? c.query.get("key_event")! : "";
  const scope: Scope = c.query.get("scope") === "first_user" ? "first_user" : "session";

  const connections = await c.store.connections(c.account.id);
  const tools = accountToolConfig(connections, c.config.google);
  const gaProblem = tools.google.config.problems.analytics;
  const googleClient = tools.google.oauthClient;
  const propertyId = tools.google.config.ga4PropertyId;

  const ig = connections.instagram;
  const igLive = ig && !(ig.expiresAt && Date.parse(ig.expiresAt) <= Date.now()) ? ig : null;
  const graph = igLive ? new GraphClient(igLive.token, c.config.meta?.appSecret ?? null, c.fetch) : null;

  const [reportPart, media] = await Promise.all([
    (async () => {
      if (gaProblem || !googleClient || !propertyId) return alert("error", `${gaProblem ?? "Connect Google and set your GA4 property under Settings."} Then come back here.`);
      try {
        const r = await conversionReport(
          googleClient,
          propertyId,
          { startDate: `${days}daysAgo`, endDate: "yesterday", keyEvent: keyEvent || undefined, scope, reachFor: 10, limit: 25 },
          graph && igLive ? instagramLookup(graph, igLive.igUserId) : undefined,
        );
        return reportHtml(r, await namesOfRules(c, igLive?.igUserId));
      } catch (e) {
        return alert("error", `GA4 didn't answer: ${e instanceof Error ? e.message : String(e)}`);
      }
    })(),
    graph && igLive ? recentMedia(graph, igLive.igUserId, 24).catch(() => null) : Promise.resolve(null),
  ]);
  c.html(c.res, 200, shell(c, `${head}<div class="work">${filters(days, keyEvent, scope)}${reportPart}${linkBuilder(media, c.query)}${limitsHtml}</div>`), {
    "content-security-policy": c.cspWithInstagramImages,
  });
  return true;
}

async function namesOfRules(c: ConversionsCtx, igUserId: string | undefined): Promise<Map<string, string>> {
  if (!igUserId) return new Map();
  try {
    return new Map((await automationStore(c.store).rules(c.account.id, igUserId)).map((r) => [r.id, r.name]));
  } catch {
    return new Map();
  }
}
