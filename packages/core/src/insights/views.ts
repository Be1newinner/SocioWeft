import { esc, when } from "../dashboard/pages.js";
import { barsChart, CHARTS_STYLE, legend, trendChart, type Series } from "./charts.js";
import type { InsightsData, Missing } from "./data.js";
import { change, rangeQuery, spanText, type Range, type RangeChoice } from "./range.js";

/**
 * The Dashboard's top numbers with charts, and the Reports page with every
 * section in detail, date ranges, comparison and CSV downloads. Server
 * rendered, no scripts.
 */

export const INSIGHTS_STYLE = `${CHARTS_STYLE}
.icards{display:grid;gap:14px;grid-template-columns:minmax(0,1fr)}
@media (min-width:760px){.icards{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media (min-width:1240px){.icards{grid-template-columns:repeat(3,minmax(0,1fr))}}
.icard{background:var(--surface);border:1px solid var(--line);border-radius:var(--r-lg);padding:18px;display:grid;gap:12px;align-content:start}
.icard h2{font-size:16px;display:flex;justify-content:space-between;gap:10px;align-items:baseline}
.icard h2 a{font-size:13px;font-weight:600}
.icard .muted{color:var(--ink-soft);font-size:13px}
.kpis{display:grid;gap:10px;grid-template-columns:repeat(auto-fit,minmax(130px,1fr))}
.kpi{background:var(--sand);border-radius:var(--r-md);padding:10px 12px;display:grid;gap:2px}
.kpi small{color:var(--ink-soft);font-size:12.5px;font-weight:600}
.kpi strong{font-size:22px;letter-spacing:-.02em;font-variant-numeric:tabular-nums}
.delta{font-size:12px;font-weight:700}.delta.up{color:var(--good)}.delta.down{color:var(--bad)}.delta.flat{color:var(--ink-soft)}
.connect{border:1.5px dashed var(--line-strong);border-radius:var(--r-md);padding:14px;color:var(--ink-soft);font-size:14px;display:grid;gap:8px}
.rangebar{display:flex;flex-wrap:wrap;gap:10px;align-items:end;background:var(--surface);border:1px solid var(--line);border-radius:var(--r-lg);padding:14px 16px;margin:16px 0 8px}
.rangebar .pill{display:inline-flex;align-items:center;padding:8px 12px;border-radius:999px;border:1px solid var(--line-strong);color:var(--ink);text-decoration:none;font-size:14px;font-weight:600;min-height:40px}
.rangebar .pill[aria-current]{background:var(--coral);border-color:var(--coral);color:var(--on-coral)}
.rangebar form{display:flex;flex-wrap:wrap;gap:10px;align-items:end}
.rangebar label{display:grid;gap:4px;font-size:12.5px;font-weight:600}
.rangebar input[type=date]{width:auto}
.rangebar .check{display:flex;gap:8px;align-items:center;font-size:14px;font-weight:600;min-height:42px}
.jump{display:flex;flex-wrap:wrap;gap:6px 14px;font-size:14px;margin:8px 0 4px}
.tablehead{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:baseline;gap:8px;margin-top:6px}
.tablehead h3{font-size:15px}
.tablehead a{font-size:13px}
.cruxgrid{display:grid;gap:10px;grid-template-columns:repeat(auto-fit,minmax(150px,1fr))}
`;

export const int = (v: number | null | undefined) => (v === null || v === undefined ? "–" : Math.round(v).toLocaleString("en-IN"));
const dec = (v: number | null | undefined, d = 1) => (v === null || v === undefined ? "–" : v.toFixed(d));
export const pct = (v: number | null | undefined) => (v === null || v === undefined ? "–" : `${v.toFixed(1)}%`);
const money = (v: number | null | undefined) => (v === null || v === undefined ? "–" : v.toLocaleString("en-IN", { maximumFractionDigits: 2 }));

