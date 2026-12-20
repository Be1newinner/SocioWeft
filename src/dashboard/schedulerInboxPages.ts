import type { Account } from "../external/store.js";
import { APP, appShell, esc } from "./pages.js";
import { CAPTION_MAX, TIME_ZONES, utcToZoned } from "../automation/publisher.js";
import { LEAD_STATUSES, type Contact, type LeadStatus, type SavedReply, type ScheduledPost } from "../automation/scheduleInboxStore.js";
import { windowOpen, type Conversation, type Message, type PostWithComments } from "../instagram/inbox.js";
import { ASSIST_STYLE, assistHidden, captionHelper, defaultSubmit, timesBlock } from "./schedulerAssistPages.js";
import type { AssistView } from "./schedulerAssist.js";

/**
 * Pages of the Automation section for Instagram: the post scheduler and the
 * unified inbox. Server-rendered with no scripts, like the rest of the app.
 * They sit in the dashboard's sidebar under Automation, beside the Instagram
 * auto-reply rules (src/dashboard/automation.ts).
 */

const SCHEDULER_INBOX_STYLE = `
.amain{display:grid;gap:28px;align-content:start}
.ahead h1{font-size:clamp(26px,3.6vw,34px)}
.ahead{display:flex;flex-wrap:wrap;gap:12px;align-items:end;justify-content:space-between}
.ahead p{color:var(--ink-soft);font-size:14px;margin-top:6px;max-width:70ch}
.card{background:var(--surface);border:1px solid var(--line);border-radius:var(--r-lg);padding:18px 20px;display:grid;gap:14px;min-width:0}
.card h2{font-size:18px}
.tabs{display:flex;gap:6px;flex-wrap:wrap;border-bottom:1px solid var(--line);padding-bottom:0}
.tabs a{padding:10px 14px;text-decoration:none;color:var(--ink-soft);font-weight:700;font-size:14px;border-bottom:2px solid transparent;margin-bottom:-1px}
.tabs a[aria-current=page]{color:var(--ink);border-color:var(--coral)}
.badge{display:inline-grid;place-items:center;min-width:20px;height:20px;padding:0 6px;border-radius:999px;background:var(--coral);color:var(--on-coral);font-size:11.5px;font-weight:800;margin-left:6px}
textarea{font:inherit;font-size:15px;padding:10px 12px;border-radius:var(--r-sm);border:1px solid var(--line-strong);background:var(--surface);color:var(--ink);width:100%;min-height:96px;resize:vertical}
textarea:focus{outline:2px solid var(--coral);outline-offset:0;border-color:transparent}
.radios{display:flex;flex-wrap:wrap;gap:8px}
.radios label{display:flex;gap:8px;align-items:center;border:1px solid var(--line-strong);border-radius:var(--r-sm);padding:8px 12px;font-size:14px;font-weight:600;cursor:pointer}
.radios input{width:16px;height:16px;min-height:0;margin:0;accent-color:var(--coral)}
.inline{display:flex;gap:8px;align-items:center;font-size:14px}
.inline input{width:18px;height:18px;min-height:0;margin:0;accent-color:var(--coral)}
/* Calendar */
.cal-head{display:flex;gap:10px;align-items:center;justify-content:space-between;flex-wrap:wrap}
.cal-head h2{font-size:20px}
.cal{display:grid;grid-template-columns:repeat(7,minmax(0,1fr));border:1px solid var(--line);border-radius:var(--r-lg);overflow:hidden;background:var(--surface)}
.cal .dow{background:var(--sand);font-size:12px;font-weight:700;color:var(--ink-soft);padding:8px;text-align:center}
.cal .day{min-height:104px;border-top:1px solid var(--line);border-left:1px solid var(--line);padding:6px;display:flex;flex-direction:column;gap:4px;min-width:0}
.cal .day:nth-child(7n+1){border-left:0}
.cal .day.out{background:color-mix(in srgb,var(--sand) 45%,transparent)}
.cal .day.today .num{background:var(--coral);color:var(--on-coral)}
.cal .num{font-size:12px;font-weight:800;color:var(--ink-soft);display:inline-grid;place-items:center;min-width:24px;height:24px;border-radius:999px}
.cal .dtop{display:flex;justify-content:space-between;align-items:center}
.cal .add{font-size:16px;text-decoration:none;color:var(--ink-soft);padding:0 6px;border-radius:var(--r-sm)}
.cal .add:hover{background:var(--sand);color:var(--ink)}
.chip{display:block;font-size:12px;line-height:1.3;padding:4px 6px;border-radius:var(--r-sm);text-decoration:none;color:var(--ink);background:var(--sand);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;border-left:3px solid var(--line-strong)}
.chip.queued,.chip.processing{border-left-color:var(--link)}
.chip.published{border-left-color:var(--good)}
.chip.failed{border-left-color:var(--bad);background:var(--bad-bg)}
@media (max-width:719px){.cal .day{min-height:64px;padding:4px}.chip{font-size:0;padding:3px;height:8px}.cal .dow{font-size:11px;padding:6px 2px}}
.list{display:grid;gap:0;border:1px solid var(--line);border-radius:var(--r-lg);background:var(--surface);overflow:hidden}
.item{display:grid;gap:8px;padding:14px 16px;border-top:1px solid var(--line)}
.item:first-child{border-top:0}
.item .meta{display:flex;flex-wrap:wrap;gap:6px 12px;align-items:center;font-size:13px;color:var(--ink-soft)}
.item .actions{display:flex;flex-wrap:wrap;gap:8px}
.item .actions .btn{min-height:36px;padding:6px 12px;font-size:13px}
.clip{overflow:hidden;text-overflow:ellipsis;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;font-size:14px}
.err-text{color:var(--bad);font-size:13px}
/* Inbox */
.inbox{display:grid;gap:20px}
@media (min-width:960px){.inbox{grid-template-columns:340px minmax(0,1fr);align-items:start}}
.convs{border:1px solid var(--line);border-radius:var(--r-lg);background:var(--surface);overflow:hidden}
.conv{display:grid;gap:3px;padding:12px 14px;border-top:1px solid var(--line);text-decoration:none;color:var(--ink)}
.conv:first-child{border-top:0}
.conv:hover{background:var(--sand)}
.conv[aria-current=true]{background:color-mix(in srgb,var(--coral) 12%,var(--surface))}
.conv .top{display:flex;justify-content:space-between;gap:8px;font-size:14px}
.conv .top b{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.conv .last{font-size:13px;color:var(--ink-soft);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.conv.unread .top b::before{content:"";display:inline-block;width:8px;height:8px;border-radius:50%;background:var(--coral);margin-right:6px;vertical-align:middle}
.tagrow{display:flex;flex-wrap:wrap;gap:4px}
.tagrow .tag{font-size:11px;padding:2px 8px}
.thread{display:grid;gap:8px;max-height:60vh;overflow-y:auto;padding:4px}
.bubble{max-width:78%;padding:9px 12px;border-radius:14px;font-size:14px;white-space:pre-wrap;overflow-wrap:anywhere;background:var(--sand)}
.bubble.mine{justify-self:end;background:color-mix(in srgb,var(--coral) 22%,var(--surface))}
.bubble small{display:block;font-size:11px;color:var(--ink-soft);margin-top:3px}
.comment{display:grid;gap:8px;padding:12px 0;border-top:1px solid var(--line)}
.comment:first-child{border-top:0}
.comment .reply{margin-left:18px;padding-left:10px;border-left:2px solid var(--line);font-size:13.5px}
details summary{cursor:pointer;font-size:13px;font-weight:700;color:var(--link)}
details[open] summary{margin-bottom:8px}
`;

