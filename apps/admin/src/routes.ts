import type { DashboardConfig } from "../../../packages/core/src/external/config.js";
import type { Account, ExternalStore } from "../../../packages/core/src/external/store.js";
import { dataDeletionPage, privacyPage, termsPage, type LegalOpts } from "../../../packages/core/src/dashboard/legal.js";
import { isOwner } from "../../../packages/core/src/site/owner.js";
import type { SiteCtx } from "../../../packages/core/src/site/layout.js";
import { htmlToMarkdown } from "../../../packages/core/src/site/markdown.js";
import { postPage } from "../../../packages/core/src/site/pages.js";
import { BUILTIN_PAGES } from "../../../packages/core/src/site/routes.js";
import { cleanTags, isLive, SETTING_LIMITS, SiteStore, slugify, validSlug, type PostInput, type SiteSettings } from "../../../packages/core/src/site/store.js";
import {
  adminShell,
  logPage,
  messagePage,
  messagesPage,
  overviewPage,
  pageEditPage,
  pagesListPage,
  postEditPage,
  postsListPage,
  previewHtml,
  settingsPage,
  toIstInput,
  userPage,
  usersPage,
  type AdminNav,
  type PageForm,
  type PostForm,
} from "./views.js";

/**
 * The admin app's pages (apps/admin): only signed-in, confirmed accounts whose
 * email is in OWNER_EMAILS get here (src/app.ts checks isOwner on every
 * request before calling handleAdmin). Forms go through the app's same-origin
 * check, and every change is written to the admin log. Routes have no leading
 * slash: "" is the overview, "posts" the blog list, and so on.
 */

export { isOwner };

export interface AdminCtx {
  route: string;
  method: string;
  query: URLSearchParams;
  form: Record<string, string>;
  account: Account;
  store: ExternalStore;
  config: DashboardConfig;
  /** The admin app's own origin. */
  origin: string;
  /** The main app's address (DASHBOARD_URL), where the public site, the blog and uploaded images live. */
  siteUrl: string;
  html: (status: number, body: string) => void;
  redirect: (to: string) => void;
}

const NOTICES: Record<string, string> = {
  saved: "Saved.",
  published: "Published.",
  scheduled: "Scheduled.",
  draft: "Saved as a draft.",
  deleted: "Deleted.",
  reset: "The built-in text is back.",
  disabled: "Account disabled. They were signed out and their MCP access is off.",
  enabled: "Account enabled. They can sign in again.",
  settings: "Settings saved.",
};

/** India time (the datetime-local field) to UTC. Empty or unreadable gives null. */
export function fromIstInput(v: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(v.trim())) return null;
  const d = new Date(`${v.trim()}:00+05:30`);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