/** The change against the period before; for positions, lower is better. */
export function delta(now: number | null | undefined, before: number | null | undefined, lowerIsBetter = false): string {
  const c = change(now ?? null, before ?? null);
  if (c === null) return "";
  const good = lowerIsBetter ? c < 0 : c > 0;
  const cls = Math.abs(c) < 0.5 ? "flat" : good ? "up" : "down";
  return `<span class="delta ${cls}">${c > 0 ? "▲" : c < 0 ? "▼" : "•"} ${Math.abs(c).toFixed(Math.abs(c) < 10 ? 1 : 0)}%</span>`;
}

export const kpi = (label: string, value: string, d = "") => `<div class="kpi"><small>${esc(label)}</small><strong>${value}</strong>${d}</div>`;

function missing(m: Missing, link: [string, string]): string | null {
  if (m.problem) return `<div class="connect"><span>${esc(m.problem)}</span><a href="${link[0]}">${esc(link[1])}</a></div>`;
  if (m.error) return `<div class="connect"><span>Couldn't load this just now: ${esc(m.error)}</span></div>`;
  return null;
}

const days = (r: { day: string }[] | undefined) => (r ?? []).map((x) => x.day);
const vals = <T extends { day: string }>(r: T[] | undefined, k: keyof T) => (r ?? []).map((x) => (x[k] === null ? null : Number(x[k])));

export function compareSeries(label: string, now: (number | null)[], prev: (number | null)[] | undefined): Series[] {
  return prev ? [{ label, values: now }, { label: `${label}, period before`, values: prev, kind: "prev" }] : [{ label, values: now }];
}

// ---------- Dashboard ----------
export function dashboardCards(d: InsightsData): string {
  const card = (title: string, link: [string, string], body: string) => `<section class="icard"><h2>${esc(title)}<a href="${link[0]}">${esc(link[1])}</a></h2>${body}</section>`;

  const g = d.gsc;
  const search = card(
    "Google search",
    ["/reports#search", "Details"],
    missing(g, ["/settings#c-google", "Connect Google"]) ??
      `<div class="kpis">${kpi("Clicks", int(g.totals?.clicks), delta(g.totals?.clicks, g.prevTotals?.clicks))}${kpi("Impressions", int(g.totals?.impressions), delta(g.totals?.impressions, g.prevTotals?.impressions))}</div>
      ${trendChart(days(g.daily), compareSeries("Clicks", vals(g.daily, "clicks"), g.prevDaily ? vals(g.prevDaily, "clicks") : undefined), { label: "Search clicks per day" })}<p class="muted">${esc(g.site ?? "")}, ${g.range ? spanText(g.range) : ""}</p>`,
  );

  const a = d.ga;
  const site = card(
    "Website visits",
    ["/reports#analytics", "Details"],
    missing(a, ["/settings#c-google", "Set up Google Analytics"]) ??
      `<div class="kpis">${kpi("Sessions", int(a.totals?.sessions), delta(a.totals?.sessions, a.prevTotals?.sessions))}${kpi("Key events", int(a.totals?.keyEvents), delta(a.totals?.keyEvents, a.prevTotals?.keyEvents))}</div>
      ${trendChart(days(a.daily), compareSeries("Sessions", vals(a.daily, "sessions"), a.prevDaily ? vals(a.prevDaily, "sessions") : undefined), { label: "Sessions per day" })}`,
  );

  const ig = d.instagram;
  const insta = card(
    ig.username ? `Instagram @${ig.username}` : "Instagram",
    ["/reports#instagram", "Details"],
    missing(ig, ["/settings#c-instagram", "Connect Instagram"]) ??
      `<div class="kpis">${kpi("Reach", int(ig.totals?.reach), delta(ig.totals?.reach, ig.prevTotals?.reach))}${kpi("Followers", int(ig.followers))}${kpi("Interactions", int(ig.totals?.total_interactions), delta(ig.totals?.total_interactions, ig.prevTotals?.total_interactions))}</div>
      ${trendChart(days(ig.daily), compareSeries("Reach", vals(ig.daily, "reach"), ig.prevDaily ? vals(ig.prevDaily, "reach") : undefined), { label: "Instagram reach per day" })}<p class="muted">Reach is added up day by day, so one person seen on two days counts twice.</p>`,
  );

  const au = d.automation;
  const auto = card(
    "Automations",
    ["/reports#automations", "Details"],
    missing(au, ["/automation/instagram", "Set up an automation"]) ??
      `<div class="kpis">${kpi("Links sent", int(au.totals?.links), delta(au.totals?.links, au.prevTotals?.links))}${kpi("Link clicks", int(au.totals?.clicks), delta(au.totals?.clicks, au.prevTotals?.clicks))}${kpi("Comments answered", int(au.totals?.triggered), delta(au.totals?.triggered, au.prevTotals?.triggered))}</div>
      ${barsChart(days(au.daily), (au.daily ?? []).map((x) => x.links), { label: "Links sent per day" })}`,
  );

  const ai = d.aivis;
  const aiCard = card(
    "AI visibility",
    ["/ai-visibility", "Open"],
    missing(ai, ["/ai-visibility", "Add prompts"]) ??
      `<div class="kpis">${kpi("Named in AI answers", pct(ai.mentionRate), delta(ai.mentionRate, ai.prevMentionRate))}${kpi("Site cited", pct(ai.citedRate))}</div>
      ${trendChart(days(ai.byDay), [{ label: "Mention rate", values: vals(ai.byDay, "rate") }], { label: "Share of AI answers that name you, per day", format: (v) => `${Math.round(v)}%` })}${ai.enabled ? "" : `<p class="muted">Daily checks are off. Turn them on on the AI visibility page.</p>`}`,
  );

  const co = d.competitors;
  const comp = card(
    "Competitors",
    ["/competitors", "Open"],
    missing(co, ["/competitors", "Add competitors"]) ??
      `<div class="table"><table><thead><tr><th>Account</th><th>Followers</th><th>30 days</th></tr></thead><tbody>${(co.rows ?? [])
        .slice(0, 5)
        .map((r) => `<tr><td data-label="Account">@${esc(r.username)}</td><td data-label="Followers" class="num">${int(r.followers)}</td><td data-label="30 days" class="num">${r.followers30d === null ? "–" : `${r.followers30d > 0 ? "+" : ""}${int(r.followers30d)}`}</td></tr>`)
        .join("")}</tbody></table></div>`,
  );

  return `<div class="icards">${search}${site}${insta}${auto}${aiCard}${comp}</div>`;
}

