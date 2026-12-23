import { alert, brand, esc, field, navIcon, page, shellFrame, when } from "../../../packages/core/src/dashboard/pages.js";
import { uploadsOn } from "../../../packages/core/src/media/storage.js";
import { imageUploadField } from "../../../packages/core/src/media/uploadScript.js";
import type { Account } from "../../../packages/core/src/external/store.js";
import { renderMarkdown } from "../../../packages/core/src/site/markdown.js";
import { isLive, SETTING_LIMITS, type AccountRowView, type AdminLogEntry, type Message, type Post, type SitePage, type SiteSettings, type UsageStats } from "../../../packages/core/src/site/store.js";

/**
 * The owner's admin panel pages: a sidebar layout like the app's, server
 * rendered with no scripts. Forms post back to /... and every change is
 * written to the admin log.
 */

export type AdminNav = "overview" | "posts" | "pages" | "messages" | "users" | "settings" | "log";

const I = (d: string) => `<svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true"><path d="${d}" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const ICONS: Record<AdminNav, string> = {
  overview: I("M2 15h14M4 12V8M8 12V4M12 12V7M16 12v-2"),
  posts: I("M4 2h7l3 3v11H4zM11 2v3h3M6.5 9h5M6.5 12h5"),
  pages: I("M3 3h12v12H3zM3 7h12M7 7v8"),
  messages: I("M2 4h14v10H2zM2 4l7 6 7-6"),
  users: I("M6.5 8a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5zM2 15c0-2.5 2-4.5 4.5-4.5S11 12.5 11 15M12 3.5a2.5 2.5 0 0 1 0 4.5M13.5 10.7c1.5.6 2.5 2.2 2.5 4.3"),
  settings: I("M9 6.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5zM9 1.8v2M9 14.2v2M1.8 9h2M14.2 9h2M3.9 3.9l1.4 1.4M12.7 12.7l1.4 1.4M3.9 14.1l1.4-1.4M12.7 5.3l1.4-1.4"),
  log: I("M3 3h12v12H3zM6 7h6M6 10h6M6 13h3"),
};

const ADMIN_STYLE = `
.sidenav .count{margin-left:auto;background:var(--coral);color:var(--on-coral);border-radius:999px;font-size:11.5px;font-weight:800;padding:1px 8px}
.sidenav .ext{font-weight:500;color:var(--ink-soft)}
textarea{font:inherit;font-size:15px;padding:10px 12px;border-radius:var(--r-sm);border:1px solid var(--line-strong);background:var(--surface);color:var(--ink);width:100%;min-height:120px;resize:vertical}
textarea.code{font-family:var(--mono);font-size:13.5px;min-height:420px;line-height:1.6}
textarea:focus{outline:2px solid var(--coral);outline-offset:0;border-color:transparent}
.cards{display:grid;gap:12px;grid-template-columns:repeat(2,minmax(0,1fr));margin:20px 0 28px}
@media (min-width:880px){.cards{grid-template-columns:repeat(4,minmax(0,1fr))}}
.card{background:var(--surface);border:1px solid var(--line);border-radius:var(--r-lg);padding:16px 18px;display:grid;gap:4px}
.card small{color:var(--ink-soft);font-size:13px;font-weight:600}.card strong{font-size:28px;letter-spacing:-.02em;font-variant-numeric:tabular-nums}
.card a{font-size:13px}
.box{background:var(--surface);border:1px solid var(--line);border-radius:var(--r-lg);padding:20px;display:grid;gap:14px;margin-bottom:20px}
.box h2{font-size:17px}
.grid2{display:grid;gap:20px}
@media (min-width:1080px){.grid2{grid-template-columns:minmax(0,1.6fr) minmax(0,1fr);align-items:start}}
.stack{display:grid;gap:14px}
.row{display:flex;flex-wrap:wrap;gap:10px;align-items:center}
.toolbar{display:flex;flex-wrap:wrap;gap:10px;align-items:end;justify-content:space-between;margin:18px 0}
.toolbar form{display:flex;gap:8px;flex:1 1 280px;max-width:460px}
.bars{display:flex;align-items:flex-end;gap:3px;height:120px;padding-top:8px}
.bars span{flex:1;background:color-mix(in srgb,var(--coral) 70%,transparent);border-radius:3px 3px 0 0;min-height:2px}
.msg{white-space:pre-wrap;overflow-wrap:anywhere;background:var(--sand);border-radius:var(--r-md);padding:14px 16px;font-size:15px}
.preview{border:1px dashed var(--line-strong);border-radius:var(--r-md);padding:16px 20px;max-height:70vh;overflow:auto}
.preview h2{font-size:20px;margin:18px 0 8px}.preview p,.preview ul,.preview ol{margin:0 0 12px}
td a{font-weight:600}
.pager{display:flex;gap:10px;align-items:center;margin-top:14px;font-size:14px}
`;

export interface ShellOpts {
  account: Account;
  active: AdminNav;
  title: string;
  main: string;
  unread?: number;
  notice?: string | null;
  error?: string | null;
  /** The main app's address. */
  siteUrl: string;
}

export function adminShell(o: ShellOpts): string {
  const item = (id: AdminNav, href: string, label: string, extra = "") =>
    `<a href="${href}"${o.active === id ? ' aria-current="page"' : ""}>${navIcon(ICONS[id], label)}<span>${label}</span>${extra}</a>`;
  return shellFrame({
    title: `${o.title} · Admin`,
    brandHref: "/",
    topRight: `<form method="post" action="/logout" class="who"><span class="tag warn">Admin</span><span class="email">${esc(o.account.email)}</span><button class="btn" type="submit">Sign out</button></form>`,
    nav: `${item("overview", "/", "Overview")}
      <span class="group">Content</span>${item("posts", "/posts", "Blog posts")}${item("pages", "/pages", "Pages")}
      <span class="group">People</span>${item("messages", "/messages", "Messages", o.unread ? `<span class="count">${o.unread}</span>` : "")}${item("users", "/users", "Users")}
      <span class="group">Site</span>${item("settings", "/settings", "Settings")}${item("log", "/log", "Admin log")}
      <span class="group">Leave</span><a class="ext" href="${esc(o.siteUrl)}/">${navIcon(ICONS.overview, "Open the main app")}<span>Open the main app</span></a><a class="ext" href="${esc(o.siteUrl)}/about">${navIcon(ICONS.pages, "View the public site")}<span>View the public site</span></a>`,
    main: `<style>${ADMIN_STYLE}</style>${alert("ok", o.notice)}${alert("error", o.error)}${o.main}`,
  });
}

// ---------- Sign in ----------
export function loginPage(o: { error?: string | null; notice?: string | null; problem?: string | null; googleReady: boolean; siteUrl: string }): string {
  const google = o.googleReady ? `<a class="btn block" href="/login/google">Sign in with Google</a><div class="or">or with email</div>` : "";
  return page(
    "Sign in · SocioWeft admin",
    `<div class="split"><aside class="side">${brand("/login")}
      <h1>SocioWeft admin</h1>
      <p>For the site's owners: users and what they use, job health, messages, the blog, pages and site settings.</p></aside>
    <main class="pane"><div class="form-card"><div><h2>Sign in</h2><p class="soft" style="margin-top:6px">Use your SocioWeft account. Only owner accounts can open the admin app.</p></div>
      ${alert("error", o.problem)}${alert("ok", o.notice)}${alert("error", o.error)}
      ${o.problem ? "" : `${google}<form method="post" action="/login">
        ${field("Email", `<input name="email" type="email" autocomplete="username" required>`)}
        ${field("Password", `<input name="password" type="password" autocomplete="current-password" required>`)}
        <button class="btn primary block" type="submit">Sign in</button></form>`}
      <p class="small"><a href="${esc(o.siteUrl)}/forgot">Forgot your password?</a> You reset it on the main app.</p></div></main></div>`,
  );
}

export function notFoundPage(): string {
  return page("Not found · SocioWeft admin", `<main class="pane"><div class="form-card"><h2>Not found</h2><p class="soft">There's no page here.</p><p><a class="btn" href="/">Go to the overview</a></p></div></main>`);
}

