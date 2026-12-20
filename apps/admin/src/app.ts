import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { checkPassword, cookie, googleAuthUrl, googleEmail, makeSession, MAX_PASSWORD, parseCookies, readSession, SESSION_HOURS } from "../../../packages/core/src/dashboard/auth.js";
import { routeOf, type Form } from "../../../packages/core/src/dashboard/handler.js";
import { NAV_COOKIE, shellPrefs } from "../../../packages/core/src/dashboard/pages.js";
import type { DashboardConfig } from "../../../packages/core/src/external/config.js";
import { normalEmail, type Account, type ExternalStore } from "../../../packages/core/src/external/store.js";
import type { FetchLike } from "../../../packages/core/src/gate.js";
import { DAILY_UPLOAD_BYTES, IMAGE_KINDS, isImageKind, openMediaStorage, type MediaStorage } from "../../../packages/core/src/media/storage.js";
import { UPLOAD_SCRIPT, UPLOAD_SCRIPT_PATH } from "../../../packages/core/src/media/uploadScript.js";
import { isOwner } from "../../../packages/core/src/site/owner.js";
import { handleAdmin } from "./routes.js";
import { loginPage, notFoundPage } from "./views.js";

/**
 * The admin app (apps/admin): its own Vercel project and domain (ADMIN_APP_URL),
 * reading the same database as the main app. Owners (OWNER_EMAILS) sign in
 * here with their SocioWeft account, by password or Google, and get a session
 * of this app only: its own cookie, signed with a key derived from
 * SESSION_SECRET, so a main-app session can't be used here. Everyone else gets
 * the sign-in page or a 404.
 */

export interface AdminAppDeps {
  store: ExternalStore;
  config: DashboardConfig;
  fetch?: FetchLike;
}

export const ADMIN_SESSION_COOKIE = "sw_admin_session";
const STATE_COOKIE = "sw_admin_google_state";

/** The admin session's signing key: SESSION_SECRET, set apart from the main app's sessions. */
export const adminSecret = (secret: string) => createHmac("sha256", secret).update("socioweft-admin-session").digest("base64url");

/** A signed admin session cookie value (tests use it too). */
export const makeAdminSession = (secret: string, a: Pick<Account, "id" | "sessionVersion">) => makeSession(adminSecret(secret), a.id, a.sessionVersion);

const ERRORS: Record<string, string> = {
  wrong: "Wrong email or password.",
  owner: "Only the site's owners can sign in here. Use the main app for your own account.",
  limit: "Too many tries. Wait 15 minutes and try again.",
  google: "Google sign-in didn't work. Try again.",
  state: "The sign-in expired or came from somewhere else. Try again.",
  unverified: "Confirm your email on the main app first.",
};

let mediaOverride: MediaStorage | null | undefined;
/** Tests hand in their own media storage. */
export function setAdminMediaForTests(m: MediaStorage | null | undefined): void {
  mediaOverride = m;
}
const media = (): MediaStorage | null => (mediaOverride !== undefined ? mediaOverride : openMediaStorage());

const origin = (u: string) => new URL(u).origin;

