import type { ServerResponse } from "node:http";
import { alert, appShell, esc } from "../dashboard/pages.js";
import type { DashboardConfig } from "../external/config.js";
import type { Account, ExternalStore } from "../external/store.js";
import type { FetchLike } from "../gate.js";
import { legend, trendChart } from "../insights/charts.js";
import { eachDay, previous, rangeQuery, readRange, spanText, type RangeChoice } from "../insights/range.js";
import { compareSeries, delta, INSIGHTS_STYLE, int, kpi, pct, rangeBar, tableHtml, toCsv, type Table } from "../insights/views.js";
import { linkedinClient, type LinkedInPage } from "./api.js";
import { dailyOf, engagementRate, pageSnapshot, REFRESHES_PER_DAY, totalsOf, type DayStats, type Part, type Snapshot } from "./data.js";

/** Insights > LinkedIn: /linkedin (the default Page), /linkedin/<page id> and its CSV files. */
export interface LinkedInRouteCtx {
  route: string;
  method: string;
  query: URLSearchParams;
  account: Account;
  store: ExternalStore;
  config: Pick<DashboardConfig, "linkedin">;
  fetch?: FetchLike;
  res: ServerResponse;
  html: (status: number, body: string) => void;
}

const PART_NAMES: Record<Part, string> = { details: "Page details", followers: "total followers", content: "post results by day", growth: "new followers", visitors: "Page views", posts: "posts", audience: "audience" };

function tables(s: Snapshot, r: RangeChoice): Table[] {
  const share = (id: string, title: string, label: string, rows: { name: string; followers: number }[] | undefined): Table => ({ id, section: "audience", title, columns: [{ key: "name", label }, { key: "followers", label: "Followers", kind: "int" }], rows: (rows ?? []).map((x) => ({ ...x })) });
  const posts = s.posts.filter((p) => p.published.slice(0, 10) >= r.main.start && p.published.slice(0, 10) <= r.main.end);
  const all: Table[] = [
    {
      id: "posts",
      section: "posts",
      title: "Posts in these dates",
      columns: [{ key: "published", label: "Posted" }, { key: "text", label: "Post" }, { key: "impressions", label: "Impressions", kind: "int" }, { key: "clicks", label: "Clicks", kind: "int" }, { key: "reactions", label: "Reactions", kind: "int" }, { key: "comments", label: "Comments", kind: "int" }, { key: "reposts", label: "Reposts", kind: "int" }, { key: "engagement", label: "Engagement", kind: "pct" }, { key: "url", label: "Link", kind: "link" }],
      rows: posts.map((p) => {
        const text = p.text.replace(/\s+/g, " ").trim();
        return { published: p.published.slice(0, 10), text: text.length > 140 ? `${text.slice(0, 137)}...` : text || "(no text)", url: p.url, ...(p.stats ?? {}), engagement: p.stats ? engagementRate(p.stats) : null };
      }),
    },
    share("functions", "By job function", "Job function", s.audience?.functions),
    share("seniorities", "By seniority", "Seniority", s.audience?.seniorities),
    share("company-sizes", "By company size", "Company size", s.audience?.companySizes),
    {
      id: "daily",
      section: "daily",
      title: "By day",
      columns: [{ key: "day", label: "Day" }, { key: "impressions", label: "Impressions", kind: "int" }, { key: "clicks", label: "Clicks", kind: "int" }, { key: "reactions", label: "Reactions", kind: "int" }, { key: "comments", label: "Comments", kind: "int" }, { key: "reposts", label: "Reposts", kind: "int" }, { key: "followers", label: "New followers", kind: "int" }, { key: "views", label: "Page views", kind: "int" }],
      rows: dailyOf(s, r.main),
    },
  ];
  return all.filter((t) => t.rows.length);
}