const head = (title: string, text: string, action = "") => `<div class="pagehead"><div><h1>${esc(title)}</h1><p>${esc(text)}</p></div>${action}</div>`;

// ---------- Overview ----------
type Stats = { accounts: number; verified: number; mcpOn: number; disabled: number; new7: number; new30: number; calls7: number; posts: number; livePosts: number; unread: number; signupsByDay: { day: string; n: number }[] };

const num = (v: number | null) => (v === null ? "–" : v.toLocaleString("en-IN"));

export function overviewPage(s: Stats, u: UsageStats, recent: { messages: Message[]; log: AdminLogEntry[] }): string {
  const max = Math.max(1, ...s.signupsByDay.map((d) => d.n));
  const card = (label: string, value: number | null, link?: [string, string]) => `<div class="card"><small>${label}</small><strong>${num(value)}</strong>${link ? `<a href="${link[0]}">${link[1]}</a>` : ""}</div>`;
  const pct = (n: number) => (s.accounts ? `${Math.round((n / s.accounts) * 100)}%` : "–");
  const serviceRows = u.services.length
    ? u.services.map((x) => `<tr><td data-label="Service">${esc(SERVICE_NAMES[x.service] ?? x.service)}</td><td data-label="Accounts" class="num">${num(x.n)}</td><td data-label="Share" class="num">${pct(x.n)}</td></tr>`).join("")
    : "";
  // Late work means the scheduled jobs aren't running (check QStash and CRON_SECRET in the main app).
  const late = (u.scheduledPosts.late ?? 0) + (u.jobs.late ?? 0);
  const health = late
    ? `<span class="tag warn">${late} late</span> Some scheduled work is more than 15 minutes overdue. Check the QStash schedules and CRON_SECRET on the main app.`
    : `<span class="tag on">On time</span> Nothing scheduled is more than 15 minutes overdue.`;
  return `${head("Overview", "How many people use SocioWeft, what they connect and use, and whether the background jobs keep up.")}
  <h2 class="sr">Users</h2>
  <div class="cards">${card("Users", s.accounts, ["/users", "See users"])}${card("New in 7 days", s.new7)}${card("New in 30 days", s.new30)}${card("Active in 7 days", u.activeAccounts7)}${card("Individual accounts", u.byKind.individual)}${card("Agency accounts", u.byKind.agency)}${card("Client workspaces", u.clientWorkspaces)}${card("Confirmed email", s.verified)}</div>
  <div class="cards">${card("MCP access on", s.mcpOn)}${card("Connector tokens", u.tokens)}${card("Tool calls, 7 days", s.calls7)}${card("Automations on", u.automations.on)}${card("Posts queued", u.scheduledPosts.queued)}${card("Published, 7 days", u.scheduledPosts.published7)}${card("Link-in-bio pages", u.bioPages)}${card("Unread messages", s.unread, ["/messages", "Open inbox"])}</div>
  <div class="grid2"><section class="box"><h2>Sign-ups, last ${s.signupsByDay.length} days</h2>
    <div class="bars" role="img" aria-label="Sign-ups per day">${s.signupsByDay.map((d) => `<span style="height:${Math.round((d.n / max) * 100)}%" title="${esc(d.day)}: ${d.n}"></span>`).join("")}</div>
    <p class="small soft">${esc(s.signupsByDay[0]?.day ?? "")} to ${esc(s.signupsByDay.at(-1)?.day ?? "")}. Highest day: ${max === 1 && !s.signupsByDay.some((d) => d.n) ? 0 : max}.</p></section>
    <section class="box"><h2>Background jobs</h2><p class="small">${health}</p>
      <div class="table"><table><tbody>
        <tr><td>Scheduled posts waiting</td><td class="num">${num(u.scheduledPosts.queued)}</td></tr>
        <tr><td>Scheduled posts overdue</td><td class="num">${num(u.scheduledPosts.late)}</td></tr>
        <tr><td>Posts that failed, 7 days</td><td class="num">${num(u.scheduledPosts.failed7)}</td></tr>
        <tr><td>Automation follow-ups waiting</td><td class="num">${num(u.jobs.pending)}</td></tr>
        <tr><td>Automation follow-ups overdue</td><td class="num">${num(u.jobs.late)}</td></tr>
      </tbody></table></div></section></div>
  <div class="grid2"><section class="box"><h2>Connected services</h2>${
    serviceRows ? `<div class="table"><table><thead><tr><th>Service</th><th>Accounts</th><th>Share of users</th></tr></thead><tbody>${serviceRows}</tbody></table></div>` : `<p class="soft small">No account has connected anything yet.</p>`
  }</section>
    <section class="box"><h2>Latest messages</h2>${
      recent.messages.length
        ? `<ul style="margin:0;padding-left:18px;display:grid;gap:8px">${recent.messages
            .slice(0, 5)
            .map((m) => `<li><a href="/messages/${esc(m.id)}">${esc(m.email)}</a> <span class="small soft">${when(m.createdAt)}${m.readAt ? "" : " · unread"}</span></li>`)
            .join("")}</ul>`
        : `<p class="soft small">No messages yet.</p>`
    }<h2>Latest admin actions</h2>${
      recent.log.length
        ? `<ul style="margin:0;padding-left:18px;display:grid;gap:6px;font-size:14px">${recent.log
            .slice(0, 6)
            .map((l) => `<li>${esc(l.action)}${l.target ? ` <span class="mono">${esc(l.target)}</span>` : ""} <span class="small soft">${when(l.at)}</span></li>`)
            .join("")}</ul>`
        : `<p class="soft small">Nothing yet.</p>`
    }</section></div>
  <p class="small soft">Content: ${num(s.livePosts)} live blog posts of ${num(s.posts)}. <a href="/posts">Blog posts</a></p>`;
}