function shell(title: string, account: Account, active: "scheduler" | "inbox", inner: string): string {
  return appShell({ account, active: active === "scheduler" ? "automation-scheduler" : "automation-inbox", title: `${title} · ${APP}`, main: `<style>${SCHEDULER_INBOX_STYLE}${active === "scheduler" ? ASSIST_STYLE : ""}</style><div class="amain">${inner}</div>` });
}

const ICON_OK = `<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="7" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M5 8.2l2 2 4-4.2" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const ICON_ERR = `<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="7" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M8 4.5v4.2M8 11.2v.1" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/></svg>`;
const alert = (kind: "error" | "ok", text: string | null | undefined) =>
  text ? `<div class="alert ${kind}" role="${kind === "error" ? "alert" : "status"}" style="margin:0">${kind === "error" ? ICON_ERR : ICON_OK}<span>${esc(text)}</span></div>` : "";
const field = (label: string, input: string, hint = "") => `<label class="field"><span>${esc(label)}${hint ? ` <span class="hint">${hint}</span>` : ""}</span>${input}</label>`;

const at = (isoTime: string | null | undefined, tz: string) =>
  isoTime ? new Date(isoTime).toLocaleString("en-IN", { timeZone: tz, day: "numeric", month: "short", hour: "numeric", minute: "2-digit" }) : "";
