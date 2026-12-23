import { randomBytes, timingSafeEqual } from "node:crypto";
import { uploadsOn } from "../media/storage.js";
import { imageUploadField } from "../media/uploadScript.js";
import { alert, APP, appShell, esc, field, when } from "../dashboard/pages.js";
import type { DashboardConfig } from "../external/config.js";
import type { Account, Connections, ExternalStore } from "../external/store.js";
import type { FetchLike } from "../gate.js";
import { cleanLinkUrl } from "../linkbio/rules.js";
import {
  createPost,
  CTA_TYPES,
  deletePost,
  deleteReply,
  gbpAuthUrl,
  gbpClientFor,
  gbpConnect,
  listLocations,
  listPosts,
  listReviews,
  performance,
  POST_ID,
  replyReview,
  REVIEW_ID,
  type CtaType,
  type GbpClient,
  type LocalPost,
  type Review,
} from "./api.js";

/**
 * Business Profile in the dashboard (/business): connect it (its own Google
 * sign-in), pick the location, read and answer reviews, and post updates.
 * Pressing Reply or Post here is the person's own decision, so it acts at
 * once; Claude's tools for the same default to a dry run.
 */

export interface GbpRouteDeps {
  route: string;
  method: string;
  query: URLSearchParams;
  form: Record<string, string>;
  account: Account;
  store: ExternalStore;
  config: DashboardConfig;
  fetch?: FetchLike;
  cookies: Record<string, string>;
  /** Makes a Set-Cookie value with the app's cookie settings. */
  cookie: (name: string, value: string, maxAgeSeconds: number) => string;
  stateCookie: string;
  /** False for a viewer: connecting changes the workspace. */
  canEdit: boolean;
  html: (status: number, body: string) => void;
  redirect: (to: string, headers?: Record<string, string | string[]>) => void;
}

export const MAX_REPLY = 4000;
export const MAX_POST = 1500;

const NOTICES: Record<string, string> = {
  connected: "Business Profile connected. Pick the location to manage.",
  "connected-no-list": "Business Profile connected, but Google didn't give its locations yet. The reason is below.",
  location: "Location saved.",
  refreshed: "Location list refreshed.",
  removed: "Business Profile disconnected.",
  replied: "Reply posted. It shows on Google under the review.",
  unreplied: "Reply deleted.",
  posted: "Update posted. Google may take a few minutes to show it.",
  unposted: "Update deleted.",
};

const stars = (n: number | null) => (n ? `${"★".repeat(n)}${"☆".repeat(5 - n)}` : "No rating");

/** Clean text for Google: control characters out, at most `max` characters. */
const cleanText = (s: string, max: number) => s.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").trim().slice(0, max);

interface PageData {
  ready: boolean;
  gbp: Connections["gbp"];
  reviews?: { average_rating: number | null; total: number | null; reviews: Review[] };
  posts?: LocalPost[];
  perf?: { metric: string; total: number }[];
  problem?: string;
}

const PERF_NAMES: Record<string, string> = {
  BUSINESS_IMPRESSIONS_MOBILE_SEARCH: "Seen in Search on phones",
  BUSINESS_IMPRESSIONS_DESKTOP_SEARCH: "Seen in Search on computers",
  BUSINESS_IMPRESSIONS_MOBILE_MAPS: "Seen in Maps on phones",
  BUSINESS_IMPRESSIONS_DESKTOP_MAPS: "Seen in Maps on computers",
  WEBSITE_CLICKS: "Website clicks",
  CALL_CLICKS: "Calls",
  BUSINESS_DIRECTION_REQUESTS: "Direction requests",
  BUSINESS_CONVERSATIONS: "Messages",
  BUSINESS_BOOKINGS: "Bookings",
};