// ---------- Posts ----------
export function postStatus(p: Post, now: Date): string {
  if (p.status !== "published") return `<span class="tag">Draft</span>`;
  return isLive(p, now) ? `<span class="tag on">Published</span>` : `<span class="tag warn">Scheduled ${when(p.publishAt)}</span>`;
}

export function postsListPage(posts: Post[], now: Date, q: string, siteUrl: string): string {
  const rows = posts
    .map(
      (p) =>
        `<tr><td data-label="Title"><a href="/posts/${esc(p.id)}">${esc(p.title)}</a><span class="err" style="color:var(--ink-soft)">/blog/${esc(p.slug)}</span></td><td data-label="Status">${postStatus(p, now)}</td><td data-label="Category">${esc(p.category)}</td><td data-label="Updated" class="num">${when(p.updatedAt)}</td><td class="wide">${isLive(p, now) ? `<a href="${esc(siteUrl)}/blog/${esc(p.slug)}">View</a>` : ""}</td></tr>`,
    )
    .join("");
  return `${head("Blog posts", "Write, schedule and publish posts for /blog.", `<a class="btn primary" href="/posts/new">New post</a>`)}
  <div class="toolbar"><form method="get" action="/posts"><input type="search" name="q" value="${esc(q)}" placeholder="Search title, address or category" aria-label="Search posts"><button class="btn" type="submit">Search</button></form><span class="small soft">${posts.length} ${posts.length === 1 ? "post" : "posts"}</span></div>
  ${posts.length ? `<div class="table"><table><thead><tr><th>Title</th><th>Status</th><th>Category</th><th>Updated</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>` : `<div class="empty">No posts yet. <a href="/posts/new">Write the first one</a>.</div>`}`;
}

