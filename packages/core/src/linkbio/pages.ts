import { LOGO_MARK } from "../dashboard/brand.js";
import { uploadsOn } from "../media/storage.js";
import { imageUploadField } from "../media/uploadScript.js";
import { alert, APP, appShell, esc, field } from "../dashboard/pages.js";
import type { Account } from "../external/store.js";
import { MAX_BIO, MAX_LINK_TITLE, MAX_LINKS, MAX_PAGE_TITLE, MAX_URL, THEMES, type Theme } from "./rules.js";
import type { BioLink, BioPage, BioStats, Count } from "./store.js";

/**
 * Link-in-bio HTML: the public page at /l/<handle> and the editor at /links.
 * Like the rest of the app, no scripts: forms post back to the same origin
 * and every chart is plain CSS.
 */

// ---------- Public page ----------

const THEME_VARS: Record<Theme, string> = {
  sand: "--bg:#f6f3ee;--card:#fffdf9;--fg:#14213d;--soft:#4a5672;--line:#e5dfd3;--accent:#ef6a4c",
  ink: "--bg:#0c1322;--card:#121b2e;--fg:#eef0f5;--soft:#a9b3c8;--line:#24304b;--accent:#f2805f",
  coral: "--bg:#ef6a4c;--card:#fff6f2;--fg:#14213d;--soft:#5b3a33;--line:#f6c2b3;--accent:#14213d",
};
export const THEME_NAMES: Record<Theme, string> = { sand: "Sand (light)", ink: "Ink (dark)", coral: "Coral" };

const initials = (title: string) =>
  title
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => [...w][0]!.toUpperCase())
    .join("") || "?";

/**
 * The visitor's page. Each link points to /l/<handle>/<id>, which counts the click
 * and redirects; `source` is the site that sent the visitor to this page,
 * carried on so a click knows it too (the click's own Referer is this page).
 */
export function publicBioPage(p: BioPage, links: BioLink[], o: { origin: string; source: string | null }): string {
  const q = o.source ? `?s=${encodeURIComponent(o.source)}` : "";
  const items = links.length
    ? links.map((l) => `<li><a href="/l/${esc(p.handle)}/${esc(l.id)}${q}" rel="nofollow">${esc(l.title)}</a></li>`).join("")
    : `<li class="none">No links yet.</li>`;
  const avatar = p.avatarUrl
    ? `<img class="av" src="${esc(p.avatarUrl)}" alt="" width="96" height="96" referrerpolicy="no-referrer">`
    : `<div class="av" aria-hidden="true">${esc(initials(p.title))}</div>`;
  const url = `${o.origin}/l/${p.handle}`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(p.title)} (@${esc(p.handle)})</title><meta name="description" content="${esc(p.bio.replace(/\n/g, " ") || p.title)}">
<link rel="canonical" href="${esc(url)}"><meta property="og:title" content="${esc(p.title)}"><meta property="og:url" content="${esc(url)}">${p.bio ? `<meta property="og:description" content="${esc(p.bio.replace(/\n/g, " "))}">` : ""}
<link rel="icon" href="${LOGO_MARK}"><style>
:root{${THEME_VARS[p.theme]}}
*{box-sizing:border-box}body{margin:0;min-height:100vh;background:var(--bg);color:var(--fg);font:16px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,Arial,sans-serif;-webkit-font-smoothing:antialiased}
main{max-width:560px;margin:0 auto;padding:48px 20px 40px;display:grid;gap:18px;justify-items:center;text-align:center}
.av{width:96px;height:96px;border-radius:50%;object-fit:cover;background:var(--card);border:3px solid var(--card);box-shadow:0 2px 12px rgba(0,0,0,.12);display:grid;place-items:center;font-weight:800;font-size:34px;color:var(--accent)}
h1{margin:0;font-size:24px;font-weight:800;letter-spacing:-.02em}
.handle{color:var(--soft);font-size:14px;margin:-12px 0 0}
.bio{margin:0;color:var(--soft);white-space:pre-line;max-width:44ch}
ul{list-style:none;margin:8px 0 0;padding:0;width:100%;display:grid;gap:12px}
li a{display:block;padding:16px 20px;border-radius:14px;background:var(--card);color:var(--fg);border:1px solid var(--line);text-decoration:none;font-weight:700;overflow-wrap:anywhere;transition:transform .12s}
li a:hover{transform:translateY(-1px);border-color:var(--accent)}li a:focus-visible{outline:3px solid var(--accent);outline-offset:2px}
li.none{color:var(--soft)}
footer{margin-top:24px;font-size:12px;color:var(--soft)}footer a{color:inherit}
@media (prefers-reduced-motion:reduce){li a{transition:none}}
</style></head><body><main>${avatar}<h1>${esc(p.title)}</h1><p class="handle">@${esc(p.handle)}</p>${p.bio ? `<p class="bio">${esc(p.bio)}</p>` : ""}
<ul>${items}</ul><footer><a href="/about">Made with SocioWeft</a> · <a href="/privacy">Privacy</a></footer></main></body></html>`;
}

export function bioNotFoundPage(): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Page not found</title><style>body{margin:0;display:grid;place-items:center;min-height:100vh;font:16px/1.5 system-ui,sans-serif;background:#f6f3ee;color:#14213d;text-align:center;padding:20px}</style></head><body><main><h1>There's no page here</h1><p>This link-in-bio page doesn't exist or isn't public.</p></main></body></html>`;
}