// ---------- Tables (shown on the Reports page and downloadable as CSV) ----------
export interface Column {
  key: string;
  label: string;
  kind?: "int" | "dec" | "pct" | "money" | "text" | "link" | "frac";
}

export interface Table {
  id: string;
  section: string;
  title: string;
  columns: Column[];
  rows: Record<string, string | number | null>[];
}

export function tablesOf(d: InsightsData): Table[] {
  const t: Table[] = [];
  const add = (x: Table) => {
    if (x.rows.length) t.push(x);
  };
  if (d.gsc.daily)
    add({ id: "search-daily", section: "search", title: "Search Console by day", columns: [{ key: "day", label: "Day" }, { key: "clicks", label: "Clicks", kind: "int" }, { key: "impressions", label: "Impressions", kind: "int" }], rows: d.gsc.daily });
  if (d.gsc.queries)
    add({ id: "search-queries", section: "search", title: "Top searches", columns: [{ key: "query", label: "Search" }, { key: "clicks", label: "Clicks", kind: "int" }, { key: "impressions", label: "Impressions", kind: "int" }, { key: "ctr", label: "CTR", kind: "pct" }, { key: "position", label: "Position", kind: "dec" }], rows: d.gsc.queries });
  if (d.gsc.pages)
    add({ id: "search-pages", section: "search", title: "Top pages in search", columns: [{ key: "page", label: "Page", kind: "link" }, { key: "clicks", label: "Clicks", kind: "int" }, { key: "impressions", label: "Impressions", kind: "int" }, { key: "ctr", label: "CTR", kind: "pct" }, { key: "position", label: "Position", kind: "dec" }], rows: d.gsc.pages });
  if (d.ga.daily)
    add({ id: "analytics-daily", section: "analytics", title: "Visits by day", columns: [{ key: "day", label: "Day" }, { key: "sessions", label: "Sessions", kind: "int" }, { key: "activeUsers", label: "Active users", kind: "int" }, { key: "keyEvents", label: "Key events", kind: "int" }], rows: d.ga.daily });
  if (d.ga.channels)
    add({ id: "analytics-channels", section: "analytics", title: "Where visits come from", columns: [{ key: "channel", label: "Channel" }, { key: "sessions", label: "Sessions", kind: "int" }, { key: "activeUsers", label: "Users", kind: "int" }, { key: "keyEvents", label: "Key events", kind: "int" }, { key: "revenue", label: "Revenue", kind: "money" }], rows: d.ga.channels });
  if (d.ga.events) add({ id: "analytics-events", section: "analytics", title: "Key events", columns: [{ key: "event", label: "Event" }, { key: "count", label: "Count", kind: "int" }], rows: d.ga.events });
  if (d.ga.pages) add({ id: "analytics-pages", section: "analytics", title: "Top landing pages", columns: [{ key: "page", label: "Landing page" }, { key: "sessions", label: "Sessions", kind: "int" }, { key: "keyEvents", label: "Key events", kind: "int" }], rows: d.ga.pages });
  if (d.bing?.daily) add({ id: "bing-daily", section: "bing", title: "Bing by day", columns: [{ key: "day", label: "Day" }, { key: "clicks", label: "Clicks", kind: "int" }, { key: "impressions", label: "Impressions", kind: "int" }], rows: d.bing.daily });
  if (d.bing?.queries)
    add({ id: "bing-queries", section: "bing", title: "Top Bing searches", columns: [{ key: "query", label: "Search" }, { key: "clicks", label: "Clicks", kind: "int" }, { key: "impressions", label: "Impressions", kind: "int" }, { key: "ctr", label: "CTR", kind: "frac" }, { key: "position", label: "Position", kind: "dec" }], rows: d.bing.queries });
  if (d.instagram.daily) add({ id: "instagram-daily", section: "instagram", title: "Instagram reach by day", columns: [{ key: "day", label: "Day" }, { key: "reach", label: "Reach", kind: "int" }], rows: d.instagram.daily });
  if (d.instagram.posts)
    add({
      id: "instagram-posts",
      section: "instagram",
      title: "Posts in these dates",
      columns: [{ key: "when", label: "Posted" }, { key: "type", label: "Type" }, { key: "caption", label: "Caption" }, { key: "reach", label: "Reach", kind: "int" }, { key: "likes", label: "Likes", kind: "int" }, { key: "comments", label: "Comments", kind: "int" }, { key: "permalink", label: "Link", kind: "link" }],
      rows: d.instagram.posts.map((p) => ({ ...p, when: p.when.slice(0, 10) })),
    });
  if (d.instagram.stories)
    add({ id: "instagram-stories", section: "instagram", title: "Stories live now", columns: [{ key: "when", label: "Posted" }, { key: "type", label: "Type" }, { key: "reach", label: "Reach", kind: "int" }, { key: "replies", label: "Replies", kind: "int" }, { key: "permalink", label: "Link", kind: "link" }], rows: d.instagram.stories.map((s) => ({ ...s, when: s.when.slice(0, 16).replace("T", " ") })) });
  if (d.automation.daily) add({ id: "automations-daily", section: "automations", title: "Automations by day", columns: [{ key: "day", label: "Day" }, { key: "links", label: "Links sent", kind: "int" }, { key: "clicks", label: "Link clicks", kind: "int" }], rows: d.automation.daily });
  if (d.automation.rules) add({ id: "automations-rules", section: "automations", title: "By automation", columns: [{ key: "name", label: "Automation" }, { key: "triggered", label: "Comments answered", kind: "int" }, { key: "links", label: "Links sent", kind: "int" }, { key: "clicks", label: "Link clicks", kind: "int" }], rows: d.automation.rules });
  if (d.conversions?.posts)
    add({ id: "conversions-posts", section: "conversions", title: "Posts that led to visits and sales", columns: [{ key: "caption", label: "Post" }, { key: "sessions", label: "Visits", kind: "int" }, { key: "key_events", label: "Key events", kind: "int" }, { key: "revenue", label: "Revenue", kind: "money" }, { key: "permalink", label: "Link", kind: "link" }], rows: d.conversions.posts.map((p) => ({ ...p, caption: p.caption ?? p.media_id })) });
  if (d.conversions?.sources)
    add({ id: "conversions-sources", section: "conversions", title: "By automation and link", columns: [{ key: "medium", label: "Where" }, { key: "label", label: "Which" }, { key: "sessions", label: "Visits", kind: "int" }, { key: "key_events", label: "Key events", kind: "int" }, { key: "revenue", label: "Revenue", kind: "money" }], rows: d.conversions.sources });
  if (d.aivis.promptRows) add({ id: "ai-prompts", section: "ai", title: "Prompts", columns: [{ key: "text", label: "Prompt" }, { key: "answers", label: "Answers", kind: "int" }, { key: "rate", label: "Named you", kind: "pct" }], rows: d.aivis.promptRows });
  if (d.aivis.shareOfVoice) add({ id: "ai-share", section: "ai", title: "You and your competitors", columns: [{ key: "name", label: "Brand" }, { key: "rate", label: "Named in answers", kind: "pct" }], rows: d.aivis.shareOfVoice.map((x) => ({ name: x.you ? `${x.name} (you)` : x.name, rate: x.rate })) });
  if (d.competitors.rows)
    add({
      id: "competitors",
      section: "competitors",
      title: "Competitors",
      columns: [{ key: "username", label: "Account" }, { key: "followers", label: "Followers", kind: "int" }, { key: "followers7d", label: "7 days", kind: "int" }, { key: "followers30d", label: "30 days", kind: "int" }, { key: "posts30d", label: "Posts, 30 days", kind: "int" }, { key: "engagementRate", label: "Engagement", kind: "pct" }],
      rows: d.competitors.rows,
    });
  return t;
}

