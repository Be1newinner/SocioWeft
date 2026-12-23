import type { ExternalStore } from "../external/store.js";
import type { FetchLike } from "../gate.js";
import { dmUtm, tagUrl } from "../attribution/utm.js";
import { GraphError } from "../instagram/graph.js";
import { buttonMessage, Messenger, quickReplyMessage, textMessage, type Button, type OutMessage } from "./messenger.js";
import { cleanEmail, cleanPhone, fill, matchesText, type Rule, type Trigger } from "./rules.js";
import { isFacebook, type AutomationStore, type Contact, type Route, type Step } from "./store.js";

/**
 * Runs the rules on what Instagram's webhooks report. A comment that matches
 * a rule gets the rule's public reply and a private reply (the opening DM).
 * Tapping its button is a message from them, which opens Instagram's 24-hour
 * window; only then can the follow check, the question and the link follow.
 * DM, story reply and story mention rules start inside that window already.
 *
 * A Facebook Page works the same way through Messenger, with the Page's id in
 * place of the Instagram account's (igUserId) and the Messenger id as igsid.
 */

export type IgEvent =
  | { kind: "comment"; igUserId: string; live: boolean; commentId: string; mediaId: string | null; text: string; fromId: string; fromUsername: string | null; time: number }
  | {
      kind: "message";
      igUserId: string;
      igsid: string;
      mid: string;
      text: string;
      quickReply: string | null;
      storyReply: boolean;
      storyMention: boolean;
      echo: boolean;
      time: number;
    }
  | { kind: "postback"; igUserId: string; igsid: string; mid: string; payload: string; time: number };

export interface EngineDeps {
  auto: AutomationStore;
  store: ExternalStore;
  appSecret: string | null;
  /** The app's own address, for tracked links (/r/<token>); without it, links go out as they are. */
  publicUrl: string | null;
  /** Comment flows started per Instagram account per hour; more wait in the queue. */
  hourlyLimit: number;
  fetch?: FetchLike;
  now?: () => number;
}

const DAY_MS = 86_400_000;
const WINDOW_MS = DAY_MS - 5 * 60_000;
const MAX_GATE_ASKS = 3;
const PAYLOAD = /^sw:(rule_[A-Za-z0-9_-]{6,40}):(open|followed)$/;
const RATE_CODES = new Set([4, 17, 32, 613]);

export const payloadFor = (ruleId: string, action: "open" | "followed") => `sw:${ruleId}:${action}`;

