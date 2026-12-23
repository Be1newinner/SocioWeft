import { randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { MARKET_NAMES } from "../dataforseo/client.js";
import type { DashboardConfig } from "../external/config.js";
import type { Mailer } from "../external/mail.js";
import { normalEmail, validEmail, type Account, type Connections, type ExternalStore } from "../external/store.js";
import type { FetchLike } from "../gate.js";
import { GoogleAccountAuth, GoogleClient } from "../google/auth.js";
import { listSites } from "../google/searchConsole.js";
import { facebookConnect } from "../facebook/pages.js";
import { linkedinAuthUrl, linkedinConnect } from "../linkedin/api.js";
import { forgetLinkedIn } from "../linkedin/data.js";
import { handleLinkedIn } from "../linkedin/routes.js";
import { metaAuthUrl, metaConnect } from "../instagram/graph.js";
import { checkAuthorize, formActionSource, handleOAuthApi } from "../oauth/server.js";
import { handleSchedulerInbox } from "./schedulerInbox.js";
import {
  checkPassword,
  cookie,
  googleAuthUrl,
  googleConnect,
  googleEmail,
  hashPassword,
  makeSession,
  MAX_PASSWORD,
  NEXT_COOKIE,
  MIN_PASSWORD,
  parseCookies,
  readSession,
  SESSION_COOKIE,
  SESSION_HOURS,
  STATE_COOKIE,
  type GoogleFlow,
} from "./auth.js";
import { applyUnsubscribe, readUnsubscribeToken, UNSUBSCRIBE_WHAT } from "../reports/unsubscribe.js";
import { handleAutomation, trackedLink } from "./automation.js";
import { handleBioEditor, handleBioPublic } from "../linkbio/routes.js";
import { BioStore } from "../linkbio/store.js";
import { handleBusiness } from "../gbp/routes.js";
import { handleRanks } from "../ranks/routes.js";
import { handleClientReports } from "../clientReports/routes.js";
import { defaultHttp } from "../seo/http.js";
import { handleWorkspaces, WORKSPACE_COOKIE } from "../workspaces/routes.js";
import { cleanWorkspaceName, mayPost, WorkspaceStore, type Kind } from "../workspaces/store.js";
import { handleCompetitorRoutes } from "../competitors/routes.js";
import { handleConversions } from "./conversions.js";
import { handleAiVisibilityRoutes } from "../aivis/routes.js";
import { handleReportsRoute, reportsView } from "./reportsRoutes.js";
import { DEFAULT_CONTACT_EMAIL } from "./legal.js";
import { isOwner } from "../site/owner.js";
import { handleSite } from "../site/routes.js";
import { SiteStore } from "../site/store.js";
import { DAILY_UPLOAD_BYTES, isImageKind, IMAGE_KINDS, openMediaStorage, PUBLIC_MEDIA_PATH, purgeAccountMedia, type MediaStorage } from "../media/storage.js";
import { UPLOAD_SCRIPT, UPLOAD_SCRIPT_PATH } from "../media/uploadScript.js";
import { unsubscribePage, consentPage, checkEmailPage, forgotPage, homePage, loginPage, messagePage, NAV_COOKIE, resetPage, shellPrefs, signupPage, type HomeTab, type HomeView } from "./pages.js";
import { dashboardOverview, handleInsights } from "../insights/routes.js";

/** Individual or Agency, picked on the sign-up page, carried through Google sign-in. */
const KIND_COOKIE = "mcpx_kind";

/**
 * The external MCP's web app: anyone can sign up (Google, or email and
 * password with a confirmation email); each account has its own website,
 * switch, connector tokens, connections and activity log.
 */

export interface DashboardDeps {
  store: ExternalStore;
  config: DashboardConfig;
  mailer: Mailer | null;
  fetch?: FetchLike;
  /** Lists the Search Console properties a refresh token can read (tests replace it). */
  listGoogleSites?: (refreshToken: string) => Promise<string[]>;
}

/** A posted form; a field sent more than once (checkboxes) is an array. */
export type Form = Record<string, string | string[]>;

const VERIFY_SECONDS = 24 * 3600;
const RESET_SECONDS = 3600;

const NOTICES: Record<string, string> = {
  on: "MCP access is on.",
  off: "MCP access is off. Every tool call is now refused.",
  revoked: "Token revoked. Connectors using it stop working on their next call.",
  appgone: "App disconnected. Its access stops at once; it must ask you again to reconnect.",
  password: "Password saved. Other sessions were signed out.",
  site: "Website saved.",
  saved: "Connection saved.",
  removed: "Connection removed.",
  client: "Client added. You're working in it now: set its website and connections below.",
  google: "Google connected. Tick the Search Console properties to use and enter the GA4 property id.",
  googlesaved: "Google settings saved.",
  instagram: "Instagram connected. The tools use the account picked below.",
  igsaved: "Instagram account saved.",
  facebook: "Facebook connected. The tools use the Page picked below unless you name another.",
  fbsaved: "Facebook Page saved.",
  linkedin: "LinkedIn connected. Open Insights > LinkedIn for the report.",
  lisaved: "LinkedIn Page saved.",
  refreshed: "Property list refreshed.",
  verified: "Email confirmed. Sign in to start.",
  reset: "Password changed. Sign in with it.",
  deleted: "Your account was deleted.",
  reports: "Report and alert settings saved.",
  reportsent: "This week's report is on its way to your inbox.",
};

/** The sidebar page each notice belongs to, so a saved form returns to its own page. */
const NOTICE_PAGE: Record<string, string> = {
  revoked: "/mcp-access",
  appgone: "/mcp-access",
  password: "/settings",
  site: "/settings",
  saved: "/settings",
  removed: "/settings",
  google: "/settings",
  googlesaved: "/settings",
  instagram: "/settings",
  igsaved: "/settings",
  facebook: "/settings",
  fbsaved: "/settings",
  linkedin: "/settings",
  lisaved: "/settings",
  refreshed: "/settings",
  reports: "/settings",
  reportsent: "/settings",
};
const done = (n: string) => `${NOTICE_PAGE[n] ?? "/"}?n=${n}`;

/** The sidebar page a route's form lives on, for showing its errors there. */
export function tabOf(route: string): HomeTab {
  if (/^activity(\/|$)/.test(route)) return "activity";
  if (/^(tokens|apps|mcp-access)(\/|$)/.test(route)) return "mcp";
  if (/^(settings|site|connections|connect|password|account|reports)(\/|$)/.test(route)) return "settings";
  return "dashboard";
}

const ERRORS: Record<string, string> = {
  wrong: "Wrong email or password.",
  limit: "Too many tries. Wait 15 minutes and try again.",
  google: "Google sign-in didn't work. Try again.",
  state: "The sign-in expired or came from somewhere else. Try again.",
  unverified: "Confirm your email first: we've sent a new link.",
  link: "That link has expired or was already used.",
  disabled: "This account has been disabled. Contact us if you think this is a mistake.",
};

const SECURITY_HEADERS = {
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "same-origin",
  "x-frame-options": "DENY",
  "cache-control": "no-store",
};

/** Media storage for upload buttons and /media/ (src/media/storage.ts); tests set their own. */
let mediaOverride: MediaStorage | null | undefined;
export function setMediaForTests(m: MediaStorage | null | undefined): void {
  mediaOverride = m;
}
const media = (): MediaStorage | null => (mediaOverride !== undefined ? mediaOverride : openMediaStorage());

/** A page with an upload button also allows the app's own script and uploads to the bucket. */
function withUploads(csp: string, origin: string): string {
  if (csp.includes("script-src")) return csp;
  return csp.replace("form-action", `script-src 'self'; connect-src 'self' ${origin}; form-action`);
}

function html(res: ServerResponse, status: number, body: string, headers: Record<string, string | string[]> = {}) {
  const all: Record<string, string | string[]> = { "content-type": "text/html; charset=utf-8", ...SECURITY_HEADERS, ...headers };
  const m = body.includes(`src="${UPLOAD_SCRIPT_PATH}"`) ? media() : null;
  if (m) all["content-security-policy"] = withUploads(String(all["content-security-policy"]), m.origin());
  res.writeHead(status, all).end(body);
}

function redirect(res: ServerResponse, to: string, headers: Record<string, string | string[]> = {}) {
  res.writeHead(303, { location: to, ...SECURITY_HEADERS, ...headers }).end();
}

/** The app's own origin: DASHBOARD_URL, else the request's host (local runs). */
function origin(config: DashboardConfig, req: IncomingMessage): string {
  if (config.publicUrl) return new URL(config.publicUrl).origin;
  const proto = (req.headers["x-forwarded-proto"] as string | undefined)?.split(",")[0] ?? "http";
  return `${proto}://${req.headers.host ?? "localhost"}`;
}

/** A form post must come from this app: browsers send Sec-Fetch-Site and Origin. */
function sameOrigin(config: DashboardConfig, req: IncomingMessage): boolean {
  const site = req.headers["sec-fetch-site"];
  if (site && site !== "same-origin") return false;
  const from = req.headers.origin;
  return from === undefined ? site === "same-origin" : from === origin(config, req);
}

function clientIp(req: IncomingMessage): string {
  const fwd = req.headers["x-forwarded-for"];
  return (Array.isArray(fwd) ? fwd[0] : fwd)?.split(",")[0]?.trim() || req.socket?.remoteAddress || "unknown";
}

/** The route: ?route= from vercel.json's rewrite, else the path itself (local runs). */
export function routeOf(req: IncomingMessage): string {
  const url = new URL(req.url ?? "/", "http://localhost");
  return (url.searchParams.get("route") ?? url.pathname).replace(/^\/+|\/+$/g, "");
}

/**
 * A website an account may set: http(s) on a public domain name. The site
 * audit and IndexNow fetch it from this server, so IP addresses, localhost
 * and internal names are refused.
 */
export function cleanSiteUrl(input: string): string | null {
  let u: URL;
  try {
    u = new URL(input.trim());
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase();
  if (!["https:", "http:"].includes(u.protocol) || u.username || u.password || u.port) return null;
  if (!/^([a-z0-9-]+\.)+[a-z]{2,}$/.test(host)) return null;
  if (/(^|\.)(localhost|local|internal|intranet|lan|home|corp|test|invalid|example)$/.test(host)) return null;
  return `${u.protocol}//${host}`;
}

const defaultListGoogleSites = (config: DashboardConfig) => async (refreshToken: string) => {
  const client = new GoogleClient(new GoogleAccountAuth({ clientId: config.google!.clientId, clientSecret: config.google!.clientSecret, refreshToken }));
  return (await listSites(client, [])).sites.map((s) => s.site).slice(0, 200);
};

export async function handleDashboard(req: IncomingMessage, res: ServerResponse, form: Form | undefined, deps: DashboardDeps): Promise<void> {
  const { store, config, mailer } = deps;
  const route = routeOf(req);
  const method = req.method ?? "GET";
  const query = new URL(req.url ?? "/", "http://x").searchParams;
  const cookies = parseCookies(req.headers.cookie);
  // The sidebar's width (icons only or full) for every page this request renders.
  shellPrefs.enterWith({ navCollapsed: cookies[NAV_COOKIE] === "min" });
  const raw: Form = form ?? {};
  const f: Record<string, string> = Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, String(Array.isArray(v) ? (v[0] ?? "") : (v ?? ""))]));
  const all = (k: string): string[] => {
    const v = raw[k];
    return v === undefined ? [] : (Array.isArray(v) ? v : [v]).map(String);
  };
  const base = origin(config, req);
  const ip = clientIp(req);

  const setupProblem = !config.sessionSecret ? "This server isn't finished: SESSION_SECRET (32+ characters) is missing, so nobody can sign in yet." : null;
  const googleReady = Boolean(config.google && config.publicUrl && !setupProblem);
  const metaReady = Boolean(config.meta && config.publicUrl && !setupProblem);
  const facebookReady = Boolean(config.metaPages && config.publicUrl && !setupProblem);
  const linkedinReady = Boolean(config.linkedin && config.publicUrl && !setupProblem);
  const emailReady = Boolean(mailer && !setupProblem);
  const authOpts = { googleReady, emailReady, setupProblem };

  // After signing in, go back to a waiting OAuth approval (only ever /authorize on this app).
  const startSession = async (a: Account) => {
    if (await new SiteStore(store).disabled(a.id)) return redirect(res, "/login?e=disabled");
    let next = "/";
    try {
      const n = decodeURIComponent(cookies[NEXT_COOKIE] ?? "");
      if (n.startsWith("/authorize?") || n.startsWith("/invite?")) next = n;
    } catch {
      // a broken cookie just means home
    }
    return redirect(res, next, {
      "set-cookie": [cookie(config, SESSION_COOKIE, makeSession(config.sessionSecret!, a.id, a.sessionVersion), SESSION_HOURS * 3600), cookie(config, STATE_COOKIE, "", 0), cookie(config, NEXT_COOKIE, "", 0)],
    });
  };
  const endSession = (to: string) => redirect(res, to, { "set-cookie": cookie(config, SESSION_COOKIE, "", 0) });

  const sendVerify = async (a: Account) => {
    const t = await store.makeOnce("verify", a.id, VERIFY_SECONDS);
    await mailer!.send(a.email, "Confirm your email for SocioWeft", `Confirm your email to start using your account:\n\n${base}/verify?t=${t}\n\nThe link works once, for 24 hours. If you didn't sign up, ignore this email.`);
  };

  // OAuth endpoints for machines (discovery, registration, tokens): called from other origins, so before the form check.
  if (await handleOAuthApi(req, res, route, raw as Record<string, unknown>, { store, base, ip })) return;

  // Uploaded images anyone may see (a link-in-bio picture, a report logo, a post photo), and the upload buttons' script.
  if (route === UPLOAD_SCRIPT_PATH.slice(1) && method === "GET") {
    res.writeHead(200, { ...SECURITY_HEADERS, "content-type": "text/javascript; charset=utf-8", "cache-control": "public, max-age=3600" }).end(UPLOAD_SCRIPT);
    return;
  }
  if (route.startsWith(PUBLIC_MEDIA_PATH.slice(1)) && method === "GET") {
    const m = media();
    const file = m ? await m.readPublic(route.slice(PUBLIC_MEDIA_PATH.length - 1), deps.fetch as typeof fetch | undefined).catch(() => null) : null;
    if (!file) return html(res, 404, "Not found");
    res.writeHead(200, {
      "content-type": file.type,
      "content-length": String(file.body.byteLength),
      // Each key is a new file, so it never changes.
      "cache-control": "public, max-age=31536000, immutable",
      "content-security-policy": "default-src 'none'; sandbox",
      "x-content-type-options": "nosniff",
      "cross-origin-resource-policy": "cross-origin",
    }).end(Buffer.from(file.body));
    return;
  }

  // One-click unsubscribe from recurring emails (RFC 8058). Before the form check: mail apps post here
  // from their own servers. The signed token is the only proof, and it turns off only one kind of email.
  if (route === "unsubscribe") {
    const t = query.get("t");
    const u = readUnsubscribeToken(config.sessionSecret, t);
    if (!u) return html(res, 400, messagePage("Link not valid", "This unsubscribe link is broken or was changed. Open Reports & alerts in your account to switch emails off.", { href: "/login", label: "Sign in" }));
    if (method === "POST") {
      if (!(await store.underLimit(`unsubscribe:${ip}`, 60, 3600))) return html(res, 429, messagePage("Try again later", "Too many requests from here.", { href: "/about", label: "About" }));
      await applyUnsubscribe(store, u);
      return html(res, 200, messagePage("Unsubscribed", `You won't get ${UNSUBSCRIBE_WHAT[u.kind]} any more.`, { href: "/about", label: "About" }));
    }
    // GET only asks: mail scanners open links, and must not unsubscribe anyone.
    return html(res, 200, unsubscribePage(UNSUBSCRIBE_WHAT[u.kind], `/unsubscribe?t=${encodeURIComponent(t!)}`));
  }

  if (method === "POST" && !sameOrigin(config, req)) return html(res, 403, "Refused: this form must be sent from the app's own pages.");

  // ---------- Signed out ----------
  if (route === "login" && method === "GET") return html(res, 200, loginPage({ ...authOpts, error: ERRORS[query.get("e") ?? ""], notice: NOTICES[query.get("n") ?? ""] }));
  if (route === "signup" && method === "GET") return html(res, 200, signupPage(authOpts));
  if (route === "forgot" && method === "GET") return html(res, 200, forgotPage());

  if (route === "signup" && method === "POST") {
    if (!emailReady) return html(res, 503, signupPage({ ...authOpts, error: "Sign-up with email isn't available on this server." }));
    const email = normalEmail(f.email ?? "");
    const password = f.password ?? "";
    if (!validEmail(email)) return html(res, 400, signupPage({ ...authOpts, error: "Enter a valid email address." }));
    if (password.length < MIN_PASSWORD || password.length > MAX_PASSWORD) return html(res, 400, signupPage({ ...authOpts, error: `The password must be ${MIN_PASSWORD} to ${MAX_PASSWORD} characters.` }));
    if (!(await store.underLimit(`signup:ip:${ip}`, 10, 3600)) || !(await store.underLimit(`signup:email:${email}`, 3, 3600))) {
      return html(res, 429, signupPage({ ...authOpts, error: "Too many sign-ups from here. Try again in an hour." }));
    }
    const created = await store.createAccount(email, { passwordHash: await hashPassword(password), verified: false });
    // Individual or Agency, picked on the sign-up page (src/workspaces).
    if (created) await new WorkspaceStore(store).setProfile(created.id, { kind: f.kind === "agency" ? "agency" : "individual", agencyName: cleanWorkspaceName(f.agency ?? "") });
    try {
      if (created) await sendVerify(created);
      else {
        // Same answer whether or not the email has an account; the owner gets told instead.
        const id = await store.accountIdByEmail(email);
        const existing = id ? await store.account(id) : null;
        if (existing && !existing.verified) await sendVerify(existing);
        else if (existing) await mailer!.send(email, "Someone tried to sign up with your email", `Someone tried to create a SocioWeft account with this email, which already has one. Sign in at ${base}/login, or reset your password at ${base}/forgot.\n\nIf it wasn't you, nothing has changed.`);
      }
    } catch (e) {
      console.error("Could not send the sign-up email:", e);
      return html(res, 502, signupPage({ ...authOpts, error: "We couldn't send the confirmation email. Try again later." }));
    }
    return html(res, 200, checkEmailPage(email, "confirm"));
  }

  if (route === "verify" && method === "GET") {
    const id = await store.useOnce("verify", query.get("t") ?? "");
    if (!id || !(await store.account(id))) return redirect(res, "/login?e=link");
    await store.markVerified(id);
    return redirect(res, "/login?n=verified");
  }

  if (route === "login" && method === "POST") {
    if (setupProblem) return html(res, 503, loginPage(authOpts));
    const email = normalEmail(f.email ?? "").slice(0, 200);
    const password = (f.password ?? "").slice(0, MAX_PASSWORD);
    if (!(await store.underLimit(`login:ip:${ip}`, 30, 900)) || !(await store.underLimit(`login:email:${email}`, 10, 900))) return redirect(res, "/login?e=limit");
    const id = await store.accountIdByEmail(email);
    if (!(await checkPassword(password, id ? await store.passwordHash(id) : null))) return redirect(res, "/login?e=wrong");
    const a = (await store.account(id!))!;
    if (!a.verified) {
      if (mailer && (await store.underLimit(`verify:${a.id}`, 3, 3600))) await sendVerify(a).catch((e) => console.error("Could not resend:", e));
      return redirect(res, "/login?e=unverified");
    }
    await store.log(a.id, { who: a.email, tool: null, resource: "account", target: "sign-in", outcome: "read", params: { method: "password" } });
    return startSession(a);
  }

  if (route === "forgot" && method === "POST") {
    const email = normalEmail(f.email ?? "");
    if (!validEmail(email)) return html(res, 400, forgotPage("Enter a valid email address."));
    if (!mailer) return html(res, 503, forgotPage("This server can't send emails yet. Sign in with Google instead."));
    if (await store.underLimit(`forgot:${email}`, 3, 3600)) {
      const id = await store.accountIdByEmail(email);
      if (id) {
        const t = await store.makeOnce("reset", id, RESET_SECONDS);
        await mailer
          .send(email, "Reset your SocioWeft password", `Set a new password:\n\n${base}/reset?t=${t}\n\nThe link works once, for 1 hour. If you didn't ask, ignore this email; your password stays the same.`)
          .catch((e) => console.error("Could not send the reset email:", e));
      }
    }
    return html(res, 200, checkEmailPage(email, "reset"));
  }

  if (route === "reset" && method === "GET") return html(res, 200, resetPage(query.get("t") ?? ""));

  if (route === "reset" && method === "POST") {
    const password = f.password ?? "";
    if (password.length < MIN_PASSWORD || password.length > MAX_PASSWORD) return html(res, 400, resetPage(f.t ?? "", `The password must be ${MIN_PASSWORD} to ${MAX_PASSWORD} characters.`));
    if (password !== (f.confirm ?? "")) return html(res, 400, resetPage(f.t ?? "", "The two passwords don't match."));
    const id = await store.useOnce("reset", f.t ?? "");
    if (!id || !(await store.account(id))) return redirect(res, "/login?e=link");
    await store.setPassword(id, await hashPassword(password));
    await store.markVerified(id); // the link proved the address
    return endSession("/login?n=reset");
  }

  // Google: sign-in (anyone; a new email gets an account) and, signed in, connecting an account's Google.
  const startGoogle = (flow: GoogleFlow, extraCookies: string[] = [], state = randomBytes(24).toString("base64url")) => {
    return redirect(res, googleAuthUrl(config, flow, state), { "set-cookie": [cookie(config, STATE_COOKIE, `${flow}.${state}`, 600), ...extraCookies] });
  };
  const stateOk = (flow: GoogleFlow | "instagram" | "facebook" | "linkedin") => {
    const got = `${flow}.${query.get("state") ?? ""}`;
    const want = cookies[STATE_COOKIE] ?? "";
    return got.length === want.length && want.startsWith(`${flow}.`) && timingSafeEqual(Buffer.from(got), Buffer.from(want));
  };

  if (route === "login/google" && method === "GET") return googleReady ? startGoogle("signin", [cookie(config, KIND_COOKIE, query.get("kind") === "agency" ? "agency" : "individual", 600)]) : redirect(res, "/login");

  if (route === "login/google/callback" && method === "GET") {
    if (!googleReady) return redirect(res, "/login");
    if (!stateOk("signin")) return redirect(res, "/login?e=state");
    if (!(await store.underLimit(`login:ip:${ip}`, 30, 900))) return redirect(res, "/login?e=limit");
    let email: string;
    try {
      email = await googleEmail(config, query.get("code") ?? "", deps.fetch);
    } catch (e) {
      console.error("Google sign-in failed:", e);
      return redirect(res, "/login?e=google");
    }
    const id = await store.accountIdByEmail(email);
    let a = id ? await store.account(id) : null;
    if (!a) {
      if (!(await store.underLimit(`signup:ip:${ip}`, 10, 3600))) return redirect(res, "/login?e=limit");
      a = await store.createAccount(email, { verified: true });
      // Individual or Agency, picked on the sign-up page before going to Google.
      const kind: Kind = cookies[KIND_COOKIE] === "agency" ? "agency" : "individual";
      if (a) await new WorkspaceStore(store).setProfile(a.id, { kind, agencyName: null });
    } else if (!a.verified) {
      // Google confirmed the address. A password set by an unconfirmed sign-up may be someone else's, so it goes.
      await store.verifyByProvider(a.id);
      a = await store.account(a.id);
    }
    if (!a) return redirect(res, "/login?e=google");
    await store.log(a.id, { who: a.email, tool: null, resource: "account", target: "sign-in", outcome: "read", params: { method: "google" } });
    return startSession(a);
  }

  if (route === "logout" && method === "POST") return endSession("/login");

  // The public site (src/site/routes.ts): home, features, pricing, about, docs, blog, written pages, legal pages,
  // the contact form, robots.txt, sitemap.xml, RSS and llms.txt.
  const signedInNow = Boolean(readSession(config.sessionSecret, cookies[SESSION_COOKIE]));
  const legalBase = { origin: base, legalName: config.legalName ?? "Shipsar", legalAddress: config.legalAddress, contactEmail: config.contactEmail ?? DEFAULT_CONTACT_EMAIL };
  if (
    await handleSite({ route, method, query, form: f, res, store, mailer, origin: base, adminUrl: config.adminUrl, signedIn: signedInNow, hasSessionCookie: Boolean(cookies[SESSION_COOKIE]), ip, legal: legalBase, html: (status, body) => html(res, status, body), redirect: (to) => redirect(res, to) })
  )
    return;

  // Link-in-bio: public pages (/l/<handle>) and counted link clicks (/l/<handle>/<link id>).
  const bio = new BioStore(store);
  if (await handleBioPublic(req, res, route, query, { store, bio, base, ip })) return;

  // Link buttons in automation DMs: count the click, then go to the rule's link.
  if (route.startsWith("r/") && method === "GET") {
    const to = await trackedLink(store, route).catch(() => null);
    return to ? redirect(res, to, { "referrer-policy": "no-referrer" }) : html(res, 404, messagePage("Link not found", "This link doesn't exist or was removed.", { href: "/about", label: "About SocioWeft" }));
  }

  // ---------- Signed in ----------
  const session = readSession(config.sessionSecret, cookies[SESSION_COOKIE]);
  const me = session ? await store.account(session.accountId) : null;
  if (!me || !me.verified || me.sessionVersion !== session!.version) {
    if (route === "authorize" && method === "GET") {
      // Sign in first, then come back to this approval.
      const back = new URLSearchParams(query);
      back.delete("route");
      return redirect(res, "/login", { "set-cookie": [cookie(config, SESSION_COOKIE, "", 0), cookie(config, NEXT_COOKIE, encodeURIComponent(`/authorize?${back}`), 600)] });
    }
    if (route === "invite" && method === "GET") {
      // A workspace invite: sign in (or sign up) first, then come back to it.
      const t = (query.get("t") ?? "").slice(0, 100);
      return redirect(res, "/login", { "set-cookie": [cookie(config, SESSION_COOKIE, "", 0), cookie(config, NEXT_COOKIE, encodeURIComponent(`/invite?t=${encodeURIComponent(t)}`), 3600)] });
    }
    return method === "GET" ? endSession("/login") : endSession("/login?e=state");
  }
  // Workspaces (src/workspaces): `me` is who signed in; `account` is the workspace this request works on,
  // their own unless they switched, with their email laid over it. Viewers can look but not post.
  const workspaces = new WorkspaceStore(store);
  const { account, role } = await workspaces.resolve(me, cookies[WORKSPACE_COOKIE]);
  if (method === "POST" && !mayPost(role, route)) {
    return html(res, 403, messagePage("View only", "You're a viewer in this workspace: you can see everything but not change it. Ask an owner to make you an editor.", { href: "/", label: "Go back" }));
  }
  const who = me.email;
  if (
    await handleWorkspaces({
      route, method, query, form: f, me, account, store, workspaces, mailer, base,
      html: (status, body) => html(res, status, body),
      redirect: (to, id) => redirect(res, to, id === undefined ? {} : { "set-cookie": cookie(config, WORKSPACE_COOKIE, id ?? "", id ? 400 * 86_400 : 0) }),
    })
  )
    return;

  const home = async (extra: Partial<HomeView> = {}, status = 200) => {
    const [tokens, log, connections, apps, reportRow] = await Promise.all([store.listTokens(account.id), store.recent(account.id, 50), store.connections(account.id), store.listGrants(account.id), store.reports(account.id)]);
    // Weekly mail for an agency's client goes to the agency admin (src/reports/run.ts), so show that address.
    const reportTo = (await workspaces.contactEmails(account.id))[0] ?? account.email;
    const reports = reportsView({ ...account, email: reportTo }, connections, reportRow, Boolean(mailer));
    const view = tabOf(route);
    // The Dashboard's charts; if a service fails, its card says so and the rest still show.
    const overview = view === "dashboard" && !extra.error ? await dashboardOverview({ store, config, account, query }).catch((e) => {
      console.error("Dashboard charts failed:", e);
      return `<div class="alert error" role="alert"><span>The charts couldn't load just now. Try again in a minute, or open Reports.</span></div>`;
    }) : undefined;
    return html(
      res,
      status,
      homePage({ view: tabOf(route), account, mcpUrl: `${base}/mcp`, tokens, apps, log, connections, googleReady, metaReady, facebookReady, linkedinReady, allowUrlTokens: config.allowUrlTokens !== false, reports, overview, notice: NOTICES[query.get("n") ?? ""], ...extra }),
    );
  };
  const saved = async <S extends keyof Connections>(service: S, value: Connections[S], n = "saved") => {
    await store.setConnection(account.id, service, value);
    await store.log(account.id, { who, tool: null, resource: "settings", target: `connection ${service}`, outcome: "applied" });
    return redirect(res, done(n));
  };

  if ((route === "" || route === "settings" || route === "mcp-access" || route === "activity") && method === "GET") return home();

  // Reports (src/insights/): the detailed reports page and its CSV downloads.
  if (route.startsWith("reports") && method === "GET" && (await handleInsights({ route, method, query, account, store, config, res, html: (status, body) => html(res, status, body) }))) return;

  // The sidebar's Collapse / Expand button: remembered in a cookie, then back to the same page.
  if (route === "ui/sidebar" && method === "POST") {
    let back = "/";
    try {
      const ref = new URL(String(req.headers.referer ?? ""));
      if (ref.origin === base && !ref.pathname.startsWith("//")) back = `${ref.pathname}${ref.search}`;
    } catch {
      // no usable Referer: go home
    }
    return redirect(res, back, { "set-cookie": cookie(config, NAV_COOKIE, f.nav === "min" ? "min" : "full", 365 * 24 * 3600) });
  }

  // OAuth approval: an app (e.g. Claude) asks to use this account's tools.
  if (route === "authorize") {
    // Tokens and app approvals belong to the workspace and outlive a team member's assignment,
    // so only its admin may hand them out.
    if (role !== "owner") return html(res, 403, messagePage("Ask an admin", "Only an admin of this workspace can connect apps to it. Switch to your own account, or ask an admin.", { href: "/", label: "Go to your account" }));
    const get = (k: string) => (method === "GET" ? query.get(k) : (f[k] ?? null)) || null;
    const checked = await checkAuthorize(store, get, base);
    if ("fatal" in checked) return html(res, 400, messagePage("Can't connect this app", checked.fatal, { href: "/", label: "Go to your account" }));
    if ("redirect" in checked) return redirect(res, checked.redirect);
    const r = checked.ok;
    if (method === "GET") {
      const params: Record<string, string> = {};
      for (const k of ["client_id", "redirect_uri", "response_type", "code_challenge", "code_challenge_method", "state", "scope", "resource"]) {
        const v = query.get(k);
        if (v !== null) params[k] = v;
      }
      const csp = SECURITY_HEADERS["content-security-policy"].replace("form-action 'self'", `form-action 'self' ${formActionSource(r.redirectUri)}`);
      const workspaceName = account.workspace.current.personal ? null : account.workspace.current.name;
      return html(res, 200, consentPage({ account, clientName: r.client.name, redirectUri: r.redirectUri, params, enabled: account.enabled, workspaceName }), { "content-security-policy": csp });
    }
    if (method === "POST") {
      const u = new URL(r.redirectUri);
      if (r.state) u.searchParams.set("state", r.state);
      u.searchParams.set("iss", base);
      if (f.decision !== "allow") {
        u.searchParams.set("error", "access_denied");
        u.searchParams.set("error_description", "The account owner didn't allow it.");
        return redirect(res, u.toString());
      }
      u.searchParams.set("code", await store.putCode({ accountId: account.id, clientId: r.client.id, redirectUri: r.redirectUri, codeChallenge: r.codeChallenge, scope: r.scope, resource: r.resource }));
      return redirect(res, u.toString());
    }
  }

  if (route === "apps/revoke" && method === "POST") {
    if (!(await store.revokeGrant(account.id, (f.id ?? "").slice(0, 40), who))) return home({ error: "No such app." }, 404);
    return redirect(res, done("appgone"));
  }

  if (route === "site" && method === "POST") {
    const url = cleanSiteUrl(f.url ?? "");
    if (!url) return home({ error: "Enter your website's address, like https://www.example.com (a public domain name, no IP address or port)." }, 400);
    return saved("site", { url }, "site");
  }

  if (route === "switch" && method === "POST") {
    const on = f.enabled === "1";
    await store.setEnabled(account.id, on, who);
    return redirect(res, `${f.back === "mcp" ? "/mcp-access" : "/"}?n=${on ? "on" : "off"}`);
  }

  if (route === "tokens" && method === "POST") {
    if (role !== "owner") return home({ error: "Only an admin of this workspace can make tokens for it." }, 403);
    const name = (f.name ?? "").trim();
    if (!name) return home({ error: "Give the token a name." }, 400);
    try {
      const { token, row } = await store.createToken(account.id, name, who);
      return home({ newToken: { name: row.name, token } });
    } catch (e) {
      return home({ error: (e as Error).message }, 400);
    }
  }

  if (route === "tokens/revoke" && method === "POST") {
    if (!(await store.revokeToken(account.id, (f.id ?? "").slice(0, 32), who))) return home({ error: "No such token." }, 404);
    return redirect(res, done("revoked"));
  }

  // Key-based connections.
  const val = (k: string, max = 500) => (f[k] ?? "").trim().slice(0, max);
  if (route === "connections/bing" && method === "POST") {
    const siteUrl = val("siteUrl");
    if (!val("apiKey")) return home({ error: "Paste the Bing API key." }, 400);
    if (siteUrl && !/^https?:\/\/\S+$/.test(siteUrl)) return home({ error: "The Bing site must be a full address, like https://www.example.com/." }, 400);
    return saved("bing", { apiKey: val("apiKey"), ...(siteUrl ? { siteUrl } : {}) });
  }
  if (route === "connections/clarity" && method === "POST") {
    if (!val("token", 4000)) return home({ error: "Paste the Clarity Data Export token." }, 400);
    return saved("clarity", { token: val("token", 4000) });
  }
  if (route === "connections/dataforseo" && method === "POST") {
    const market = MARKET_NAMES.includes(val("market") as never) ? val("market") : "india";
    if (!val("login") || !val("password")) return home({ error: "Enter the DataForSEO API login and API password." }, 400);
    return saved("dataforseo", { login: val("login", 200), password: val("password", 200), market });
  }
  if (route === "connections/pagespeed" && method === "POST") {
    if (!val("apiKey")) return home({ error: "Paste the Google API key." }, 400);
    return saved("pagespeed", { apiKey: val("apiKey") });
  }
  const removeMatch = /^connections\/(google|bing|clarity|dataforseo|pagespeed|instagram|facebook|linkedin)\/remove$/.exec(route);
  if (removeMatch && method === "POST") {
    await store.removeConnection(account.id, removeMatch[1] as keyof Connections);
    if (removeMatch[1] === "linkedin") await forgetLinkedIn(store, account.id);
    await store.log(account.id, { who, tool: null, resource: "settings", target: `connection ${removeMatch[1]}`, outcome: "applied", params: { removed: true } });
    return redirect(res, done("removed"));
  }

  // Google connection.
  const listGoogleSites = deps.listGoogleSites ?? (googleReady ? defaultListGoogleSites(config) : null);
  // These GETs change the workspace's connections, so the role check that guards POSTs applies to them too.
  if (/^connect\/(google|instagram|facebook|linkedin)(\/callback)?$/.test(route) && role === "viewer") return home({ error: "You're a viewer in this workspace, so you can't change its connections." }, 403);
  // The OAuth state names the workspace the flow started in; a callback that lands while another one is selected is refused.
  const connectState = () => `${account.id}~${randomBytes(24).toString("base64url")}`;
  const sameWorkspace = () => (query.get("state") ?? "").startsWith(`${account.id}~`);
  if (route === "connect/google" && method === "GET") return googleReady ? startGoogle("connect", [], connectState()) : redirect(res, "/");
  if (route === "connect/google/callback" && method === "GET") {
    if (!googleReady || !stateOk("connect") || !sameWorkspace()) return home({ error: "The Google connection expired or came from somewhere else. Try again." }, 400);
    try {
      const refreshToken = await googleConnect(config, query.get("code") ?? "", deps.fetch);
      const available = listGoogleSites ? await listGoogleSites(refreshToken).catch(() => []) : [];
      const site = (await store.connections(account.id)).site;
      const guess = site ? available.filter((s) => s.includes(new URL(site.url).hostname.replace(/^www\./, ""))) : [];
      await store.setConnection(account.id, "google", { refreshToken, gscSites: guess.slice(0, 1), available, connectedAt: new Date().toISOString() });
      await store.log(account.id, { who, tool: null, resource: "settings", target: "connection google", outcome: "applied" });
      return redirect(res, done("google"), { "set-cookie": cookie(config, STATE_COOKIE, "", 0) });
    } catch (e) {
      console.error("Google connect failed:", e);
      return home({ error: `Google wasn't connected: ${(e as Error).message}` }, 400);
    }
  }
  if ((route === "connections/google/settings" || route === "connections/google/refresh") && method === "POST") {
    const g = (await store.connections(account.id)).google;
    if (!g) return home({ error: "Connect Google first." }, 400);
    if (route === "connections/google/refresh") {
      try {
        g.available = listGoogleSites ? await listGoogleSites(g.refreshToken) : g.available;
      } catch (e) {
        return home({ error: `Google didn't answer: ${(e as Error).message}` }, 502);
      }
      g.gscSites = g.gscSites.filter((s) => g.available?.includes(s));
      return saved("google", g, "refreshed");
    }
    const picked = all("gsc");
    const ga4 = val("ga4", 20).replace(/^properties\//, "");
    if (ga4 && !/^\d+$/.test(ga4)) return home({ error: "The GA4 property id is a number (Analytics > Admin > Property details), not the G- measurement id." }, 400);
    g.gscSites = picked.filter((s) => g.available?.includes(s)).slice(0, 20);
    g.ga4PropertyId = ga4 || undefined;
    return saved("google", g, "googlesaved");
  }

  // Instagram connection (Facebook Login for Business with the app's Instagram login configuration).
  const igRedirect = `${config.publicUrl}/connect/instagram/callback`;
  if (route === "connect/instagram" && method === "GET") {
    if (!metaReady) return redirect(res, "/");
    const state = connectState();
    return redirect(res, metaAuthUrl(config.meta!, igRedirect, state), { "set-cookie": cookie(config, STATE_COOKIE, `instagram.${state}`, 600) });
  }
  if (route === "connect/instagram/callback" && method === "GET") {
    if (!metaReady || !stateOk("instagram") || !sameWorkspace()) return home({ error: "The Instagram connection expired or came from somewhere else. Try again." }, 400);
    if (query.get("error")) return home({ error: "Instagram wasn't connected: the sign-in was cancelled or not allowed." }, 400);
    try {
      const got = await metaConnect(config.meta!, igRedirect, query.get("code") ?? "", deps.fetch);
      const before = (await store.connections(account.id)).instagram;
      const pick = got.accounts.find((x) => x.id === before?.igUserId) ?? got.accounts[0];
      await store.setConnection(account.id, "instagram", { token: got.token, expiresAt: got.expiresAt, igUserId: pick.id, username: pick.username, accounts: got.accounts, connectedAt: new Date().toISOString() });
      await store.log(account.id, { who, tool: null, resource: "settings", target: "connection instagram", outcome: "applied", params: { username: pick.username } });
      return redirect(res, done("instagram"), { "set-cookie": cookie(config, STATE_COOKIE, "", 0) });
    } catch (e) {
      console.error("Instagram connect failed:", e);
      return home({ error: `Instagram wasn't connected: ${(e as Error).message}` }, 400);
    }
  }
  if (route === "connections/instagram/settings" && method === "POST") {
    const ig = (await store.connections(account.id)).instagram;
    if (!ig) return home({ error: "Connect Instagram first." }, 400);
    const pick = ig.accounts.find((x) => x.id === val("ig", 40));
    if (!pick) return home({ error: "Pick one of the Instagram accounts listed." }, 400);
    return saved("instagram", { ...ig, igUserId: pick.id, username: pick.username }, "igsaved");
  }

  // Facebook Pages connection (the same Meta app with its Facebook Pages login configuration).
  const fbRedirect = `${config.publicUrl}/connect/facebook/callback`;
  if (route === "connect/facebook" && method === "GET") {
    if (!facebookReady) return redirect(res, "/");
    const state = connectState();
    return redirect(res, metaAuthUrl(config.metaPages!, fbRedirect, state), { "set-cookie": cookie(config, STATE_COOKIE, `facebook.${state}`, 600) });
  }
  if (route === "connect/facebook/callback" && method === "GET") {
    if (!facebookReady || !stateOk("facebook") || !sameWorkspace()) return home({ error: "The Facebook connection expired or came from somewhere else. Try again." }, 400);
    if (query.get("error")) return home({ error: "Facebook wasn't connected: the sign-in was cancelled or not allowed." }, 400);
    try {
      const pages = await facebookConnect(config.metaPages!, fbRedirect, query.get("code") ?? "", deps.fetch);
      const before = (await store.connections(account.id)).facebook;
      const pick = pages.find((p) => p.id === before?.pageId) ?? pages[0];
      await store.setConnection(account.id, "facebook", { pages, pageId: pick.id, connectedAt: new Date().toISOString() });
      await store.log(account.id, { who, tool: null, resource: "settings", target: "connection facebook", outcome: "applied", params: { pages: pages.map((p) => p.name) } });
      return redirect(res, done("facebook"), { "set-cookie": cookie(config, STATE_COOKIE, "", 0) });
    } catch (e) {
      console.error("Facebook connect failed:", e);
      return home({ error: `Facebook wasn't connected: ${(e as Error).message}` }, 400);
    }
  }
  if (route === "connections/facebook/settings" && method === "POST") {
    const fb = (await store.connections(account.id)).facebook;
    if (!fb) return home({ error: "Connect Facebook first." }, 400);
    const pick = fb.pages.find((p) => p.id === val("page", 40));
    if (!pick) return home({ error: "Pick one of the Facebook Pages listed." }, 400);
    return saved("facebook", { ...fb, pageId: pick.id }, "fbsaved");
  }

  // LinkedIn Pages connection (the app's own LinkedIn app, read only).
  const liRedirect = `${config.publicUrl}/connect/linkedin/callback`;
  if (route === "connect/linkedin" && method === "GET") {
    if (!linkedinReady) return redirect(res, "/");
    const state = connectState();
    return redirect(res, linkedinAuthUrl(config.linkedin!, liRedirect, state), { "set-cookie": cookie(config, STATE_COOKIE, `linkedin.${state}`, 600) });
  }
  if (route === "connect/linkedin/callback" && method === "GET") {
    if (!linkedinReady || !stateOk("linkedin") || !sameWorkspace()) return home({ error: "The LinkedIn connection expired or came from somewhere else. Try again." }, 400);
    if (query.get("error")) return home({ error: "LinkedIn wasn't connected: the sign-in was cancelled or not allowed." }, 400);
    try {
      const got = await linkedinConnect(config.linkedin!, liRedirect, query.get("code") ?? "", deps.fetch);
      const before = (await store.connections(account.id)).linkedin;
      const pick = got.pages.find((p) => p.id === before?.pageId) ?? got.pages[0];
      await store.setConnection(account.id, "linkedin", { ...got, pageId: pick.id, connectedAt: new Date().toISOString() });
      await forgetLinkedIn(store, account.id, got.pages.map((p) => p.id));
      await store.log(account.id, { who, tool: null, resource: "settings", target: "connection linkedin", outcome: "applied", params: { pages: got.pages.map((p) => p.name) } });
      return redirect(res, done("linkedin"), { "set-cookie": cookie(config, STATE_COOKIE, "", 0) });
    } catch (e) {
      console.error("LinkedIn connect failed:", e);
      return home({ error: `LinkedIn wasn't connected: ${(e as Error).message}` }, 400);
    }
  }
  if (route === "connections/linkedin/settings" && method === "POST") {
    const li = (await store.connections(account.id)).linkedin;
    if (!li) return home({ error: "Connect LinkedIn first." }, 400);
    const pick = li.pages.find((p) => p.id === val("page", 40));
    if (!pick) return home({ error: "Pick one of the LinkedIn Pages listed." }, 400);
    return saved("linkedin", { ...li, pageId: pick.id }, "lisaved");
  }

  // Upload buttons for images (src/media/uploadScript.ts): a signed upload link for this workspace, or for the site (owners only).
  if (route === "uploads/image" && method === "POST") {
    const reply = (status: number, body: unknown) => void res.writeHead(status, { ...SECURITY_HEADERS, "content-type": "application/json" }).end(JSON.stringify(body));
    const m = media();
    const kind = (f.kind ?? "").trim();
    if (!m) return reply(503, { error: "File uploads aren't set up on this server. Paste a link instead." });
    if (!isImageKind(kind)) return reply(400, { error: "Unknown kind of image." });
    const site = IMAGE_KINDS[kind].scope === "site";
    if (site && !isOwner(config, account)) return reply(403, { error: "Only the site's owners can upload this." });
    if (!(await store.underLimit(`media:image:${me.id}`, 60, 3600))) return reply(429, { error: "Too many uploads in an hour. Wait a bit and try again." });
    const t = await m.imageTicket(kind, site ? "site" : { accountId: account.id }, { name: (f.name ?? "").slice(0, 200), type: (f.type ?? "").trim().slice(0, 100), size: Number((f.size ?? "").slice(0, 20)) });
    if ("error" in t) return reply(400, t);
    // Storage costs money: a daily byte budget per workspace, on top of the hourly count.
    if (!(await store.underBudget(`media:image:bytes:${site ? "site" : account.id}`, Number(f.size), DAILY_UPLOAD_BYTES.image, 86_400))) return reply(429, { error: "This workspace has uploaded a lot of images today. Try again tomorrow." });
    await store.log(account.id, { who, tool: null, resource: "media", target: `upload ${kind}`, outcome: "applied", params: { key: t.key, bytes: Number(f.size) } });
    return reply(200, t);
  }

  // Automation > Instagram: the post scheduler and the inbox (src/dashboard/schedulerInbox.ts).
  if (route.startsWith("automation") && (await handleSchedulerInbox({ route, method, query, form: f, account, store, config, render: (status, body, headers) => html(res, status, body, headers), send: (status, type, body) => void res.writeHead(status, { ...SECURITY_HEADERS, "content-type": type }).end(body), go: (to) => redirect(res, to), fetch: deps.fetch }))) return;

  // Weekly report email and SEO alerts.
  const reported = await handleReportsRoute(route, method, raw, { store, config, mailer, account, who });
  if (reported) return "error" in reported ? home({ error: reported.error }, reported.status) : redirect(res, reported.redirect);

  if (route === "password" && method === "POST") {
    const password = f.password ?? "";
    if (password.length < MIN_PASSWORD || password.length > MAX_PASSWORD) return home({ error: `The password must be ${MIN_PASSWORD} to ${MAX_PASSWORD} characters.` }, 400);
    if (password !== (f.confirm ?? "")) return home({ error: "The two passwords don't match." }, 400);
    // A stolen session alone must not be enough to take the account over: changing a password needs the current one.
    if (me.hasPassword) {
      if (!(await store.underLimit(`password:${me.id}`, 10, 900))) return home({ error: ERRORS.limit }, 429);
      if (!(await checkPassword((f.current ?? "").slice(0, MAX_PASSWORD), await store.passwordHash(me.id)))) return home({ error: "Your current password is wrong." }, 400);
    }
    await store.setPassword(me.id, await hashPassword(password));
    const fresh = (await store.account(me.id))!;
    return redirect(res, done("password"), { "set-cookie": cookie(config, SESSION_COOKIE, makeSession(config.sessionSecret!, fresh.id, fresh.sessionVersion), SESSION_HOURS * 3600) });
  }

  if (route === "account/delete" && method === "POST") {
    if (normalEmail(f.confirm ?? "") !== me.email) return home({ error: "Type your email exactly to delete the account." }, 400);
    // An agency's clients go with its admin, and every file any of them uploaded.
    const clientIds = (await workspaces.clients(me.id)).map((c) => c.id);
    await workspaces.deleteOwnedClients(me);
    await store.deleteAccount(me.id);
    await purgeAccountMedia([me.id, ...clientIds], media(), deps.fetch as typeof fetch | undefined);
    return endSession("/login?n=deleted");
  }

  // Google Business Profile: its own Google sign-in, reviews, replies and updates (src/gbp).
  if (
    await handleBusiness({
      route, method, query, form: f, account, store, config, fetch: deps.fetch, cookies, stateCookie: STATE_COOKIE, canEdit: role !== "viewer",
      cookie: (name, value, maxAge) => cookie(config, name, value, maxAge),
      html: (status, body) => html(res, status, body),
      redirect: (to, headers) => redirect(res, to, headers ?? {}),
    })
  )
    return;

  // Branded monthly client reports (src/clientReports).
  if (
    await handleClientReports({
      route, method, query, form: f, account, me, canEdit: role !== "viewer", store, workspaces, config, mailer, fetch: deps.fetch,
      html: (status, body) => html(res, status, body),
      redirect: (to) => redirect(res, to),
      file: (body, type, name) => void res.writeHead(200, { ...SECURITY_HEADERS, "content-type": type, "content-disposition": `attachment; filename="${name}"`, "content-length": String(body.length) }).end(body),
    })
  )
    return;

  // Keyword rank tracker (src/ranks).
  if (await handleRanks({ route, method, query, form: f, account, store, http: defaultHttp(), html: (status, body) => html(res, status, body), redirect: (to) => redirect(res, to) })) return;

  // Link-in-bio editor and stats (src/linkbio).
  if (await handleBioEditor({ req, route, method, query, form: f, account, store, bio, base, html: (status, body) => html(res, status, body), redirect: (to) => redirect(res, to) })) return;

  // Automation > Instagram and Automation > Facebook (src/dashboard/automation.ts).
  if (route === "automation" || route.startsWith("automation/")) {
    const cspWithInstagramImages = SECURITY_HEADERS["content-security-policy"].replace("img-src 'self' data:", "img-src 'self' data: https://*.cdninstagram.com https://*.fbcdn.net");
    if (await handleAutomation({ res, route, method, query, f, all, account, store, config, fetch: deps.fetch, html, redirect, cspWithInstagramImages })) return;
  }

  // Insights > LinkedIn (src/linkedin/routes.ts).
  if (await handleLinkedIn({ route, method, query, account, store, config, fetch: deps.fetch, res, html: (status, body) => html(res, status, body) })) return;

  // Insights > Competitors (src/competitors/routes.ts).
  if (await handleCompetitorRoutes(route, method, f, query, { account, store, config, html: (status, body) => html(res, status, body), redirect: (to) => redirect(res, to) })) return;

  // Insights > Post conversions (src/dashboard/conversions.ts).
  if (route === "conversions") {
    const cspWithInstagramImages = SECURITY_HEADERS["content-security-policy"].replace("img-src 'self' data:", "img-src 'self' data: https://*.cdninstagram.com https://*.fbcdn.net");
    if (await handleConversions({ res, route, method, query, account, store, config, fetch: deps.fetch, html, cspWithInstagramImages })) return;
  }

  // Insights > AI visibility (src/aivis/routes.ts).
  if (await handleAiVisibilityRoutes(route, method, f, query, { account, store, all, html: (status, body) => html(res, status, body), redirect: (to) => redirect(res, to) })) return;

  // The owner's admin panel is its own app now (apps/admin, at ADMIN_APP_URL). Old /admin links take owners there;
  // anyone else gets the 404 below, as before.
  if ((route === "admin" || route.startsWith("admin/")) && method === "GET" && isOwner(config, account) && config.adminUrl) {
    const rest = route.slice("admin".length);
    const q = new URLSearchParams(query);
    q.delete("route");
    return redirect(res, `${config.adminUrl}${rest || "/"}${q.size ? `?${q}` : ""}`);
  }

  return html(res, 404, messagePage("Not found", "There's no page here.", { href: "/", label: "Go to your account" }));
}
