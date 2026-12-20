import { alert, APP, appShell, esc } from "../dashboard/pages.js";
import type { Account } from "../external/store.js";
import { barChart, CHART_STYLE, lineChart } from "./charts.js";
import { interactions, POSTS_SAMPLED, postsPerWeek } from "./discovery.js";
import { MAX_COMPETITORS, type Snapshot, type StoredPost } from "./store.js";
import type { CompetitorSummary } from "./summary.js";

/** The competitors page: server-rendered, no scripts, like the rest of the dashboard. */

export interface CompetitorsView {
  account: Account;
  /** The connected Instagram account (its own numbers can be tracked too, as a baseline). */
  igUsername: string | null;
  /** Why snapshots can't run (Instagram not connected or expired), or null. */
  igProblem: string | null;
  summaries: CompetitorSummary[];
  selected?: { summary: CompetitorSummary; history: Snapshot[]; posts: StoredPost[] } | null;
  notice?: string | null;
  error?: string | null;
  /** The username typed into the add form, kept after an error. */
  value?: string;
}

const PAGE_STYLE = `
.card{background:var(--surface);border:1px solid var(--line);border-radius:var(--r-lg);padding:18px 20px;display:grid;gap:12px;min-width:0}
.card h3 small{font-weight:500;color:var(--ink-soft);font-size:13px}
.stack{display:grid;gap:20px;padding-top:16px}
.grid2{display:grid;gap:20px}@media (min-width:880px){.grid2{grid-template-columns:1fr 1fr}}
.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:10px}
.stat{background:var(--sand);border-radius:var(--r-md);padding:12px 14px}
.stat b{display:block;font-size:22px;font-variant-numeric:tabular-nums;letter-spacing:-.01em}
.stat span{font-size:12.5px;color:var(--ink-soft)}
.up{color:var(--good)}.down{color:var(--bad)}
td .row{display:flex;gap:8px;flex-wrap:wrap;justify-content:flex-end}
td .btn{min-height:36px;padding:6px 12px;font-size:13px}
`;

const nf = (v: number | null | undefined, digits = 0) => (v === null || v === undefined ? "–" : new Intl.NumberFormat("en-IN", { maximumFractionDigits: digits }).format(v));
const pct = (v: number | null | undefined, digits = 2) => (v === null || v === undefined ? "–" : `${nf(v, digits)}%`);
const signed = (v: number | null, suffix = "") =>
  v === null ? `<span class="soft">–</span>` : `<span class="${v > 0 ? "up" : v < 0 ? "down" : "soft"}">${v > 0 ? "+" : v < 0 ? "−" : ""}${nf(Math.abs(v), suffix ? 2 : 0)}${suffix}</span>`;
const when = (iso: string | null | undefined) =>
  iso ? new Date(iso).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" }) : "not yet";
const postDay = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", year: "numeric" }) : "–");