const ago = (isoTime: string, now: number) => {
  const m = Math.max(0, Math.round((now - Date.parse(isoTime)) / 60000));
  if (m < 1) return "now";
  if (m < 60) return `${m} min`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h`;
  return `${Math.round(h / 24)} d`;
};

/** Pages a not-connected account sees in place of the scheduler or inbox. */
export function notConnectedPage(account: Account, active: "scheduler" | "inbox", reason: string): string {
  const title = active === "scheduler" ? "Post scheduler" : "Inbox";
  return shell(
    title,
    account,
    active,
    `<div class="ahead"><div><h1>${title}</h1></div></div><div class="card"><p>${esc(reason)}</p><p><a class="btn primary" href="/settings#c-instagram">Go to Connections</a></p></div>`,
  );
}

// ---------- Scheduler ----------

export const KIND_LABEL: Record<string, string> = { image: "Photo", reel: "Reel", carousel: "Carousel", story: "Story" };
const STATUS_TAG: Record<string, string> = {
  queued: `<span class="tag">Scheduled</span>`,
  processing: `<span class="tag warn">Preparing</span>`,
  published: `<span class="tag on">Published</span>`,
  failed: `<span class="tag off">Failed</span>`,
  cancelled: `<span class="tag">Cancelled</span>`,
};

export interface SchedulerView {
  account: Account;
  username: string;
  /** The month shown, YYYY-MM, and the zone the calendar is drawn in. */
  month: string;
  tz: string;
  posts: ScheduledPost[];
  pending: ScheduledPost[];
  published: ScheduledPost[];
  /** The post being edited, or the form's values after an error. */
  editing?: ScheduledPost | null;
  values?: Partial<{ kind: string; media: string; caption: string; when: string; timeZone: string; shareToFeed: boolean }>;
  /** A day picked on the calendar, YYYY-MM-DD. */
  day?: string | null;
  cronReady: boolean;
  /** File uploads are set up (src/media/storage.ts): the form shows an upload button. */
  uploads?: boolean;
  /** Best posting times and the caption helper (src/dashboard/schedulerAssist.ts). */
  assist?: AssistView;
  notice?: string | null;
  error?: string | null;
  now: number;
}

const addMonths = (month: string, n: number) => {
  const [y, m] = month.split("-").map(Number);
  const d = new Date(Date.UTC(y, m - 1 + n, 1));
  return d.toISOString().slice(0, 7);
};

function calendar(v: SchedulerView): string {
  const [y, m] = v.month.split("-").map(Number);
  const first = new Date(Date.UTC(y, m - 1, 1));
  const startDow = (first.getUTCDay() + 6) % 7; // Monday first
  const days = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const today = utcToZoned(new Date(v.now).toISOString(), v.tz).slice(0, 10);
  const byDay = new Map<string, ScheduledPost[]>();
  for (const p of v.posts) {
    const d = utcToZoned(p.publishAt, v.tz).slice(0, 10);
    byDay.set(d, [...(byDay.get(d) ?? []), p]);
  }
  const cells: string[] = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((d) => `<div class="dow">${d}</div>`);
  const total = Math.ceil((startDow + days) / 7) * 7;
  for (let i = 0; i < total; i++) {
    const date = new Date(Date.UTC(y, m - 1, 1 + i - startDow));
    const key = date.toISOString().slice(0, 10);
    const inMonth = date.getUTCMonth() === m - 1;
    const posts = byDay.get(key) ?? [];
    const chips = posts
      .map((p) => {
        const time = utcToZoned(p.publishAt, v.tz).slice(11, 16);
        const label = `${time} ${KIND_LABEL[p.kind]}${p.caption ? ` · ${p.caption.slice(0, 40)}` : ""}`;
        const href = p.status === "published" && p.permalink ? esc(p.permalink) : `/automation/instagram/scheduler?m=${v.month}&amp;tz=${encodeURIComponent(v.tz)}&amp;edit=${esc(p.id)}#form`;
        return `<a class="chip ${p.status}" href="${href}" title="${esc(label)}">${esc(label)}</a>`;
      })
      .join("");
    const canAdd = key >= today;
    cells.push(
      `<div class="day${inMonth ? "" : " out"}${key === today ? " today" : ""}"><div class="dtop"><span class="num">${date.getUTCDate()}</span>${
        canAdd ? `<a class="add" href="/automation/instagram/scheduler?m=${v.month}&amp;tz=${encodeURIComponent(v.tz)}&amp;day=${key}#form" aria-label="Schedule a post on ${key}">+</a>` : ""
      }</div>${chips}</div>`,
    );
  }
  const monthName = first.toLocaleString("en-IN", { month: "long", year: "numeric", timeZone: "UTC" });
  const nav = (n: number, label: string) => `<a class="btn" href="/automation/instagram/scheduler?m=${addMonths(v.month, n)}&amp;tz=${encodeURIComponent(v.tz)}">${label}</a>`;
  return `<section class="card" aria-labelledby="cal-title"><div class="cal-head"><h2 id="cal-title">${esc(monthName)}</h2><div class="row" style="display:flex;gap:8px;flex-wrap:wrap">${nav(-1, "Previous")}<a class="btn" href="/automation/instagram/scheduler?tz=${encodeURIComponent(v.tz)}">Today</a>${nav(1, "Next")}</div></div>
    <div class="cal">${cells.join("")}</div>
    <p class="small soft">Times are in ${esc(v.tz)}. <a href="/automation/instagram/scheduler?m=${v.month}&amp;tz=${v.tz === "UTC" ? "Asia%2FKolkata" : "UTC"}">Show in ${v.tz === "UTC" ? "Asia/Kolkata" : "UTC"}</a></p></section>`;
}

