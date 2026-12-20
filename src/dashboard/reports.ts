import type { ReportRow } from "../external/store.js";
import { MAX_PAGES, PAGESPEED_PAGES, WEEKDAYS, watchedPages } from "../reports/settings.js";
import { esc } from "./pages.js";

/**
 * The "Reports & alerts" settings: weekly report email and SEO alerts, each
 * with its own switch and thresholds. Kept apart from pages.ts so the rest of
 * the settings page can change without touching it.
 */

export interface ReportsView {
  row: ReportRow;
  siteUrl?: string;
  /** The server can send email (SMTP is set). */
  mailReady: boolean;
  /** The account has a Google connection with a Search Console property. */
  googleReady: boolean;
  email: string;
}

const when = (iso: string | null) =>
  iso ? new Date(iso).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" }) : "never";
const checked = (on: boolean) => (on ? " checked" : "");
const field = (label: string, input: string, hint = "") =>
  `<label class="field"><span>${esc(label)}${hint ? ` <span class="hint">${esc(hint)}</span>` : ""}</span>${input}</label>`;
const check = (name: string, on: boolean, label: string) => `<label><input type="checkbox" name="${name}" value="1"${checked(on)}> ${esc(label)}</label>`;
const number = (name: string, value: number, min: number, max: number) => `<input name="${name}" type="number" inputmode="numeric" min="${min}" max="${max}" step="1" required value="${value}">`;

export function reportsSection(v: ReportsView): string {
  const s = v.row.settings;
  const a = s.alerts;
  const pages = watchedPages(s, v.siteUrl);
  const warnings = [
    v.mailReady ? "" : "Email isn't set up on this server yet (SMTP), so nothing can be sent until it is.",
    v.googleReady ? "" : "Connect Google and tick a Search Console property: the report's search numbers and the ranking and indexing alerts need it.",
  ]
    .filter(Boolean)
    .map((w) => `<div class="alert error" role="alert" style="margin:0"><span>${esc(w)}</span></div>`)
    .join("");
  const days = WEEKDAYS.map((d, i) => `<option value="${i}"${i === s.weekly.weekday ? " selected" : ""}>${d}</option>`).join("");
  return `<section class="panel" id="reports"><header><h2>Reports &amp; alerts</h2><p>Emails to ${esc(v.email)} only. Free data sources only: nothing here spends DataForSEO credit.</p></header>
    <div class="body">${warnings}
      <form method="post" action="/reports" style="display:grid;gap:18px">
        <fieldset><legend>Weekly report</legend>
          <p class="small soft">Search Console, Analytics and Instagram numbers for the last 7 days, each compared with the week before. Last sent: ${esc(when(v.row.reportSentAt))}.</p>
          <div class="checks">${check("weekly", s.weekly.enabled, "Email me the weekly report")}</div>
          <div class="fields">${field("Send it on", `<select name="weekday">${days}</select>`, "early morning, India time")}</div>
        </fieldset>
        <fieldset><legend>SEO alerts</legend>
          <p class="small soft">Checked once a day. Each alert is emailed once, when something changes. Last check: ${esc(when(v.row.alertsCheckedAt))}.</p>
          <div class="checks">${check("alerts", a.enabled, "Email me SEO alerts")}</div>
          <div class="checks">${check("rankings", a.rankings.enabled, "Rankings drop (Search Console average position, this week against last)")}</div>
          <div class="fields">${field("Alert when a query drops by", number("rank_drop", a.rankings.dropPositions, 1, 50), "places")}${field("Only queries with at least", number("rank_min_impressions", a.rankings.minImpressions, 10, 1_000_000), "impressions a week")}</div>
          <div class="checks">${check("indexing", a.indexing.enabled, "A watched page falls out of Google's index (URL Inspection)")}</div>
          <div class="checks">${check("pagespeed", a.pagespeed.enabled, `PageSpeed slips (mobile performance, first ${PAGESPEED_PAGES} watched pages)`)}</div>
          <div class="fields">${field("Alert below a score of", number("psi_min", a.pagespeed.minScore, 1, 100))}${field("Or when it falls by", number("psi_drop", a.pagespeed.dropPoints, 1, 100), "points")}</div>
          ${field(
            "Pages to watch",
            `<textarea name="pages" rows="3" maxlength="2000" placeholder="${esc(pages[0] ?? "https://www.yoursite.com/")}" style="font:inherit;font-size:14px;padding:9px 12px;border-radius:var(--r-sm);border:1px solid var(--line-strong);background:var(--surface);color:var(--ink);width:100%">${esc(a.pages.join("\n"))}</textarea>`,
            `one per line, up to ${MAX_PAGES}, on your website; empty means the home page`,
          )}
        </fieldset>
        <div style="display:flex;flex-wrap:wrap;gap:10px"><button class="btn primary" type="submit">Save</button></div>
      </form>
      <form method="post" action="/reports/test"><div style="display:flex;flex-wrap:wrap;gap:10px"><button class="btn" type="submit"${v.mailReady ? "" : " disabled"}>Email me this week's report now</button></div></form>
    </div></section>`;
}
