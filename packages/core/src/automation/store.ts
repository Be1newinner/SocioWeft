import { randomBytes } from "node:crypto";
import type { Sealer } from "../external/store.js";
import type { Rule, RuleConfig, Trigger } from "./rules.js";

/**
 * Instagram automation's data, in the external MCP's own Postgres database
 * (tables in schema.ts). The Page token is sealed with the same key as the
 * account's connections.
 */

export interface Route {
  igUserId: string;
  accountId: string;
  username: string;
  pageId: string;
  pageToken: string;
  enabled: boolean;
  subscribedAt: string | null;
}

/** A Facebook Page's own route is keyed by the Page id (an Instagram route by the Instagram account's). */
export const isFacebook = (r: { igUserId: string; pageId: string }) => r.igUserId === r.pageId;

export interface Contact {
  igUserId: string;
  igsid: string;
  username: string | null;
  email: string | null;
  phone: string | null;
  follows: boolean | null;
  tags: string[];
  /** What the conversation waits for, e.g. their email for a rule. */
  state: ContactState | null;
  firstSeenAt: string;
  lastInboundAt: string | null;
  lastSeenAt: string;
}

/** open: the opening DM went as plain text (no button), so any reply from them opens the flow. */
export type ContactState = { awaiting: "email" | "phone" | "open"; ruleId: string; tries: number };

/** trigger: a comment or message matched; opened: they tapped the opening DM; answer: they gave their email or phone. */
export type Step = "trigger" | "public_reply" | "opening_dm" | "opened" | "follow_gate" | "ask" | "answer" | "link_dm" | "follow_up";
export type SendStatus = "sent" | "failed" | "skipped" | "queued";

export interface SendRow {
  at: string;
  ruleId: string | null;
  ruleName: string | null;
  igsid: string | null;
  username: string | null;
  step: Step;
  status: SendStatus;
  detail: string | null;
}

export interface RuleStats {
  triggered: number;
  openings: number;
  opened: number;
  links: number;
  clicks: number;
  collected: number;
  failed: number;
}

export interface Job {
  id: string;
  accountId: string;
  igUserId: string;
  kind: "follow_up" | "event";
  payload: Record<string, unknown>;
  tries: number;
}

const iso = (v: unknown): string | null => (v === null || v === undefined ? null : new Date(v as string).toISOString());

type RuleRow = { id: string; account_id: string; ig_user_id: string; name: string; kind: Trigger; enabled: boolean; config: string; created_at: unknown; updated_at: unknown; activated_at: unknown };
const toRule = (r: RuleRow): Rule => ({
  id: r.id,
  accountId: r.account_id,
  igUserId: r.ig_user_id,
  name: r.name,
  trigger: r.kind,
  enabled: r.enabled === true,
  config: JSON.parse(r.config) as RuleConfig,
  createdAt: iso(r.created_at)!,
  updatedAt: iso(r.updated_at)!,
  activatedAt: iso(r.activated_at),
});

type ContactRow = {
  ig_user_id: string;
  igsid: string;
  username: string | null;
  email: string | null;
  phone: string | null;
  follows: boolean | null;
  tags: string;
  state: string | null;
  first_seen_at: unknown;
  last_inbound_at: unknown;
  last_seen_at: unknown;
};
const toContact = (r: ContactRow): Contact => ({
  igUserId: r.ig_user_id,
  igsid: r.igsid,
  username: r.username,
  email: r.email,
  phone: r.phone,
  follows: r.follows === null || r.follows === undefined ? null : r.follows === true,
  tags: JSON.parse(r.tags || "[]") as string[],
  state: r.state ? (JSON.parse(r.state) as ContactState) : null,
  firstSeenAt: iso(r.first_seen_at)!,
  lastInboundAt: iso(r.last_inbound_at),
  lastSeenAt: iso(r.last_seen_at)!,
});

export type Query = <R = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<R[]>;