function postForm(v: SchedulerView): string {
  const e = v.editing;
  const tz = v.values?.timeZone ?? e?.timeZone ?? v.tz;
  const kind = v.values?.kind ?? e?.kind ?? "image";
  const media = v.values?.media ?? (e ? e.media.map((m) => (e.kind === "carousel" || e.kind === "story") && m.type === "video" ? `video: ${m.url}` : m.url).join("\n") : "");
  const caption = v.values?.caption ?? e?.caption ?? "";
  const whenValue = v.values?.when ?? (e ? utcToZoned(e.publishAt, tz) : v.day ? `${v.day}T10:00` : "");
  const share = v.values?.shareToFeed ?? e?.shareToFeed ?? true;
  const kindRadio = (k: string, label: string) => `<label><input type="radio" name="kind" value="${k}"${kind === k ? " checked" : ""}> ${label}</label>`;
  const zones = [...new Set([tz, ...TIME_ZONES])].map((z) => `<option value="${esc(z)}"${z === tz ? " selected" : ""}>${esc(z)}</option>`).join("");
  return `<section class="card" id="form" aria-labelledby="form-title">
    <div><h2 id="form-title">${e ? "Change the scheduled post" : "Schedule a post"}</h2><p class="small soft" style="margin-top:4px">Posts as @${esc(v.username)}. Instagram downloads the media from its link, so each link must be public: your website, a CDN, S3 or Cloudinary. Photos must be JPEG; reels and videos MP4 (H.264, up to 15 minutes for reels).</p></div>
    <form method="post" action="/automation/instagram/scheduler/save" style="display:grid;gap:14px">
      ${defaultSubmit()}${assistHidden(v.assist)}${e ? `<input type="hidden" name="id" value="${esc(e.id)}">` : ""}<input type="hidden" name="m" value="${esc(v.month)}">
      <fieldset><legend>What to post</legend><div class="radios" style="margin-top:6px">${kindRadio("image", "Photo")}${kindRadio("reel", "Reel")}${kindRadio("carousel", "Carousel")}${kindRadio("story", "Story")}</div></fieldset>
      ${field("Media links", `<textarea name="media" rows="4" required placeholder="https://cdn.yoursite.com/launch.jpg">${esc(media)}</textarea>`, "one https:// link per line; a carousel takes 2 to 10, and a video in a carousel or story can start with <span class=\"mono\">video:</span>")}
      ${v.uploads ? uploadBlock() : ""}
      ${field("Caption", `<textarea name="caption" rows="5" maxlength="${CAPTION_MAX}" placeholder="Write the caption, with up to 30 hashtags">${esc(caption)}</textarea>`, `up to ${CAPTION_MAX} characters; stories have none`)}
      ${captionHelper(v.assist, v.username)}
      <div class="fields">${field("Date and time", `<input type="datetime-local" name="when" value="${esc(whenValue)}">`)}${field("Time zone", `<select name="tz">${zones}</select>`)}</div>
      ${timesBlock(v.assist, v.now)}
      <label class="inline"><input type="checkbox" name="share_to_feed" value="1"${share ? " checked" : ""}> Also show reels in the main feed</label>
      <div style="display:flex;gap:10px;flex-wrap:wrap"><button class="btn primary" type="submit" name="now" value="0">${e ? "Save changes" : "Schedule"}</button><button class="btn" type="submit" name="now" value="1">Publish now</button>${e ? `<a class="btn" href="/automation/instagram/scheduler?m=${v.month}&amp;tz=${encodeURIComponent(v.tz)}">Stop editing</a>` : ""}</div>
      <p class="small soft">Scheduled posts go out within a few minutes of their time. Instagram allows 100 posts in 24 hours per account; a post past the limit waits for room.</p>
    </form></section>`;
}