/** The events in one webhook delivery that automation acts on. */
export function parseWebhook(body: unknown): IgEvent[] {
  const b = body as {
    object?: string;
    entry?: {
      id?: string;
      time?: number;
      changes?: { field?: string; value?: { id?: string; text?: string; from?: { id?: string; username?: string; name?: string }; media?: { id?: string }; item?: string; verb?: string; comment_id?: string; post_id?: string; message?: string } }[];
      messaging?: {
        sender?: { id?: string };
        recipient?: { id?: string };
        timestamp?: number;
        message?: { mid?: string; text?: string; is_echo?: boolean; is_deleted?: boolean; quick_reply?: { payload?: string }; attachments?: { type?: string }[]; reply_to?: { story?: { id?: string } } };
        postback?: { mid?: string; payload?: string };
      }[];
    }[];
  };
  if ((b?.object !== "instagram" && b?.object !== "page") || !Array.isArray(b.entry)) return [];
  const page = b.object === "page";
  const out: IgEvent[] = [];
  for (const e of b.entry.slice(0, 100)) {
    const igUserId = String(e.id ?? "");
    if (!/^\d{1,30}$/.test(igUserId)) continue;
    for (const ch of e.changes ?? []) {
      const v = ch.value;
      if (page) {
        // A Page's feed reports posts, likes and edits too; only new comments count.
        if (ch.field !== "feed" || v?.item !== "comment" || v.verb !== "add" || !v.comment_id || !v.from?.id) continue;
        out.push({
          kind: "comment",
          igUserId,
          live: false,
          commentId: String(v.comment_id),
          mediaId: v.post_id ? String(v.post_id) : null,
          text: String(v.message ?? "").slice(0, 2200),
          fromId: String(v.from.id),
          fromUsername: v.from.name ?? null,
          time: Number(e.time ?? 0),
        });
        continue;
      }
      if ((ch.field !== "comments" && ch.field !== "live_comments") || !v?.id || !v.from?.id) continue;
      out.push({
        kind: "comment",
        igUserId,
        live: ch.field === "live_comments",
        commentId: String(v.id),
        mediaId: v.media?.id ? String(v.media.id) : null,
        text: String(v.text ?? "").slice(0, 2200),
        fromId: String(v.from.id),
        fromUsername: v.from.username ?? null,
        time: Number(e.time ?? 0),
      });
    }
    for (const m of e.messaging ?? []) {
      const sender = m.sender?.id ? String(m.sender.id) : "";
      if (!sender) continue;
      if (m.postback?.payload && m.postback.mid) {
        out.push({ kind: "postback", igUserId, igsid: sender, mid: String(m.postback.mid), payload: String(m.postback.payload), time: Number(m.timestamp ?? 0) });
      } else if (m.message?.mid && !m.message.is_deleted) {
        const msg = m.message;
        out.push({
          kind: "message",
          igUserId,
          igsid: sender,
          mid: String(msg.mid),
          text: String(msg.text ?? "").slice(0, 2000),
          quickReply: msg.quick_reply?.payload ?? null,
          storyReply: Boolean(msg.reply_to?.story),
          storyMention: (msg.attachments ?? []).some((a) => a.type === "story_mention"),
          echo: msg.is_echo === true || sender === igUserId,
          time: Number(m.timestamp ?? 0),
        });
      }
    }
  }
  return out;
}

const brief = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 300);
const rateLimited = (e: unknown) => e instanceof GraphError && (e.status === 429 || (e.code !== undefined && RATE_CODES.has(e.code)));

type Ctx = { route: Route };
const platform = (c: Ctx) => (isFacebook(c.route) ? "Facebook" : "Instagram");
/** Instagram handles take an @; Facebook names don't. */
const at = (c: Ctx) => (isFacebook(c.route) ? "" : "@");

export class Engine {
  private readonly now: () => number;
  constructor(private readonly d: EngineDeps) {
    this.now = d.now ?? Date.now;
  }

  /** Handles each event on its own: one failure never stops the rest. */
  async handle(events: IgEvent[]): Promise<void> {
    for (const ev of events) {
      try {
        await this.one(ev);
      } catch (e) {
        console.error(`Automation failed on ${ev.kind} for ${ev.igUserId}:`, e);
      }
    }
  }

  private async context(igUserId: string): Promise<{ route: Route; m: Messenger } | null> {
    const route = await this.d.auto.route(igUserId);
    if (!route || !route.enabled || !route.pageToken) return null;
    // An account the owner disabled sends nothing.
    if (await this.d.store.disabled(route.accountId)) return null;
    const conn = await this.d.store.connections(route.accountId);
    if (isFacebook(route)) {
      // Only while the Page is still connected, with its current token.
      const page = conn.facebook?.pages.find((p) => p.id === igUserId);
      return page ? { route, m: new Messenger(page.id, page.token, null, this.d.appSecret, this.d.fetch, true) } : null;
    }
    const ig = conn.instagram;
    const userToken = ig && ig.accounts.some((a) => a.id === igUserId) && (!ig.expiresAt || Date.parse(ig.expiresAt) > this.now()) ? ig.token : null;
    return { route, m: new Messenger(route.pageId, route.pageToken, userToken, this.d.appSecret, this.d.fetch) };
  }