export class AutomationStore {
  /** `query` runs after the tables exist (ExternalStore creates them, these included: see schema.ts). */
  constructor(
    private readonly query: Query,
    private readonly sealer: Sealer,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private q<R = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<R[]> {
    return this.query<R>(sql, params);
  }

  private at = (plusMs = 0) => new Date(this.now().getTime() + plusMs).toISOString();

  // ---------- Routes: which account an Instagram account's webhooks belong to ----------
  async route(igUserId: string): Promise<Route | null> {
    const [r] = await this.q<{ ig_user_id: string; account_id: string; username: string; page_id: string; sealed: string; enabled: boolean; subscribed_at: unknown }>(
      `SELECT * FROM mcpx_ig_routes WHERE ig_user_id = $1`,
      [igUserId],
    );
    if (!r) return null;
    let pageToken = "";
    try {
      pageToken = this.sealer.open(r.sealed);
    } catch (e) {
      console.error(`Could not open the Page token of Instagram ${igUserId}:`, e);
    }
    return { igUserId: r.ig_user_id, accountId: r.account_id, username: r.username, pageId: r.page_id, pageToken, enabled: r.enabled === true, subscribedAt: iso(r.subscribed_at) };
  }

  /** Points an Instagram account's webhooks at this account. False when another account already holds it. */
  async setRoute(accountId: string, r: { igUserId: string; username: string; pageId: string; pageToken: string; subscribed: boolean }, takeOver = false): Promise<boolean> {
    const held = await this.route(r.igUserId);
    if (held && held.accountId !== accountId && !takeOver) return false;
    const sealed = this.sealer.seal(r.pageToken);
    if (held) {
      await this.q(`UPDATE mcpx_ig_routes SET account_id = $2, username = $3, page_id = $4, sealed = $5, enabled = true, subscribed_at = $6, updated_at = $7 WHERE ig_user_id = $1`, [
        r.igUserId,
        accountId,
        r.username,
        r.pageId,
        sealed,
        r.subscribed ? this.at() : null,
        this.at(),
      ]);
    } else {
      await this.q(`INSERT INTO mcpx_ig_routes (ig_user_id, account_id, username, page_id, sealed, enabled, subscribed_at, updated_at) VALUES ($1, $2, $3, $4, $5, true, $6, $7)`, [
        r.igUserId,
        accountId,
        r.username,
        r.pageId,
        sealed,
        r.subscribed ? this.at() : null,
        this.at(),
      ]);
    }
    return true;
  }

  async setRouteEnabled(accountId: string, igUserId: string, enabled: boolean): Promise<boolean> {
    const rows = await this.q<{ ig_user_id: string }>(`UPDATE mcpx_ig_routes SET enabled = $3, updated_at = $4 WHERE ig_user_id = $1 AND account_id = $2 RETURNING ig_user_id`, [igUserId, accountId, enabled, this.at()]);
    return rows.length > 0;
  }

  async removeRoute(accountId: string, igUserId: string): Promise<void> {
    await this.q(`DELETE FROM mcpx_ig_routes WHERE ig_user_id = $1 AND account_id = $2`, [igUserId, accountId]);
  }

  // ---------- Rules ----------
  async rules(accountId: string, igUserId: string): Promise<Rule[]> {
    return (await this.q<RuleRow>(`SELECT * FROM mcpx_ig_rules WHERE account_id = $1 AND ig_user_id = $2 ORDER BY created_at DESC`, [accountId, igUserId])).map(toRule);
  }

  async rule(accountId: string, id: string): Promise<Rule | null> {
    const [r] = await this.q<RuleRow>(`SELECT * FROM mcpx_ig_rules WHERE id = $1 AND account_id = $2`, [id, accountId]);
    return r ? toRule(r) : null;
  }

  /** The live rules of an Instagram account for one trigger, oldest first (the first match wins). */
  async liveRules(igUserId: string, trigger: Trigger): Promise<Rule[]> {
    return (await this.q<RuleRow>(`SELECT * FROM mcpx_ig_rules WHERE ig_user_id = $1 AND kind = $2 AND enabled = true ORDER BY created_at ASC`, [igUserId, trigger])).map(toRule);
  }

  async createRule(accountId: string, igUserId: string, r: { name: string; trigger: Trigger; config: RuleConfig }): Promise<Rule> {
    const [{ n }] = await this.q<{ n: number }>(`SELECT count(*)::int AS n FROM mcpx_ig_rules WHERE account_id = $1`, [accountId]);
    if (Number(n) >= 100) throw new Error("An account can have at most 100 automations. Delete some first.");
    const id = `rule_${randomBytes(9).toString("base64url")}`;
    const at = this.at();
    const [row] = await this.q<RuleRow>(
      `INSERT INTO mcpx_ig_rules (id, account_id, ig_user_id, name, kind, enabled, config, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, false, $6, $7, $7) RETURNING *`,
      [id, accountId, igUserId, r.name, r.trigger, JSON.stringify(r.config), at],
    );
    return toRule(row);
  }

  async updateRule(accountId: string, id: string, r: { name: string; trigger: Trigger; config: RuleConfig }): Promise<boolean> {
    const old = await this.rule(accountId, id);
    if (!old) return false;
    // A "next post" rule stays bound to the post it found, unless the post choice changed.
    if (old.config.posts.mode === "next" && r.config.posts.mode === "next" && old.config.posts.boundMediaId) r.config.posts.boundMediaId = old.config.posts.boundMediaId;
    await this.q(`UPDATE mcpx_ig_rules SET name = $3, kind = $4, config = $5, updated_at = $6 WHERE id = $1 AND account_id = $2`, [id, accountId, r.name, r.trigger, JSON.stringify(r.config), this.at()]);
    return true;
  }

  async setRuleEnabled(accountId: string, id: string, enabled: boolean): Promise<boolean> {
    const old = await this.rule(accountId, id);
    if (!old) return false;
    // Going live again starts a new wait for the "next" post.
    const config = enabled && !old.enabled && old.config.posts.mode === "next" ? { ...old.config, posts: { ...old.config.posts, boundMediaId: undefined } } : old.config;
    await this.q(`UPDATE mcpx_ig_rules SET enabled = $3, activated_at = $4, config = $5, updated_at = $4 WHERE id = $1 AND account_id = $2`, [id, accountId, enabled, this.at(), JSON.stringify(config)]);
    return true;
  }

  /** Binds a "next post" rule to a post; only the first caller wins. */
  async bindNextPost(rule: Rule, mediaId: string): Promise<boolean> {
    const fresh = await this.rule(rule.accountId, rule.id);
    if (!fresh || fresh.config.posts.boundMediaId) return fresh?.config.posts.boundMediaId === mediaId;
    const config = { ...fresh.config, posts: { ...fresh.config.posts, boundMediaId: mediaId } };
    await this.q(`UPDATE mcpx_ig_rules SET config = $3 WHERE id = $1 AND account_id = $2`, [rule.id, rule.accountId, JSON.stringify(config)]);
    return true;
  }

  async deleteRule(accountId: string, id: string): Promise<boolean> {
    return (await this.q<{ id: string }>(`DELETE FROM mcpx_ig_rules WHERE id = $1 AND account_id = $2 RETURNING id`, [id, accountId])).length > 0;
  }

  // ---------- Idempotency ----------
  /** True the first time an event is seen for an Instagram account; false for a repeat (Meta retries). */
  async firstTime(igUserId: string, key: string): Promise<boolean> {
    const rows = await this.q<{ event_key: string }>(`INSERT INTO mcpx_ig_events (ig_user_id, event_key, at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING event_key`, [
      igUserId,
      key.slice(0, 200),
      this.at(),
    ]);
    if (Math.random() < 0.02) await this.q(`DELETE FROM mcpx_ig_events WHERE at < $1`, [this.at(-30 * 86_400_000)]);
    return rows.length > 0;
  }

  // ---------- Contacts ----------
  async contact(igUserId: string, igsid: string): Promise<Contact | null> {
    const [r] = await this.q<ContactRow>(`SELECT * FROM mcpx_ig_contacts WHERE ig_user_id = $1 AND igsid = $2`, [igUserId, igsid]);
    return r ? toContact(r) : null;
  }

  /** Records that someone interacted. `inbound` marks a message from them, which opens Instagram's 24-hour window. */
  async touchContact(accountId: string, igUserId: string, igsid: string, opts: { username?: string | null; inbound?: boolean } = {}): Promise<Contact> {
    const at = this.at();
    const old = await this.contact(igUserId, igsid);
    if (!old) {
      await this.q(
        `INSERT INTO mcpx_ig_contacts (ig_user_id, igsid, account_id, username, tags, first_seen_at, last_inbound_at, last_seen_at) VALUES ($1, $2, $3, $4, '[]', $5, $6, $5) ON CONFLICT DO NOTHING`,
        [igUserId, igsid, accountId, opts.username ?? null, at, opts.inbound ? at : null],
      );
    } else {
      await this.q(
        `UPDATE mcpx_ig_contacts SET account_id = $3, username = COALESCE($4, username), last_seen_at = $5, last_inbound_at = ${opts.inbound ? "$5" : "last_inbound_at"} WHERE ig_user_id = $1 AND igsid = $2`,
        [igUserId, igsid, accountId, opts.username ?? null, at],
      );
    }
    return (await this.contact(igUserId, igsid))!;
  }

  async updateContact(igUserId: string, igsid: string, patch: { email?: string; phone?: string; follows?: boolean; state?: ContactState | null; addTag?: string }): Promise<void> {
    const c = await this.contact(igUserId, igsid);
    if (!c) return;
    const tags = patch.addTag && !c.tags.includes(patch.addTag) ? [...c.tags, patch.addTag].slice(-50) : c.tags;
    await this.q(`UPDATE mcpx_ig_contacts SET email = $3, phone = $4, follows = $5, state = $6, tags = $7 WHERE ig_user_id = $1 AND igsid = $2`, [
      igUserId,
      igsid,
      patch.email ?? c.email,
      patch.phone ?? c.phone,
      patch.follows ?? c.follows,
      patch.state === undefined ? (c.state ? JSON.stringify(c.state) : null) : patch.state ? JSON.stringify(patch.state) : null,
      JSON.stringify(tags),
    ]);
  }

  async contacts(accountId: string, igUserId: string, limit = 500): Promise<Contact[]> {
    return (
      await this.q<ContactRow>(`SELECT * FROM mcpx_ig_contacts WHERE account_id = $1 AND ig_user_id = $2 ORDER BY last_seen_at DESC LIMIT ${Math.max(1, Math.min(5000, Math.floor(limit)))}`, [
        accountId,
        igUserId,
      ])
    ).map(toContact);
  }

  // ---------- Sends ----------
  async logSend(accountId: string, igUserId: string, e: { ruleId: string | null; igsid: string | null; step: Step; status: SendStatus; detail?: string | null }): Promise<void> {
    await this.q(`INSERT INTO mcpx_ig_sends (account_id, ig_user_id, rule_id, igsid, step, status, detail, at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`, [
      accountId,
      igUserId,
      e.ruleId,
      e.igsid,
      e.step,
      e.status,
      e.detail ? e.detail.slice(0, 500) : null,
      this.at(),
    ]);
    if (Math.random() < 0.02) {
      const [cut] = await this.q<{ id: string }>(`SELECT id FROM mcpx_ig_sends WHERE account_id = $1 ORDER BY id DESC OFFSET 20000 LIMIT 1`, [accountId]);
      if (cut) await this.q(`DELETE FROM mcpx_ig_sends WHERE account_id = $1 AND id <= $2`, [accountId, cut.id]);
    }
  }

  /** True when this rule already sent this step to this person. */
  async sentBefore(ruleId: string, igsid: string, step: Step): Promise<boolean> {
    return (await this.q(`SELECT 1 FROM mcpx_ig_sends WHERE rule_id = $1 AND igsid = $2 AND step = $3 AND status = 'sent' LIMIT 1`, [ruleId, igsid, step])).length > 0;
  }

  async countSent(ruleId: string, igsid: string, step: Step): Promise<number> {
    const [r] = await this.q<{ n: number }>(`SELECT count(*)::int AS n FROM mcpx_ig_sends WHERE rule_id = $1 AND igsid = $2 AND step = $3 AND status = 'sent'`, [ruleId, igsid, step]);
    return Number(r?.n ?? 0);
  }

  async recentSends(accountId: string, igUserId: string, limit = 100): Promise<SendRow[]> {
    const rows = await this.q<{ at: unknown; rule_id: string | null; name: string | null; igsid: string | null; username: string | null; step: Step; status: SendStatus; detail: string | null }>(
      `SELECT s.at, s.rule_id, r.name, s.igsid, c.username, s.step, s.status, s.detail FROM mcpx_ig_sends s
       LEFT JOIN mcpx_ig_rules r ON r.id = s.rule_id
       LEFT JOIN mcpx_ig_contacts c ON c.ig_user_id = s.ig_user_id AND c.igsid = s.igsid
       WHERE s.account_id = $1 AND s.ig_user_id = $2 ORDER BY s.id DESC LIMIT ${Math.max(1, Math.min(500, Math.floor(limit)))}`,
      [accountId, igUserId],
    );
    return rows.map((r) => ({ at: iso(r.at)!, ruleId: r.rule_id, ruleName: r.name, igsid: r.igsid, username: r.username, step: r.step, status: r.status, detail: r.detail }));
  }

  /** Per rule: how often it triggered, sent and was clicked. */
  async stats(accountId: string, igUserId: string): Promise<Record<string, RuleStats>> {
    const out: Record<string, RuleStats> = {};
    const get = (id: string) => (out[id] ??= { triggered: 0, openings: 0, opened: 0, links: 0, clicks: 0, collected: 0, failed: 0 });
    const sends = await this.q<{ rule_id: string; step: Step; status: SendStatus; n: number }>(
      `SELECT rule_id, step, status, count(*)::int AS n FROM mcpx_ig_sends WHERE account_id = $1 AND ig_user_id = $2 AND rule_id IS NOT NULL GROUP BY rule_id, step, status`,
      [accountId, igUserId],
    );
    for (const s of sends) {
      const r = get(s.rule_id);
      const n = Number(s.n);
      if (s.status === "failed") r.failed += n;
      if (s.step === "trigger") r.triggered += n;
      if (s.status !== "sent") continue;
      if (s.step === "opening_dm") r.openings += n;
      if (s.step === "opened") r.opened += n;
      if (s.step === "link_dm") r.links += n;
      if (s.step === "answer") r.collected += n;
    }
    const clicks = await this.q<{ rule_id: string; n: number }>(
      `SELECT rule_id, count(*)::int AS n FROM mcpx_ig_links WHERE account_id = $1 AND ig_user_id = $2 AND clicks > 0 GROUP BY rule_id`,
      [accountId, igUserId],
    );
    for (const c of clicks) get(c.rule_id).clicks += Number(c.n);
    return out;
  }

  // ---------- Tracked links ----------
  async makeLink(accountId: string, igUserId: string, ruleId: string, igsid: string, url: string): Promise<string> {
    const token = randomBytes(12).toString("base64url");
    await this.q(`INSERT INTO mcpx_ig_links (token, account_id, ig_user_id, rule_id, igsid, url, clicks, created_at) VALUES ($1, $2, $3, $4, $5, $6, 0, $7)`, [
      token,
      accountId,
      igUserId,
      ruleId,
      igsid,
      url,
      this.at(),
    ]);
    return token;
  }

  /** Counts a click and gives the address to send them to. */
  async click(token: string): Promise<string | null> {
    if (!/^[A-Za-z0-9_-]{8,40}$/.test(token)) return null;
    const rows = await this.q<{ url: string }>(`UPDATE mcpx_ig_links SET clicks = clicks + 1, clicked_at = COALESCE(clicked_at, $2) WHERE token = $1 RETURNING url`, [token, this.at()]);
    return rows[0]?.url ?? null;
  }

  async clicked(ruleId: string, igsid: string): Promise<boolean> {
    return (await this.q(`SELECT 1 FROM mcpx_ig_links WHERE rule_id = $1 AND igsid = $2 AND clicks > 0 LIMIT 1`, [ruleId, igsid])).length > 0;
  }

  // ---------- Jobs ----------
  async addJob(accountId: string, igUserId: string, kind: Job["kind"], payload: Record<string, unknown>, inMs: number): Promise<void> {
    await this.q(`INSERT INTO mcpx_ig_jobs (account_id, ig_user_id, kind, payload, due_at, tries) VALUES ($1, $2, $3, $4, $5, 0)`, [accountId, igUserId, kind, JSON.stringify(payload), this.at(inMs)]);
  }

  /**
   * Claims up to `limit` due jobs. Each claim pushes the job's due time ten
   * minutes on, so two runs at once never take the same job, and a run that
   * dies leaves it to be retried.
   */
  async claimDueJobs(limit = 25, igUserId?: string): Promise<Job[]> {
    const due = await this.q<{ id: string; due_at: unknown }>(
      `SELECT id, due_at FROM mcpx_ig_jobs WHERE done_at IS NULL AND due_at <= $1 ${igUserId ? "AND ig_user_id = $2" : ""} ORDER BY due_at ASC LIMIT ${Math.max(1, Math.min(200, limit))}`,
      igUserId ? [this.at(), igUserId] : [this.at()],
    );
    const out: Job[] = [];
    for (const d of due) {
      const [j] = await this.q<{ id: string; account_id: string; ig_user_id: string; kind: Job["kind"]; payload: string; tries: number }>(
        `UPDATE mcpx_ig_jobs SET due_at = $3, tries = tries + 1 WHERE id = $1 AND due_at = $2 AND done_at IS NULL RETURNING id, account_id, ig_user_id, kind, payload, tries`,
        [d.id, iso(d.due_at), this.at(10 * 60_000)],
      );
      if (j) out.push({ id: String(j.id), accountId: j.account_id, igUserId: j.ig_user_id, kind: j.kind, payload: JSON.parse(j.payload) as Record<string, unknown>, tries: Number(j.tries) });
    }
    return out;
  }

  async finishJob(id: string): Promise<void> {
    await this.q(`UPDATE mcpx_ig_jobs SET done_at = $2 WHERE id = $1`, [id, this.at()]);
  }

  /** Puts a job back for later (e.g. the hourly limit is reached). */
  async deferJob(id: string, inMs: number): Promise<void> {
    await this.q(`UPDATE mcpx_ig_jobs SET due_at = $2 WHERE id = $1`, [id, this.at(inMs)]);
  }
}