/** The upload button: hidden until its script runs, which then adds each uploaded file's link to the box above. */
function uploadBlock(): string {
  return `<div id="upload" data-endpoint="/automation/instagram/scheduler/upload" hidden><div style="display:grid;gap:6px">
      <span class="small">Or upload from your device: JPEG photos up to 8 MB, MP4 or MOV videos up to 300 MB</span>
      <div style="display:flex;gap:10px;flex-wrap:wrap;align-items:center"><input type="file" id="upload-file" accept="image/jpeg,video/mp4,video/quicktime" multiple><button class="btn" type="button" id="upload-btn">Upload</button></div>
      <span id="upload-status" class="small soft" role="status" aria-live="polite"></span>
    </div></div><script src="/automation/instagram/scheduler/upload.js" defer></script>`;
}

function postItem(p: ScheduledPost, v: SchedulerView): string {
  const media = p.media.length > 1 ? `${p.media.length} items` : p.media[0]?.url ?? "";
  const actions =
    p.status === "published"
      ? p.permalink
        ? `<a class="btn" href="${esc(p.permalink)}" rel="noopener">Open on Instagram</a>`
        : ""
      : `<a class="btn" href="/automation/instagram/scheduler?m=${v.month}&amp;tz=${encodeURIComponent(v.tz)}&amp;edit=${esc(p.id)}#form">Change</a>
        <form method="post" action="/automation/instagram/scheduler/now"><input type="hidden" name="id" value="${esc(p.id)}"><button class="btn" type="submit">${p.status === "failed" ? "Retry now" : "Publish now"}</button></form>
        <form method="post" action="/automation/instagram/scheduler/cancel"><input type="hidden" name="id" value="${esc(p.id)}"><button class="btn danger" type="submit">Cancel</button></form>`;
  return `<div class="item"><div class="meta">${STATUS_TAG[p.status]}<b style="color:var(--ink)">${KIND_LABEL[p.kind]}</b><span>${esc(at(p.status === "published" ? p.publishedAt : p.publishAt, p.timeZone))} (${esc(p.timeZone)})</span><span>@${esc(p.igUsername)}</span></div>
    ${p.caption ? `<p class="clip">${esc(p.caption)}</p>` : ""}<p class="mono soft">${esc(media)}</p>
    ${p.error ? `<p class="err-text">${esc(p.error)}</p>` : p.note ? `<p class="small soft">${esc(p.note)}</p>` : ""}
    ${actions ? `<div class="actions">${actions}</div>` : ""}</div>`;
}

export function schedulerPage(v: SchedulerView): string {
  const cronWarn = v.cronReady ? "" : alert("error", "Scheduled posts won't go out on their own yet: this server's CRON_SECRET isn't set, so the publishing job can't run. Publish now still works.");
  const pending = v.pending.length ? `<div class="list">${v.pending.map((p) => postItem(p, v)).join("")}</div>` : `<div class="empty">Nothing waiting. Schedule a post above or pick a day on the calendar.</div>`;
  const done = v.published.length ? `<div class="list">${v.published.map((p) => postItem(p, v)).join("")}</div>` : `<div class="empty">Posts published from here show up here.</div>`;
  return shell(
    "Post scheduler",
    v.account,
    "scheduler",
    `<div class="ahead"><div><h1>Post scheduler</h1><p>Queue photos, reels, carousels and stories for @${esc(v.username)}, and they publish at the time you set.</p></div></div>
    ${cronWarn}${alert("ok", v.notice)}${alert("error", v.error)}
    ${postForm(v)}${calendar(v)}
    <section style="display:grid;gap:12px"><h2>Waiting and failed</h2>${pending}</section>
    <section style="display:grid;gap:12px"><h2>Recently published</h2>${done}</section>`,
  );
}

// ---------- Inbox ----------

export const LEAD_LABEL: Record<LeadStatus, string> = { new: "New lead", contacted: "Contacted", qualified: "Qualified", customer: "Customer", not_a_fit: "Not a fit" };

