import { MARKET_NAMES, MARKETS } from "../dataforseo/client.js";
import { alert, appShell, APP, esc, field, tag } from "../dashboard/pages.js";
import type { Account } from "../external/store.js";
import { estimate, TRACK_ENGINE_NAMES, TRACK_ENGINES } from "./engines.js";
import type { Report } from "./report.js";
import { EVERY_DAYS, MAX_COMPETITORS, MAX_PROMPTS, type Check, type Prompt, type Settings } from "./store.js";

/**
 * Insights > AI visibility: the saved prompts, how often AI answers name the
 * brand (and its competitors) over time, and the settings, with the cost
 * shown before tracking is turned on. Plain forms and server-drawn SVG, no
 * scripts, so it fits the dashboard's strict CSP.
 */

export const BASE = "/ai-visibility";

export interface AiVisibilityView {
  account: Account;
  settings: Settings;
  prompts: Prompt[];
  report: Report;
  days: number;
  domain: string | null;
  dataforseo: boolean;
  monthSpent: number;
  selected: { prompt: Prompt; checks: Check[] } | null;
  /** Today, UTC (YYYY-MM-DD). */
  today: string;
  notice?: string | null;
  error?: string | null;
}

const STYLE = `<style>
.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px}
.tiles div{background:var(--surface);border:1px solid var(--line);border-radius:var(--r-md);padding:12px 14px}
.tiles b{display:block;font-size:26px;font-variant-numeric:tabular-nums}
.tiles small{color:var(--ink-soft);font-size:13px}
.delta.up{color:var(--ok,#1a7f37)}.delta.down{color:var(--danger,#b42318)}
.chart{display:block;width:100%;height:auto}
.chart .grid{stroke:var(--line);stroke-width:1}
.chart .axis{fill:var(--ink-soft);font-size:12px}
.chart .line{fill:none;stroke:var(--coral);stroke-width:2.5;stroke-linejoin:round;stroke-linecap:round}
.chart .dot{fill:var(--coral)}
.yes{color:var(--ok,#1a7f37);font-weight:700}.no{color:var(--ink-soft)}
.cost{background:var(--ground);border:1px solid var(--line);border-radius:var(--r-md);padding:12px 14px;display:grid;gap:6px}
.inline{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
textarea{font:inherit;font-size:15px;padding:9px 12px;border-radius:var(--r-sm);border:1px solid var(--line-strong);background:var(--surface);color:var(--ink);width:100%;min-height:96px;resize:vertical}
.checks label{display:inline-flex;gap:8px;align-items:center;margin-right:12px}
.excerpt{font-size:13px;color:var(--ink-soft);max-width:60ch}
</style>`;

const usd = (n: number) => (n < 1 ? `$${n.toFixed(4).replace(/0+$/, "").replace(/\.$/, ".00")}` : `$${n.toFixed(2)}`);
const rate = (v: number | null) => (v === null ? "–" : `${v}%`);
const shortDay = (day: string) => new Date(`${day}T00:00:00Z`).toLocaleDateString("en-IN", { timeZone: "UTC", day: "numeric", month: "short" });

function delta(now: number | null, before: number | null | undefined, unit = " pts", lowerIsBetter = false) {
  if (now === null || before === null || before === undefined) return "";
  const d = Math.round((now - before) * 10) / 10;
  if (!d) return ` <span class="delta">no change</span>`;
  const good = lowerIsBetter ? d < 0 : d > 0;
  return ` <span class="delta ${good ? "up" : "down"}">${d > 0 ? "+" : ""}${d}${unit}</span>`;
}

