import { MARKET_NAMES, MARKETS, type Market } from "../dataforseo/client.js";
import { alert, APP, appShell, esc, field, when } from "../dashboard/pages.js";
import type { Account, ExternalStore } from "../external/store.js";
import type { SeoHttp } from "../seo/http.js";
import { checkAccount } from "./job.js";
import { DEPTHS, estimateMonthly, MAX_KEYWORDS, RankStore, type Depth, type KeywordSummary, type RankPoint, type TrackedKeyword } from "./store.js";

/** The rank tracker in the dashboard: /ranks (all keywords) and /ranks/<id> (one keyword's history). */

export interface RankRouteDeps {
  route: string;
  method: string;
  query: URLSearchParams;
  form: Record<string, string>;
  account: Account;
  store: ExternalStore;
  http: SeoHttp;
  html: (status: number, body: string) => void;
  redirect: (to: string) => void;
}

const NOTICES: Record<string, string> = {
  added: "Keywords added. They're checked in the next daily run, or press Check now.",
  removed: "Keyword removed with its history.",
  checked: "Checked the keywords not yet checked today.",
};

const marketName = (m: Market) => MARKETS[m].label;
const where = (k: TrackedKeyword) => `${k.locationName ?? marketName(k.market)}, ${k.device === "mobile" ? "phone" : "computer"}`;
const pos = (p: RankPoint | null, depth: number) => (!p ? "–" : p.position === null ? `not in top ${depth}` : String(p.position));
const change = (n: number | null) => (n === null || n === 0 ? `<span class="soft">${n === 0 ? "no change" : "–"}</span>` : n > 0 ? `<span style="color:var(--good)">▲ ${n}</span>` : `<span style="color:var(--bad)">▼ ${-n}</span>`);

/** A small line of positions, top of the box being position 1. Inline SVG, so the CSP stays as it is. */
function sparkline(points: RankPoint[], depth: number, w = 120, h = 28): string {
  if (points.length < 2) return "";
  const x = (i: number) => (i / (points.length - 1)) * (w - 4) + 2;
  const y = (p: number | null) => ((Math.min(p ?? depth + 1, depth + 1) - 1) / depth) * (h - 4) + 2;
  const d = points.map((p, i) => `${i ? "L" : "M"}${x(i).toFixed(1)} ${y(p.position).toFixed(1)}`).join(" ");
  return `<svg width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" role="img" aria-label="Position over the last ${points.length} checks"><path d="${d}" fill="none" stroke="var(--coral)" stroke-width="1.8" stroke-linejoin="round"/></svg>`;
}

function chart(points: RankPoint[], depth: number): string {
  if (points.length < 2) return `<div class="empty">The chart shows once there are two days of checks.</div>`;
  const w = 720;
  const h = 220;
  const pad = 30;
  const top = Math.max(10, Math.min(depth + 1, Math.max(...points.map((p) => p.position ?? depth + 1)) + 2));
  const x = (i: number) => pad + (i / (points.length - 1)) * (w - pad - 10);
  const y = (p: number | null) => 10 + ((Math.min(p ?? top, top) - 1) / (top - 1)) * (h - 40);
  const d = points.map((p, i) => `${i ? "L" : "M"}${x(i).toFixed(1)} ${y(p.position).toFixed(1)}`).join(" ");
  const ticks = [1, Math.round(top / 2), top].map((t) => `<text x="4" y="${(y(t) + 4).toFixed(1)}" font-size="11" fill="var(--ink-soft)">${t === top && top > depth ? "out" : t}</text><line x1="${pad}" x2="${w - 10}" y1="${y(t).toFixed(1)}" y2="${y(t).toFixed(1)}" stroke="var(--line)"/>`).join("");
  return `<div class="table" style="padding:10px"><svg viewBox="0 0 ${w} ${h}" width="100%" role="img" aria-label="Position by day, position 1 at the top">${ticks}<path d="${d}" fill="none" stroke="var(--coral)" stroke-width="2.2" stroke-linejoin="round"/>
    <text x="${pad}" y="${h - 6}" font-size="11" fill="var(--ink-soft)">${esc(points[0].day)}</text><text x="${w - 10}" y="${h - 6}" font-size="11" fill="var(--ink-soft)" text-anchor="end">${esc(points[points.length - 1].day)}</text></svg></div>`;
}