  private async one(ev: IgEvent, retry = false): Promise<void> {
    const ctx = await this.context(ev.igUserId);
    if (!ctx) return;
    if (ev.kind === "comment") return this.comment(ctx, ev, retry);
    if (ev.kind === "postback") {
      if (!(await this.d.auto.firstTime(ev.igUserId, `p:${ev.mid}`))) return;
      const c = await this.d.auto.touchContact(ctx.route.accountId, ev.igUserId, ev.igsid, { inbound: true });
      return this.payload(ctx, c, ev.payload);
    }
    if (ev.echo) return;
    if (!(await this.d.auto.firstTime(ev.igUserId, `m:${ev.mid}`))) return;
    const c = await this.d.auto.touchContact(ctx.route.accountId, ev.igUserId, ev.igsid, { inbound: true });
    if (ev.quickReply && PAYLOAD.test(ev.quickReply)) return this.payload(ctx, c, ev.quickReply);
    if (c.state) return this.answer(ctx, c, ev.text);
    const trigger: Trigger = ev.storyMention ? "story_mention" : ev.storyReply ? "story_reply" : "dm";
    const rule = (await this.d.auto.liveRules(ev.igUserId, trigger)).find((r) => trigger === "story_mention" || matchesText(r.config.match, ev.text));
    if (!rule) return;
    await this.log(ctx, rule, c.igsid, "trigger", "sent", trigger);
    if (rule.config.oncePerUser && (await this.d.auto.sentBefore(rule.id, c.igsid, "link_dm"))) return this.log(ctx, rule, c.igsid, "link_dm", "skipped", "Already sent to this person once");
    if (rule.config.tag) await this.d.auto.updateContact(ev.igUserId, c.igsid, { addTag: rule.config.tag });
    return this.proceed(ctx, rule, c, "gate");
  }

  // ---------- Comments ----------
  private async comment(ctx: { route: Route; m: Messenger }, ev: Extract<IgEvent, { kind: "comment" }>, retry: boolean): Promise<void> {
    if (ev.fromId === ev.igUserId) return; // the account's own comments and replies
    if (!retry && !(await this.d.auto.firstTime(ev.igUserId, `c:${ev.commentId}`))) return;
    const trigger: Trigger = ev.live ? "live_comment" : "comment";
    let rule: Rule | undefined;
    for (const r of await this.d.auto.liveRules(ev.igUserId, trigger)) {
      if (!matchesText(r.config.match, ev.text)) continue;
      if (trigger === "comment" && !(await this.onPost(ctx, r, ev.mediaId))) continue;
      rule = r;
      break;
    }
    if (!rule) return;
    const { accountId } = ctx.route;
    if (!retry) {
      await this.d.auto.touchContact(accountId, ev.igUserId, ev.fromId, { username: ev.fromUsername });
      await this.log(ctx, rule, ev.fromId, "trigger", "sent", ev.text.slice(0, 120));
      if (rule.config.oncePerUser && (await this.d.auto.sentBefore(rule.id, ev.fromId, "opening_dm"))) {
        return this.log(ctx, rule, ev.fromId, "opening_dm", "skipped", "Already sent to this person once");
      }
      if (!(await this.d.store.underLimit(`igauto:${ev.igUserId}`, this.d.hourlyLimit, 3600))) {
        await this.d.auto.addJob(accountId, ev.igUserId, "event", { ev }, 10 * 60_000);
        return this.log(ctx, rule, ev.fromId, "opening_dm", "queued", `Hourly limit of ${this.d.hourlyLimit} reached; it goes out later`);
      }
    }
    if (rule.config.publicReplies.length && !(await this.d.auto.sentBefore(rule.id, `c:${ev.commentId}`, "public_reply"))) {
      const text = fill(rule.config.publicReplies[Math.floor(Math.random() * rule.config.publicReplies.length)], ev.fromUsername, at(ctx));
      try {
        await ctx.m.publicReply(ev.commentId, text);
        await this.d.auto.logSend(accountId, ev.igUserId, { ruleId: rule.id, igsid: `c:${ev.commentId}`, step: "public_reply", status: "sent", detail: text });
      } catch (e) {
        await this.d.auto.logSend(accountId, ev.igUserId, { ruleId: rule.id, igsid: `c:${ev.commentId}`, step: "public_reply", status: "failed", detail: brief(e) });
      }
    }
    const text = fill(rule.config.opening.text, ev.fromUsername, at(ctx));
    const payload = payloadFor(rule.id, "open");
    try {
      const { how, to } = await this.privateReplyWithButton(ctx.m, ev.commentId, text, rule.config.opening.button, payload);
      await this.log(ctx, rule, ev.fromId, "opening_dm", "sent", how === "button" ? null : `Sent as ${how === "text" ? "plain text" : "quick replies"}: ${platform(ctx)} refused the button`);
      // On Facebook the Messenger id may differ from the commenter's: the conversation goes on under the Messenger one.
      const person = ctx.m.facebook && to ? to : ev.fromId;
      if (person !== ev.fromId) await this.d.auto.touchContact(accountId, ev.igUserId, person, { username: ev.fromUsername });
      if (how === "text") await this.d.auto.updateContact(ev.igUserId, person, { state: { awaiting: "open", ruleId: rule.id, tries: 0 } });
      if (rule.config.tag) await this.d.auto.updateContact(ev.igUserId, person, { addTag: rule.config.tag });
    } catch (e) {
      if (rateLimited(e) && !retry) {
        await this.d.auto.addJob(accountId, ev.igUserId, "event", { ev }, 15 * 60_000);
        return this.log(ctx, rule, ev.fromId, "opening_dm", "queued", `${platform(ctx)} asked to slow down; it goes out later`);
      }
      await this.log(ctx, rule, ev.fromId, "opening_dm", "failed", brief(e));
      if (rateLimited(e)) throw e;
    }
  }

