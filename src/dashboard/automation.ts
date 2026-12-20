import type { ServerResponse } from "node:http";
import { automationStore } from "../automation/webhook.js";
import { findPage, recentMedia, subscribePage, type MediaItem } from "../automation/messenger.js";
import { defaultConfig, isCommentTrigger, LIMITS, ruleFromForm, TRIGGER_LABEL, TRIGGERS, type Rule, type RuleConfig, type Trigger } from "../automation/rules.js";
import type { AutomationStore, Contact, Route, RuleStats, SendRow } from "../automation/store.js";
import type { DashboardConfig } from "../external/config.js";
import type { Account, ExternalStore } from "../external/store.js";
import type { FetchLike } from "../gate.js";
import { GraphClient } from "../instagram/graph.js";
import { alert, appShell, APP, esc, field, lamp, tag, when } from "./pages.js";

/**
 * The Automation > Instagram pages: turn automation on for the connected
 * Instagram account, build rules (ManyChat-style comment-to-DM and more),
 * see what they sent, who they reached and what was clicked. Plain forms, no
 * scripts: sections show and hide with CSS alone.
 */

export interface AutomationCtx {
  res: ServerResponse;
  route: string;
  method: string;
  query: URLSearchParams;
  f: Record<string, string>;
  all: (k: string) => string[];
  account: Account;
  store: ExternalStore;
  config: DashboardConfig;
  fetch?: FetchLike;
  html: (res: ServerResponse, status: number, body: string, headers?: Record<string, string>) => void;
  redirect: (res: ServerResponse, to: string) => void;
  /** The page CSP with Instagram's image hosts added to img-src (post thumbnails). */
  cspWithInstagramImages: string;
}

const BASE = "/automation/instagram";

const NOTICES: Record<string, string> = {
  on: "Automation is on for this Instagram account. Rules that are live now answer comments and messages.",
  paused: "Automation is paused. Nothing is sent until you resume it.",
  resumed: "Automation resumed.",
  off: "Automation is turned off for this Instagram account. Its rules and contacts are kept.",
  created: "Automation saved as a draft. Press Go live when it's ready.",
  saved: "Automation saved.",
  live: "Automation is live.",
  stopped: "Automation stopped.",
  deleted: "Automation deleted.",
};

const STEP_LABEL: Record<string, string> = {
  trigger: "Matched",
  public_reply: "Public reply",
  opening_dm: "Opening DM",
  opened: "Tapped the button",
  follow_gate: "Asked to follow",
  ask: "Asked for details",
  answer: "Gave details",
  link_dm: "Link DM",
  follow_up: "Follow-up",
};

const STATUS_TAG: Record<string, string> = {
  sent: `<span class="tag on">Sent</span>`,
  failed: `<span class="tag off">Failed</span>`,
  skipped: `<span class="tag">Skipped</span>`,
  queued: `<span class="tag warn">Queued</span>`,
};

const AUTO_STYLE = `<style>
.rules{display:grid;gap:14px}
.rule{border:1px solid var(--line);border-radius:var(--r-lg);background:var(--surface);padding:18px 20px;display:grid;gap:12px}
.rule-head{display:flex;flex-wrap:wrap;gap:10px;align-items:center;justify-content:space-between}
.rule-head h3{display:flex;gap:10px;align-items:center}
.flow{display:flex;flex-wrap:wrap;gap:6px;align-items:center;font-size:13px;color:var(--ink-soft)}
.flow span{background:var(--sand);border-radius:999px;padding:3px 10px;color:var(--ink)}
.flow i{font-style:normal;color:var(--ink-soft)}
.nums{display:grid;grid-template-columns:repeat(auto-fit,minmax(96px,1fr));gap:8px}
.nums div{background:var(--ground);border-radius:var(--r-sm);padding:8px 10px}
.nums b{display:block;font-size:20px;font-variant-numeric:tabular-nums}
.nums small{font-size:12px;color:var(--ink-soft)}
.actions{display:flex;flex-wrap:wrap;gap:8px}
.picker{display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:10px}
.picker a{display:grid;gap:4px;padding:14px;border:1px solid var(--line);border-radius:var(--r-md);background:var(--surface);color:var(--ink);text-decoration:none}
.picker a:hover{border-color:var(--coral)}
.picker a small{color:var(--ink-soft);font-size:13px}
.builder{display:grid;gap:18px}
.step{border:1px solid var(--line);border-radius:var(--r-lg);background:var(--surface);padding:18px 20px;display:grid;gap:12px}
.step>legend,.step>h3{font-size:16px;font-weight:800;padding:0}
.step .n{display:inline-grid;place-items:center;width:24px;height:24px;border-radius:50%;background:var(--coral);color:var(--on-coral);font-size:13px;margin-right:8px}
.choice{display:flex;flex-wrap:wrap;gap:8px}
.choice label{display:flex;gap:8px;align-items:center;border:1px solid var(--line-strong);border-radius:var(--r-sm);padding:8px 12px;font-size:14px;font-weight:600;cursor:pointer}
.choice input{width:16px;height:16px;min-height:0;margin:0;accent-color:var(--coral)}
.choice label:has(input:checked){border-color:var(--coral);background:color-mix(in srgb,var(--coral) 10%,var(--surface))}
.media{display:grid;grid-template-columns:repeat(auto-fill,minmax(120px,1fr));gap:8px}
.media label{display:grid;gap:6px;border:1px solid var(--line);border-radius:var(--r-sm);padding:6px;font-size:12px;cursor:pointer;position:relative}
.media label:has(input:checked){border-color:var(--coral);box-shadow:0 0 0 2px var(--coral)}
.media input{position:absolute;top:10px;left:10px}
.media img,.media .ph{width:100%;aspect-ratio:1;object-fit:cover;border-radius:4px;background:var(--sand);display:block}
.media span{overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;color:var(--ink-soft)}
textarea{font:inherit;font-size:15px;padding:9px 12px;border-radius:var(--r-sm);border:1px solid var(--line-strong);background:var(--surface);color:var(--ink);width:100%;min-height:84px;resize:vertical}
textarea:focus{outline:2px solid var(--coral);outline-offset:0;border-color:transparent}
.toggle{display:flex;gap:10px;align-items:center;font-weight:700;font-size:14px;cursor:pointer}
.opt{display:none;gap:12px}
.builder:has(#pm-specific:checked) .opt-media,.builder:has(#mm-keywords:checked) .opt-kw,.builder:has(#pr:checked) .opt-pr,.builder:has(#gate:checked) .opt-gate,.builder:has(#ask-email:checked) .opt-ask,.builder:has(#ask-phone:checked) .opt-ask,.builder:has(#fu:checked) .opt-fu{display:grid}
@supports not selector(:has(*)){.opt{display:grid}}
.note{font-size:13px;color:var(--ink-soft)}
.btnrow{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,2fr);gap:10px}
@media (max-width:519px){.btnrow{grid-template-columns:1fr}}
.sticky{position:sticky;bottom:0;background:var(--ground);padding:12px 0;border-top:1px solid var(--line);display:flex;flex-wrap:wrap;gap:10px}
</style>`;