function ranksPage(account: Account, rows: KeywordSummary[], spent30: number, notice?: string | null, error?: string | null): string {
  const estimate = estimateMonthly(rows);
  const table = rows.length
    ? `<div class="table"><table><thead><tr><th>Keyword</th><th>Position</th><th>7 days</th><th>30 days</th><th>Last 30 days</th><th><span class="sr">Remove</span></th></tr></thead><tbody>${rows
        .map(
          (k) => `<tr><td data-label="Keyword"><a href="/ranks/${esc(k.id)}"><strong>${esc(k.keyword)}</strong></a><span class="small soft" style="display:block">${esc(where(k))}</span>${k.lastError ? `<span class="err">${esc(k.lastError)}</span>` : ""}</td>
          <td data-label="Position" class="num"><strong>${esc(pos(k.latest, k.depth))}</strong>${k.latest?.url ? `<span class="small soft mono" style="display:block">${esc(k.latest.url.replace(/^https?:\/\/(www\.)?/, "").slice(0, 60))}</span>` : ""}</td>
          <td data-label="7 days">${change(k.change7)}</td><td data-label="30 days">${change(k.change30)}</td><td data-label="Last 30 days">${sparkline(k.recent, k.depth)}</td>
          <td class="wide"><form method="post" action="/ranks/remove"><input type="hidden" name="id" value="${esc(k.id)}"><button class="btn danger" type="submit">Remove</button></form></td></tr>`,
        )
        .join("")}</tbody></table></div>`
    : `<div class="empty">No keywords yet. Add the searches you want to show up for.</div>`;
  const add = `<form method="post" action="/ranks/add" style="display:grid;gap:12px">
      ${field("Keywords", `<textarea name="keywords" rows="3" required style="font:inherit;padding:9px 12px;border-radius:var(--r-sm);border:1px solid var(--line-strong);background:var(--surface);color:var(--ink);width:100%" placeholder="one per line"></textarea>`, `one per line, up to ${MAX_KEYWORDS} in all`)}
      <div class="fields">${field("Country", `<select name="market">${MARKET_NAMES.map((m) => `<option value="${m}">${esc(marketName(m))}</option>`).join("")}</select>`)}
      ${field("City code", `<input name="location_code" inputmode="numeric" pattern="[0-9]{4,8}" placeholder="optional">`, "from Claude's dataforseo_find_location")}
      ${field("City name", `<input name="location_name" maxlength="60" placeholder="optional, e.g. Delhi">`)}</div>
      <div class="fields">${field("Device", `<select name="device"><option value="mobile">Phone</option><option value="desktop">Computer</option></select>`)}
      ${field("Look in the top", `<select name="depth">${DEPTHS.map((d) => `<option value="${d}"${d === 30 ? " selected" : ""}>${d} results (about $${((d / 10) * 0.002 * 30).toFixed(2)} a month each)</option>`).join("")}</select>`)}</div>
      <div><button class="btn primary" type="submit">Track keywords</button></div></form>`;
  return appShell({
    account,
    active: "ranks",
    title: `Rank tracker · ${APP}`,
    main: `<div class="pagehead"><div><h1>Rank tracker</h1><p>Where your website shows on Google for the searches you care about, checked every day.</p></div>${rows.length ? `<form method="post" action="/ranks/check"><button class="btn" type="submit">Check now</button></form>` : ""}</div>${alert("ok", notice)}${alert("error", error)}
      <div class="work"><section class="panel" id="keywords"><header><h2>Keywords</h2><p>Checked once a day with your own DataForSEO balance: about $${estimate.toFixed(2)} a month for these ${rows.length}. Spent in the last 30 days: $${spent30.toFixed(2)}.</p></header><div class="body">${table}</div></section>
      <section class="panel" id="add"><header><h2>Track more</h2><p>Each keyword is one live Google search a day, read to the depth you pick. Positions beyond it show as "not in top".</p></header><div class="body">${add}</div></section></div>`,
  });
}