const cell = (c: Column, v: string | number | null | undefined) => {
  if (v === null || v === undefined || v === "") return "–";
  switch (c.kind) {
    case "int":
      return int(Number(v));
    case "dec":
      return dec(Number(v));
    case "pct":
      return pct(Number(v));
    case "frac":
      return pct(Number(v) * 100);
    case "money":
      return money(Number(v));
    case "link":
      return /^https:\/\//.test(String(v)) ? `<a href="${esc(v)}" rel="noopener noreferrer">${esc(String(v).replace(/^https:\/\/(www\.)?/, "").slice(0, 60))}</a>` : esc(v);
    default:
      return esc(v);
  }
};

export function tableHtml(t: Table, csvHref: string, limit = 25): string {
  const rows = t.rows.slice(0, limit);
  return `<div class="tablehead"><h3>${esc(t.title)}</h3><a href="${esc(csvHref)}" download>Download CSV${t.rows.length > limit ? ` (all ${t.rows.length} rows)` : ""}</a></div>
  <div class="table"><table><thead><tr>${t.columns.map((c) => `<th>${esc(c.label)}</th>`).join("")}</tr></thead><tbody>${rows
    .map((r) => `<tr>${t.columns.map((c) => `<td data-label="${esc(c.label)}"${c.kind && c.kind !== "text" && c.kind !== "link" ? ' class="num"' : ""}>${cell(c, r[c.key])}</td>`).join("")}</tr>`)
    .join("")}</tbody></table></div>`;
}