  /**
   * The button template first; Instagram's quick replies if the template is
   * refused; plain text as a last resort, where any reply opens the flow.
   */
  private async privateReplyWithButton(m: Messenger, commentId: string, text: string, label: string, payload: string): Promise<{ how: "button" | "quick_reply" | "text"; to?: string }> {
    const refusedFormat = (e: unknown) => e instanceof GraphError && !rateLimited(e) && e.code !== 10 && e.code !== 190;
    try {
      return { how: "button", to: (await m.privateReply(commentId, buttonMessage(text, [{ type: "postback", title: label, payload }]))).recipient_id };
    } catch (e) {
      if (!refusedFormat(e)) throw e;
    }
    try {
      return { how: "quick_reply", to: (await m.privateReply(commentId, quickReplyMessage(text, [{ title: label, payload }]))).recipient_id };
    } catch (e) {
      if (!refusedFormat(e)) throw e;
    }
    return { how: "text", to: (await m.privateReply(commentId, textMessage(`${text}\n\nReply to this message to get it.`))).recipient_id };
  }

  /** Whether a comment rule watches this post. A "next post" rule binds to the first post published after it went live. */
  private async onPost(ctx: { m: Messenger }, r: Rule, mediaId: string | null): Promise<boolean> {
    const p = r.config.posts;
    if (p.mode === "all") return true;
    if (!mediaId) return false;
    if (p.mode === "specific") return p.mediaIds.includes(mediaId);
    if (p.boundMediaId) return p.boundMediaId === mediaId;
    let ts: string | null = null;
    try {
      ts = await ctx.m.mediaTimestamp(mediaId);
    } catch (e) {
      console.error("Could not read the post's time:", e);
      return false;
    }
    if (!ts || !r.activatedAt || Date.parse(ts) < Date.parse(r.activatedAt)) return false;
    return this.d.auto.bindNextPost(r, mediaId);
  }

  // ---------- Buttons and answers ----------
  private async payload(ctx: { route: Route; m: Messenger }, c: Contact, payload: string): Promise<void> {
    const p = PAYLOAD.exec(payload);
    if (!p) return;
    const rule = await this.d.auto.rule(ctx.route.accountId, p[1]);
    if (!rule || !rule.enabled || rule.igUserId !== c.igUserId) return;
    if (p[2] === "open") await this.log(ctx, rule, c.igsid, "opened", "sent", null);
    return this.proceed(ctx, rule, c, "gate");
  }