const pageHead = (title: string, sub: string, right = "") =>
  `<div class="pagehead"><div><p class="small soft" style="margin:0 0 4px">Automation</p><h1>${esc(title)}</h1><p>${sub}</p></div>${right}</div>`;

function shell(c: AutomationCtx, title: string, main: string, notice?: string | null, error?: string | null): string {
  return appShell({ account: c.account, active: "automation-instagram", title: `${title} · ${APP}`, main: `${AUTO_STYLE}${main.replace("<!--alerts-->", `${alert("ok", notice)}${alert("error", error)}`)}` });
}

// ---------- Flow summary ----------

function flowOf(r: Rule): string {
  const c = r.config;
  const parts: string[] = [];
  const kw = c.match.mode === "any" ? "anything" : c.match.keywords.map((k) => `"${k}"`).join(", ");
  if (r.trigger === "comment") parts.push(`Comment ${kw} on ${c.posts.mode === "all" ? "any post" : c.posts.mode === "next" ? (c.posts.boundMediaId ? "the post it found" : "your next post") : `${c.posts.mediaIds.length} chosen post${c.posts.mediaIds.length === 1 ? "" : "s"}`}`);
  else if (r.trigger === "live_comment") parts.push(`Live comment ${kw}`);
  else if (r.trigger === "dm") parts.push(`DM ${kw}`);
  else if (r.trigger === "story_reply") parts.push(`Story reply ${kw}`);
  else parts.push("Story mention");
  if (c.publicReplies.length) parts.push(`Public reply (${c.publicReplies.length})`);
  if (isCommentTrigger(r.trigger)) parts.push("Opening DM");
  if (c.followGate.enabled) parts.push("Follow check");
  if (c.ask.field !== "none") parts.push(`Ask ${c.ask.field}`);
  parts.push(c.link.buttons.length ? `Link DM (${c.link.buttons.length} button${c.link.buttons.length === 1 ? "" : "s"})` : "Text DM");
  if (c.followUp.enabled) parts.push(`Follow-up after ${c.followUp.delayMinutes} min`);
  return `<div class="flow">${parts.map((p) => `<span>${esc(p)}</span>`).join("<i>→</i>")}</div>`;
}

function statsOf(s: RuleStats | undefined, r: Rule): string {
  const x = s ?? { triggered: 0, openings: 0, opened: 0, links: 0, clicks: 0, collected: 0, failed: 0 };
  const cells: [string, number][] = [["Matched", x.triggered]];
  if (isCommentTrigger(r.trigger)) cells.push(["Opening DMs", x.openings], ["Tapped", x.opened]);
  cells.push(["Links sent", x.links], ["Clicked", x.clicks]);
  if (r.config.ask.field !== "none") cells.push([r.config.ask.field === "email" ? "Emails" : "Phones", x.collected]);
  if (x.failed) cells.push(["Failed", x.failed]);
  return `<div class="nums">${cells.map(([k, v]) => `<div><b>${v}</b><small>${k}</small></div>`).join("")}</div>`;
}