function report(s: Snapshot, r: RangeChoice, pages: LinkedInPage[], path: string): string {
  const now = totalsOf(s, r.main);
  const before = r.compare ? totalsOf(s, previous(r.main)) : null;
  const daily = dailyOf(s, r.main);
  const prev = before ? dailyOf(s, previous(r.main)) : null;
  const list = tables(s, r);
  const csv = (id: string) => `${path}/export.csv?${new URLSearchParams({ ...Object.fromEntries(rangeQuery(r)), table: id })}`;
  const show = (section: string) => list.filter((t) => t.section === section).map((t) => tableHtml(t, csv(t.id))).join("");
  const chart = (k: keyof DayStats, label: string) => {
    const lines = compareSeries(label, daily.map((d) => d[k]), prev?.map((d) => d[k]));
    return `<section class="icard"><h2>${esc(label)}</h2>${legend(lines)}${trendChart(eachDay(r.main), lines, { label: `${label} per day`, height: 190 })}</section>`;
  };
  const tile = (k: keyof DayStats, label: string) => kpi(label, int(now?.[k]), delta(now?.[k], before?.[k]));
  const failed = Object.entries(s.errors) as [Part, string][];
  const picker = pages.length > 1 ? `<nav class="lipages" aria-label="LinkedIn Pages">${pages.map((p) => `<a class="pill" href="/linkedin/${p.id}?${esc(String(rangeQuery(r)))}"${p.id === s.page.id ? ' aria-current="page"' : ""}>${esc(p.name)}</a>`).join("")}</nav>` : "";
  const read = `${s.fetchedAt.slice(0, 16).replace("T", " ")} UTC`;
  return `${picker}${rangeBar(r, path)}
    ${failed.length ? alert("error", `LinkedIn didn't give everything: ${failed.map(([p, why]) => `${PART_NAMES[p]} (${why})`).join("; ")}`) : ""}
    <p class="small soft"><a href="${esc(s.page.url)}" rel="noopener noreferrer">${esc(s.page.name)}</a>, ${spanText(r.main)}. Read from LinkedIn ${read} and kept for 6 hours; LinkedIn runs one to two days behind. <a href="${path}?${esc(String(rangeQuery(r)))}&amp;fresh=1">Refresh</a> (${REFRESHES_PER_DAY} a day)</p>
    <div class="kpis">${kpi("Followers", int(s.followers))}${tile("followers", "New followers")}${tile("impressions", "Impressions")}${kpi("Engagement rate", pct(now?.engagement), delta(now?.engagement, before?.engagement))}${tile("clicks", "Clicks")}${tile("reactions", "Reactions")}${tile("comments", "Comments")}${tile("reposts", "Reposts")}${tile("views", "Page views")}</div>
    <div class="licharts">${chart("impressions", "Impressions")}${chart("followers", "New followers")}${chart("views", "Page views")}${chart("clicks", "Clicks")}</div>
    <section class="panel"><header><h2>Posts</h2><p>The latest 50 posts are checked. Results are for each post's whole life, without ads.</p></header><div class="body">${show("posts") || `<p class="empty">No posts in these dates.</p>`}</div></section>
    <section class="panel"><header><h2>Who follows the Page</h2><p>All followers today, whatever the dates.</p></header><div class="body">${show("audience") || `<p class="empty">LinkedIn gave no audience numbers. It shows them only once a Page has enough followers.</p>`}</div></section>
    <p class="small"><a href="${esc(csv("daily"))}" download>Download the daily numbers (CSV)</a></p>`;
}

const STYLE = `<style>${INSIGHTS_STYLE}
.licharts{display:grid;gap:14px;margin:18px 0;grid-template-columns:minmax(0,1fr)}
@media (min-width:900px){.licharts{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media (min-width:720px){.body td:first-child{white-space:nowrap}}
.lipages{display:flex;flex-wrap:wrap;gap:8px;margin-top:14px}
.lipages .pill{padding:8px 14px;border-radius:999px;border:1px solid var(--line-strong);color:var(--ink);text-decoration:none;font-size:14px;font-weight:600}
.lipages .pill[aria-current]{background:var(--coral);border-color:var(--coral);color:var(--on-coral)}
</style>`;

export async function handleLinkedIn(c: LinkedInRouteCtx): Promise<boolean> {
  const m = /^linkedin(?:\/(\d{1,30})(\/export\.csv)?)?$/.exec(c.route);
  if (!m || c.method !== "GET") return false;
  const shell = (main: string, status = 200) =>
    c.html(status, appShell({ account: c.account, active: "linkedin", title: "LinkedIn · SocioWeft", main: `${STYLE}<div class="pagehead"><div><p class="small soft">Insights</p><h1>LinkedIn</h1><p>How your LinkedIn Pages are doing: reach, engagement, new followers, visitors and posts.</p></div></div>${main}` }));
  const conn = (await c.store.connections(c.account.id)).linkedin;
  if (!conn?.pages.length) {
    shell(`<div class="work"><div class="connect"><span>${c.config.linkedin ? "Connect LinkedIn to see every Page you manage here." : "LinkedIn isn't available on this server yet."}</span>${c.config.linkedin ? `<a href="/settings#c-linkedin">Connect LinkedIn</a>` : ""}</div></div>`);
    return true;
  }
  const page = conn.pages.find((p) => p.id === (m[1] ?? conn.pageId)) ?? (m[1] ? undefined : conn.pages[0]);
  if (!page) {
    shell(alert("error", "That LinkedIn Page isn't connected here."), 404);
    return true;
  }
  const r = readRange(c.query, c.store.parts().now(), 28);
  const force = !m[2] && c.query.get("fresh") === "1" && (await c.store.underLimit(`linkedin-fresh:${c.account.id}`, REFRESHES_PER_DAY, 86_400));
  const client = linkedinClient({ store: c.store, accountId: c.account.id, app: c.config.linkedin ?? null, connection: conn, fetch: c.fetch });
  const s = await pageSnapshot({ store: c.store, accountId: c.account.id, client, page, force });
  if (m[2]) {
    const t = tables(s, r).find((x) => x.id === c.query.get("table"));
    const head = { "x-content-type-options": "nosniff", "cache-control": "no-store" };
    if (!t) c.res.writeHead(404, { ...head, "content-type": "text/plain; charset=utf-8" }).end("No such table for these dates.");
    else c.res.writeHead(200, { ...head, "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="linkedin-${t.id}_${r.main.start}_${r.main.end}.csv"` }).end(`\uFEFF${toCsv(t)}`);
    return true;
  }
  shell(`<div class="work">${report(s, r, conn.pages, `/linkedin/${page.id}`)}</div>`);
  return true;
}