/** Mention rate per check day, 0–100%, as an inline SVG line chart. */
export function rateChart(points: { day: string; value: number | null }[]): string {
  const pts = points.filter((p) => p.value !== null) as { day: string; value: number }[];
  if (pts.length < 2) return `<p class="small soft">The chart appears after two days of checks.</p>`;
  const w = 640;
  const h = 200;
  const pad = { l: 40, r: 12, t: 12, b: 28 };
  const x = (i: number) => pad.l + (i / (pts.length - 1)) * (w - pad.l - pad.r);
  const y = (v: number) => pad.t + (1 - v / 100) * (h - pad.t - pad.b);
  const grid = [0, 25, 50, 75, 100]
    .map((v) => `<line class="grid" x1="${pad.l}" x2="${w - pad.r}" y1="${y(v)}" y2="${y(v)}"/><text class="axis" x="${pad.l - 6}" y="${y(v) + 4}" text-anchor="end">${v}%</text>`)
    .join("");
  const path = pts.map((p, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(p.value).toFixed(1)}`).join(" ");
  const step = Math.max(1, Math.ceil(pts.length / 6));
  const labels = pts
    .map((p, i) => (i % step === 0 || i === pts.length - 1 ? `<text class="axis" x="${x(i)}" y="${h - 8}" text-anchor="middle">${esc(shortDay(p.day))}</text>` : ""))
    .join("");
  const dots = pts.map((p, i) => `<circle class="dot" cx="${x(i).toFixed(1)}" cy="${y(p.value).toFixed(1)}" r="3"><title>${esc(shortDay(p.day))}: ${p.value}%</title></circle>`).join("");
  return `<svg class="chart" viewBox="0 0 ${w} ${h}" role="img" aria-label="Mention rate by day">${grid}<path class="line" d="${path}"/>${dots}${labels}</svg>`;
}

const mark = (v: boolean | null, yes = "Yes", no = "No") => (v === null ? `<span class="no">–</span>` : v ? `<span class="yes">${yes}</span>` : `<span class="no">${no}</span>`);

function statusPanel(v: AiVisibilityView, est: ReturnType<typeof estimate>): string {
  const s = v.settings;
  const blockers = [!v.domain ? `Set your website on the <a href="/settings">settings page</a>.` : "", !v.dataforseo ? `Connect DataForSEO on the <a href="/settings">settings page</a> (Connections > DataForSEO). Checks use your own DataForSEO balance.` : "", !v.prompts.length ? "Add at least one prompt below." : ""].filter(Boolean);
  const cost = `<div class="cost"><b>About ${usd(est.per_month_usd)} a month</b><span class="small">${v.prompts.length} ${v.prompts.length === 1 ? "prompt" : "prompts"} × ${s.engines.length} ${s.engines.length === 1 ? "engine" : "engines"} = ${usd(est.per_check_usd)} a check, ${est.checks_per_month} checks in 30 days, at DataForSEO's list prices. It comes out of your DataForSEO balance${s.monthlyCapUsd !== null ? `, and stops for the month at your cap of ${usd(s.monthlyCapUsd)}` : ""}. Spent this month: ${usd(v.monthSpent)}.</span></div>`;
  if (!s.enabled) {
    const form = blockers.length
      ? `<ul class="small" style="margin:0;padding-left:18px">${blockers.map((b) => `<li>${b}</li>`).join("")}</ul>`
      : `<form method="post" action="${BASE}/on" class="inline"><input type="hidden" name="estimate" value="${est.per_month_usd}"><button class="btn primary" type="submit">Turn on tracking at about ${usd(est.per_month_usd)} a month</button></form>`;
    return `<p>${tag("off", "Off")} Nothing is checked or spent while tracking is off.</p>${cost}${form}`;
  }
  const next = s.lastQueuedDay ? `Next check: ${esc(shortDay(addDaysLocal(s.lastQueuedDay, s.everyDays)))} (the job runs once a day, in the early hours UTC).` : "The first check runs on the next daily run.";
  return `<p>${tag("on", "On")} ${s.everyDays === 1 ? "Checked every day." : `Checked every ${s.everyDays} days.`} ${next}${s.lastQueuedDay ? ` Last check: ${esc(shortDay(s.lastQueuedDay))}.` : ""}</p>
    ${s.lastError ? alert("error", s.lastError) : ""}${blockers.length ? `<ul class="small" style="margin:0;padding-left:18px">${blockers.map((b) => `<li>${b}</li>`).join("")}</ul>` : ""}${cost}
    <div class="inline"><form method="post" action="${BASE}/check-now"><button class="btn" type="submit"${s.lastQueuedDay === v.today ? " disabled" : ""}>Check now (${usd(est.per_check_usd)})</button></form>
    <form method="post" action="${BASE}/off"><button class="btn danger" type="submit">Turn off tracking</button></form></div>
    ${v.report.waiting ? `<p class="small soft">${v.report.waiting} ${v.report.waiting === 1 ? "answer is" : "answers are"} still with DataForSEO (they take up to 45 minutes). Reload this page later to see them.</p>` : ""}`;
}

const addDaysLocal = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

function overview(v: AiVisibilityView): string {
  const r = v.report;
  const t = r.totals;
  const p = r.previous;
  if (!t.answers) return `<p class="empty">No answers yet. ${v.settings.enabled ? "They show here after the first check." : "Turn on tracking to start."}</p>`;
  const tiles = `<div class="tiles">
    <div><b>${rate(t.mention_rate_pct)}</b><small>of answers name you${delta(t.mention_rate_pct, p?.mention_rate_pct)}</small></div>
    <div><b>${t.avg_position ?? "–"}</b><small>average place among brands named${delta(t.avg_position, p?.avg_position, "", true)}</small></div>
    <div><b>${rate(t.cited_rate_pct)}</b><small>of answers cite your site${delta(t.cited_rate_pct, p?.cited_rate_pct)}</small></div>
    <div><b>${t.answers}</b><small>answers checked in ${v.days} days</small></div></div>`;
  const engines = `<div class="table"><table><thead><tr><th>Engine</th><th>Answers</th><th>Name you</th><th>Average place</th><th>Cite your site</th></tr></thead><tbody>${r.by_engine
    .map(
      (e) =>
        `<tr><td>${esc(e.label)}</td><td>${e.answers}${e.no_answer ? ` <span class="small soft">(${e.no_answer} with no AI Overview)</span>` : ""}</td><td>${rate(e.mention_rate_pct)}</td><td>${e.avg_position ?? "–"}</td><td>${rate(e.cited_rate_pct)}</td></tr>`,
    )
    .join("")}</tbody></table></div>`;
  return `${tiles}<h3 style="margin-top:16px">Mention rate by day</h3>${rateChart(r.by_day.map((d) => ({ day: d.day, value: d.mention_rate_pct })))}<h3 style="margin-top:16px">By engine</h3>${engines}`;
}

function competitorsPanel(v: AiVisibilityView): string {
  const r = v.report;
  if (!v.settings.competitors.length) return `<p class="empty">Add competitors in the settings below to compare how often each is named.</p>`;
  if (!r.totals.answers) return `<p class="empty">No answers yet.</p>`;
  return `<div class="table"><table><thead><tr><th>Brand</th><th>Named in</th><th>Average place</th><th>Site cited</th></tr></thead><tbody>${r.share_of_voice
    .map((x) => `<tr><td>${x.you ? `<b>${esc(x.name)} (you)</b>` : esc(x.name)}</td><td>${rate(x.mention_rate_pct)} <span class="small soft">(${x.mentioned})</span></td><td>${x.avg_position ?? "–"}</td><td>${x.cited}</td></tr>`)
    .join("")}</tbody></table></div>`;
}

function promptsPanel(v: AiVisibilityView): string {
  const engines = v.settings.engines;
  const rows = v.report.prompts
    .map((p) => {
      const cells = engines
        .map((e) => {
          const l = p.latest.find((x) => x.engine === e);
          if (!l) return `<td><span class="no">–</span></td>`;
          if (l.status === "queued") return `<td><span class="small soft">Waiting</span></td>`;
          if (l.status === "error") return `<td><span class="small soft">Failed</span></td>`;
          if (l.answered === false) return `<td><span class="small soft">No answer</span></td>`;
          return `<td>${mark(l.mentioned, l.position ? `#${l.position}` : "Named", "Not named")}${l.cited ? ` <span class="small soft">· cited</span>` : ""}</td>`;
        })
        .join("");
      return `<tr><td><a href="${BASE}?p=${esc(p.id)}&amp;days=${v.days}">${esc(p.text)}</a></td><td>${rate(p.mention_rate_pct)}</td>${cells}<td><form method="post" action="${BASE}/prompts/remove"><input type="hidden" name="id" value="${esc(p.id)}"><button class="btn danger" type="submit" aria-label="Remove ${esc(p.text)}">Remove</button></form></td></tr>`;
    })
    .join("");
  const table = v.prompts.length
    ? `<div class="table"><table><thead><tr><th>Prompt</th><th>Named (${v.days} days)</th>${engines.map((e) => `<th>${esc(TRACK_ENGINES[e].label)}</th>`).join("")}<th></th></tr></thead><tbody>${rows}</tbody></table></div>`
    : `<p class="empty">No prompts yet.</p>`;
  const left = MAX_PROMPTS - v.prompts.length;
  const add =
    left > 0
      ? `<form method="post" action="${BASE}/prompts" style="display:grid;gap:8px;margin-top:12px">${field("Add prompts", `<textarea name="prompts" placeholder="best SEO agency in Delhi&#10;affordable app developers in India"></textarea>`, `one per line, the way a buyer would ask; ${left} more allowed`)}<div><button class="btn" type="submit">Add prompts</button></div></form>`
      : `<p class="small soft">You're tracking the most prompts allowed (${MAX_PROMPTS}).</p>`;
  return `${table}${add}`;
}

function settingsPanel(v: AiVisibilityView): string {
  const s = v.settings;
  const engineBoxes = TRACK_ENGINE_NAMES.map(
    (e) => `<label><input type="checkbox" name="engines" value="${e}"${s.engines.includes(e) ? " checked" : ""}> ${esc(TRACK_ENGINES[e].label)} <span class="small soft">(${usd(TRACK_ENGINES[e].price)} a prompt)</span></label>`,
  ).join("");
  const every = `<select name="every_days">${EVERY_DAYS.map((d) => `<option value="${d}"${s.everyDays === d ? " selected" : ""}>${d === 1 ? "Every day" : d === 7 ? "Once a week" : `Every ${d} days`}</option>`).join("")}</select>`;
  const market = `<select name="market">${MARKET_NAMES.map((m) => `<option value="${m}"${s.market === m ? " selected" : ""}>${esc(MARKETS[m].label)}</option>`).join("")}</select>`;
  const fallback = v.domain ? v.domain.split(".")[0] : "your domain's first word";
  return `<form method="post" action="${BASE}/settings" style="display:grid;gap:12px">
    <div class="field"><span>Engines</span><div class="checks">${engineBoxes}</div></div>
    ${field("How often", every)}
    ${field("Country", market, "where the answers are asked from")}
    ${field("Your brand names", `<input name="brand_names" value="${esc(s.brandNames.join(", "))}" placeholder="${esc(fallback)}">`, `comma separated; empty means ${esc(fallback)}`)}
    ${field("Competitors", `<textarea name="competitors" placeholder="Rival Co, rival.com&#10;Other Agency">${esc(s.competitors.map((c) => (c.domain ? `${c.name}, ${c.domain}` : c.name)).join("\n"))}</textarea>`, `one per line: name, and its site if you know it; up to ${MAX_COMPETITORS}`)}
    ${field("Monthly cap (US dollars)", `<input name="monthly_cap" inputmode="decimal" value="${s.monthlyCapUsd ?? ""}" placeholder="No cap">`, "checks stop for the rest of the month once the next one would pass it")}
    <div><button class="btn" type="submit">Save settings</button></div></form>`;
}

function promptDetail(v: AiVisibilityView): string {
  const sel = v.selected!;
  const rows = sel.checks
    .map((c) => {
      const comp = (c.detail?.competitors ?? []).filter((x) => x.mentioned).map((x) => `${esc(x.name)}${x.position ? ` #${x.position}` : ""}`).join(", ");
      const result =
        c.status === "queued"
          ? "Waiting for DataForSEO"
          : c.status === "error"
            ? `Failed: ${esc(c.error ?? "")}`
            : c.answered === false
              ? "No AI Overview for this search"
              : `${mark(c.brandMentioned, c.brandPosition ? `Named, #${c.brandPosition}` : "Named", "Not named")}${c.siteCited ? `, site cited${c.citedPosition ? ` (#${c.citedPosition} source)` : ""}` : ""}`;
      const sources = (c.detail?.citedDomains ?? []).slice(0, 5).map(esc).join(", ");
      return `<tr><td>${esc(shortDay(c.day))}</td><td>${esc(TRACK_ENGINES[c.engine]?.label ?? c.engine)}</td><td>${result}${c.detail?.excerpt ? `<div class="excerpt">${esc(c.detail.excerpt)}</div>` : ""}</td><td>${comp || "–"}</td><td class="small">${sources || "–"}</td></tr>`;
    })
    .join("");
  return `<section class="panel"><header><h2>${esc(sel.prompt.text)}</h2><p>Each check of this prompt, newest first. <a href="${BASE}?days=${v.days}">Back to all prompts</a></p></header><div class="body">${
    rows ? `<div class="table"><table><thead><tr><th>Day</th><th>Engine</th><th>What it said about you</th><th>Competitors named</th><th>Sites cited</th></tr></thead><tbody>${rows}</tbody></table></div>` : `<p class="empty">Not checked yet.</p>`
  }</div></section>`;
}

export function aiVisibilityPage(v: AiVisibilityView): string {
  const est = estimate(v.prompts.length, v.settings.engines, v.settings.everyDays);
  const range = [7, 30, 90].map((d) => (d === v.days ? `<b>${d} days</b>` : `<a href="${BASE}?days=${d}">${d} days</a>`)).join(" · ");
  const head = `<div class="pagehead"><div><p class="small soft" style="margin:0 0 4px">Insights</p><h1>AI visibility</h1><p>Whether ChatGPT, Gemini and Google's AI Overviews name ${v.domain ? esc(v.domain) : "your brand"} when buyers ask your prompts. ${range}</p></div></div>`;
  const main = v.selected
    ? `${head}${alert("ok", v.notice)}${alert("error", v.error)}<div class="work">${promptDetail(v)}</div>`
    : `${head}${alert("ok", v.notice)}${alert("error", v.error)}<div class="work">
    <section class="panel"><header><h2>Tracking</h2><p>Answers are checked through your own DataForSEO account.</p></header><div class="body">${statusPanel(v, est)}</div></section>
    <section class="panel"><header><h2>Overview</h2><p>Last ${v.days} days, compared with the ${v.days} days before.</p></header><div class="body">${overview(v)}</div></section>
    <section class="panel"><header><h2>You and your competitors</h2><p>How often each brand is named, and its average place among the brands an answer names.</p></header><div class="body">${competitorsPanel(v)}</div></section>
    <section class="panel"><header><h2>Prompts</h2><p>The latest answer on each engine. Open a prompt to see every check.</p></header><div class="body">${promptsPanel(v)}</div></section>
    ${v.report.top_domains.length ? `<section class="panel"><header><h2>Sites AI answers cite</h2><p>Sites cited most in the last ${v.days} days, by answers. Getting mentioned on these helps.</p></header><div class="body"><div class="table"><table><thead><tr><th>Site</th><th>Answers</th></tr></thead><tbody>${v.report.top_domains.map((d) => `<tr><td>${esc(d.domain)}</td><td>${d.answers}</td></tr>`).join("")}</tbody></table></div></div></section>` : ""}
    <section class="panel"><header><h2>Settings</h2><p>Changing engines or how often changes the cost shown above.</p></header><div class="body">${settingsPanel(v)}</div></section></div>`;
  return appShell({ account: v.account, active: "ai-visibility", title: `AI visibility · ${APP}`, main: `${STYLE}${main}` });
}