function businessPage(account: Account, d: PageData, notice?: string | null, error?: string | null): string {
  const g = d.gbp;
  let body: string;
  if (!d.ready) {
    body = `<div class="empty">Business Profile needs the app's Google sign-in set up on this server (GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET and DASHBOARD_URL).</div>`;
  } else if (!g) {
    body = `<section class="panel"><header><h2>Connect Business Profile</h2><p>A separate Google sign-in with only the Business Profile permission, so your Search Console and Analytics connection stays read-only.</p></header>
      <div class="body"><p class="small soft">Sign in with a Google account that manages the business on Google. Replies and updates you send here appear publicly on Google.</p><div><a class="btn primary" href="/connect/gbp">Connect Business Profile</a></div></div></section>`;
  } else {
    const loc = g.locations.find((l) => l.name === g.location);
    const picker = `<form method="post" action="/business/location"><div class="fields">${field(
      "Location",
      `<select name="location">${g.locations.length ? g.locations.map((l) => `<option value="${esc(l.name)}"${l.name === g.location ? " selected" : ""}>${esc(l.title)}${l.address ? ` (${esc(l.address)})` : ""}</option>`).join("") : `<option value="">No locations found</option>`}</select>`,
    )}<button class="btn" type="submit">Use this location</button></div></form>
      <div class="row" style="display:flex;gap:8px;flex-wrap:wrap"><form method="post" action="/business/refresh"><button class="btn" type="submit">Refresh list</button></form><form method="post" action="/business/disconnect"><button class="btn danger" type="submit">Disconnect</button></form></div>`;
    // Not twice when the request itself just failed with it.
    const problem = d.problem ?? (g.locationsProblem !== error ? g.locationsProblem : undefined);
    const top = `<section class="panel" id="location"><header><h2>Location</h2><p>Connected ${esc(when(g.connectedAt))}. ${loc ? `Managing ${esc(loc.title)}.` : "Pick a location to manage."}</p></header><div class="body">${picker}${problem ? alert("error", problem) : ""}</div></section>`;
    if (!loc) body = top;
    else {
      const perf = d.perf?.length
        ? `<section class="panel" id="performance"><header><h2>Last 28 days</h2><p>How people found and contacted the business on Google.</p></header><div class="body"><div class="kpis" style="display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:10px">${d.perf
            .map((m) => `<div class="kpi" style="border:1px solid var(--line);border-radius:var(--r-md);background:var(--surface);padding:12px 14px"><b style="display:block;font-size:22px">${m.total.toLocaleString("en-US")}</b><span class="small soft">${esc(PERF_NAMES[m.metric] ?? m.metric)}</span></div>`)
            .join("")}</div></div></section>`
        : "";
      const r = d.reviews;
      const reviews = r
        ? `<section class="panel" id="reviews"><header><h2>Reviews</h2><p>${r.average_rating !== null ? `${r.average_rating.toFixed(1)} stars from ${r.total ?? 0} reviews. ` : ""}Newest first. Your reply shows publicly under the review.</p></header>
          <div class="body">${
            r.reviews.length
              ? `<div class="bays">${r.reviews
                  .map(
                    (x) => `<div class="bay" id="r-${esc(x.id)}"><div class="bay-head"><div><h3>${esc(x.reviewer)}</h3><span class="small soft">${esc(stars(x.stars))} · ${esc(when(x.updatedAt))}</span></div>${x.reply ? `<span class="tag on">Replied</span>` : `<span class="tag warn">No reply</span>`}</div>
                ${x.comment ? `<p style="white-space:pre-line">${esc(x.comment)}</p>` : `<p class="soft">A rating with no text.</p>`}
                ${x.reply ? `<div class="keyline small"><span class="soft">Your reply</span><span style="white-space:pre-line">${esc(x.reply.comment)}</span></div>` : ""}
                <form method="post" action="/business/reply"><input type="hidden" name="review" value="${esc(x.id)}"><div class="fields">${field(x.reply ? "Change the reply" : "Reply", `<textarea name="comment" rows="2" required maxlength="${MAX_REPLY}" style="font:inherit;padding:9px 12px;border-radius:var(--r-sm);border:1px solid var(--line-strong);background:var(--surface);color:var(--ink);width:100%">${esc(x.reply?.comment ?? "")}</textarea>`)}<button class="btn primary" type="submit">${x.reply ? "Update reply" : "Post reply"}</button></div></form>
                ${x.reply ? `<form method="post" action="/business/reply/delete"><input type="hidden" name="review" value="${esc(x.id)}"><button class="btn danger" type="submit">Delete reply</button></form>` : ""}</div>`,
                  )
                  .join("")}</div>`
              : `<div class="empty">No reviews yet.</div>`
          }</div></section>`
        : "";
      const posts = d.posts
        ? `<section class="panel" id="posts"><header><h2>Updates</h2><p>Posts on the business's Google profile ("What's new"). They show publicly on Search and Maps.</p></header>
          <div class="body"><form method="post" action="/business/post" style="display:grid;gap:12px">${field("Update", `<textarea name="summary" rows="3" required maxlength="${MAX_POST}" style="font:inherit;padding:9px 12px;border-radius:var(--r-sm);border:1px solid var(--line-strong);background:var(--surface);color:var(--ink);width:100%"></textarea>`, `up to ${MAX_POST} characters`)}
            <div class="fields">${field("Button", `<select name="cta"><option value="">No button</option>${CTA_TYPES.map((t) => `<option value="${t}">${esc(t.replace(/_/g, " ").toLowerCase())}</option>`).join("")}</select>`)}${field("Button link", `<input name="url" type="url" maxlength="2000" placeholder="https://www.yoursite.com/offer">`, "not needed for Call")}</div>
            ${field("Photo address", `<input name="photo" type="url" maxlength="2000" placeholder="https://…/photo.jpg">`, "optional; a public https JPG or PNG Google can download")}
            ${uploadsOn() ? imageUploadField("gbp-photo", "photo") : ""}
            <div><button class="btn primary" type="submit">Post update</button></div></form>
          ${
            d.posts.length
              ? `<div class="table"><table><thead><tr><th>Update</th><th>State</th><th>Posted</th><th><span class="sr">Delete</span></th></tr></thead><tbody>${d.posts
                  .map(
                    (p) =>
                      `<tr><td data-label="Update" style="white-space:pre-line">${esc(p.summary.slice(0, 300))}${p.callToAction ? `<span class="small soft" style="display:block">Button: ${esc(p.callToAction.type.toLowerCase().replace(/_/g, " "))}</span>` : ""}</td><td data-label="State">${esc(p.state ?? "")}</td><td data-label="Posted" class="num">${esc(when(p.createdAt))}</td><td class="wide"><form method="post" action="/business/post/delete"><input type="hidden" name="post" value="${esc(p.id)}"><button class="btn danger" type="submit">Delete</button></form></td></tr>`,
                  )
                  .join("")}</tbody></table></div>`
              : `<div class="empty">No updates yet.</div>`
          }</div></section>`
        : "";
      body = top + perf + reviews + posts;
    }
  }
  return appShell({
    account,
    active: "business",
    title: `Business Profile · ${APP}`,
    main: `<div class="pagehead"><div><h1>Business Profile</h1><p>Reviews, replies and updates for the business on Google Search and Maps.</p></div></div>${alert("ok", notice)}${alert("error", error)}<div class="work">${body}</div>`,
  });
}