// ---------- Pages ----------

interface Overview {
  ig: { igUserId: string; username: string; expired: boolean } | null;
  metaReady: boolean;
  route: Route | null;
  heldElsewhere: boolean;
  rules: Rule[];
  stats: Record<string, RuleStats>;
  sends: SendRow[];
  contacts: number;
  webhookReady: boolean;
}

function overviewPage(c: AutomationCtx, v: Overview, notice?: string | null, error?: string | null): string {
  const head = pageHead("Instagram", "Answer comments, DMs and story replies with a private DM and your link, like ManyChat: a public reply, an opening DM they tap, an optional follow check and email question, then the link.");
  if (!v.ig) {
    return shell(
      c,
      "Instagram automation",
      `${head}<!--alerts--><div class="empty" style="margin-top:20px">${v.metaReady ? `Connect Instagram first, under <a href="/settings#c-instagram">Settings &gt; Connections</a>.` : "Instagram isn't available on this server yet (its Meta app isn't set up)."}</div>`,
      notice,
      error,
    );
  }
  const r = v.route;
  const setupNote = v.webhookReady ? "" : `<div class="alert error" role="alert"><span>This server isn't receiving Instagram's webhooks yet: set META_WEBHOOK_VERIFY_TOKEN and DASHBOARD_URL, and add the webhook in the Meta app (see the README). Rules can be built meanwhile.</span></div>`;
  const status = !r
    ? `<div class="step"><h3>Turn on automation for @${esc(v.ig.username)}</h3>
        <p class="note">This finds the Facebook Page linked to @${esc(v.ig.username)}, keeps its Page token (encrypted) to send DMs, and turns on the Page's webhooks. Your Meta login needs the instagram_manage_messages, pages_messaging and pages_manage_metadata permissions; if it fails, reconnect Instagram after adding them.</p>
        ${v.heldElsewhere ? `<p class="note"><strong>Another Shipsar MCP account runs automation for @${esc(v.ig.username)}.</strong> Turning it on here moves it to this account only if that account no longer has @${esc(v.ig.username)} connected.</p>` : ""}
        <form method="post" action="${BASE}/setup"><button class="btn primary" type="submit"${v.ig.expired ? " disabled" : ""}>Turn on automation</button></form>${v.ig.expired ? `<p class="note">Instagram's sign-in has expired. <a href="/connect/instagram">Reconnect Instagram</a> first.</p>` : ""}</div>`
    : `<div class="keyline" style="justify-content:space-between">${lamp(r.enabled ? "on" : "warn")}<span><strong>@${esc(r.username)}</strong> · automation ${r.enabled ? "on" : "paused"}${r.subscribedAt ? "" : " · Page webhooks not confirmed"}</span>
        <span class="actions"><form method="post" action="${BASE}/pause"><input type="hidden" name="enabled" value="${r.enabled ? "0" : "1"}"><button class="btn" type="submit">${r.enabled ? "Pause all" : "Resume"}</button></form>
        <form method="post" action="${BASE}/setup"><button class="btn" type="submit">Refresh Page link</button></form>
        <form method="post" action="${BASE}/disconnect"><button class="btn danger" type="submit">Turn off</button></form></span></div>`;

  const rules = v.rules.length
    ? `<div class="rules">${v.rules
        .map(
          (x) => `<article class="rule"><div class="rule-head"><h3>${lamp(x.enabled ? "on" : "off")}${esc(x.name)}</h3>${tag(x.enabled ? "on" : "off", x.enabled ? "Live" : "Draft")}</div>
          <p class="small soft">${esc(TRIGGER_LABEL[x.trigger])} · made ${esc(when(x.createdAt))}${x.enabled && x.activatedAt ? ` · live since ${esc(when(x.activatedAt))}` : ""}</p>
          ${flowOf(x)}${statsOf(v.stats[x.id], x)}
          <div class="actions"><form method="post" action="${BASE}/rules/${esc(x.id)}/toggle"><input type="hidden" name="enabled" value="${x.enabled ? "0" : "1"}"><button class="btn${x.enabled ? "" : " primary"}" type="submit">${x.enabled ? "Stop" : "Go live"}</button></form>
          <a class="btn" href="${BASE}/rules/${esc(x.id)}">Edit</a>
          <form method="post" action="${BASE}/rules/${esc(x.id)}/delete"><button class="btn danger" type="submit">Delete</button></form></div></article>`,
        )
        .join("")}</div>`
    : `<div class="empty">No automations yet. Make one below: the usual one is "Comment a keyword, get the link in DMs".</div>`;

  const picker = `<div class="picker">${TRIGGERS.map((t) => `<a href="${BASE}/new?trigger=${t}"><strong>${esc(TRIGGER_LABEL[t])}</strong><small>${esc(TRIGGER_HELP[t])}</small></a>`).join("")}</div>`;

  const recent = v.sends.length
    ? sendsTable(v.sends.slice(0, 15))
    : `<div class="empty">Nothing sent yet. Each comment or message a rule answers shows up here.</div>`;

  return shell(
    c,
    "Instagram automation",
    `${head}<!--alerts-->${setupNote}<div class="work">
    <section class="panel"><header><h2>Status</h2><p>Automation runs for the Instagram account your tools use, picked under Settings.</p></header><div class="body">${status}</div></section>
    <section class="panel" id="rules"><header><h2>Automations</h2><p>The first live automation that matches answers; the rest are skipped for that comment or message.</p></header><div class="body">${rules}<h3 style="margin-top:12px">New automation</h3>${picker}</div></section>
    <section class="panel"><header><h2>Recent activity</h2><p>${v.contacts} ${v.contacts === 1 ? "contact" : "contacts"} so far. <a href="${BASE}/contacts">Contacts</a> · <a href="${BASE}/activity">All activity</a></p></header><div class="body">${recent}</div></section>
    <section class="panel"><header><h2>What Instagram allows</h2><p>These limits are Instagram's, not this app's.</p></header><div class="body"><ul class="note" style="margin:0;padding-left:18px;display:grid;gap:6px">
      <li>A comment gets one private reply, within 7 days (during the broadcast for Live). That's the opening DM.</li>
      <li>Anything after it waits until they tap the button or write back, and must go within 24 hours of their last message. Follow-ups outside that window are skipped.</li>
      <li>The follow check uses Instagram's own answer, which it gives only after they message you.</li>
      <li>Story mentions and replies arrive as DMs, so they can be answered at once.</li>
      <li>At most ${esc(String(LIMITS.button))} characters on a button and 3 link buttons per message. Comments past the hourly limit wait in a queue.</li></ul></div></section></div>`,
    notice,
    error,
  );
}

