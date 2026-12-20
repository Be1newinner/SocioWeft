import { createHash } from "node:crypto";
import { bioUtm, tagUrl } from "../attribution/utm.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Account, ExternalStore } from "../external/store.js";
import { bioEditorPage, bioNotFoundPage, publicBioPage, type EditorView } from "./pages.js";
import {
  clampDays,
  cleanAvatarUrl,
  cleanBio,
  cleanCountry,
  cleanHandle,
  cleanLine,
  cleanLinkUrl,
  cleanSource,
  deviceOf,
  isBot,
  LINK_ID,
  MAX_LINK_TITLE,
  MAX_PAGE_TITLE,
  referrerHost,
  THEMES,
  type Theme,
} from "./rules.js";
import { BioStore } from "./store.js";

/**
 * Link-in-bio routes, called from the dashboard handler:
 *
 * - /l/<handle>: the public page (anyone), counted as a view.
 * - /l/<handle>/<link id>: counts a click and redirects to that link's saved
 *   address (only a link of that handle's page).
 * - /links and /links/*: the signed-in editor and stats.
 *
 * Counting never blocks a visitor: if Redis or the database fails while
 * counting, the page still shows and the redirect still happens.
 */

/** The public page may show the account's picture from any https host; nothing else loads. */
const PUBLIC_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; img-src https: data:; form-action 'none'; frame-ancestors 'none'; base-uri 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
  "cache-control": "no-store",
};

/** Per visitor and page: at most this many views, and clicks per link, counted in 10 minutes. */
const VIEW_LIMIT = 20;
const CLICK_LIMIT = 10;
const WINDOW = 600;
/** Per page: at most this many events an hour, so a flood can't fill the database. */
const PAGE_HOURLY_LIMIT = 5000;

const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

/**
 * The visitor's IP is used only inside rate-limit keys in Redis, as a hash,
 * and those keys expire in minutes. It is never written to the database.
 */
const visitorKey = (ip: string) => createHash("sha256").update(`bio:${ip}`).digest("base64url").slice(0, 22);

export interface PublicDeps {
  store: ExternalStore;
  bio: BioStore;
  base: string;
  ip: string;
}

/** Answers /l/<handle> and /l/<handle>/<link id>; false for any other route. */
export async function handleBioPublic(req: IncomingMessage, res: ServerResponse, route: string, query: URLSearchParams, deps: PublicDeps): Promise<boolean> {
  const method = req.method ?? "GET";
  const page = /^l\/([^/]{1,40})$/.exec(route);
  const go = /^l\/([^/]{1,40})\/([^/]{1,40})$/.exec(route);
  if (!page && !go) return false;
  if (method !== "GET" && method !== "HEAD") {
    res.writeHead(405, { allow: "GET, HEAD", ...PUBLIC_HEADERS }).end();
    return true;
  }
  const ua = one(req.headers["user-agent"]);
  // Link previews, prefetches, HEAD requests and bots see the page but aren't counted.
  const purpose = `${one(req.headers["sec-purpose"]) ?? ""} ${one(req.headers.purpose) ?? ""}`;
  const countable = method === "GET" && !isBot(ua) && !/prefetch|prerender/i.test(purpose);
  const ownHost = new URL(deps.base).hostname;
  const count = async (accountId: string, kind: "view" | "click", linkId: string | null, referrer: string | null) => {
    if (!countable) return;
    try {
      const who = visitorKey(deps.ip);
      const each = kind === "view" ? `bio:view:${accountId}:${who}` : `bio:click:${linkId}:${who}`;
      if (!(await deps.store.underLimit(each, kind === "view" ? VIEW_LIMIT : CLICK_LIMIT, WINDOW))) return;
      if (!(await deps.store.underLimit(`bio:page:${accountId}`, PAGE_HOURLY_LIMIT, 3600))) return;
      await deps.bio.record({ accountId, kind, linkId, referrer, device: deviceOf(ua), country: cleanCountry(req.headers["x-vercel-ip-country"]) });
    } catch (e) {
      console.error(`Could not count a link-in-bio ${kind}:`, e);
    }
  };

  if (page) {
    const handle = cleanHandle(page[1]);
    const p = "handle" in handle ? await deps.bio.pageByHandle(handle.handle) : null;
    if (!p || !p.published) {
      // A handle its owner renamed away from: old links go to the new address while it's held.
      const moved = !p && "handle" in handle ? await deps.bio.movedTo(handle.handle) : null;
      if (moved) {
        res.writeHead(301, { ...PUBLIC_HEADERS, location: `/l/${moved}` }).end();
        return true;
      }
      res.writeHead(404, PUBLIC_HEADERS).end(method === "HEAD" ? undefined : bioNotFoundPage());
      return true;
    }
    // Old or differently-cased addresses go to the one canonical address.
    if (page[1] !== p.handle) {
      res.writeHead(301, { ...PUBLIC_HEADERS, location: `/l/${p.handle}` }).end();
      return true;
    }
    const source = referrerHost(one(req.headers.referer), ownHost) ?? cleanSource(query.get("s"));
    const links = await deps.bio.links(p.accountId, { enabledOnly: true });
    await count(p.accountId, "view", null, source);
    res.writeHead(200, PUBLIC_HEADERS).end(method === "HEAD" ? undefined : publicBioPage(p, links, { origin: deps.base, source }));
    return true;
  }

  const id = go![2];
  const goHandle = cleanHandle(go![1]);
  const target = LINK_ID.test(id) && "handle" in goHandle ? await deps.bio.linkForRedirect(goHandle.handle, id) : null;
  // Re-checked here too, so a row changed outside the app can't send anyone to a script or data URL.
  const url = target ? cleanLinkUrl(target.url) : null;
  if (!target || !url) {
    res.writeHead(404, PUBLIC_HEADERS).end(method === "HEAD" ? undefined : bioNotFoundPage());
    return true;
  }
  await count(target.accountId, "click", id, cleanSource(query.get("s")));
  // UTM tags (src/attribution/utm.ts) so the post-to-sale report can credit this bio link; a link with its own utm_ tags keeps them.
  res.writeHead(302, { location: tagUrl(url, bioUtm(id)), "cache-control": "no-store", "referrer-policy": "origin", "x-robots-tag": "noindex", "x-content-type-options": "nosniff" }).end();
  return true;
}

