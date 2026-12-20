import { createHmac, timingSafeEqual } from "node:crypto";
import { cronRefusal } from "../cronAuth.js";
import type { DashboardConfig } from "../external/config.js";
import type { ExternalStore } from "../external/store.js";
import type { FetchLike } from "../gate.js";
import { Engine, parseWebhook } from "./engine.js";
import { AutomationStore } from "./store.js";

/**
 * Meta's webhook for Instagram (comments, Live comments, messages, button
 * taps), at /api/meta-webhook, and the job runner at /api/automation-cron.
 * Framework-free: the Vercel functions and the local server both call these.
 */

export interface AutomationConfig {
  /** The Verify Token typed in the Meta app's Webhooks settings (META_WEBHOOK_VERIFY_TOKEN). */
  verifyToken: string | null;
  /** The Meta app secret: signs each delivery (X-Hub-Signature-256) and the Graph calls. */
  appSecret: string | null;
  /** Bearer secret for /api/automation-cron (CRON_SECRET; Vercel Cron sends it). */
  cronSecret: string | null;
  /** Comment flows started per Instagram account per hour (IG_AUTOMATION_HOURLY_LIMIT, default 190). */
  hourlyLimit: number;
}

export function readAutomationConfig(env: NodeJS.ProcessEnv = process.env): AutomationConfig {
  const n = Number(env.IG_AUTOMATION_HOURLY_LIMIT);
  return {
    verifyToken: env.META_WEBHOOK_VERIFY_TOKEN?.trim() || null,
    appSecret: env.META_APP_SECRET?.trim() || null,
    cronSecret: env.CRON_SECRET?.trim() || null,
    hourlyLimit: Number.isFinite(n) && n >= 1 ? Math.min(Math.floor(n), 1000) : 190,
  };
}

export interface WebhookDeps {
  store: ExternalStore;
  config: DashboardConfig;
  automation: AutomationConfig;
  fetch?: FetchLike;
  now?: () => number;
}

export interface WebhookRequest {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  rawBody: string;
}

export interface WebhookResult {
  status: number;
  body: string;
  /** What's left to do after answering (Meta wants an answer quickly): the Vercel function hands it to waitUntil. */
  work?: Promise<void>;
}

const header = (h: WebhookRequest["headers"], k: string) => {
  const v = h[k] ?? h[k.toLowerCase()];
  return Array.isArray(v) ? v[0] : v;
};

const same = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

/** True when the body was signed with the app secret (sha256=<hex HMAC of the raw body>). */
export function signatureOk(rawBody: string, signature: string | undefined, appSecret: string): boolean {
  if (!signature?.startsWith("sha256=")) return false;
  return same(signature.slice(7), createHmac("sha256", appSecret).update(rawBody, "utf8").digest("hex"));
}

export const automationStore = (store: ExternalStore) => {
  const p = store.parts();
  return new AutomationStore(p.query, p.sealer, p.now);
};

export function engineFor(d: WebhookDeps): Engine {
  return new Engine({
    auto: automationStore(d.store),
    store: d.store,
    appSecret: d.automation.appSecret,
    publicUrl: d.config.publicUrl,
    hourlyLimit: d.automation.hourlyLimit,
    fetch: d.fetch,
    now: d.now,
  });
}

export async function handleMetaWebhook(req: WebhookRequest, d: WebhookDeps): Promise<WebhookResult> {
  const a = d.automation;
  if (req.method === "GET") {
    const q = new URL(req.url, "http://localhost").searchParams;
    const token = q.get("hub.verify_token") ?? "";
    const challenge = q.get("hub.challenge") ?? "";
    // Meta's challenge is a short token; echo nothing else, so this can't reflect markup.
    if (q.get("hub.mode") === "subscribe" && a.verifyToken && same(token, a.verifyToken) && /^[A-Za-z0-9_-]{1,200}$/.test(challenge)) return { status: 200, body: challenge };
    return { status: 403, body: "Forbidden" };
  }
  if (req.method !== "POST") return { status: 405, body: "Method not allowed" };
  if (!a.appSecret) return { status: 503, body: "META_APP_SECRET isn't set" };
  if (!signatureOk(req.rawBody, header(req.headers, "x-hub-signature-256"), a.appSecret)) return { status: 401, body: "Bad signature" };
  let body: unknown;
  try {
    body = JSON.parse(req.rawBody);
  } catch {
    return { status: 400, body: "Body must be JSON" };
  }
  const events = parseWebhook(body);
  if (!events.length) return { status: 200, body: "EVENT_RECEIVED" };
  const engine = engineFor(d);
  const work = (async () => {
    await engine.handle(events);
    // Follow-ups and queued comments for these accounts, so a site without a cron still runs them.
    for (const ig of new Set(events.map((e) => e.igUserId))) await engine.runJobs(10, ig);
  })().catch((e) => console.error("Automation webhook work failed:", e));
  return { status: 200, body: "EVENT_RECEIVED", work };
}

/** Runs due follow-ups and queued comments; called by a scheduler with CRON_SECRET. */
export async function handleAutomationCron(authorization: string | undefined, d: WebhookDeps): Promise<WebhookResult> {
  const refused = cronRefusal(d.automation.cronSecret, authorization, "automation job");
  if (refused) return { status: refused.status, body: JSON.stringify({ error: refused.error }) };
  const ran = await engineFor(d).runJobs(100);
  return { status: 200, body: JSON.stringify({ ran }) };
}