const TRIGGER_HELP: Record<Trigger, string> = {
  comment: "Someone comments a keyword on a post or reel; they get your link in DMs.",
  live_comment: "Someone comments during your Live; they get a DM while it's on.",
  dm: "Someone sends you a DM with a keyword.",
  story_reply: "Someone replies to your story.",
  story_mention: "Someone mentions you in their story; thank them in DMs.",
};

function sendsTable(rows: SendRow[]): string {
  return `<div class="table"><table><thead><tr><th>When</th><th>Who</th><th>Automation</th><th>Step</th><th>Result</th></tr></thead><tbody>${rows
    .map(
      (s) =>
        `<tr><td data-label="When" class="num">${esc(when(s.at))}</td><td data-label="Who">${s.username ? `@${esc(s.username)}` : s.igsid?.startsWith("c:") ? "comment" : `<span class="mono">${esc(s.igsid ?? "")}</span>`}</td><td data-label="Automation">${esc(s.ruleName ?? "deleted")}</td><td data-label="Step">${esc(STEP_LABEL[s.step] ?? s.step)}${s.detail ? `<span class="err" style="color:var(--ink-soft)">${esc(s.detail)}</span>` : ""}</td><td data-label="Result">${STATUS_TAG[s.status] ?? esc(s.status)}</td></tr>`,
    )
    .join("")}</tbody></table></div>`;
}

