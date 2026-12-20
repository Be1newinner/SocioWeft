import { esc } from "./pages.js";
import { average, blockLabel, BLOCK_HOURS, DAY_NAMES, lift, nextSlotTime, type BestTimes } from "../automation/bestTimes.js";
import { BRIEF_MAX, composeCaption, TONES } from "../automation/captionAssist.js";
import type { AssistView } from "./schedulerAssist.js";

/**
 * The scheduler form's helper parts: best posting times and the caption
 * helper. Plain HTML; every button sends the whole form to
 * /automation/instagram/scheduler/assist (formaction), skipping the form's
 * required-field checks, and the page comes back with the result.
 */

export const ASSIST_STYLE = `
.assist{border:1px solid var(--line);border-radius:var(--r-lg);padding:14px 16px;display:grid;gap:12px;background:color-mix(in srgb,var(--sand) 35%,var(--surface))}
.assist h3{font-size:15px}
.assist .row{display:flex;gap:10px;flex-wrap:wrap;align-items:end}
.drafts{display:grid;gap:10px}
.draft{border:1px solid var(--line);border-radius:var(--r-sm);background:var(--surface);padding:12px;display:grid;gap:8px}
.draft p{white-space:pre-wrap;overflow-wrap:anywhere;font-size:14px}
.draft .tags{font-size:13px;color:var(--link);overflow-wrap:anywhere}
.draft .btn,.slot .btn{min-height:34px;padding:5px 12px;font-size:13px}
.slots{display:grid;gap:8px}
.slot{display:flex;gap:10px;align-items:center;justify-content:space-between;flex-wrap:wrap;border:1px solid var(--line);border-radius:var(--r-sm);background:var(--surface);padding:10px 12px;font-size:14px}
.heat{border-collapse:collapse;font-size:11.5px;width:100%;max-width:560px}
.heat th{font-weight:700;color:var(--ink-soft);padding:3px;text-align:center}
.heat td{height:22px;border:2px solid var(--surface);border-radius:4px;text-align:center;color:var(--ink-soft)}
.heat .h0{background:color-mix(in srgb,var(--coral) 8%,var(--surface))}
.heat .h1{background:color-mix(in srgb,var(--coral) 22%,var(--surface))}
.heat .h2{background:color-mix(in srgb,var(--coral) 38%,var(--surface))}
.heat .h3{background:color-mix(in srgb,var(--coral) 58%,var(--surface))}
.heat .h4{background:color-mix(in srgb,var(--coral) 80%,var(--surface));color:var(--on-coral)}
.default-submit,.sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}
.assist summary{font-size:15px;font-weight:700;color:var(--ink)}
`;

const ACTION = "/automation/instagram/scheduler/assist";
/** A helper button; the fragment brings the page back to that helper. */
const button = (value: string, label: string, to: "best-times" | "caption-helper" | "form") =>
  `<button class="btn" type="submit" formaction="${ACTION}#${to}" formnovalidate name="assist" value="${esc(value)}">${label}</button>`;

const message = (a: AssistView | undefined, place: "times" | "caption") =>
  a?.place !== place
    ? ""
    : a.error
      ? `<p class="err-text" role="alert">${esc(a.error)}</p>`
      : a.notice
        ? `<p class="small" role="status">${esc(a.notice)}</p>`
        : "";

/** "Thu, 24 Dec at 19:00" for a form time YYYY-MM-DDTHH:MM. */
export function slotLabel(local: string): string {
  const d = new Date(`${local}:00Z`);
  return `${d.toLocaleDateString("en-IN", { timeZone: "UTC", weekday: "short", day: "numeric", month: "short" })} at ${local.slice(11, 16)}`;
}

/**
 * Pressing Enter in a field submits the form with its first submit button.
 * This one comes first so Enter still means Schedule, not a helper.
 */
export const defaultSubmit = () => `<button class="default-submit" type="submit" name="now" value="0" tabindex="-1" aria-hidden="true">Schedule</button>`;

/** The helpers' state, sent back with the next press. */
export function assistHidden(a: AssistView | undefined): string {
  if (!a) return "";
  const out: string[] = [];
  if (a.drafts?.length) out.push(`<input type="hidden" name="assist_drafts" value="${esc(JSON.stringify(a.drafts))}">`);
  if (a.times) out.push(`<input type="hidden" name="assist_times" value="${esc(JSON.stringify(a.times))}">`);
  return out.join("");
}

/** Shade 0 to 4, against the account's average (2 is average). */
const level = (ratio: number) => Math.max(0, Math.min(4, Math.round((ratio - 0.7) / 0.15)));