/** A UTC time as the value of a datetime-local field in India time. */
export const toIstInput = (iso: string | null) => (iso ? new Date(new Date(iso).getTime() + 330 * 60_000).toISOString().slice(0, 16) : "");

export interface PostForm {
  id?: string;
  title: string;
  slug: string;
  summary: string;
  body: string;
  category: string;
  tags: string;
  publishAt: string;
  coverUrl: string;
  seoTitle: string;
  seoDescription: string;
  author: string;
  status?: Post["status"];
  live?: boolean;
}

export function postEditPage(v: PostForm, categories: string[], siteUrl: string): string {
  const f = (label: string, name: keyof PostForm, max: number, hint = "", attrs = "") =>
    `<label class="field"><span>${label}${hint ? ` <span class="hint">${hint}</span>` : ""}</span><input name="${name}" maxlength="${max}" value="${esc(v[name])}"${attrs}></label>`;
  const statusLine = v.id ? `<p class="small soft">Status: ${v.status === "published" ? (v.live ? "published" : "scheduled") : "draft"}.${v.live ? ` <a href="${esc(siteUrl)}/blog/${esc(v.slug)}">View on the site</a>` : ""}</p>` : "";
  return `${head(v.id ? "Edit post" : "New post", "Write in Markdown: ## headings, **bold**, *italic*, - lists, [links](https://...) and ``` code.", `<a class="btn" href="/posts">All posts</a>`)}
  <form method="post" action="/posts/save" class="grid2">${v.id ? `<input type="hidden" name="id" value="${esc(v.id)}">` : ""}
    <div class="stack">
      ${f("Title", "title", 200, "", " required")}
      ${f("Summary", "summary", 300, "(shown in lists and as the description)", " required")}
      <label class="field"><span>Post</span><textarea class="code" name="body" maxlength="100000" required>${esc(v.body)}</textarea></label>
    </div>
    <div class="stack">
      <section class="box"><h2>Publish</h2>${statusLine}
        <label class="field"><span>Publish at <span class="hint">India time (IST). Leave empty for now; a future time schedules it.</span></span><input type="datetime-local" name="publishAt" value="${esc(v.publishAt)}"></label>
        <div class="row"><button class="btn primary" type="submit" name="action" value="publish">${v.status === "published" ? "Update" : "Publish"}</button><button class="btn" type="submit" name="action" value="draft">${v.status === "published" ? "Unpublish to draft" : "Save draft"}</button><button class="btn" type="submit" name="action" value="preview" formtarget="_blank">Preview</button></div></section>
      <section class="box"><h2>Details</h2>
        ${f("Address", "slug", 80, "(/blog/…; made from the title if empty)", ' pattern="[a-z0-9]+(-[a-z0-9]+)*"')}
        <label class="field"><span>Category</span><input name="category" maxlength="40" list="cats" value="${esc(v.category)}" required><datalist id="cats">${categories.map((c) => `<option value="${esc(c)}">`).join("")}</datalist></label>
        ${f("Tags", "tags", 400, "(comma separated, up to 10)")}
        ${f("Author", "author", 80)}
      </section>
      <section class="box"><h2>Search and sharing</h2>
        ${f("SEO title", "seoTitle", 70, "(optional, 60 characters is ideal)")}
        ${f("SEO description", "seoDescription", 170, "(optional, defaults to the summary)")}
        ${f("Share image URL", "coverUrl", 500, "(optional https address, used for link previews only)", ' type="url"')}
        ${uploadsOn() ? imageUploadField("blog-cover", "coverUrl") : ""}
      </section>
    </div>
  </form>
  ${v.id ? `<form method="post" action="/posts/${esc(v.id)}/delete" class="danger-zone" style="max-width:520px;margin-top:24px"><h3>Delete this post</h3><p class="small soft">It's removed from the site at once and can't be brought back.</p><label class="row small"><input type="checkbox" name="confirm" value="yes" required> Yes, delete it</label><div><button class="btn danger" type="submit">Delete post</button></div></form>` : ""}`;
}

// ---------- Pages ----------
export interface PageListItem {
  slug: string;
  title: string;
  path: string;
  builtin: boolean;
  note?: string;
  custom: SitePage | null;
}

export function pagesListPage(items: PageListItem[], siteUrl: string): string {
  const rows = items
    .map(
      (p) =>
        `<tr><td data-label="Page"><a href="/pages/${esc(p.slug)}">${esc(p.custom?.title ?? p.title)}</a>${p.note ? `<span class="err" style="color:var(--ink-soft)">${esc(p.note)}</span>` : ""}</td><td data-label="Address" class="mono">${esc(p.path)}</td><td data-label="Text">${
          p.builtin ? (p.custom ? (p.custom.published ? `<span class="tag on">Your text</span>` : `<span class="tag">Your text, hidden</span>`) : `<span class="tag">Built-in text</span>`) : p.custom?.published ? `<span class="tag on">Published</span>` : `<span class="tag">Hidden</span>`
        }</td><td data-label="Updated" class="num">${p.custom ? when(p.custom.updatedAt) : "–"}</td><td class="wide"><a href="${esc(siteUrl + p.path)}">View</a></td></tr>`,
    )
    .join("");
  return `${head("Pages", "Edit the text of the about, pricing and legal pages, or add pages of your own at /pages/….", `<a class="btn primary" href="/pages/new">New page</a>`)}
  <div class="table" style="margin-top:18px"><table><thead><tr><th>Page</th><th>Address</th><th>Text</th><th>Updated</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>
  <p class="small soft" style="margin-top:12px">Built-in pages show the app's own text until you save your own. Have legal text checked before relying on it.</p>`;
}