export async function handleAdmin(c: AdminCtx): Promise<boolean> {
  const site = new SiteStore(c.store);
  const who = c.account.email;
  const { route, method, form: f } = c;
  const now = site.now();
  const val = (k: string, max: number) => (f[k] ?? "").replace(/\r\n/g, "\n").trim().slice(0, max);
  const render = async (active: AdminNav, title: string, main: string, status = 200, error?: string) => {
    const unread = await site.unreadMessages();
    c.html(status, adminShell({ account: c.account, active, title, main, unread, siteUrl: c.siteUrl, notice: NOTICES[c.query.get("n") ?? ""], error }));
    return true;
  };
  const go = (to: string) => {
    c.redirect(to);
    return true;
  };

  // ---------- Overview ----------
  if (route === "" && method === "GET") {
    const [stats, usage, messages, log] = await Promise.all([site.stats(), site.usage(), site.messages(), site.adminLog(10)]);
    return render("overview", "Overview", overviewPage(stats, usage, { messages, log }));
  }

  // ---------- Blog posts ----------
  if (route === "posts" && method === "GET") {
    const q = (c.query.get("q") ?? "").slice(0, 100);
    return render("posts", "Blog posts", postsListPage(await site.posts({ q }), now, q, c.siteUrl));
  }
  const categories = async () => [...new Set((await site.posts()).map((p) => p.category))].sort();
  if (route === "posts/new" && method === "GET") {
    const settings = await site.settings();
    const blank: PostForm = { title: "", slug: "", summary: "", body: "", category: "Guides", tags: "", publishAt: "", coverUrl: "", seoTitle: "", seoDescription: "", author: `${settings.siteName} team` };
    return render("posts", "New post", postEditPage(blank, await categories(), c.siteUrl));
  }
  let m = /^posts\/([0-9a-f-]{36})$/.exec(route);
  if (m && method === "GET") {
    const p = await site.post(m[1]);
    if (!p) return false;
    const v: PostForm = { ...p, tags: p.tags.join(", "), publishAt: toIstInput(p.publishAt), coverUrl: p.coverUrl ?? "", seoTitle: p.seoTitle ?? "", seoDescription: p.seoDescription ?? "", live: isLive(p, now) };
    return render("posts", `Edit ${p.title}`, postEditPage(v, await categories(), c.siteUrl));
  }
  if (route === "posts/save" && method === "POST") {
    const id = /^[0-9a-f-]{36}$/.test(f.id ?? "") ? f.id : undefined;
    const existing = id ? await site.post(id) : null;
    if (id && !existing) return false;
    const title = val("title", 200);
    const slug = (val("slug", 80) || slugify(title)).toLowerCase();
    const action = ["publish", "draft", "preview"].includes(f.action ?? "") ? f.action : "draft";
    const typedAt = val("publishAt", 20);
    const publishAt = fromIstInput(typedAt);
    const coverUrl = val("coverUrl", 500);
    const v: PostForm = {
      id,
      title,
      slug,
      summary: val("summary", 300),
      body: val("body", 100_000),
      category: val("category", 40) || "Guides",
      tags: val("tags", 400),
      publishAt: typedAt,
      coverUrl,
      seoTitle: val("seoTitle", 70),
      seoDescription: val("seoDescription", 170),
      author: val("author", 80) || `${(await site.settings()).siteName} team`,
      status: existing?.status,
      live: existing ? isLive(existing, now) : false,
    };
    const problem = !title
      ? "Give the post a title."
      : !validSlug(slug)
        ? "The address may use only lower-case letters, digits and single dashes."
        : !v.summary
          ? "Write a one-line summary: it's shown in lists and search results."
          : !v.body
            ? "The post is empty."
            : coverUrl && !/^https:\/\/[^\s<>"']+$/i.test(coverUrl)
              ? "The share image must be a full https address."
              : typedAt && !publishAt
                ? "The publish time isn't a valid date and time."
                : null;
    if (problem) return render("posts", "Edit post", postEditPage(v, await categories(), c.siteUrl), 400, problem);
    const input: PostInput = {
      slug,
      title,
      summary: v.summary,
      body: v.body,
      category: v.category,
      tags: cleanTags(v.tags),
      status: action === "publish" ? "published" : "draft",
      publishAt: action === "publish" ? (publishAt ?? (existing?.status === "published" && existing.publishAt ? existing.publishAt : now.toISOString())) : publishAt,
      coverUrl: coverUrl || null,
      seoTitle: v.seoTitle || null,
      seoDescription: v.seoDescription || null,
      author: v.author,
    };
    if (action === "preview") {
      const settings = await site.settings();
      const ctx: SiteCtx = { origin: c.siteUrl, settings, signedIn: true };
      const draft = { ...input, id: id ?? "preview", createdAt: now.toISOString(), updatedAt: now.toISOString(), publishAt: input.publishAt ?? now.toISOString() };
      c.html(200, postPage(ctx, draft, [], true));
      return true;
    }
    let saved;
    try {
      saved = await site.savePost(input, id);
    } catch (e) {
      return render("posts", "Edit post", postEditPage(v, await categories(), c.siteUrl), 400, (e as Error).message);
    }
    const state = saved.status !== "published" ? "draft" : isLive(saved, now) ? "published" : "scheduled";
    await site.logAdmin(who, id ? `post ${state === "draft" ? "saved as draft" : state}` : `post created (${state})`, `/blog/${saved.slug}`, { title: saved.title, publishAt: saved.publishAt });
    return go(`/posts/${saved.id}?n=${state}`);
  }
  m = /^posts\/([0-9a-f-]{36})\/delete$/.exec(route);
  if (m && method === "POST") {
    const p = await site.post(m[1]);
    if (!p) return false;
    if (f.confirm !== "yes") return go(`/posts/${p.id}`);
    await site.deletePost(p.id);
    await site.logAdmin(who, "post deleted", `/blog/${p.slug}`, { title: p.title });
    return go("/posts?n=deleted");
  }

  // ---------- Pages ----------
  const builtin = (slug: string) => BUILTIN_PAGES.find((b) => b.slug === slug);
  if (route === "pages" && method === "GET") {
    const custom = await site.pages();
    const items = [
      ...BUILTIN_PAGES.map((b) => ({ slug: b.slug, title: b.title, path: `/${b.slug}`, builtin: true, note: b.note, custom: custom.find((p) => p.slug === b.slug) ?? null })),
      ...custom.filter((p) => !builtin(p.slug)).map((p) => ({ slug: p.slug, title: p.title, path: `/pages/${p.slug}`, builtin: false, custom: p })),
    ];
    return render("pages", "Pages", pagesListPage(items, c.siteUrl));
  }
  if (route === "pages/new" && method === "GET") {
    return render("pages", "New page", pageEditPage({ slug: "", title: "", description: "", body: "", published: true, builtin: false, isNew: true }));
  }
  m = /^pages\/([a-z0-9-]{1,80})$/.exec(route);
  if (m && method === "GET" && m[1] !== "new" && m[1] !== "save") {
    const slug = m[1];
    const b = builtin(slug);
    const p = await site.page(slug);
    if (p) return render("pages", `Edit ${p.title}`, pageEditPage({ ...p, builtin: Boolean(b), isNew: false }));
    if (!b) return false;
    // Start from the built-in text.
    const legal = legalOpts(c);
    const text = slug === "privacy" ? privacyPage(legal) : slug === "terms" ? termsPage(legal) : slug === "data-deletion" ? dataDeletionPage(legal) : null;
    const body = text ? htmlToMarkdown(text) : slug === "about" ? ABOUT_START : PRICING_START;
    return render("pages", `Edit ${b.title}`, pageEditPage({ slug, title: b.title, description: "", body, published: true, builtin: true, isNew: false, fromBuiltin: true }));
  }
  if (route === "pages/save" && method === "POST") {
    const slug = val("slug", 80).toLowerCase();
    const b = builtin(slug);
    const existing = validSlug(slug) ? await site.page(slug) : null;
    const v: PageForm = {
      slug,
      title: val("title", 120),
      description: val("description", 200),
      body: val("body", 100_000),
      published: f.published === "1",
      builtin: Boolean(b),
      // The new-page form says so itself: "no page there yet" can't tell a new page from an edit.
      isNew: f.new === "1",
    };
    const problem = !validSlug(slug) ? "The address may use only lower-case letters, digits and single dashes." : !v.title ? "Give the page a title." : !v.body ? "The page is empty." : null;
    if (problem) return render("pages", "Edit page", pageEditPage(v), 400, problem);
    if (f.action === "preview") return render("pages", "Edit page", pageEditPage(v, previewHtml(v.body)));
    if (v.isNew && (b || existing || slug === "new" || slug === "save")) return render("pages", "New page", pageEditPage(v), 400, "A page already uses that address.");
    await site.savePage({ slug, title: v.title, description: v.description, body: v.body, published: v.published, updatedBy: who });
    await site.logAdmin(who, b ? "built-in page text saved" : existing ? "page saved" : "page created", b ? `/${slug}` : `/pages/${slug}`, { title: v.title, published: v.published });
    return go(`/pages/${slug}?n=saved`);
  }
  m = /^pages\/([a-z0-9-]{1,80})\/delete$/.exec(route);
  if (m && method === "POST") {
    const slug = m[1];
    if (f.confirm !== "yes") return go(`/pages/${slug}`);
    if (!(await site.deletePage(slug))) return false;
    await site.logAdmin(who, builtin(slug) ? "built-in page text restored" : "page deleted", builtin(slug) ? `/${slug}` : `/pages/${slug}`);
    return go(`/pages?n=${builtin(slug) ? "reset" : "deleted"}`);
  }

  // ---------- Messages ----------
  if (route === "messages" && method === "GET") {
    const unreadOnly = c.query.get("filter") === "unread";
    return render("messages", "Messages", messagesPage(await site.messages({ unreadOnly }), unreadOnly));
  }
  m = /^messages\/([0-9a-f-]{36})$/.exec(route);
  if (m && method === "GET") {
    const msg = await site.message(m[1]);
    if (!msg) return false;
    if (!msg.readAt) {
      await site.markMessage(msg.id, true);
      msg.readAt = now.toISOString();
    }
    return render("messages", `Message from ${msg.email}`, messagePage(msg));
  }
  m = /^messages\/([0-9a-f-]{36})\/(read|unread|delete)$/.exec(route);
  if (m && method === "POST") {
    const msg = await site.message(m[1]);
    if (!msg) return false;
    if (m[2] === "delete") {
      await site.deleteMessage(msg.id);
      await site.logAdmin(who, "message deleted", msg.id);
      return go("/messages?n=deleted");
    }
    await site.markMessage(msg.id, m[2] === "read");
    return go(m[2] === "read" ? `/messages/${msg.id}` : "/messages");
  }

  // ---------- Users ----------
  if (route === "users" && method === "GET") {
    const q = (c.query.get("q") ?? "").slice(0, 100);
    const page = Math.max(1, Math.min(10_000, Number(c.query.get("page")) || 1));
    const perPage = 50;
    const { rows, total } = await site.accounts({ q, limit: perPage, offset: (page - 1) * perPage });
    return render("users", "Users", usersPage({ rows, total, q, page, perPage }));
  }
  m = /^users\/([0-9a-f-]{36})(?:\/(disable|enable))?$/.exec(route);
  if (m) {
    const target = await c.store.account(m[1]);
    if (!target) return false;
    const view = async () => (await site.accounts({ q: target.email, limit: 200 })).rows.find((r) => r.id === target.id)!;
    const ownerAccount = (c.config.ownerEmails ?? []).includes(target.email.toLowerCase());
    if (!m[2] && method === "GET") {
      const reason = await site.disabledReason(target.id);
      return render("users", target.email, userPage(await view(), { isOwner: ownerAccount, reason }));
    }
    if (m[2] && method === "POST") {
      if (m[2] === "disable") {
        if (ownerAccount) return render("users", target.email, userPage(await view(), { isOwner: true, reason: null }), 400, "Owner accounts can't be disabled here.");
        if (f.confirm !== "yes") return go(`/users/${target.id}`);
        const reason = val("reason", 200) || null;
        await site.disableAccount(target.id, who, reason);
        await site.logAdmin(who, "account disabled", target.email, reason ? { reason } : null);
        return go(`/users/${target.id}?n=disabled`);
      }
      await site.enableAccount(target.id);
      await site.logAdmin(who, "account enabled", target.email);
      return go(`/users/${target.id}?n=enabled`);
    }
  }

  // ---------- Settings ----------
  if (route === "settings" && method === "GET") return render("settings", "Settings", settingsPage(await site.settings()));
  if (route === "settings" && method === "POST") {
    const next = {} as SiteSettings;
    for (const k of Object.keys(SETTING_LIMITS) as (keyof SiteSettings)[]) next[k] = val(k, SETTING_LIMITS[k]).replace(/\s*\n\s*/g, " ");
    if (!next.siteName) return render("settings", "Settings", settingsPage(next), 400, "The site needs a name.");
    const bad = (["twitter", "linkedin", "instagram", "github"] as const).find((k) => next[k] && !/^https:\/\/[^\s<>"']+$/i.test(next[k]));
    if (bad) return render("settings", "Settings", settingsPage(next), 400, "Social profile links must be full https addresses.");
    const before = await site.settings();
    await site.saveSettings(next);
    const changed = (Object.keys(next) as (keyof SiteSettings)[]).filter((k) => next[k] !== before[k]);
    await site.logAdmin(who, "site settings saved", null, { changed });
    return go("/settings?n=settings");
  }

  // ---------- Admin log ----------
  if (route === "log" && method === "GET") return render("log", "Admin log", logPage(await site.adminLog(500)));

  return false;
}

function legalOpts(c: AdminCtx): LegalOpts {
  return { origin: c.siteUrl, legalName: c.config.legalName ?? "Shipsar", legalAddress: c.config.legalAddress, contactEmail: c.config.contactEmail ?? "info@shipsar.com" };
}

const ABOUT_START = `## Why we built it

Running a brand online means checking Instagram, Search Console, Analytics and more, often every day.

## How we work

- **Your accounts stay yours.**
- **No surprises.** Anything that costs money shows the cost first.

## Get in touch

Use the [contact form](/contact) and we'll reply by email.`;

const PRICING_START = `## Free during early access

Everything is free while we're in early access. Some keyword lookups use your own DataForSEO balance, and each one shows its cost first.

## Individual

For your own brand: post scheduler, inbox, automations, reports and Claude.

## Agency

For client work: everything in Individual, plus a workspace per client and branded reports.

[Create a free account](/signup)`;