// ---------- Editor (signed in) ----------


const EDITOR_STYLE = `
.bars{display:flex;align-items:flex-end;gap:2px;height:120px;padding:10px 12px 0;border:1px solid var(--line);border-radius:var(--r-lg);background:var(--surface)}
.bars span{flex:1 1 0;min-width:2px;background:var(--coral);border-radius:3px 3px 0 0;position:relative}
.bars span.v{background:var(--line-strong)}
.axis{display:flex;justify-content:space-between;font-size:12px;color:var(--ink-soft);margin-top:4px}
.kpis{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px}
.kpi{border:1px solid var(--line);border-radius:var(--r-md);background:var(--surface);padding:12px 14px}
.kpi b{display:block;font-size:26px;font-variant-numeric:tabular-nums;letter-spacing:-.02em}
.kpi span{font-size:12px;color:var(--ink-soft);font-weight:600}
.meter{display:block;height:6px;border-radius:3px;background:var(--sand);margin-top:4px;overflow:hidden}
.meter i{display:block;height:100%;background:var(--coral)}
.range{display:flex;gap:6px;flex-wrap:wrap}.range a{padding:6px 12px;border-radius:999px;border:1px solid var(--line-strong);text-decoration:none;color:var(--ink);font-size:13px;font-weight:600}
.range a[aria-current]{background:var(--ink);color:var(--ground);border-color:var(--ink)}
.cols{display:grid;gap:14px}@media (min-width:880px){.cols{grid-template-columns:repeat(3,minmax(0,1fr))}}
.mini{border:1px solid var(--line);border-radius:var(--r-md);background:var(--surface);padding:12px 14px;display:grid;gap:8px;align-content:start}
.mini h3{font-size:14px}.mini ol{list-style:none;margin:0;padding:0;display:grid;gap:6px;font-size:13.5px}
.mini li{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:2px 10px}.mini li .meter{grid-column:1/-1}
.linkrow{display:grid;gap:8px;padding:14px 16px;border-top:1px solid var(--line)}.linkrow:first-child{border-top:0}
.linkrow.off{opacity:.65}
.linkrow .acts{display:flex;flex-wrap:wrap;gap:6px}
.linkrow .acts .btn{min-height:36px;padding:6px 12px;font-size:13px}
.legend{display:flex;gap:14px;font-size:12px;color:var(--ink-soft)}.legend i{display:inline-block;width:10px;height:10px;border-radius:2px;background:var(--coral);margin-right:5px;vertical-align:-1px}.legend i.v{background:var(--line-strong)}
`;

export interface EditorView {
  account: Account;
  origin: string;
  page: BioPage | null;
  links: BioLink[];
  stats: BioStats | null;
  notice?: string | null;
  error?: string | null;
  /** What the person typed, shown again after an error. */
  draft?: { handle?: string; title?: string; bio?: string; avatarUrl?: string; theme?: string; published?: boolean };
}

const pct = (n: number, of: number) => (of ? Math.max(2, Math.round((n / of) * 100)) : 0);

function countList(title: string, rows: Count[], label: (k: string) => string = (k) => k): string {
  const total = rows.reduce((s, r) => s + r.count, 0);
  return `<div class="mini"><h3>${esc(title)}</h3>${
    rows.length
      ? `<ol>${rows.map((r) => `<li><span>${esc(label(r.key))}</span><span class="num">${r.count}</span><span class="meter"><i style="width:${pct(r.count, total)}%"></i></span></li>`).join("")}</ol>`
      : `<p class="small soft">No visits yet.</p>`
  }</div>`;
}