export interface PageForm {
  slug: string;
  title: string;
  description: string;
  body: string;
  published: boolean;
  builtin: boolean;
  isNew: boolean;
  /** True when the form shows the built-in text as a starting point. */
  fromBuiltin?: boolean;
}

export function pageEditPage(v: PageForm, preview?: string): string {
  const path = v.builtin ? `/${v.slug}` : `/pages/${v.slug || "…"}`;
  return `${head(v.isNew ? "New page" : `Edit ${v.title || v.slug}`, `Shown at ${path}. Write in Markdown.`, `<a class="btn" href="/pages">All pages</a>`)}
  ${v.fromBuiltin ? `<p class="alert ok" style="margin-top:12px">This is the built-in text, turned into Markdown. Nothing changes on the site until you save.</p>` : ""}
  <div class="grid2"><form method="post" action="/pages/save" class="stack">
    <input type="hidden" name="builtin" value="${v.builtin ? "1" : ""}">
    ${v.isNew ? `<input type="hidden" name="new" value="1">` : ""}${v.isNew ? `<label class="field"><span>Address <span class="hint">(/pages/…, letters, digits and dashes)</span></span><input name="slug" maxlength="80" pattern="[a-z0-9]+(-[a-z0-9]+)*" value="${esc(v.slug)}" required></label>` : `<input type="hidden" name="slug" value="${esc(v.slug)}">`}
    <label class="field"><span>Title</span><input name="title" maxlength="120" value="${esc(v.title)}" required></label>
    <label class="field"><span>Description <span class="hint">(under the title and in search results)</span></span><input name="description" maxlength="200" value="${esc(v.description)}"></label>
    <label class="field"><span>Text</span><textarea class="code" name="body" maxlength="100000" required>${esc(v.body)}</textarea></label>
    <label class="row small"><input type="checkbox" name="published" value="1"${v.published ? " checked" : ""}> ${v.builtin ? "Show my text instead of the built-in text" : "Published"}</label>
    <div class="row"><button class="btn primary" type="submit" name="action" value="save">Save</button><button class="btn" type="submit" name="action" value="preview">Preview below</button></div>
  </form>
  <div class="stack">${preview !== undefined ? `<section class="box"><h2>Preview</h2><div class="preview prose">${preview}</div></section>` : ""}
  ${
    !v.isNew && !v.fromBuiltin
      ? `<form method="post" action="/pages/${esc(v.slug)}/delete" class="danger-zone"><h3>${v.builtin ? "Go back to the built-in text" : "Delete this page"}</h3><p class="small soft">${v.builtin ? "Your text is removed and the app's own text shows again." : "The page is removed from the site at once."}</p><label class="row small"><input type="checkbox" name="confirm" value="yes" required> Yes</label><div><button class="btn danger" type="submit">${v.builtin ? "Use built-in text" : "Delete page"}</button></div></form>`
      : ""
  }</div></div>`;
}