/** The rule builder. `form` holds what was typed when a save was refused. */
function builderPage(c: AutomationCtx, o: { trigger: Trigger; rule: Rule | null; config: RuleConfig; name: string; media: MediaItem[] | null; mediaError?: string | null; error?: string | null }): string {
  const cfg = o.config;
  const t = o.trigger;
  const action = o.rule ? `${BASE}/rules/${esc(o.rule.id)}` : `${BASE}/new`;
  const checked = (on: boolean) => (on ? " checked" : "");
  const radio = (name: string, value: string, label: string, on: boolean, id = "") => `<label><input type="radio" name="${name}" value="${value}"${id ? ` id="${id}"` : ""}${checked(on)}> ${esc(label)}</label>`;
  const area = (name: string, value: string, max: number = LIMITS.text, rows = 3) => `<textarea name="${name}" maxlength="${max}" rows="${rows}">${esc(value)}</textarea>`;
  const input = (name: string, value: string, max: number, extra = "") => `<input name="${name}" value="${esc(value)}" maxlength="${max}"${extra}>`;
  let n = 0;
  const step = (title: string, inner: string) => `<fieldset class="step"><legend><span class="n">${++n}</span>${esc(title)}</legend>${inner}</fieldset>`;

  const posts =
    t === "comment"
      ? step(
          "Which posts",
          `<div class="choice">${radio("posts_mode", "all", "Any post or reel", cfg.posts.mode === "all")}${radio("posts_mode", "specific", "Specific posts or reels", cfg.posts.mode === "specific", "pm-specific")}${radio("posts_mode", "next", "Your next post or reel", cfg.posts.mode === "next")}</div>
          <p class="note">"Next post" waits for the first post you publish after the automation goes live, then sticks to it.</p>
          <div class="opt opt-media">${
            o.media === null
              ? `<p class="note">${esc(o.mediaError ?? "Couldn't load your posts.")}</p>`
              : o.media.length
                ? `<div class="media">${o.media
                    .map(
                      (m) =>
                        `<label><input type="checkbox" name="media" value="${esc(m.id)}"${checked(cfg.posts.mediaIds.includes(m.id))}>${m.thumb ? `<img src="${esc(m.thumb)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : `<span class="ph"></span>`}<span>${esc(m.caption || (m.product === "REELS" ? "Reel" : m.type.toLowerCase() || "Post"))}</span></label>`,
                    )
                    .join("")}</div>`
                : `<p class="note">No posts yet.</p>`
          }${cfg.posts.mediaIds.filter((id) => !o.media?.some((m) => m.id === id)).map((id) => `<input type="hidden" name="media" value="${esc(id)}">`).join("")}</div>`,
        )
      : "";

  const match =
    t === "story_mention"
      ? ""
      : step(
          t === "comment" || t === "live_comment" ? "Which comments" : "Which messages",
          `<div class="choice">${radio("match_mode", "keywords", "With a keyword", cfg.match.mode === "keywords", "mm-keywords")}${radio("match_mode", "any", t === "dm" ? "Any message" : t === "story_reply" ? "Any reply" : "Any comment", cfg.match.mode === "any")}</div>
          <div class="opt opt-kw">${field("Keywords", input("keywords", cfg.match.keywords.join(", "), 1600, ` placeholder="link, price, guide"`), "separated by commas; any case, whole words")}</div>
          ${field("Never when it contains", input("exclude", cfg.match.exclude.join(", "), 1600, ` placeholder="spam, unfollow"`), "optional, separated by commas")}`,
        );

  const publicReply = isCommentTrigger(t)
    ? step(
        "Public reply",
        `<label class="toggle"><input type="checkbox" name="public_reply" value="1" id="pr"${checked(cfg.publicReplies.length > 0)}> Reply under the comment too</label>
        <div class="opt opt-pr"><p class="note">One of these is picked at random each time, so the replies don't all look the same.</p>${[0, 1, 2].map((i) => field(`Reply ${i + 1}`, input(`reply${i + 1}`, cfg.publicReplies[i] ?? "", LIMITS.publicReply))).join("")}</div>`,
      )
    : "";

  const opening = isCommentTrigger(t)
    ? step(
        "Opening DM (required)",
        `<p class="note">Instagram lets you send one private reply to a comment. When they tap its button, the conversation opens and the rest can follow. {username} becomes their @handle.</p>
        ${field("Message", area("opening_text", cfg.opening.text))}${field("Button", input("opening_button", cfg.opening.button, LIMITS.button, " required"), `up to ${LIMITS.button} characters`)}`,
      )
    : "";

  const gate = step(
    "Ask them to follow",
    `<label class="toggle"><input type="checkbox" name="gate" value="1" id="gate"${checked(cfg.followGate.enabled)}> Only send the link to followers</label>
    <div class="opt opt-gate"><p class="note">Checked with Instagram's own answer. People who don't follow get this message with a button to tap once they do (asked at most 3 times).</p>
    ${field("Message", area("gate_text", cfg.followGate.text))}${field("Button", input("gate_button", cfg.followGate.button, LIMITS.button), `up to ${LIMITS.button} characters`)}</div>`,
  );

  const ask = step(
    "Collect their email or phone",
    `<div class="choice">${radio("ask_field", "none", "Don't ask", cfg.ask.field === "none")}${radio("ask_field", "email", "Ask for email", cfg.ask.field === "email", "ask-email")}${radio("ask_field", "phone", "Ask for phone", cfg.ask.field === "phone", "ask-phone")}</div>
    <div class="opt opt-ask"><p class="note">They type it back; it's checked and saved on their contact. After two tries that don't look right, the link goes anyway.</p>${field("Question", area("ask_text", cfg.ask.text, LIMITS.text, 2))}</div>`,
  );

  const btn = (i: number) => {
    const b = cfg.link.buttons[i - 1];
    return `<div class="btnrow">${field(`Button ${i} label`, input(`btn${i}_title`, b?.title ?? "", LIMITS.button))}${field(`Button ${i} link`, `<input name="btn${i}_url" type="url" value="${esc(b?.url ?? "")}" maxlength="${LIMITS.url}" placeholder="https://">`)}</div>`;
  };
  const link = step(
    "The link DM",
    `${field("Message", area("link_text", cfg.link.text, LIMITS.text, 3))}<p class="note">Up to 3 buttons. Each opens your link through a short address here, so clicks are counted. Leave them empty to send text only.</p>${btn(1)}${btn(2)}${btn(3)}`,
  );

  const followUp = step(
    "Follow up",
    `<label class="toggle"><input type="checkbox" name="followup" value="1" id="fu"${checked(cfg.followUp.enabled)}> Send a nudge if no link was opened</label>
    <div class="opt opt-fu"><div class="fields">${field("After (minutes)", `<input name="followup_delay" type="number" min="${LIMITS.delayMin}" max="${LIMITS.delayMax}" value="${cfg.followUp.delayMinutes}">`, "10 to 1380")}</div>${field("Message", area("followup_text", cfg.followUp.text, LIMITS.text, 2))}<p class="note">It goes with the same link buttons, and only while Instagram's 24-hour window is open.</p></div>`,
  );

  const extras = step(
    "Options",
    `<label class="toggle"><input type="checkbox" name="once" value="1"${checked(cfg.oncePerUser)}> Send to each person only once</label>
    ${field("Tag new contacts", input("tag", cfg.tag, LIMITS.tag, ` placeholder="lead-ebook"`), "optional")}`,
  );

  const title = o.rule ? `Edit: ${o.rule.name}` : `New: ${TRIGGER_LABEL[t]}`;
  return shell(
    c,
    title,
    `${pageHead(title, esc(TRIGGER_HELP[t]), `<a class="btn" href="${BASE}">Back</a>`)}<!--alerts-->
    <form method="post" action="${action}" class="builder"><input type="hidden" name="trigger" value="${t}">
      <div class="step">${field("Name", input("name", o.name, LIMITS.name, ` placeholder="${esc(TRIGGER_LABEL[t])}"`))}</div>
      ${posts}${match}${publicReply}${opening}${gate}${ask}${link}${followUp}${extras}
      <div class="sticky"><button class="btn primary" type="submit" name="golive" value="1">${o.rule?.enabled ? "Save" : "Save and go live"}</button>${o.rule?.enabled ? "" : `<button class="btn" type="submit" name="golive" value="0">Save as draft</button>`}<a class="btn" href="${BASE}">Cancel</a></div>
    </form>`,
    null,
    o.error,
  );
}