function statsSection(s: BioStats | null, page: BioPage | null): string {
  if (!s) return "";
  const ranges = [7, 30, 90]
    .map((d) => `<a href="/links?days=${d}#stats"${d === s.days ? ` aria-current="true"` : ""}>${d} days</a>`)
    .join("");
  const max = Math.max(1, ...s.daily.map((d) => Math.max(d.views, d.clicks)));
  const bars = s.daily
    .map((d) => `<span class="v" style="height:${pct(d.views, max)}%" title="${esc(d.day)}: ${d.views} views"></span><span style="height:${pct(d.clicks, max)}%" title="${esc(d.day)}: ${d.clicks} clicks"></span>`)
    .join("");
  const mostClicks = Math.max(1, ...s.links.map((l) => l.clicks));
  const rows = s.links.length
    ? `<div class="table"><table><thead><tr><th>Link</th><th>Clicks</th><th>Share of clicks</th></tr></thead><tbody>${s.links
        .map(
          (l) =>
            `<tr><td data-label="Link"><strong>${esc(l.title)}</strong>${l.url ? `<span class="small soft mono" style="display:block">${esc(l.url)}</span>` : ""}${!l.enabled && !l.deleted ? ` <span class="tag">Hidden</span>` : ""}</td><td data-label="Clicks" class="num">${l.clicks}</td><td data-label="Share"><span class="meter" style="width:140px"><i style="width:${l.clicks ? pct(l.clicks, mostClicks) : 0}%"></i></span><span class="small soft">${s.clicks ? Math.round((l.clicks / s.clicks) * 100) : 0}%</span></td></tr>`,
        )
        .join("")}</tbody></table></div>`
    : `<div class="empty">Add a link to start counting clicks.</div>`;
  const device: Record<string, string> = { mobile: "Phone", tablet: "Tablet", desktop: "Computer", other: "Other" };
  return `<section class="panel" id="stats"><header><h2>Visits and clicks</h2><p>Counted from ${esc(s.from)} to ${esc(s.to)} (UTC). Link previews and bots aren't counted. No IP addresses are kept.</p></header>
    <div class="body"><nav class="range" aria-label="Time range">${ranges}</nav>
    ${page && !page.published ? `<div class="alert error" role="status" style="margin:0"><span>Your page is hidden, so nothing new is counted. Tick Published above to make it public.</span></div>` : ""}
    <div class="kpis"><div class="kpi"><b>${s.views}</b><span>Page views</span></div><div class="kpi"><b>${s.clicks}</b><span>Link clicks</span></div><div class="kpi"><b>${s.clickRate === null ? "–" : `${s.clickRate}%`}</b><span>Clicks per view</span></div></div>
    <div><div class="bars" role="img" aria-label="Views and clicks per day">${bars}</div><div class="axis"><span>${esc(s.from)}</span><span>${esc(s.to)}</span></div>
    <p class="legend"><span><i class="v"></i>Views</span><span><i></i>Clicks</span></p></div>
    ${rows}
    <div class="cols">${countList("Where visitors came from", s.referrers, (k) => (k === "direct" ? "Direct or unknown" : k))}${countList("Devices", s.devices, (k) => device[k] ?? k)}${countList("Countries", s.countries, (k) => (k === "unknown" ? "Unknown" : k))}</div>
    </div></section>`;
}