export const previewHtml = (md: string) => renderMarkdown(md).html;

// ---------- Messages ----------
export function messagesPage(list: Message[], unreadOnly: boolean): string {
  const rows = list
    .map(
      (m) =>
        `<tr><td data-label="From"><a href="/messages/${esc(m.id)}">${esc(m.email)}</a></td><td data-label="Message">${esc(m.message.slice(0, 90))}${m.message.length > 90 ? "…" : ""}</td><td data-label="Sent" class="num">${when(m.createdAt)}</td><td data-label="Status">${m.readAt ? `<span class="tag">Read</span>` : `<span class="tag warn">Unread</span>`}</td></tr>`,
    )
    .join("");
  return `${head("Messages", "What people sent through the contact form. Messages are kept for 12 months.")}
  <div class="toolbar"><div class="row"><a class="btn${unreadOnly ? "" : " primary"}" href="/messages">All</a><a class="btn${unreadOnly ? " primary" : ""}" href="/messages?filter=unread">Unread</a></div></div>
  ${list.length ? `<div class="table"><table><thead><tr><th>From</th><th>Message</th><th>Sent</th><th>Status</th></tr></thead><tbody>${rows}</tbody></table></div>` : `<div class="empty">${unreadOnly ? "Nothing unread." : "No messages yet."}</div>`}`;
}