function contactsPage(c: AutomationCtx, list: Contact[]): string {
  const body = list.length
    ? `<div class="table"><table><thead><tr><th>Who</th><th>Email</th><th>Phone</th><th>Follows</th><th>Tags</th><th>Last seen</th></tr></thead><tbody>${list
        .map(
          (x) =>
            `<tr><td data-label="Who">${x.username ? `@${esc(x.username)}` : `<span class="mono">${esc(x.igsid)}</span>`}</td><td data-label="Email">${esc(x.email ?? "")}</td><td data-label="Phone">${esc(x.phone ?? "")}</td><td data-label="Follows">${x.follows === null ? "" : x.follows ? "Yes" : "No"}</td><td data-label="Tags">${esc(x.tags.join(", "))}</td><td data-label="Last seen" class="num">${esc(when(x.lastSeenAt))}</td></tr>`,
        )
        .join("")}</tbody></table></div>`
    : `<div class="empty">No contacts yet. Everyone an automation answers is listed here.</div>`;
  return shell(c, "Contacts", `${pageHead("Contacts", "Everyone your Instagram automations answered, with what they shared.", `<span class="actions"><a class="btn" href="${BASE}/contacts.csv">Download CSV</a><a class="btn" href="${BASE}">Back</a></span>`)}<!--alerts--><div class="work">${body}</div>`);
}