function keywordPage(account: Account, k: TrackedKeyword, points: RankPoint[], days: number): string {
  const ranges = [30, 90, 365].map((d) => `<a class="btn" href="/ranks/${esc(k.id)}?days=${d}"${d === days ? ` aria-current="true" style="border-color:var(--ink)"` : ""}>${d} days</a>`).join(" ");
  const rows = [...points]
    .reverse()
    .map((p) => `<tr><td data-label="Day" class="num">${esc(p.day)}</td><td data-label="Position" class="num">${esc(pos(p, k.depth))}</td><td data-label="Page" class="mono wrap">${esc(p.url ?? "")}</td></tr>`)
    .join("");
  return appShell({
    account,
    active: "ranks",
    title: `${k.keyword} · Rank tracker · ${APP}`,
    main: `<div class="pagehead"><div><h1>${esc(k.keyword)}</h1><p>${esc(where(k))}, top ${k.depth}. Tracked since ${esc(when(k.createdAt))}.</p></div><a class="btn" href="/ranks">All keywords</a></div>
      <div class="work"><div class="row" style="display:flex;gap:6px;margin:8px 0 14px">${ranges}</div>${chart(points, k.depth)}
      ${points.length ? `<div class="table" style="margin-top:14px"><table><thead><tr><th>Day</th><th>Position</th><th>Page</th></tr></thead><tbody>${rows}</tbody></table></div>` : ""}</div>`,
  });
}

/** Answers /ranks and /ranks/*; false for any other route. */
export async function handleRanks(d: RankRouteDeps): Promise<boolean> {
  const { route, method, form: f, account, store } = d;
  if (route !== "ranks" && !route.startsWith("ranks/")) return false;
  const ranks = new RankStore(store);
  const show = async (status: number, error?: string) => {
    const [rows, spent] = await Promise.all([ranks.summary(account.id), ranks.spent(account.id, 30)]);
    d.html(status, ranksPage(account, rows, spent, NOTICES[d.query.get("n") ?? ""], error));
    return true;
  };

  if (route === "ranks" && method === "GET") return show(200);

  const one = /^ranks\/([A-Za-z0-9_-]{6,30})$/.exec(route);
  if (one && method === "GET") {
    const k = await ranks.keyword(account.id, one[1]);
    if (!k) return show(404, "No such keyword.");
    const days = [30, 90, 365].includes(Number(d.query.get("days"))) ? Number(d.query.get("days")) : 90;
    d.html(200, keywordPage(account, k, await ranks.history(account.id, k.id, days), days));
    return true;
  }
  if (method !== "POST") return false;

  if (route === "ranks/add") {
    const market = (MARKET_NAMES as readonly string[]).includes(f.market ?? "") ? (f.market as Market) : "india";
    const code = (f.location_code ?? "").trim();
    if (code && !/^\d{4,8}$/.test(code)) return show(400, "The city code is a number from Claude's dataforseo_find_location tool, or leave it empty.");
    const depth = (DEPTHS as readonly number[]).includes(Number(f.depth)) ? (Number(f.depth) as Depth) : 30;
    const got = await ranks.add(account.id, (f.keywords ?? "").split(/\r?\n|,/).slice(0, MAX_KEYWORDS + 1), {
      market,
      locationCode: code ? Number(code) : null,
      locationName: code ? (f.location_name ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 60) || null : null,
      device: f.device === "desktop" ? "desktop" : "mobile",
      depth,
    });
    if ("error" in got) return show(400, got.error);
    await store.log(account.id, { who: account.email, tool: null, resource: "rank-tracker", target: `${got.added.length} keywords`, outcome: "applied", params: { added: got.added.map((k) => k.keyword).slice(0, 20), depth } });
    d.redirect("/ranks?n=added");
    return true;
  }

  if (route === "ranks/remove") {
    const k = await ranks.keyword(account.id, (f.id ?? "").slice(0, 30));
    if (!k || !(await ranks.remove(account.id, k.id))) return show(404, "No such keyword.");
    await store.log(account.id, { who: account.email, tool: null, resource: "rank-tracker", target: k.keyword, outcome: "applied", params: { removed: true } });
    d.redirect("/ranks?n=removed");
    return true;
  }

  if (route === "ranks/check") {
    if (!(await store.underLimit(`ranks:check:${account.id}`, 5, 86_400))) return show(429, "You can press Check now 5 times a day. The daily run checks everything anyway.");
    const due = (await ranks.keywords(account.id)).filter((k) => k.attemptedDay !== ranks.today()).slice(0, 15);
    if (due.length) await checkAccount({ store, ranks, http: d.http, accountId: account.id, keywords: due, deadline: Date.now() + 11_000, who: account.email });
    d.redirect("/ranks?n=checked");
    return true;
  }
  return false;
}