export function messagePage(m: Message): string {
  const subject = encodeURIComponent("Re: your message");
  return `${head(`Message from ${m.email}`, `Sent ${when(m.createdAt)}.`, `<a class="btn" href="/messages">All messages</a>`)}
  <section class="box" style="margin-top:18px"><dl style="display:grid;grid-template-columns:auto 1fr;gap:6px 16px;margin:0"><dt class="soft">Email</dt><dd style="margin:0">${esc(m.email)}</dd><dt class="soft">Phone</dt><dd style="margin:0">${esc(m.phone ?? "Not given")}</dd></dl>
    <div class="msg">${esc(m.message)}</div>
    <div class="row"><a class="btn primary" href="mailto:${esc(encodeURIComponent(m.email).replace(/%40/g, "@"))}?subject=${subject}">Reply by email</a>
      <form method="post" action="/messages/${esc(m.id)}/${m.readAt ? "unread" : "read"}"><button class="btn" type="submit">Mark as ${m.readAt ? "unread" : "read"}</button></form>
      <form method="post" action="/messages/${esc(m.id)}/delete"><button class="btn danger" type="submit">Delete</button></form></div></section>`;
}

// ---------- Users ----------
const SERVICE_NAMES: Record<string, string> = { site: "Website", google: "Google", bing: "Bing", clarity: "Clarity", dataforseo: "DataForSEO", pagespeed: "PageSpeed", instagram: "Instagram", facebook: "Facebook Pages", linkedin: "LinkedIn Pages", gbp: "Business Profile" };

export function usersPage(v: { rows: AccountRowView[]; total: number; q: string; page: number; perPage: number }): string {
  const pages = Math.max(1, Math.ceil(v.total / v.perPage));
  const link = (p: number) => `/users?${new URLSearchParams({ ...(v.q ? { q: v.q } : {}), page: String(p) })}`;
  const rows = v.rows
    .map(
      (a) =>
        `<tr><td data-label="Email"><a href="/users/${esc(a.id)}">${esc(a.email)}</a></td><td data-label="State">${a.disabledAt ? `<span class="tag off">Disabled</span>` : a.verified ? `<span class="tag on">Active</span>` : `<span class="tag warn">Email not confirmed</span>`}</td><td data-label="MCP">${a.enabled ? "On" : "Off"}</td><td data-label="Connected">${a.services.length ? esc(a.services.map((s) => SERVICE_NAMES[s] ?? s).join(", ")) : "–"}</td><td data-label="Joined" class="num">${when(a.createdAt)}</td><td data-label="Last active" class="num">${when(a.lastActivity)}</td></tr>`,
    )
    .join("");
  return `${head("Users", "Every account, newest first. Keys and connected data are never shown here.")}
  <div class="toolbar"><form method="get" action="/users"><input type="search" name="q" value="${esc(v.q)}" placeholder="Search by email" aria-label="Search by email"><button class="btn" type="submit">Search</button></form><span class="small soft">${v.total} ${v.total === 1 ? "account" : "accounts"}</span></div>
  ${v.rows.length ? `<div class="table"><table><thead><tr><th>Email</th><th>State</th><th>MCP</th><th>Connected</th><th>Joined</th><th>Last active</th></tr></thead><tbody>${rows}</tbody></table></div>` : `<div class="empty">No accounts match.</div>`}
  ${pages > 1 ? `<div class="pager">${v.page > 1 ? `<a href="${esc(link(v.page - 1))}">Previous</a>` : ""}<span>Page ${v.page} of ${pages}</span>${v.page < pages ? `<a href="${esc(link(v.page + 1))}">Next</a>` : ""}</div>` : ""}`;
}