/** Answers /business/* and /connect/gbp*; false for any other route. */
export async function handleBusiness(d: GbpRouteDeps): Promise<boolean> {
  const { route, method, form: f, account, store, config } = d;
  if (route !== "business" && !route.startsWith("business/") && route !== "connect/gbp" && route !== "connect/gbp/callback") return false;
  const ready = Boolean(config.google && config.publicUrl);
  const who = account.email;
  const gbp = (await store.connections(account.id)).gbp;
  const client = gbpClientFor(gbp, config, d.fetch);
  const log = (target: string, params: Record<string, unknown>, outcome: "applied" | "failed" = "applied", error?: string) =>
    store.log(account.id, { who, tool: null, resource: "business-profile", target, outcome, params, error: error ?? null });
  const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));

  const show = async (status: number, error?: string | null) => {
    const data: PageData = { ready, gbp };
    if (client && gbp?.location) {
      const end = new Date(Date.now() - 2 * 86_400_000).toISOString().slice(0, 10);
      const start = new Date(Date.now() - 29 * 86_400_000).toISOString().slice(0, 10);
      const [rv, ps, pf] = await Promise.allSettled([listReviews(client, gbp.location, { pageSize: 20 }), listPosts(client, gbp.location), performance(client, gbp.location, start, end)]);
      if (rv.status === "fulfilled") data.reviews = rv.value;
      if (ps.status === "fulfilled") data.posts = ps.value;
      if (pf.status === "fulfilled") data.perf = pf.value.map(({ metric, total }) => ({ metric, total }));
      const failed = [rv, ps, pf].find((x) => x.status === "rejected") as PromiseRejectedResult | undefined;
      if (failed) data.problem = msg(failed.reason);
    }
    d.html(status, businessPage(account, data, NOTICES[d.query.get("n") ?? ""], error));
    return true;
  };

  if (route === "business" && method === "GET") return show(200);

  if ((route === "connect/gbp" || route === "connect/gbp/callback") && !d.canEdit) return show(403, "You're a viewer here, so you can't connect services.");
  if (route === "connect/gbp" && method === "GET") {
    if (!ready) return show(400, "Business Profile isn't set up on this server.");
    const state = randomBytes(24).toString("base64url");
    d.redirect(gbpAuthUrl(config, state), { "set-cookie": d.cookie(d.stateCookie, `gbp.${state}`, 600) });
    return true;
  }

  if (route === "connect/gbp/callback" && method === "GET") {
    const got = `gbp.${d.query.get("state") ?? ""}`;
    const want = d.cookies[d.stateCookie] ?? "";
    if (!ready || got.length !== want.length || !want.startsWith("gbp.") || !timingSafeEqual(Buffer.from(got), Buffer.from(want))) return show(400, "The Business Profile connection expired or came from somewhere else. Try again.");
    if (d.query.get("error")) return show(400, "Business Profile wasn't connected: the sign-in was cancelled.");
    try {
      const refreshToken = await gbpConnect(config, d.query.get("code") ?? "", d.fetch);
      const c = gbpClientFor({ refreshToken }, config, d.fetch)!;
      // The sign-in is good even when Google won't list locations (an unapproved project), so keep it, with the reason.
      let locationsProblem: string | undefined;
      const locations = await listLocations(c).catch((e) => {
        locationsProblem = `Google didn't list the locations: ${msg(e)}`;
        return [];
      });
      await store.setConnection(account.id, "gbp", { refreshToken, connectedAt: new Date().toISOString(), locations, locationsProblem, ...(locations.length === 1 ? { location: locations[0].name } : {}) });
      await log("connection gbp", { locations: locations.length, ...(locationsProblem ? { problem: locationsProblem } : {}) });
      d.redirect(`/business?n=${locationsProblem ? "connected-no-list" : "connected"}`, { "set-cookie": d.cookie(d.stateCookie, "", 0) });
      return true;
    } catch (e) {
      console.error("Business Profile connect failed:", e);
      return show(400, `Business Profile wasn't connected: ${msg(e)}`);
    }
  }

  if (method !== "POST") return false;
  if (!gbp || !client) return show(400, "Connect Business Profile first.");

  if (route === "business/disconnect") {
    await store.removeConnection(account.id, "gbp");
    await log("connection gbp", { removed: true });
    d.redirect("/business?n=removed");
    return true;
  }
  if (route === "business/refresh") {
    try {
      const locations = await listLocations(client);
      await store.setConnection(account.id, "gbp", { ...gbp, locations, locationsProblem: undefined, location: locations.some((l) => l.name === gbp.location) ? gbp.location : undefined });
    } catch (e) {
      const locationsProblem = `Google didn't list the locations: ${msg(e)}`;
      await store.setConnection(account.id, "gbp", { ...gbp, locationsProblem });
      return show(502, locationsProblem);
    }
    d.redirect("/business?n=refreshed");
    return true;
  }
  if (route === "business/location") {
    const pick = gbp.locations.find((l) => l.name === f.location);
    if (!pick) return show(400, "Pick one of the locations listed.");
    await store.setConnection(account.id, "gbp", { ...gbp, location: pick.name });
    await log("connection gbp", { location: pick.title });
    d.redirect("/business?n=location");
    return true;
  }

  const location = gbp.location;
  if (!location) return show(400, "Pick a location first.");
  const act = async (target: string, params: Record<string, unknown>, run: (c: GbpClient) => Promise<unknown>, done: string) => {
    if (!(await store.underLimit(`gbp:write:${account.id}`, 60, 3600))) return show(429, "Too many changes in an hour. Wait a bit and try again.");
    try {
      await run(client);
    } catch (e) {
      await log(target, params, "failed", msg(e));
      return show(502, msg(e));
    }
    await log(target, params);
    d.redirect(`/business?n=${done}`);
    return true;
  };

  if (route === "business/reply") {
    const review = (f.review ?? "").slice(0, 200);
    const comment = cleanText(f.comment ?? "", MAX_REPLY);
    if (!REVIEW_ID.test(review)) return show(400, "No such review.");
    if (!comment) return show(400, "Write the reply first.");
    return act(`review ${review}`, { reply: comment.slice(0, 200) }, (c) => replyReview(c, location, review, comment), "replied");
  }
  if (route === "business/reply/delete") {
    const review = (f.review ?? "").slice(0, 200);
    if (!REVIEW_ID.test(review)) return show(400, "No such review.");
    return act(`review ${review}`, { reply_deleted: true }, (c) => deleteReply(c, location, review), "unreplied");
  }
  if (route === "business/post") {
    const summary = cleanText(f.summary ?? "", MAX_POST);
    if (!summary) return show(400, "Write the update first.");
    const type = CTA_TYPES.includes(f.cta as CtaType) ? (f.cta as CtaType) : null;
    const url = f.url?.trim() ? cleanLinkUrl(f.url) : null;
    if (type && type !== "CALL" && !url) return show(400, "Add the button's link, a full http(s) address.");
    const photo = f.photo?.trim() ? cleanLinkUrl(f.photo) : null;
    if (f.photo?.trim() && (!photo || !photo.startsWith("https://"))) return show(400, "The photo must be a public https address.");
    return act("update", { summary: summary.slice(0, 200), cta: type }, (c) => createPost(c, location, { summary, ...(type ? { cta: { type, ...(url ? { url } : {}) } } : {}), ...(photo ? { photoUrl: photo } : {}) }), "posted");
  }
  if (route === "business/post/delete") {
    const post = (f.post ?? "").slice(0, 200);
    if (!POST_ID.test(post)) return show(400, "No such update.");
    return act(`update ${post}`, { deleted: true }, (c) => deletePost(c, location, post), "unposted");
  }
  return false;
}