/** Only links to instagram.com itself are drawn as links. */
const igLink = (url: string | null, text: string) => (url && /^https:\/\/(www\.)?instagram\.com\//.test(url) ? `<a href="${esc(url)}" rel="noreferrer nofollow">${esc(text)}</a>` : esc(text));

const ICON_ERR = `<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="7" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M8 4.5v4.2M8 11.2v.1" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/></svg>`;

const isYou = (s: CompetitorSummary, v: CompetitorsView) => Boolean(v.igUsername && s.username === v.igUsername.toLowerCase());

function overview(v: CompetitorsView): string {
  if (!v.summaries.length) {
    return `<div class="empty">No accounts tracked yet. Add a competitor's Instagram username above. ${v.igUsername ? `Add your own, <strong>@${esc(v.igUsername)}</strong>, too, to compare against it.` : ""}</div>`;
  }
  const rows = v.summaries
    .map(
      (s) => `<tr>
        <td data-label="Account"><a href="/competitors?c=${esc(s.id)}"><strong>@${esc(s.username)}</strong></a>${isYou(s, v) ? ` <span class="tag on">You</span>` : ""}${s.name ? `<span class="small soft" style="display:block">${esc(s.name)}</span>` : ""}${s.lastError ? `<span class="err">${esc(s.lastError)}</span>` : ""}</td>
        <td data-label="Followers" class="num">${nf(s.followers)}</td>
        <td data-label="7 days" class="num">${signed(s.followers7d)}</td>
        <td data-label="30 days" class="num">${signed(s.followers30d)}${s.followers30dPct !== null ? ` <span class="small soft">(${s.followers30dPct > 0 ? "+" : ""}${nf(s.followers30dPct, 2)}%)</span>` : ""}</td>
        <td data-label="Posts, 30 days" class="num">${s.posts30d === null ? "–" : nf(s.posts30d)}</td>
        <td data-label="Engagement" class="num">${pct(s.engagementRate)}${s.likesHidden ? `<span class="small soft" style="display:block">likes hidden</span>` : ""}</td>
        <td data-label="Updated" class="num">${esc(when(s.lastSnapshotAt))}</td>
        <td class="wide"><div class="row">
          <form method="post" action="/competitors/refresh"><input type="hidden" name="id" value="${esc(s.id)}"><button class="btn" type="submit">Refresh</button></form>
          <form method="post" action="/competitors/remove"><input type="hidden" name="id" value="${esc(s.id)}"><button class="btn danger" type="submit">Remove</button></form>
        </div></td></tr>`,
    )
    .join("");
  const table = `<div class="table"><table><thead><tr><th>Account</th><th>Followers</th><th>7 days</th><th>30 days</th><th>Posts, 30 days</th><th>Engagement</th><th>Updated</th><th><span class="sr">Actions</span></th></tr></thead><tbody>${rows}</tbody></table></div>`;
  const bars = barChart(
    v.summaries.map((s) => ({ label: `@${s.username}`, value: s.engagementRate, you: isYou(s, v) })),
    { label: "Engagement rate", format: (x) => `${nf(x, 2)}%` },
  );
  const growth = barChart(
    v.summaries.map((s) => ({ label: `@${s.username}`, value: s.followers30dPct, you: isYou(s, v) })),
    { label: "Follower growth over 30 days", format: (x) => `${x > 0 ? "+" : ""}${nf(x, 2)}%` },
  );
  return `${table}
    <div class="grid2">
      <div class="card"><h3>Engagement rate <small>likes and comments per post, as a share of followers</small></h3>${bars}</div>
      <div class="card"><h3>Follower growth <small>last 30 days</small></h3>${v.summaries.some((s) => s.followers30dPct !== null) ? growth : `<p class="empty">Growth shows once an account has 30 days of snapshots.</p>`}</div>
    </div>`;
}

function detail(v: CompetitorsView): string {
  const sel = v.selected;
  if (!sel) return "";
  const s = sel.summary;
  const followers = lineChart(
    sel.history.map((h) => ({ day: h.day, value: h.followers })),
    { label: `@${s.username} followers` },
  );
  const engagement = lineChart(
    sel.history.map((h) => ({ day: h.day, value: h.engagementRate })),
    { label: `@${s.username} engagement rate`, format: (x) => `${nf(x, 2)}%` },
  );
  const perWeek = postsPerWeek(sel.posts.slice(0, 12));
  const top = [...sel.posts].sort((a, b) => interactions(b) - interactions(a)).slice(0, 5);
  const postRow = (p: StoredPost) =>
    `<tr><td data-label="Posted" class="num">${esc(postDay(p.postedAt))}</td><td data-label="Type">${esc((p.productType === "REELS" ? "Reel" : p.mediaType === "CAROUSEL_ALBUM" ? "Carousel" : p.mediaType === "VIDEO" ? "Video" : "Photo"))}</td><td data-label="Likes" class="num">${p.likes === null ? `<span class="soft">hidden</span>` : nf(p.likes)}</td><td data-label="Comments" class="num">${nf(p.comments)}</td><td data-label="Caption" class="wrap">${igLink(p.permalink, p.caption ? (p.caption.length > 110 ? `${p.caption.slice(0, 109)}…` : p.caption) : "Open post")}</td></tr>`;
  const table = (list: StoredPost[]) =>
    list.length
      ? `<div class="table"><table><thead><tr><th>Posted</th><th>Type</th><th>Likes</th><th>Comments</th><th>Caption</th></tr></thead><tbody>${list.map(postRow).join("")}</tbody></table></div>`
      : `<div class="empty">No posts read yet.</div>`;
  return `<section class="card" id="detail" aria-labelledby="detail-title">
      <h2 id="detail-title">${igLink(`https://www.instagram.com/${s.username}/`, `@${s.username}`)}${isYou(s, v) ? ` <span class="tag on">You</span>` : ""}</h2>
      ${s.name ? `<p class="soft">${esc(s.name)}</p>` : ""}
      <div class="stats">
        <div class="stat"><b>${nf(s.followers)}</b><span>followers</span></div>
        <div class="stat"><b>${signed(s.followers30d)}</b><span>followers, 30 days</span></div>
        <div class="stat"><b>${pct(s.engagementRate)}</b><span>engagement rate</span></div>
        <div class="stat"><b>${nf(s.avgLikes, 1)}</b><span>average likes${s.likesHidden ? " (some hidden)" : ""}</span></div>
        <div class="stat"><b>${nf(s.avgComments, 1)}</b><span>average comments</span></div>
        <div class="stat"><b>${perWeek === null ? "–" : nf(perWeek, 1)}</b><span>posts a week</span></div>
      </div>
      <div class="grid2">
        <div><h3 style="margin-bottom:8px">Followers</h3>${followers}</div>
        <div><h3 style="margin-bottom:8px">Engagement rate</h3>${engagement}</div>
      </div>
      <h3>Best posts <small>by likes plus comments</small></h3>${table(top)}
      <h3>Latest posts</h3>${table(sel.posts.slice(0, 12))}
      <p class="small soft">Numbers come from Instagram's public business profile data, read once a day. Engagement averages the latest ${POSTS_SAMPLED} posts.</p>
    </section>`;
}

export function competitorsPage(v: CompetitorsView): string {
  const full = v.summaries.length >= MAX_COMPETITORS;
  const addForm = v.igProblem
    ? `<div class="alert error" role="alert" style="margin:0">${ICON_ERR}<span>${esc(v.igProblem)} <a href="/settings#c-instagram">Instagram settings</a></span></div>`
    : full
      ? `<p class="soft small">You're tracking ${MAX_COMPETITORS} accounts, the most allowed. Remove one to add another.</p>`
      : `<form method="post" action="/competitors/add"><div class="fields"><label class="field">Instagram username or profile link<input name="username" required maxlength="200" autocomplete="off" placeholder="@competitor" value="${esc(v.value ?? "")}"><span class="hint">Business and Creator accounts only; Instagram doesn't share personal accounts.</span></label><button class="btn primary" type="submit">Track</button></div></form>`;
  const main = `<style>${CHART_STYLE}${PAGE_STYLE}</style>
    <div class="pagehead"><div><h1>Competitors</h1><p>Follow rival Instagram Business and Creator accounts. Their followers, posts and engagement are saved once a day, so you can see how they grow next to you.</p></div></div>
    <div class="stack">${alert("ok", v.notice)}${alert("error", v.error)}
      <section class="card" aria-label="Track an account"><h3>Track an account <small>${v.summaries.length} of ${MAX_COMPETITORS}</small></h3>${addForm}</section>
      ${detail(v)}
      ${overview(v)}
      <p class="small soft">Claude can read this too, with the ig_competitors and ig_competitor_history tools.</p></div>`;
  return appShell({ account: v.account, active: "competitors", title: `Competitors · ${APP}`, main });
}