export function bioEditorPage(v: EditorView): string {
  const p = v.page;
  const d = v.draft ?? {};
  const val = (k: keyof NonNullable<EditorView["draft"]>, fallback: string | undefined | null) => esc(d[k] !== undefined ? String(d[k]) : (fallback ?? ""));
  const published = d.published ?? p?.published ?? false;
  const theme = d.theme ?? p?.theme ?? "sand";
  const publicUrl = p ? `${v.origin}/l/${p.handle}` : null;

  const pageSection = `<section class="panel" id="page"><header><h2>Your page</h2><p>One public page with your picture, a short bio and your links. Put its address in your Instagram bio.</p></header>
    <div class="body">${
      publicUrl
        ? `<div class="keyline small"><span class="soft">${p!.published ? "Public at" : "Hidden. When published, at"}</span><span class="mono">${esc(publicUrl)}</span>${p!.published ? `<a href="/l/${esc(p!.handle)}" target="_blank" rel="noopener">Open</a>` : ""}</div>`
        : ""
    }
    <form method="post" action="/links/page" style="display:grid;gap:12px"><div class="fields">
      ${field("Handle", `<input name="handle" required minlength="3" maxlength="30" pattern="@?[A-Za-z0-9._]{3,30}" autocomplete="off" placeholder="yourbrand" value="${val("handle", p?.handle)}">`, "3 to 30 letters, numbers, dots or underscores")}
      ${field("Title", `<input name="title" required maxlength="${MAX_PAGE_TITLE}" placeholder="Your brand" value="${val("title", p?.title)}">`)}</div>
      ${field("Bio", `<textarea name="bio" maxlength="${MAX_BIO}" rows="3" style="font:inherit;padding:9px 12px;border-radius:var(--r-sm);border:1px solid var(--line-strong);background:var(--surface);color:var(--ink);width:100%">${val("bio", p?.bio)}</textarea>`, `up to ${MAX_BIO} characters`)}
      <div class="fields">${field("Picture address", `<input name="avatar" type="url" maxlength="${MAX_URL}" placeholder="https://…/photo.jpg" value="${val("avatarUrl", p?.avatarUrl)}">`, "optional, https only")}
      ${field("Colours", `<select name="theme">${THEMES.map((t) => `<option value="${t}"${t === theme ? " selected" : ""}>${esc(THEME_NAMES[t])}</option>`).join("")}</select>`)}</div>
      ${uploadsOn() ? imageUploadField("bio-avatar", "avatar") : ""}
      <label class="checks" style="margin:0"><span style="display:flex;gap:10px;align-items:center;font-size:14px"><input type="checkbox" name="published" value="1"${published ? " checked" : ""}> Published: anyone with the address can see the page</span></label>
      <div><button class="btn primary" type="submit">${p ? "Save page" : "Create page"}</button></div></form></div></section>`;

  const linkRows = v.links
    .map(
      (l, i) => `<div class="linkrow${l.enabled ? "" : " off"}" id="l-${esc(l.id)}">
        <form method="post" action="/links/update" id="e-${esc(l.id)}"><input type="hidden" name="id" value="${esc(l.id)}"></form>
        <div class="fields">${field("Text", `<input form="e-${esc(l.id)}" name="title" required maxlength="${MAX_LINK_TITLE}" value="${esc(l.title)}">`)}${field("Goes to", `<input form="e-${esc(l.id)}" name="url" type="url" required maxlength="${MAX_URL}" value="${esc(l.url)}">`)}</div>
        <div class="acts"><button class="btn" form="e-${esc(l.id)}" type="submit">Save</button>
        ${i > 0 ? `<form method="post" action="/links/move"><input type="hidden" name="id" value="${esc(l.id)}"><input type="hidden" name="dir" value="up"><button class="btn" type="submit" aria-label="Move ${esc(l.title)} up">Up</button></form>` : ""}
        ${i < v.links.length - 1 ? `<form method="post" action="/links/move"><input type="hidden" name="id" value="${esc(l.id)}"><input type="hidden" name="dir" value="down"><button class="btn" type="submit" aria-label="Move ${esc(l.title)} down">Down</button></form>` : ""}
        <form method="post" action="/links/toggle"><input type="hidden" name="id" value="${esc(l.id)}"><input type="hidden" name="enabled" value="${l.enabled ? "0" : "1"}"><button class="btn" type="submit">${l.enabled ? "Hide" : "Show"}</button></form>
        <form method="post" action="/links/delete"><input type="hidden" name="id" value="${esc(l.id)}"><button class="btn danger" type="submit">Delete</button></form>
        ${l.enabled ? "" : `<span class="tag">Hidden</span>`}</div></div>`,
    )
    .join("");
  const linksSection = `<section class="panel" id="links"><header><h2>Links</h2><p>Shown in this order. Visitors only ever go to the addresses saved here. Up to ${MAX_LINKS} links.</p></header>
    <div class="body">${p ? "" : `<p class="small soft">Create your page first; you can add links now and they show once it's published.</p>`}
    ${v.links.length ? `<div class="bays">${linkRows}</div>` : `<div class="empty">No links yet.</div>`}
    ${
      v.links.length < MAX_LINKS
        ? `<form method="post" action="/links/add"><div class="fields">${field("Text", `<input name="title" required maxlength="${MAX_LINK_TITLE}" placeholder="Shop the new collection">`)}${field("Goes to", `<input name="url" type="url" required maxlength="${MAX_URL}" placeholder="https://www.yoursite.com/shop">`)}<button class="btn primary" type="submit">Add link</button></div></form>`
        : ""
    }</div></section>`;

  return appShell({
    account: v.account,
    active: "link-in-bio",
    title: `Link-in-bio · ${APP}`,
    main: `<style>${EDITOR_STYLE}</style><div class="pagehead"><div><h1>Link-in-bio</h1><p>A public page with your links for your Instagram bio, and a count of every visit and click.</p></div></div>${alert("ok", v.notice)}${alert("error", v.error)}<div class="work">${pageSection}${linksSection}${statsSection(v.stats, p)}</div>`,
  });
}