export interface InboxView {
  account: Account;
  username: string;
  tab: "messages" | "comments" | "replies";
  conversations?: Conversation[];
  nextCursor?: string | null;
  unread?: Set<string>;
  contacts?: Map<string, Contact>;
  /** The open conversation. */
  open?: { conversation: Conversation; messages: Message[] } | null;
  posts?: PostWithComments[];
  /** When the Comments tab was last opened; newer comments are marked new. */
  commentsSeenAt?: string | null;
  savedReplies: SavedReply[];
  editingReply?: SavedReply | null;
  allTags?: string[];
  filter?: { status?: string; tag?: string };
  /** What Instagram couldn't give (a missing permission, a Page without a token). */
  problem?: string | null;
  notice?: string | null;
  error?: string | null;
  now: number;
}

const contactKey = (username: string) => username.toLowerCase();

const savedReplySelect = (replies: SavedReply[]) =>
  replies.length
    ? `<label class="field" style="flex:0 1 240px"><span>Or a saved reply</span><select name="reply_id"><option value="">None</option>${replies.map((r) => `<option value="${esc(r.id)}">${esc(r.title)}</option>`).join("")}</select></label>`
    : "";

function contactTags(c: Contact | undefined): string {
  if (!c) return "";
  const parts = [c.status ? `<span class="tag on">${esc(LEAD_LABEL[c.status])}</span>` : "", ...c.tags.map((t) => `<span class="tag">${esc(t)}</span>`)].filter(Boolean);
  return parts.length ? `<div class="tagrow">${parts.join("")}</div>` : "";
}

function contactForm(key: string, c: Contact | undefined, back: string): string {
  const options = [`<option value="">No status</option>`, ...LEAD_STATUSES.map((s) => `<option value="${s}"${c?.status === s ? " selected" : ""}>${LEAD_LABEL[s]}</option>`)].join("");
  return `<details${c ? "" : ""}><summary>Lead status, tags and note</summary><form method="post" action="/automation/instagram/inbox/contact" style="display:grid;gap:12px">
    <input type="hidden" name="key" value="${esc(key)}"><input type="hidden" name="back" value="${esc(back)}">
    <div class="fields">${field("Status", `<select name="status">${options}</select>`)}${field("Tags", `<input name="tags" maxlength="400" value="${esc(c?.tags.join(", ") ?? "")}" placeholder="wholesale, mumbai">`, "comma-separated")}</div>
    ${field("Private note", `<textarea name="note" rows="2" maxlength="1000">${esc(c?.note ?? "")}</textarea>`)}
    <div><button class="btn" type="submit">Save</button></div></form></details>`;
}