export interface EditorDeps {
  req: IncomingMessage;
  route: string;
  method: string;
  query: URLSearchParams;
  /** The posted form, one value per field. */
  form: Record<string, string>;
  account: Account;
  store: ExternalStore;
  bio: BioStore;
  base: string;
  html: (status: number, body: string) => void;
  redirect: (to: string) => void;
}

const NOTICES: Record<string, string> = {
  page: "Page saved.",
  created: "Page created. Tick Published when you're ready for people to see it.",
  added: "Link added.",
  updated: "Link saved.",
  moved: "Link moved.",
  hidden: "Link hidden. It no longer shows on your page.",
  shown: "Link shown on your page again.",
  deleted: "Link deleted. Its past clicks stay in the stats.",
};

/** Answers /links and /links/* for a signed-in account; false for any other route. */
export async function handleBioEditor(d: EditorDeps): Promise<boolean> {
  const { route, method, form: f, account, bio } = d;
  if (route !== "links" && !route.startsWith("links/")) return false;
  const who = account.email;
  const log = (target: string, params?: Record<string, unknown>) => d.store.log(account.id, { who, tool: null, resource: "link-in-bio", target, outcome: "applied", params: params ?? null });

  const show = async (status: number, extra: Partial<EditorView> = {}) => {
    const days = clampDays(d.query.get("days"), 30);
    const [page, links, stats] = await Promise.all([bio.page(account.id), bio.links(account.id), bio.stats(account.id, days)]);
    d.html(status, bioEditorPage({ account, origin: d.base, page, links, stats, notice: NOTICES[d.query.get("n") ?? ""], ...extra }));
  };

  if (route === "links" && method === "GET") {
    await show(200);
    return true;
  }
  if (method !== "POST") return false;

  const id = (f.id ?? "").slice(0, 40);
  const title = cleanLine(f.title ?? "", MAX_LINK_TITLE);

  if (route === "links/page") {
    const draft = { handle: f.handle, title: f.title, bio: f.bio, avatarUrl: f.avatar, theme: f.theme, published: f.published === "1" };
    const handle = cleanHandle(f.handle ?? "");
    if ("error" in handle) return show(400, { error: handle.error, draft }).then(() => true);
    const pageTitle = cleanLine(f.title ?? "", MAX_PAGE_TITLE);
    if (!pageTitle) return show(400, { error: "Give the page a title.", draft }).then(() => true);
    const avatar = cleanAvatarUrl(f.avatar ?? "");
    if (avatar === null) return show(400, { error: "The picture address must start with https://.", draft }).then(() => true);
    const theme: Theme = (THEMES as readonly string[]).includes(f.theme ?? "") ? (f.theme as Theme) : "sand";
    const before = await bio.page(account.id);
    const saved = await bio.savePage(account.id, { handle: handle.handle, title: pageTitle, bio: cleanBio(f.bio ?? ""), avatarUrl: avatar || null, theme, published: f.published === "1" });
    if ("error" in saved) return show(409, { error: saved.error, draft }).then(() => true);
    await log(`page @${handle.handle}`, { published: f.published === "1", ...(before && before.handle !== handle.handle ? { renamed_from: before.handle } : {}) });
    d.redirect(`/links?n=${before ? "page" : "created"}`);
    return true;
  }

  if (route === "links/add" || route === "links/update") {
    const url = cleanLinkUrl(f.url ?? "");
    if (!title) return show(400, { error: "Give the link some text." }).then(() => true);
    if (!url) return show(400, { error: "The link must be a full http:// or https:// address, like https://www.yoursite.com/shop, without a user name or password in it." }).then(() => true);
    if (route === "links/add") {
      const added = await bio.addLink(account.id, title, url);
      if ("error" in added) return show(400, { error: added.error }).then(() => true);
      await log(`link ${title}`, { added: url });
      d.redirect("/links?n=added#links");
      return true;
    }
    if (!(await bio.updateLink(account.id, id, title, url))) return show(404, { error: "No such link." }).then(() => true);
    await log(`link ${title}`, { changed: url });
    d.redirect(`/links?n=updated#l-${encodeURIComponent(id)}`);
    return true;
  }

  if (route === "links/move") {
    const dir = f.dir === "up" ? "up" : "down";
    if (!(await bio.moveLink(account.id, id, dir))) return show(404, { error: "That link can't move that way." }).then(() => true);
    d.redirect(`/links?n=moved#l-${encodeURIComponent(id)}`);
    return true;
  }

  if (route === "links/toggle") {
    const on = f.enabled === "1";
    if (!(await bio.setLinkEnabled(account.id, id, on))) return show(404, { error: "No such link." }).then(() => true);
    await log(`link ${id}`, { shown: on });
    d.redirect(`/links?n=${on ? "shown" : "hidden"}#l-${encodeURIComponent(id)}`);
    return true;
  }

  if (route === "links/delete") {
    if (!(await bio.deleteLink(account.id, id))) return show(404, { error: "No such link." }).then(() => true);
    await log(`link ${id}`, { deleted: true });
    d.redirect("/links?n=deleted#links");
    return true;
  }

  return false;
}