  private async answer(ctx: { route: Route; m: Messenger }, c: Contact, text: string): Promise<void> {
    const st = c.state!;
    const rule = await this.d.auto.rule(ctx.route.accountId, st.ruleId);
    if (!rule || !rule.enabled) return this.d.auto.updateContact(c.igUserId, c.igsid, { state: null });
    if (st.awaiting === "open") {
      await this.d.auto.updateContact(c.igUserId, c.igsid, { state: null });
      await this.log(ctx, rule, c.igsid, "opened", "sent", null);
      return this.proceed(ctx, rule, (await this.d.auto.contact(c.igUserId, c.igsid))!, "gate");
    }
    const value = st.awaiting === "email" ? cleanEmail(text) : cleanPhone(text);
    if (value) {
      await this.d.auto.updateContact(c.igUserId, c.igsid, { state: null, ...(st.awaiting === "email" ? { email: value } : { phone: value }) });
      await this.log(ctx, rule, c.igsid, "answer", "sent", st.awaiting);
      return this.proceed(ctx, rule, (await this.d.auto.contact(c.igUserId, c.igsid))!, "link");
    }
    if (st.tries >= 1) {
      // Two tries: send the link anyway rather than keep them waiting.
      await this.d.auto.updateContact(c.igUserId, c.igsid, { state: null });
      return this.proceed(ctx, rule, c, "link");
    }
    await this.d.auto.updateContact(c.igUserId, c.igsid, { state: { ...st, tries: st.tries + 1 } });
    const again = st.awaiting === "email" ? "That doesn't look like an email address. Could you type it again, like name@example.com?" : "That doesn't look like a phone number. Could you type it again, with the country code, like +91 98765 43210?";
    await this.sendStep(ctx, rule, c, "ask", textMessage(again));
  }

  /** The steps after the conversation is open: follow check, question, link. */
  private async proceed(ctx: { route: Route; m: Messenger }, rule: Rule, c: Contact, from: "gate" | "ask" | "link"): Promise<void> {
    const cfg = rule.config;
    if (from === "gate" && cfg.followGate.enabled && !ctx.m.facebook) {
      let follows: boolean | null = null;
      try {
        const p = await ctx.m.profile(c.igsid);
        follows = p.follows;
        await this.d.auto.updateContact(c.igUserId, c.igsid, { follows: p.follows ?? undefined });
        if (p.username) await this.d.auto.touchContact(ctx.route.accountId, c.igUserId, c.igsid, { username: p.username });
      } catch (e) {
        // Can't check: don't hold the link back.
        await this.log(ctx, rule, c.igsid, "follow_gate", "failed", `Couldn't check the follow: ${brief(e)}`);
        follows = true;
      }
      if (follows === false) {
        const asked = await this.d.auto.countSent(rule.id, c.igsid, "follow_gate");
        if (asked >= MAX_GATE_ASKS) return this.log(ctx, rule, c.igsid, "follow_gate", "skipped", "Asked to follow 3 times already");
        return this.sendStep(ctx, rule, c, "follow_gate", buttonMessage(fill(cfg.followGate.text, c.username), [{ type: "postback", title: cfg.followGate.button, payload: payloadFor(rule.id, "followed") }]));
      }
    }
    const askField = cfg.ask.field;
    if (from !== "link" && askField !== "none" && !(askField === "email" ? c.email : c.phone)) {
      await this.d.auto.updateContact(c.igUserId, c.igsid, { state: { awaiting: askField, ruleId: rule.id, tries: 0 } });
      return this.sendStep(ctx, rule, c, "ask", textMessage(fill(cfg.ask.text, c.username, at(ctx))));
    }
    await this.sendStep(ctx, rule, c, "link_dm", await this.linkMessage(ctx.route, rule, c.igsid, fill(cfg.link.text, c.username, at(ctx))));
    if (cfg.followUp.enabled && cfg.link.buttons.length && !(await this.d.auto.sentBefore(rule.id, c.igsid, "follow_up"))) {
      await this.d.auto.addJob(ctx.route.accountId, c.igUserId, "follow_up", { ruleId: rule.id, igsid: c.igsid }, cfg.followUp.delayMinutes * 60_000);
    }
  }