function messagesTab(v: InboxView): string {
  const convs = v.conversations ?? [];
  const f = v.filter ?? {};
  const shown = convs.filter((c) => {
    const ct = v.contacts?.get(contactKey(c.person.username));
    if (f.status && ct?.status !== f.status) return false;
    if (f.tag && !ct?.tags.includes(f.tag)) return false;
    return true;
  });
  const qs = (extra: Record<string, string | undefined>) => {
    const p = new URLSearchParams();
    for (const [k, val] of Object.entries({ status: f.status, tag: f.tag, ...extra })) if (val) p.set(k, val);
    const s = p.toString();
    return s ? `?${s.replace(/&/g, "&amp;")}` : "";
  };
  const list = shown.length
    ? shown
        .map((c) => {
          const ct = v.contacts?.get(contactKey(c.person.username));
          const current = v.open?.conversation.id === c.id;
          return `<a class="conv${v.unread?.has(c.id) ? " unread" : ""}" href="/automation/instagram/inbox${qs({ c: c.id })}"${current ? ` aria-current="true"` : ""}>
            <span class="top"><b>@${esc(c.person.username)}</b><span class="small soft">${esc(ago(c.updatedAt, v.now))}</span></span>
            <span class="last">${c.last ? `${c.last.mine ? "You: " : ""}${esc(c.last.text || "Sent an attachment")}` : ""}</span>${contactTags(ct)}</a>`;
        })
        .join("")
    : `<div class="empty" style="border:0">${convs.length ? "No conversation matches this filter." : "No Instagram conversations yet."}</div>`;
  const statusOpts = [`<option value="">Any status</option>`, ...LEAD_STATUSES.map((s) => `<option value="${s}"${f.status === s ? " selected" : ""}>${LEAD_LABEL[s]}</option>`)].join("");
  const tagOpts = [`<option value="">Any tag</option>`, ...(v.allTags ?? []).map((t) => `<option value="${esc(t)}"${f.tag === t ? " selected" : ""}>${esc(t)}</option>`)].join("");
  const filter = `<form method="get" action="/automation/instagram/inbox" class="fields" style="gap:8px"><label class="field" style="flex:1 1 120px"><span class="sr">Status</span><select name="status">${statusOpts}</select></label><label class="field" style="flex:1 1 120px"><span class="sr">Tag</span><select name="tag">${tagOpts}</select></label><button class="btn" type="submit">Filter</button></form>`;
  const more = v.nextCursor ? `<a class="conv" href="/automation/instagram/inbox${qs({ after: v.nextCursor })}" style="text-align:center;font-weight:700;color:var(--link)">Older conversations</a>` : "";

  let right = `<div class="card"><p class="soft">Pick a conversation to read and answer it.</p></div>`;
  if (v.open) {
    const { conversation: c, messages } = v.open;
    const key = contactKey(c.person.username);
    const ct = v.contacts?.get(key);
    const open = windowOpen(c.lastFromPersonAt, v.now);
    const closesIn = c.lastFromPersonAt ? Date.parse(c.lastFromPersonAt) + 24 * 3600 * 1000 - v.now : 0;
    const bubbles = messages.length
      ? messages.map((m) => `<div class="bubble${m.mine ? " mine" : ""}">${esc(m.text || "Sent an attachment (open Instagram to see it)")}<small>${esc(at(m.at, "Asia/Kolkata"))}</small></div>`).join("")
      : `<p class="soft">No messages to show.</p>`;
    const back = `/automation/instagram/inbox?c=${encodeURIComponent(c.id)}`;
    const reply = open
      ? `<form method="post" action="/automation/instagram/inbox/send" style="display:grid;gap:10px"><input type="hidden" name="c" value="${esc(c.id)}">
          ${field("Reply", `<textarea name="text" rows="3" maxlength="1000" placeholder="Write a message"></textarea>`, `you can answer for ${Math.max(1, Math.round(closesIn / 3600000))} more hour(s)`)}
          <div class="fields">${savedReplySelect(v.savedReplies)}<button class="btn primary" type="submit">Send</button></div></form>`
      : `<p class="small soft">Instagram lets a business answer only within 24 hours of the person's last message, so replying is closed until @${esc(c.person.username)} writes again.</p>`;
    right = `<section class="card" aria-label="Conversation with @${esc(c.person.username)}"><div class="cal-head"><div><h2>@${esc(c.person.username)}</h2>${contactTags(ct)}</div>
        <form method="post" action="/automation/instagram/inbox/unread"><input type="hidden" name="c" value="${esc(c.id)}"><button class="btn" type="submit">Mark unread</button></form></div>
      <div class="thread">${bubbles}</div>${reply}${contactForm(key, ct, back)}</section>`;
  }
  return `<div class="inbox"><div style="display:grid;gap:10px">${filter}<div class="convs">${list}${more}</div></div>${right}</div>`;
}