function headers(siteUrl: string): Record<string, string> {
  return {
    // Pictures may come from the main app (uploaded images) or the media address it serves them from.
    "content-security-policy": `default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data: ${[origin(siteUrl), process.env.MEDIA_PUBLIC_BASE_URL?.trim() ? origin(process.env.MEDIA_PUBLIC_BASE_URL.trim()) : ""].filter(Boolean).join(" ")}; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
    "x-content-type-options": "nosniff",
    "referrer-policy": "same-origin",
    "x-frame-options": "DENY",
    "x-robots-tag": "noindex, nofollow",
    "cache-control": "no-store",
  };
}

/** The admin app's own origin: ADMIN_APP_URL, else the request's host (local runs). */
function selfOrigin(config: DashboardConfig, req: IncomingMessage): string {
  if (config.adminUrl) return origin(config.adminUrl);
  const proto = (req.headers["x-forwarded-proto"] as string | undefined)?.split(",")[0] ?? "http";
  return `${proto}://${req.headers.host ?? "localhost"}`;
}

function clientIp(req: IncomingMessage): string {
  const fwd = req.headers["x-forwarded-for"];
  return (Array.isArray(fwd) ? fwd[0] : fwd)?.split(",")[0]?.trim() || req.socket?.remoteAddress || "unknown";
}

export async function handleAdminApp(req: IncomingMessage, res: ServerResponse, form: Form | undefined, deps: AdminAppDeps): Promise<void> {
  const { store } = deps;
  const base = selfOrigin(deps.config, req);
  // Cookies follow this app's own address, not the main app's.
  const config: DashboardConfig = { ...deps.config, publicUrl: base, secureCookies: !base.startsWith("http://") };
  const siteUrl = deps.config.publicUrl ?? base;
  const sec = headers(siteUrl);
  const route = routeOf(req);
  const method = req.method ?? "GET";
  const query = new URL(req.url ?? "/", "http://x").searchParams;
  const cookies = parseCookies(req.headers.cookie);
  shellPrefs.enterWith({ navCollapsed: cookies[NAV_COOKIE] === "min" });
  const f: Record<string, string> = Object.fromEntries(Object.entries(form ?? {}).map(([k, v]) => [k, String(Array.isArray(v) ? (v[0] ?? "") : (v ?? ""))]));
  const ip = clientIp(req);

  const html = (status: number, body: string, extra: Record<string, string | string[]> = {}) => {
    const h: Record<string, string | string[]> = { "content-type": "text/html; charset=utf-8", ...sec, ...extra };
    // A page with an upload button also allows the upload script and the PUT to the bucket.
    const m = body.includes(`src="${UPLOAD_SCRIPT_PATH}"`) ? media() : null;
    if (m) h["content-security-policy"] = String(h["content-security-policy"]).replace("form-action", `script-src 'self'; connect-src 'self' ${m.origin()}; form-action`);
    res.writeHead(status, h).end(body);
  };
  const redirect = (to: string, extra: Record<string, string | string[]> = {}) => void res.writeHead(303, { location: to, ...sec, ...extra }).end();
  const json = (status: number, body: unknown) => void res.writeHead(status, { ...sec, "content-type": "application/json" }).end(JSON.stringify(body));

  // Links to the old /admin/... addresses keep working here.
  if ((route === "admin" || route.startsWith("admin/")) && method === "GET") {
    const q = new URLSearchParams(query);
    q.delete("route");
    return redirect(`/${route.slice("admin/".length)}${q.size ? `?${q}` : ""}`);
  }
  if (route === "robots.txt") return void res.writeHead(200, { ...sec, "content-type": "text/plain; charset=utf-8" }).end("User-agent: *\nDisallow: /\n");
  if (route === UPLOAD_SCRIPT_PATH.slice(1) && method === "GET") {
    return void res.writeHead(200, { ...sec, "content-type": "text/javascript; charset=utf-8", "cache-control": "public, max-age=3600" }).end(UPLOAD_SCRIPT);
  }

  // Every form must come from this app's own pages.
  if (method === "POST") {
    const site = req.headers["sec-fetch-site"];
    const from = req.headers.origin;
    const ok = (!site || site === "same-origin") && (from === undefined ? site === "same-origin" : from === base);
    if (!ok) return html(403, "Refused: this form must be sent from the admin app's own pages.");
  }

  const problem = !config.sessionSecret
    ? "This app isn't finished: SESSION_SECRET (the same value as the main app's) is missing."
    : !(config.ownerEmails ?? []).length
      ? "No owners are set: add OWNER_EMAILS (comma separated) to this app's settings."
      : null;
  const googleReady = Boolean(config.google && config.adminUrl && !problem);
  const login = (status = 200, error?: string, notice?: string) => html(status, loginPage({ problem, error, notice, googleReady, siteUrl }));
  const startSession = (a: Account) =>
    redirect("/", { "set-cookie": [cookie(config, ADMIN_SESSION_COOKIE, makeAdminSession(config.sessionSecret!, a), SESSION_HOURS * 3600), cookie(config, STATE_COOKIE, "", 0)] });
  const endSession = (to: string) => redirect(to, { "set-cookie": cookie(config, ADMIN_SESSION_COOKIE, "", 0) });

  // ---------- Signed out ----------
  if (route === "login" && method === "GET") return login(200, ERRORS[query.get("e") ?? ""], query.get("n") === "out" ? "Signed out." : undefined);
  if (route === "login" && method === "POST") {
    if (problem) return login(503);
    const email = normalEmail(f.email ?? "").slice(0, 200);
    const password = (f.password ?? "").slice(0, MAX_PASSWORD);
    if (!(await store.underLimit(`admin-login:ip:${ip}`, 20, 900)) || !(await store.underLimit(`admin-login:email:${email}`, 10, 900))) return redirect("/login?e=limit");
    const id = await store.accountIdByEmail(email);
    if (!(await checkPassword(password, id ? await store.passwordHash(id) : null))) return redirect("/login?e=wrong");
    const a = (await store.account(id!))!;
    if (!a.verified) return redirect("/login?e=unverified");
    if (!isOwner(config, a)) return redirect("/login?e=owner");
    await store.log(a.id, { who: a.email, tool: null, resource: "account", target: "admin sign-in", outcome: "read", params: { method: "password" } });
    return startSession(a);
  }
  if (route === "login/google" && method === "GET") {
    if (!googleReady) return redirect("/login");
    const state = randomBytes(24).toString("base64url");
    return redirect(googleAuthUrl(config, "signin", state), { "set-cookie": cookie(config, STATE_COOKIE, state, 600) });
  }
  if (route === "login/google/callback" && method === "GET") {
    if (!googleReady) return redirect("/login");
    const got = query.get("state") ?? "";
    const want = cookies[STATE_COOKIE] ?? "";
    if (!want || got.length !== want.length || !timingSafeEqual(Buffer.from(got), Buffer.from(want))) return redirect("/login?e=state");
    if (!(await store.underLimit(`admin-login:ip:${ip}`, 20, 900))) return redirect("/login?e=limit");
    let email: string;
    try {
      email = await googleEmail(config, query.get("code") ?? "", deps.fetch);
    } catch (e) {
      console.error("Admin Google sign-in failed:", e);
      return redirect("/login?e=google");
    }
    // No account is ever made here: an owner signs up on the main app first.
    const id = await store.accountIdByEmail(email);
    const a = id ? await store.account(id) : null;
    if (!a || !isOwner(config, { email: a.email, verified: true })) return redirect("/login?e=owner");
    await store.log(a.id, { who: a.email, tool: null, resource: "account", target: "admin sign-in", outcome: "read", params: { method: "google" } });
    return startSession(a);
  }
  if (route === "logout" && method === "POST") return endSession("/login?n=out");

  // ---------- Signed in, owners only ----------
  const session = config.sessionSecret ? readSession(adminSecret(config.sessionSecret), cookies[ADMIN_SESSION_COOKIE]) : null;
  const me = session ? await store.account(session.accountId) : null;
  if (!me || me.sessionVersion !== session!.version || !isOwner(config, me)) {
    // A password change on the main app, or leaving OWNER_EMAILS, ends the session here too.
    return method === "GET" ? endSession("/login") : endSession("/login?e=state");
  }

  // The sidebar's Collapse / Expand button, remembered for this app.
  if (route === "ui/sidebar" && method === "POST") {
    let back = "/";
    try {
      const ref = new URL(String(req.headers.referer ?? ""));
      if (ref.origin === base && !ref.pathname.startsWith("//")) back = `${ref.pathname}${ref.search}`;
    } catch {
      // no usable Referer: go to the overview
    }
    return redirect(back, { "set-cookie": cookie(config, NAV_COOKIE, f.nav === "min" ? "min" : "full", 365 * 24 * 3600) });
  }

  // Upload buttons for the site's own images (a blog post's share image).
  if (route === "uploads/image" && method === "POST") {
    const m = media();
    const kind = (f.kind ?? "").trim();
    if (!m) return json(503, { error: "File uploads aren't set up on this server. Paste a link instead." });
    if (!isImageKind(kind) || IMAGE_KINDS[kind].scope !== "site") return json(400, { error: "Unknown kind of image." });
    if (!(await store.underLimit(`media:image:${me.id}`, 60, 3600))) return json(429, { error: "Too many uploads in an hour. Wait a bit and try again." });
    const t = await m.imageTicket(kind, "site", { name: (f.name ?? "").slice(0, 200), type: (f.type ?? "").trim().slice(0, 100), size: Number((f.size ?? "").slice(0, 20)) });
    if ("error" in t) return json(400, t);
    if (!(await store.underBudget("media:image:bytes:site", Number(f.size), DAILY_UPLOAD_BYTES.image, 86_400))) return json(429, { error: "A lot of images were uploaded today. Try again tomorrow." });
    await store.log(me.id, { who: me.email, tool: null, resource: "media", target: `upload ${kind}`, outcome: "applied", params: { key: t.key, bytes: Number(f.size) } });
    return json(200, t);
  }

  if (await handleAdmin({ route, method, query, form: f, account: me, store, config: deps.config, origin: base, siteUrl, html: (status, body) => html(status, body), redirect: (to) => redirect(to) })) return;
  return html(404, notFoundPage());
}