  private async linkMessage(route: Route, rule: Rule, igsid: string, text: string): Promise<OutMessage> {
    if (!rule.config.link.buttons.length) return textMessage(text);
    const buttons: Button[] = [];
    // UTM tags let GA4 credit the post and rule (src/attribution/utm.ts); links already tagged by hand stay as they are.
    const utm = isFacebook(route) ? { ...dmUtm(rule), source: "facebook" } : dmUtm(rule);
    for (const b of rule.config.link.buttons) {
      const dest = tagUrl(b.url, utm);
      const url = this.d.publicUrl ? `${this.d.publicUrl}/r/${await this.d.auto.makeLink(route.accountId, route.igUserId, rule.id, igsid, dest)}` : dest;
      buttons.push({ type: "web_url", title: b.title, url });
    }
    return buttonMessage(text, buttons);
  }

  /** Sends one step to someone whose 24-hour window is open, and logs it. */
  private async sendStep(ctx: { route: Route; m: Messenger }, rule: Rule, c: Contact, step: Step, msg: OutMessage): Promise<void> {
    const fresh = (await this.d.auto.contact(c.igUserId, c.igsid)) ?? c;
    if (!fresh.lastInboundAt || this.now() - Date.parse(fresh.lastInboundAt) > WINDOW_MS) {
      return this.log(ctx, rule, c.igsid, step, "skipped", `Outside ${platform(ctx)}'s 24-hour window: they haven't messaged in the last day`);
    }
    try {
      await ctx.m.send(c.igsid, msg);
      await this.log(ctx, rule, c.igsid, step, "sent", null);
    } catch (e) {
      await this.log(ctx, rule, c.igsid, step, "failed", brief(e));
    }
  }

  private log(ctx: { route: Route }, rule: Rule, igsid: string, step: Step, status: "sent" | "failed" | "skipped" | "queued", detail: string | null) {
    return this.d.auto.logSend(ctx.route.accountId, ctx.route.igUserId, { ruleId: rule.id, igsid, step, status, detail });
  }

  // ---------- Jobs: follow-ups and queued comments ----------
  /** Runs due jobs (all accounts, or one Instagram account's). Returns how many ran. */
  async runJobs(limit = 25, igUserId?: string): Promise<number> {
    const jobs = await this.d.auto.claimDueJobs(limit, igUserId);
    for (const j of jobs) {
      try {
        const done = await this.job(j.igUserId, j.kind, j.payload);
        if (done || j.tries >= 5) await this.d.auto.finishJob(j.id);
      } catch (e) {
        console.error(`Automation job ${j.id} failed:`, e);
        if (j.tries >= 5) await this.d.auto.finishJob(j.id);
      }
    }
    return jobs.length;
  }

  /** True when the job is finished; false to try again later. */
  private async job(igUserId: string, kind: string, payload: Record<string, unknown>): Promise<boolean> {
    const ctx = await this.context(igUserId);
    if (!ctx) return true;
    if (kind === "event") {
      const ev = payload.ev as IgEvent;
      if (ev?.kind !== "comment" || ev.igUserId !== igUserId) return true;
      if (!(await this.d.store.underLimit(`igauto:${igUserId}`, this.d.hourlyLimit, 3600))) return false;
      await this.comment(ctx, ev, true);
      return true;
    }
    if (kind === "follow_up") {
      const rule = await this.d.auto.rule(ctx.route.accountId, String(payload.ruleId ?? ""));
      const c = await this.d.auto.contact(igUserId, String(payload.igsid ?? ""));
      if (!rule || !rule.enabled || !rule.config.followUp.enabled || !c) return true;
      if (await this.d.auto.clicked(rule.id, c.igsid)) return true;
      await this.sendStep(ctx, rule, c, "follow_up", await this.linkMessage(ctx.route, rule, c.igsid, fill(rule.config.followUp.text, c.username, at(ctx))));
      return true;
    }
    return true;
  }
}