function commentsTab(v: InboxView): string {
  const posts = v.posts ?? [];
  if (!posts.length) return `<div class="empty">No posts with comments yet.</div>`;
  return posts
    .map((p) => {
      const comments = p.comments.length
        ? p.comments
            .map((c) => {
              const ct = v.contacts?.get(contactKey(c.username));
              const privateOk = v.now - Date.parse(c.at) < 7 * 24 * 3600 * 1000;
              return `<div class="comment"><div class="meta" style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;font-size:13px"><b>@${esc(c.username)}</b><span class="soft">${esc(ago(c.at, v.now))}</span>${v.commentsSeenAt !== undefined && (!v.commentsSeenAt || Date.parse(c.at) > Date.parse(v.commentsSeenAt)) ? `<span class="tag on">New</span>` : ""}${c.hidden ? `<span class="tag warn">Hidden</span>` : ""}${contactTags(ct)}</div>
                <p style="font-size:14px;white-space:pre-wrap;overflow-wrap:anywhere">${esc(c.text)}</p>
                ${c.replies.map((r) => `<p class="reply"><b>@${esc(r.username)}</b> ${esc(r.text)}</p>`).join("")}
                <details><summary>Answer</summary><form method="post" action="/automation/instagram/inbox/comment" style="display:grid;gap:10px"><input type="hidden" name="comment" value="${esc(c.id)}"><input type="hidden" name="username" value="${esc(c.username)}">
                  ${field("Message", `<textarea name="text" rows="2" maxlength="1000"></textarea>`)}
                  <div class="fields">${savedReplySelect(v.savedReplies)}<button class="btn primary" type="submit" name="how" value="public">Reply publicly</button>${privateOk ? `<button class="btn" type="submit" name="how" value="private">Send as a DM</button>` : ""}</div>
                  <p class="small soft">${privateOk ? "A DM to a commenter can be sent once, within 7 days of the comment." : "A DM is no longer possible: Instagram allows it only within 7 days of the comment."}</p></form>
                <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:8px"><form method="post" action="/automation/instagram/inbox/hide"><input type="hidden" name="comment" value="${esc(c.id)}"><input type="hidden" name="hide" value="${c.hidden ? "0" : "1"}"><button class="btn" type="submit">${c.hidden ? "Unhide" : "Hide"}</button></form></div>
                ${contactForm(contactKey(c.username), ct, "/automation/instagram/inbox?tab=comments")}</details></div>`;
            })
            .join("")
        : `<p class="small soft">No comments on this post.</p>`;
      return `<section class="card"><div class="cal-head"><div><h2 style="font-size:16px">${esc(p.caption ? p.caption.slice(0, 90) : "Post without a caption")}</h2><p class="small soft">${esc(at(p.at, "Asia/Kolkata"))} · ${p.commentsCount} comment(s)</p></div>${p.permalink ? `<a class="btn" href="${esc(p.permalink)}" rel="noopener">Open post</a>` : ""}</div><div>${comments}</div></section>`;
    })
    .join("");
}

function repliesTab(v: InboxView): string {
  const e = v.editingReply;
  const list = v.savedReplies.length
    ? `<div class="list">${v.savedReplies
        .map(
          (r) => `<div class="item"><div class="meta"><b style="color:var(--ink)">${esc(r.title)}</b></div><p class="clip">${esc(r.body)}</p><div class="actions"><a class="btn" href="/automation/instagram/inbox?tab=replies&amp;edit=${esc(r.id)}">Change</a>
            <form method="post" action="/automation/instagram/inbox/replies/delete"><input type="hidden" name="id" value="${esc(r.id)}"><button class="btn danger" type="submit">Delete</button></form></div></div>`,
        )
        .join("")}</div>`
    : `<div class="empty">No saved replies yet.</div>`;
  return `<section class="card"><h2>${e ? "Change the saved reply" : "New saved reply"}</h2><form method="post" action="/automation/instagram/inbox/replies/save" style="display:grid;gap:12px">${e ? `<input type="hidden" name="id" value="${esc(e.id)}">` : ""}
      ${field("Name", `<input name="title" maxlength="60" required value="${esc(e?.title ?? "")}" placeholder="Price list">`)}
      ${field("Message", `<textarea name="body" rows="4" maxlength="1000" required>${esc(e?.body ?? "")}</textarea>`, "<span class=\"mono\">{username}</span> becomes the person's Instagram username")}
      <div style="display:flex;gap:10px"><button class="btn primary" type="submit">Save</button>${e ? `<a class="btn" href="/automation/instagram/inbox?tab=replies">Stop editing</a>` : ""}</div></form></section>${list}`;
}

export function inboxPage(v: InboxView): string {
  const unread = v.unread?.size ?? 0;
  const tab = (id: InboxView["tab"], label: string, extra = "") => `<a href="/automation/instagram/inbox${id === "messages" ? "" : `?tab=${id}`}"${v.tab === id ? ` aria-current="page"` : ""}>${label}${extra}</a>`;
  const body = v.tab === "messages" ? messagesTab(v) : v.tab === "comments" ? commentsTab(v) : repliesTab(v);
  return shell(
    "Inbox",
    v.account,
    "inbox",
    `<div class="ahead"><div><h1>Inbox</h1><p>Direct messages and comments for @${esc(v.username)} in one place. Answer with saved replies and tag people as leads.</p></div><a class="btn" href="/automation/instagram/inbox${v.tab === "messages" ? "" : `?tab=${v.tab}`}">Refresh</a></div>
    ${alert("ok", v.notice)}${alert("error", v.error)}${alert("error", v.problem)}
    <nav class="tabs" aria-label="Inbox">${tab("messages", "Messages", unread ? `<span class="badge">${unread}</span>` : "")}${tab("comments", "Comments")}${tab("replies", "Saved replies")}</nav>
    ${body}`,
  );
}