const csvCell = (v: unknown) => {
  let s = String(v ?? "");
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; // never a formula in a spreadsheet
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

// ---------- Routes ----------

/** The public click counter for link buttons: /r/<token> redirects to the rule's link. */
export async function trackedLink(store: ExternalStore, route: string): Promise<string | null> {
  const m = /^r\/([A-Za-z0-9_-]{8,40})$/.exec(route);
  return m ? automationStore(store).click(m[1]) : null;
}

/** Handles /automation/instagram…; false when the route isn't one of these. */
export async function handleAutomation(c: AutomationCtx): Promise<boolean> {
  const { route, method, account, store, res } = c;
  if (route === "automation" && method === "GET") return void c.redirect(res, BASE), true;
  if (route !== "automation/instagram" && !route.startsWith("automation/instagram/")) return false;
  const auto = automationStore(store);
  const conn = (await store.connections(account.id)).instagram;
  const ig = conn ? { igUserId: conn.igUserId, username: conn.username, expired: Boolean(conn.expiresAt && Date.parse(conn.expiresAt) <= Date.now()) } : null;
  const sub = route.slice(BASE.length - 1).replace(/^\/+/, "");
  const notice = NOTICES[c.query.get("n") ?? ""];
  const back = (n: string) => c.redirect(res, `${BASE}?n=${n}`);
  const appSecret = c.config.meta?.appSecret ?? null;

  const overview = async (error?: string | null, status = 200) => {
    const route = ig ? await auto.route(ig.igUserId) : null;
    const mine = route && route.accountId === account.id ? route : null;
    const [rules, stats, sends, contacts] = ig ? await Promise.all([auto.rules(account.id, ig.igUserId), auto.stats(account.id, ig.igUserId), auto.recentSends(account.id, ig.igUserId, 15), auto.contacts(account.id, ig.igUserId, 5000)]) : [[], {}, [], []];
    c.html(
      res,
      status,
      overviewPage(c, { ig, metaReady: Boolean(c.config.meta), route: mine, heldElsewhere: Boolean(route && !mine), rules, stats, sends, contacts: contacts.length, webhookReady: Boolean(process.env.META_WEBHOOK_VERIFY_TOKEN && c.config.publicUrl) }, error ? null : notice, error),
    );
    return true;
  };

  if (sub === "" && method === "GET") return overview();
  if (!ig) return overview("Connect Instagram first, under Settings > Connections.", 400);

  if (sub === "setup" && method === "POST") {
    if (ig.expired || !conn) return overview("Instagram's sign-in has expired. Reconnect Instagram under Settings first.", 400);
    const user = new GraphClient(conn.token, appSecret, c.fetch);
    let page: Awaited<ReturnType<typeof findPage>>;
    try {
      page = await findPage(user, ig.igUserId);
    } catch (e) {
      return overview(`Meta didn't answer: ${(e as Error).message}`, 502);
    }
    if (!page) return overview(`No Facebook Page with a Page token was found for @${ig.username}. Reconnect Instagram and tick its Page, with the pages_messaging and pages_manage_metadata permissions.`, 400);
    let subscribed = true;
    let subscribeError: string | null = null;
    try {
      await subscribePage(new GraphClient(page.pageToken, appSecret, c.fetch), page.pageId);
    } catch (e) {
      subscribed = false;
      subscribeError = (e as Error).message;
    }
    const held = await auto.route(ig.igUserId);
    let takeOver = false;
    if (held && held.accountId !== account.id) {
      const theirs = (await store.connections(held.accountId)).instagram;
      takeOver = !theirs?.accounts.some((a) => a.id === ig.igUserId);
      if (!takeOver) return overview(`Another Shipsar MCP account already runs automation for @${ig.username}. It must turn it off there first.`, 409);
    }
    await auto.setRoute(account.id, { igUserId: ig.igUserId, username: ig.username, pageId: page.pageId, pageToken: page.pageToken, subscribed }, takeOver);
    await store.log(account.id, { who: account.email, tool: null, resource: "settings", target: `automation instagram @${ig.username}`, outcome: subscribed ? "applied" : "failed", error: subscribeError, params: { on: true } });
    if (!subscribed) return overview(`Automation is on, but Meta refused to turn on the Page's webhooks: ${subscribeError}. Check the Meta app's permissions (pages_manage_metadata), reconnect Instagram, then press Refresh Page link.`, 502);
    return back("on"), true;
  }

  const mine = async () => {
    const r = await auto.route(ig.igUserId);
    return r && r.accountId === account.id ? r : null;
  };

  if (sub === "pause" && method === "POST") {
    if (!(await mine())) return overview("Turn on automation first.", 400);
    const on = c.f.enabled === "1";
    await auto.setRouteEnabled(account.id, ig.igUserId, on);
    return back(on ? "resumed" : "paused"), true;
  }
  if (sub === "disconnect" && method === "POST") {
    await auto.removeRoute(account.id, ig.igUserId);
    await store.log(account.id, { who: account.email, tool: null, resource: "settings", target: `automation instagram @${ig.username}`, outcome: "applied", params: { on: false } });
    return back("off"), true;
  }

  const loadMedia = async (): Promise<{ media: MediaItem[] | null; mediaError: string | null }> => {
    if (!conn || ig.expired) return { media: null, mediaError: "Instagram's sign-in has expired, so your posts can't be listed. Reconnect Instagram under Settings." };
    try {
      return { media: await recentMedia(new GraphClient(conn.token, appSecret, c.fetch), ig.igUserId), mediaError: null };
    } catch (e) {
      return { media: null, mediaError: `Couldn't list your posts: ${(e as Error).message}` };
    }
  };
  const builder = async (o: { trigger: Trigger; rule: Rule | null; config: RuleConfig; name: string; error?: string | null }, status = 200) => {
    const m = o.trigger === "comment" ? await loadMedia() : { media: [], mediaError: null };
    c.html(res, status, builderPage(c, { ...o, ...m }), { "content-security-policy": c.cspWithInstagramImages });
    return true;
  };
  const get = (k: string) => c.f[k] ?? "";
  /** What was typed, kept when a save is refused, so nothing has to be typed again. */
  const typed = (t: Trigger): RuleConfig => {
    const d = defaultConfig(t);
    const btns = [1, 2, 3].map((i) => ({ title: get(`btn${i}_title`), url: get(`btn${i}_url`) })).filter((b) => b.title || b.url);
    return {
      posts: { mode: (["all", "specific", "next"].includes(get("posts_mode")) ? get("posts_mode") : "all") as RuleConfig["posts"]["mode"], mediaIds: c.all("media").slice(0, 50) },
      match: { mode: get("match_mode") === "any" ? "any" : "keywords", keywords: get("keywords").split(",").map((s) => s.trim()).filter(Boolean), exclude: get("exclude").split(",").map((s) => s.trim()).filter(Boolean) },
      publicReplies: get("public_reply") === "1" ? [get("reply1"), get("reply2"), get("reply3")] : [],
      opening: { text: get("opening_text") || d.opening.text, button: get("opening_button") },
      followGate: { enabled: get("gate") === "1", text: get("gate_text"), button: get("gate_button") },
      ask: { field: (["email", "phone"].includes(get("ask_field")) ? get("ask_field") : "none") as RuleConfig["ask"]["field"], text: get("ask_text") },
      link: { text: get("link_text"), buttons: btns },
      followUp: { enabled: get("followup") === "1", delayMinutes: Number(get("followup_delay")) || 60, text: get("followup_text") },
      oncePerUser: get("once") === "1",
      tag: get("tag"),
    };
  };

  if (sub === "new" && method === "GET") {
    const t = (TRIGGERS as string[]).includes(c.query.get("trigger") ?? "") ? (c.query.get("trigger") as Trigger) : "comment";
    return builder({ trigger: t, rule: null, config: defaultConfig(t), name: "" });
  }
  if (sub === "new" && method === "POST") {
    const parsed = ruleFromForm(get, c.all);
    const t = (TRIGGERS as string[]).includes(get("trigger")) ? (get("trigger") as Trigger) : "comment";
    if ("error" in parsed) return builder({ trigger: t, rule: null, config: typed(t), name: get("name"), error: parsed.error }, 400);
    let rule: Rule;
    try {
      rule = await auto.createRule(account.id, ig.igUserId, parsed);
    } catch (e) {
      return builder({ trigger: t, rule: null, config: parsed.config, name: parsed.name, error: (e as Error).message }, 400);
    }
    if (get("golive") === "1") await auto.setRuleEnabled(account.id, rule.id, true);
    await store.log(account.id, { who: account.email, tool: null, resource: "settings", target: `automation ${parsed.name}`, outcome: "applied", params: { made: parsed.trigger } });
    return back(get("golive") === "1" ? "live" : "created"), true;
  }

  const m = /^rules\/(rule_[A-Za-z0-9_-]{6,40})(?:\/(toggle|delete))?$/.exec(sub);
  if (m) {
    const rule = await auto.rule(account.id, m[1]);
    if (!rule || rule.igUserId !== ig.igUserId) return overview("No such automation for this Instagram account.", 404);
    if (!m[2] && method === "GET") return builder({ trigger: rule.trigger, rule, config: rule.config, name: rule.name });
    if (!m[2] && method === "POST") {
      const parsed = ruleFromForm(get, c.all);
      if ("error" in parsed) return builder({ trigger: rule.trigger, rule, config: typed(rule.trigger), name: get("name"), error: parsed.error }, 400);
      if (parsed.trigger !== rule.trigger) return builder({ trigger: rule.trigger, rule, config: parsed.config, name: parsed.name, error: "An automation's trigger can't change. Make a new one instead." }, 400);
      await auto.updateRule(account.id, rule.id, parsed);
      if (get("golive") === "1" && !rule.enabled) await auto.setRuleEnabled(account.id, rule.id, true);
      return back(get("golive") === "1" && !rule.enabled ? "live" : "saved"), true;
    }
    if (m[2] === "toggle" && method === "POST") {
      const on = c.f.enabled === "1";
      await auto.setRuleEnabled(account.id, rule.id, on);
      await store.log(account.id, { who: account.email, tool: null, resource: "settings", target: `automation ${rule.name}`, outcome: "applied", params: { live: on } });
      return back(on ? "live" : "stopped"), true;
    }
    if (m[2] === "delete" && method === "POST") {
      await auto.deleteRule(account.id, rule.id);
      await store.log(account.id, { who: account.email, tool: null, resource: "settings", target: `automation ${rule.name}`, outcome: "applied", params: { deleted: true } });
      return back("deleted"), true;
    }
  }

  if (sub === "contacts" && method === "GET") {
    c.html(res, 200, contactsPage(c, await auto.contacts(account.id, ig.igUserId, 1000)));
    return true;
  }
  if (sub === "contacts.csv" && method === "GET") {
    const rows = await auto.contacts(account.id, ig.igUserId, 5000);
    const csv = [["username", "igsid", "email", "phone", "follows", "tags", "first_seen", "last_seen"], ...rows.map((x) => [x.username, x.igsid, x.email, x.phone, x.follows === null ? "" : x.follows, x.tags.join(" "), x.firstSeenAt, x.lastSeenAt])]
      .map((r) => r.map(csvCell).join(","))
      .join("\r\n");
    res.writeHead(200, { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="instagram-contacts-${ig.username.replace(/[^\w.-]/g, "")}.csv"`, "cache-control": "no-store", "x-content-type-options": "nosniff" }).end(csv);
    return true;
  }
  if (sub === "activity" && method === "GET") {
    const rows = await auto.recentSends(account.id, ig.igUserId, 300);
    c.html(res, 200, shell(c, "Automation activity", `${pageHead("Activity", "The latest 300 steps your automations took, and why any were skipped.", `<a class="btn" href="${BASE}">Back</a>`)}<!--alerts--><div class="work">${rows.length ? sendsTable(rows) : `<div class="empty">Nothing yet.</div>`}</div>`));
    return true;
  }
  return false;
}