function heatmap(t: BestTimes): string {
  const avg = average(t);
  const head = `<tr><th scope="col"><span class="sr-only">Day</span></th>${t.blocks.map((_, b) => `<th scope="col">${String(b * BLOCK_HOURS).padStart(2, "0")}</th>`).join("")}</tr>`;
  const rows = t.cells
    .map(
      (row, day) =>
        `<tr><th scope="row">${DAY_NAMES[day]}</th>${row
          .map((c, b) => {
            const label = `${DAY_NAMES[day]} ${blockLabel(b * BLOCK_HOURS)}: ${c.posts ? `${(c.score / avg).toFixed(1)} times your average, ${c.posts} post${c.posts === 1 ? "" : "s"}` : "no posts"}`;
            return c.posts ? `<td class="h${level(c.score / avg)}" title="${esc(label)}"><span class="sr-only">${esc(label)}</span>${c.posts}</td>` : `<td title="${esc(label)}"><span class="sr-only">${esc(label)}</span></td>`;
          })
          .join("")}</tr>`,
    )
    .join("");
  return `<table class="heat"><caption class="small soft" style="text-align:left;padding-bottom:4px">Darker is better; the number is how many posts went up then. Hours start at the column's time, in ${esc(t.tz)}.</caption>${head}${rows}</table>`;
}

/** Best posting times: the button, and the analysis once it's there. */
export function timesBlock(a: AssistView | undefined, now: number): string {
  const t = a?.times;
  const intro = `<p class="small soft">Looks at your last 50 posts and reels, and when they reached and engaged the most people compared with your typical post.</p>`;
  if (!t) return `<div class="assist" id="best-times"><h3>Best times to post</h3>${intro}${message(a, "times")}<div class="row">${button("times", "Suggest best times", "best-times")}</div></div>`;
  const basis = t.basis === "insights" ? "reach and interactions" : "likes and comments (Instagram gave no reach for these posts)";
  const slots = !t.enough
    ? ""
    : !t.top.length
      ? `<p class="small">No time stands out yet: your posts do about as well whenever they go up.</p>`
      : `<div class="slots">${t.top
        .map((s) => {
          const at = nextSlotTime(s, t.tz, now);
          const pct = lift(s.score, t);
          return `<div class="slot"><span><b>${DAY_NAMES[s.day]}, ${blockLabel(s.hour)}</b> <span class="soft">· ${s.posts} post${s.posts === 1 ? "" : "s"}${pct > 0 ? `, about ${pct}% above your average` : ""}</span></span>${button(`time:${at}`, `Use ${esc(slotLabel(at))}`, "best-times")}</div>`;
        })
        .join("")}</div>`;
  const bestDay = t.enough ? t.days.map((c, d) => ({ ...c, d })).filter((c) => c.posts > 0).sort((x, y) => y.score - x.score)[0] : undefined;
  const bestBlock = t.enough ? t.blocks.map((c, b) => ({ ...c, b })).filter((c) => c.posts > 0).sort((x, y) => y.score - x.score)[0] : undefined;
  const summary =
    bestDay && bestBlock ? `<p class="small">Best day overall: <b>${DAY_NAMES[bestDay.d]}</b>. Best time of day: <b>${blockLabel(bestBlock.b * BLOCK_HOURS)}</b>.</p>` : "";
  return `<div class="assist" id="best-times"><h3>Best times to post</h3>${message(a, "times")}
    <p class="small soft">From ${t.posts} recent post${t.posts === 1 ? "" : "s"}, by ${basis}, in ${esc(t.tz)}. A slot with few posts is a rough guess, and trying new times now and then keeps this honest.</p>
    ${slots}${t.enough ? heatmap(t) : ""}${summary}
    <div class="row">${button("times", "Work it out again", "best-times")}</div></div>`;
}

/** The caption helper, when the server has it. */
export function captionHelper(a: AssistView | undefined, username: string): string {
  if (!a?.on) return "";
  const tone = a.tone ?? "match";
  const tones = Object.entries(TONES)
    .map(([k, label]) => `<option value="${k}"${k === tone ? " selected" : ""}>${esc(label)}</option>`)
    .join("");
  const drafts = a.drafts?.length
    ? `<div class="drafts">${a.drafts
        .map(
          (d, i) =>
            `<div class="draft"><b class="small">Draft ${i + 1}</b><p>${esc(d.text)}</p>${d.hashtags.length ? `<p class="tags">${esc(d.hashtags.join(" "))}</p>` : ""}<div class="row" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">${button(`caption:${i}`, "Use this caption", "form")}<span class="small soft">${composeCaption(d).length} characters, ${d.hashtags.length} hashtag${d.hashtags.length === 1 ? "" : "s"}</span></div></div>`,
        )
        .join("")}</div>`
    : "";
  return `<details class="assist" id="caption-helper"${a.drafts?.length || a.brief || a.place === "caption" ? " open" : ""}><summary>Caption helper: draft captions and hashtags with Claude</summary>
    <p class="small soft">Say what the post is about and Claude drafts three captions with hashtags, in the voice of @${esc(username)}'s best past posts. If the caption box already has text, the drafts improve on it. Drafts are suggestions: pick one, then edit it.</p>
    <label class="field"><span>What's the post about? <span class="hint">what it shows, any offer, date or link to mention; up to ${BRIEF_MAX} characters</span></span><textarea name="brief" rows="3" maxlength="${BRIEF_MAX}" placeholder="New winter menu: hot chocolate and three soups, from Friday, 10% off for the first week">${esc(a.brief ?? "")}</textarea></label>
    <div class="row"><label class="field" style="flex:0 1 240px"><span>Tone</span><select name="tone">${tones}</select></label>${button("draft", a.drafts?.length ? "Draft again" : "Draft captions", "caption-helper")}</div>
    ${message(a, "caption")}${drafts}</details>`;
}