export function userPage(a: AccountRowView, opts: { isOwner: boolean; reason: string | null }): string {
  const dl = (rows: [string, string][]) => `<dl style="display:grid;grid-template-columns:auto 1fr;gap:8px 18px;margin:0">${rows.map(([k, v]) => `<dt class="soft">${k}</dt><dd style="margin:0">${v}</dd>`).join("")}</dl>`;
  const action = opts.isOwner
    ? `<p class="small soft">This is an owner account (OWNER_EMAILS), so it can't be disabled here.</p>`
    : a.disabledAt
      ? `<form method="post" action="/users/${esc(a.id)}/enable" class="box"><h2>Enable this account</h2><p class="small soft">They can sign in again. Their MCP access stays off until they turn it on.</p><div><button class="btn primary" type="submit">Enable account</button></div></form>`
      : `<form method="post" action="/users/${esc(a.id)}/disable" class="danger-zone"><h3>Disable this account</h3><p class="small soft">They're signed out at once, can't sign in, and every MCP tool call is refused. Nothing they own is deleted, and you can enable the account again.</p>
        <label class="field"><span>Reason <span class="hint">(for the admin log, not shown to them)</span></span><input name="reason" maxlength="200"></label>
        <label class="row small"><input type="checkbox" name="confirm" value="yes" required> Yes, disable ${esc(a.email)}</label><div><button class="btn danger" type="submit">Disable account</button></div></form>`;
  return `${head(a.email, "Account details. Keys, tokens and connected data are never shown.", `<a class="btn" href="/users">All users</a>`)}
  <div class="grid2" style="margin-top:18px"><section class="box"><h2>Account</h2>${dl([
    ["State", a.disabledAt ? `<span class="tag off">Disabled ${when(a.disabledAt)}</span>${opts.reason ? ` <span class="small soft">${esc(opts.reason)}</span>` : ""}` : a.verified ? `<span class="tag on">Active</span>` : `<span class="tag warn">Email not confirmed</span>`],
    ["Signs in with", a.hasPassword ? "Email and password" : "Google"],
    ["Joined", when(a.createdAt)],
    ["MCP access", a.enabled ? "On" : "Off"],
    ["Connected", a.services.length ? esc(a.services.map((s) => SERVICE_NAMES[s] ?? s).join(", ")) : "Nothing yet"],
    ["Connector tokens", String(a.tokens)],
    ["Last activity", when(a.lastActivity)],
  ])}</section><div class="stack">${action}</div></div>`;
}

// ---------- Settings ----------
export function settingsPage(s: SiteSettings): string {
  const f = (label: string, name: keyof SiteSettings, hint = "", type = "text") =>
    `<label class="field"><span>${label}${hint ? ` <span class="hint">${hint}</span>` : ""}</span><input type="${type}" name="${name}" maxlength="${SETTING_LIMITS[name]}" value="${esc(s[name])}"></label>`;
  return `${head("Site settings", "What the public site shows in its header, footer and pricing page.")}
  <form method="post" action="/settings" class="stack" style="margin-top:18px;max-width:760px">
    <section class="box"><h2>Brand</h2>${f("Site name", "siteName", "(header, titles, llms.txt)")}${f("Tagline", "tagline", "(home page, footer, RSS)")}${f("Announcement bar", "announcement", "(one line above the header on every public page; empty hides it)")}</section>
    <section class="box"><h2>Pricing page</h2><label class="field"><span>Note under the title</span><textarea name="pricingNote" maxlength="${SETTING_LIMITS.pricingNote}">${esc(s.pricingNote)}</textarea></label></section>
    <section class="box"><h2>Social profiles</h2><p class="small soft">Full https addresses. Empty ones are hidden.</p>${f("X (Twitter)", "twitter", "", "url")}${f("LinkedIn", "linkedin", "", "url")}${f("Instagram", "instagram", "", "url")}${f("GitHub", "github", "", "url")}</section>
    <div><button class="btn primary" type="submit">Save settings</button></div>
  </form>`;
}

// ---------- Admin log ----------
export function logPage(log: AdminLogEntry[]): string {
  const rows = log
    .map(
      (l) =>
        `<tr><td data-label="When" class="num">${when(l.at)}</td><td data-label="Who">${esc(l.who)}</td><td data-label="Action">${esc(l.action)}</td><td data-label="Target" class="mono wrap">${esc(l.target ?? "")}</td><td data-label="Details" class="mono wrap">${esc(l.details ?? "")}</td></tr>`,
    )
    .join("");
  return `${head("Admin log", "Every change made in this admin panel, newest first.")}
  ${log.length ? `<div class="table" style="margin-top:18px"><table><thead><tr><th>When</th><th>Who</th><th>Action</th><th>Target</th><th>Details</th></tr></thead><tbody>${rows}</tbody></table></div>` : `<div class="empty" style="margin-top:18px">Nothing yet.</div>`}`;
}