/** A CSV file (RFC 4180), with a leading ' on cells that a spreadsheet would run as a formula. */
export function toCsv(t: Table): string {
  const q = (v: unknown) => {
    let s = v === null || v === undefined ? "" : String(v);
    if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = `'${s}`;
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return `${[t.columns.map((c) => q(c.label)).join(","), ...t.rows.map((r) => t.columns.map((c) => q(r[c.key])).join(","))].join("\r\n")}\r\n`;
}

// ---------- Reports page ----------
export function rangeBar(r: RangeChoice, path: string, extra = ""): string {
  const link = (n: string, label: string) => {
    const p = new URLSearchParams({ range: n });
    if (!r.compare) p.set("compare", "none");
    return `<a class="pill" href="${path}?${p}"${r.preset === n ? ' aria-current="true"' : ""}>${label}</a>`;
  };
  return `<div class="rangebar">${link("7", "7 days")}${link("28", "28 days")}${link("90", "90 days")}
    <form method="get" action="${path}"><label>From<input type="date" name="from" value="${esc(r.main.start)}" required></label><label>To<input type="date" name="to" value="${esc(r.main.end)}" required></label>
    <label class="check"><input type="checkbox" name="compare" value="none"${r.compare ? "" : " checked"}> Don't compare</label><button class="btn" type="submit">Show</button></form>${extra}</div>`;
}

const SECTIONS: [string, string][] = [
  ["search", "Google search"],
  ["analytics", "Website visits"],
  ["bing", "Bing"],
  ["speed", "Page speed"],
  ["instagram", "Instagram"],
  ["automations", "Automations"],
  ["conversions", "Post conversions"],
  ["ai", "AI visibility"],
  ["competitors", "Competitors"],
];

export function reportsPage(d: InsightsData, r: RangeChoice): string {
  const qs = rangeQuery(r);
  const csv = (id: string) => `/reports/export.csv?${new URLSearchParams({ ...Object.fromEntries(qs), table: id })}`;
  const tables = tablesOf(d);
  const tablesFor = (section: string, skipDaily = true) =>
    tables
      .filter((t) => t.section === section && (!skipDaily || !t.id.endsWith("-daily")))
      .map((t) => tableHtml(t, csv(t.id)))
      .join("");
  const dailyCsv = (id: string) => (tables.some((t) => t.id === id) ? `<p class="small"><a href="${esc(csv(id))}" download>Download the daily numbers (CSV)</a></p>` : "");
  const sec = (id: string, title: string, sub: string, body: string) => `<section class="panel" id="${id}"><header><h2>${esc(title)}</h2>${sub ? `<p>${sub}</p>` : ""}</header><div class="body">${body}</div></section>`;
  const range = (x: Range | undefined) => (x ? spanText(x) : "");

  const g = d.gsc;
  const search = sec(
    "search",
    "Google search",
    `${esc(g.site ?? "Search Console")}, ${range(g.range)}. Search Console runs about three days behind.`,
    missing(g, ["/settings#c-google", "Connect Google"]) ??
      `<div class="kpis">${kpi("Clicks", int(g.totals?.clicks), delta(g.totals?.clicks, g.prevTotals?.clicks))}${kpi("Impressions", int(g.totals?.impressions), delta(g.totals?.impressions, g.prevTotals?.impressions))}${kpi("CTR", pct(g.totals?.ctr), delta(g.totals?.ctr, g.prevTotals?.ctr))}${kpi("Average position", dec(g.totals?.position), delta(g.totals?.position, g.prevTotals?.position, true))}</div>
      ${(() => {
        const s = [...compareSeries("Clicks", vals(g.daily, "clicks"), g.prevDaily ? vals(g.prevDaily, "clicks") : undefined)];
        return `${legend(s)}${trendChart(days(g.daily), s, { label: "Search clicks per day", height: 200 })}`;
      })()}
      ${trendChart(days(g.daily), [{ label: "Impressions", values: vals(g.daily, "impressions"), kind: "now2" }], { label: "Search impressions per day", height: 140, area: false })}
      ${dailyCsv("search-daily")}${tablesFor("search")}`,
  );

  const a = d.ga;
  const analytics = sec(
    "analytics",
    "Website visits",
    `Google Analytics property ${esc(a.property ?? "")}, ${range(a.range)}.`,
    missing(a, ["/settings#c-google", "Set up Google Analytics"]) ??
      `<div class="kpis">${kpi("Active users", int(a.totals?.activeUsers), delta(a.totals?.activeUsers, a.prevTotals?.activeUsers))}${kpi("New users", int(a.totals?.newUsers), delta(a.totals?.newUsers, a.prevTotals?.newUsers))}${kpi("Sessions", int(a.totals?.sessions), delta(a.totals?.sessions, a.prevTotals?.sessions))}${kpi("Views", int(a.totals?.screenPageViews), delta(a.totals?.screenPageViews, a.prevTotals?.screenPageViews))}${kpi("Key events", int(a.totals?.keyEvents), delta(a.totals?.keyEvents, a.prevTotals?.keyEvents))}${a.totals?.totalRevenue ? kpi("Revenue", money(a.totals.totalRevenue), delta(a.totals.totalRevenue, a.prevTotals?.totalRevenue)) : ""}</div>
      ${(() => {
        const s = compareSeries("Sessions", vals(a.daily, "sessions"), a.prevDaily ? vals(a.prevDaily, "sessions") : undefined);
        return `${legend(s)}${trendChart(days(a.daily), s, { label: "Sessions per day", height: 200 })}`;
      })()}
      ${dailyCsv("analytics-daily")}${tablesFor("analytics")}`,
  );

  const b = d.bing ?? {};
  const bing = sec(
    "bing",
    "Bing",
    `${esc(b.site ?? "Bing Webmaster Tools")}, ${range(d.range.main)}. Bing also powers ChatGPT search and Copilot.`,
    missing(b, ["/settings#c-bing", "Connect Bing"]) ??
      `<div class="kpis">${kpi("Clicks", int(b.totals?.clicks), delta(b.totals?.clicks, b.prevTotals?.clicks))}${kpi("Impressions", int(b.totals?.impressions), delta(b.totals?.impressions, b.prevTotals?.impressions))}</div>
      ${trendChart(days(b.daily), [{ label: "Clicks", values: vals(b.daily, "clicks") }], { label: "Bing clicks", height: 160 })}${dailyCsv("bing-daily")}${tablesFor("bing")}`,
  );

  const c = d.crux ?? {};
  const metric = (label: string, v: number | null | undefined, good: number, unit: string, digits = 0) =>
    kpi(label, v === null || v === undefined ? "–" : `${v.toFixed(digits)}${unit}`, v === null || v === undefined ? "" : `<span class="delta ${v <= good ? "up" : "down"}">${v <= good ? "Good" : "Needs work"}</span>`);
  const speed = sec(
    "speed",
    "Page speed",
    `Real visitors on phones, from Google's Chrome UX Report (the last 28 days it has)${c.origin ? ` for ${esc(c.origin)}` : ""}.`,
    missing(c, ["/settings#c-pagespeed", "Add a PageSpeed key"]) ??
      (c.p75
        ? `<div class="cruxgrid">${metric("Largest paint (LCP)", c.p75.lcp_ms, 2500, " ms")}${metric("Interaction (INP)", c.p75.inp_ms, 200, " ms")}${metric("Layout shift (CLS)", c.p75.cls, 0.1, "", 2)}${metric("First paint (FCP)", c.p75.fcp_ms, 1800, " ms")}</div><p class="small soft">Each is the value 75% of visits beat${c.period?.from ? `, ${esc(c.period.from)} to ${esc(c.period.to ?? "")}` : ""}.</p>`
        : `<p class="empty small">${esc(c.note ?? "No real-user data yet.")}</p>`),
  );

  const ig = d.instagram;
  const insta = sec(
    "instagram",
    ig.username ? `Instagram @${ig.username}` : "Instagram",
    `${range(ig.range)}. Reach is added up day by day, so a person seen on two days counts twice.`,
    missing(ig, ["/settings#c-instagram", "Connect Instagram"]) ??
      `<div class="kpis">${kpi("Followers now", int(ig.followers))}${kpi("Reach", int(ig.totals?.reach), delta(ig.totals?.reach, ig.prevTotals?.reach))}${kpi("Views", int(ig.totals?.views), delta(ig.totals?.views, ig.prevTotals?.views))}${kpi("Interactions", int(ig.totals?.total_interactions), delta(ig.totals?.total_interactions, ig.prevTotals?.total_interactions))}${kpi("Link taps", int(ig.totals?.profile_links_taps), delta(ig.totals?.profile_links_taps, ig.prevTotals?.profile_links_taps))}</div>
      ${(() => {
        const s = compareSeries("Reach", vals(ig.daily, "reach"), ig.prevDaily ? vals(ig.prevDaily, "reach") : undefined);
        return `${legend(s)}${trendChart(days(ig.daily), s, { label: "Instagram reach per day", height: 200 })}`;
      })()}
      ${dailyCsv("instagram-daily")}${tablesFor("instagram") || `<p class="empty small">No posts in these dates.</p>`}`,
  );

  const au = d.automation;
  const autos = sec(
    "automations",
    "Automations",
    `Comment-to-DM automations, ${range(d.range.main)}.`,
    missing(au, ["/automation/instagram", "Set up an automation"]) ??
      `<div class="kpis">${kpi("Comments answered", int(au.totals?.triggered), delta(au.totals?.triggered, au.prevTotals?.triggered))}${kpi("Opening messages", int(au.totals?.openings), delta(au.totals?.openings, au.prevTotals?.openings))}${kpi("Links sent", int(au.totals?.links), delta(au.totals?.links, au.prevTotals?.links))}${kpi("Link clicks", int(au.totals?.clicks), delta(au.totals?.clicks, au.prevTotals?.clicks))}${kpi("Emails and numbers collected", int(au.totals?.collected), delta(au.totals?.collected, au.prevTotals?.collected))}${au.totals?.failed ? kpi("Failed sends", int(au.totals.failed)) : ""}</div>
      ${barsChart(days(au.daily), (au.daily ?? []).map((x) => x.links), { label: "Links sent per day" })}${dailyCsv("automations-daily")}${tablesFor("automations")}`,
  );

  const cv = d.conversions ?? {};
  const conv = sec(
    "conversions",
    "Post conversions",
    `Visits from Instagram links tagged by this app, and what they led to, from Google Analytics. <a href="/conversions">Full report and limits</a>.`,
    missing(cv, ["/settings#c-google", "Set up Google Analytics"]) ??
      `<div class="kpis">${kpi("Visits from Instagram", int(cv.totals?.sessions))}${kpi("Key events", int(cv.totals?.key_events))}${kpi("Revenue", money(cv.totals?.revenue))}</div>${tablesFor("conversions") || `<p class="empty small">No tagged visits in these dates yet.</p>`}`,
  );

  const ai = d.aivis;
  const aiSec = sec(
    "ai",
    "AI visibility",
    `How often ChatGPT, Gemini and Google's AI Overviews name you for your tracked prompts. <a href="/ai-visibility">Open AI visibility</a>.`,
    missing(ai, ["/ai-visibility", "Add prompts"]) ??
      `<div class="kpis">${kpi("Named in answers", pct(ai.mentionRate), delta(ai.mentionRate, ai.prevMentionRate))}${kpi("Site cited", pct(ai.citedRate))}${kpi("Average position", dec(ai.avgPosition))}${kpi("Prompts tracked", int(ai.prompts))}</div>
      ${trendChart(days(ai.byDay), [{ label: "Mention rate", values: vals(ai.byDay, "rate") }], { label: "Share of AI answers that name you, per day", height: 160, format: (v) => `${Math.round(v)}%` })}${tablesFor("ai")}`,
  );

  const co = d.competitors;
  const comp = sec("competitors", "Competitors", `Saved once a day. <a href="/competitors">Open Competitors</a>.`, missing(co, ["/competitors", "Add competitors"]) ?? tablesFor("competitors"));

  return `<div class="pagehead"><div><h1>Reports</h1><p>Every number in detail, for the dates you pick${r.compare ? ", compared with the period just before" : ""}. Download any table as CSV.</p></div>
    <a class="btn" href="/reports?${new URLSearchParams({ ...Object.fromEntries(qs), fresh: "1" })}">Refresh</a></div>
    ${rangeBar(r, "/reports")}
    <p class="small soft">${esc(spanText(d.range.main))}${r.compare ? ` compared with ${esc(spanText(r.prev(d.range.main)))}` : ""}. Updated ${esc(when(d.generatedAt))}; numbers are kept for 30 minutes.</p>
    <nav class="jump" aria-label="Sections">${SECTIONS.map(([id, label]) => `<a href="#${id}">${label}</a>`).join("")}</nav>
    <div class="work">${search}${analytics}${bing}${speed}${insta}${autos}${conv}${aiSec}${comp}</div>`;
}
