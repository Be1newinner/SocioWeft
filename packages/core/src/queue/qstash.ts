import { Client, Receiver } from "@upstash/qstash";

/**
 * Upstash QStash: the app's scheduler and queue. QStash schedules call
 * POST <DASHBOARD_URL>/api/jobs with a small JSON body naming the job; a big
 * daily job answers by queueing one message per account back to the same
 * endpoint, so no single function call nears Vercel's time limit.
 *
 * Every message is signed by QStash; api/jobs.ts checks the signature (and
 * refuses a replayed one) before it runs anything.
 */

/** The jobs a schedule starts. "tick" publishes due posts and runs Instagram follow-ups. */
export const DISPATCH_JOBS = ["tick", "competitors", "daily", "ai-visibility", "reports"] as const;
/** Jobs that queue one piece per account. */
export const FANOUT_JOBS = ["competitors", "daily", "ai-visibility", "reports"] as const;
export const JOBS = [...DISPATCH_JOBS, "publish", "automation"] as const;

export type JobName = (typeof JOBS)[number];
export type FanoutJob = (typeof FANOUT_JOBS)[number];

export interface JobMessage {
  job: JobName;
  /** Set on a per-account piece; left out on the schedule's own call (the dispatcher). */
  accountId?: string;
  /** 1 for the first piece; a piece that runs out of time queues the next part. */
  part?: number;
  /** The UTC day the dispatcher ran (YYYY-MM-DD), so a day's pieces share one de-duplication key. */
  day?: string;
}

const ACCOUNT_ID = /^[A-Za-z0-9_-]{1,80}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Reads a job message from a request body; null if it isn't one. */
export function parseJobMessage(raw: string): JobMessage | null {
  let v: unknown;
  try {
    v = raw.trim() ? JSON.parse(raw) : {};
  } catch {
    return null;
  }
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  if (typeof o.job !== "string" || !(JOBS as readonly string[]).includes(o.job)) return null;
  const msg: JobMessage = { job: o.job as JobName };
  if (o.accountId !== undefined) {
    if (typeof o.accountId !== "string" || !ACCOUNT_ID.test(o.accountId) || !(FANOUT_JOBS as readonly string[]).includes(o.job)) return null;
    msg.accountId = o.accountId;
  }
  if (o.part !== undefined) {
    if (typeof o.part !== "number" || !Number.isInteger(o.part) || o.part < 1 || o.part > 100) return null;
    msg.part = o.part;
  }
  if (o.day !== undefined) {
    if (typeof o.day !== "string" || !DAY.test(o.day)) return null;
    msg.day = o.day;
  }
  return msg;
}

export interface QueueConfig {
  token: string;
  currentSigningKey: string;
  nextSigningKey: string;
  /** QStash's API address for the account's region (QSTASH_URL); left out, the SDK's default. */
  apiUrl?: string;
  /** Where QStash sends messages: <DASHBOARD_URL>/api/jobs. */
  jobsUrl: string;
}

/** QStash's settings, or null until all of them are set (the app then keeps using CRON_SECRET schedulers). */
export function readQueueConfig(env: NodeJS.ProcessEnv = process.env): QueueConfig | null {
  const token = env.QSTASH_TOKEN?.trim();
  const currentSigningKey = env.QSTASH_CURRENT_SIGNING_KEY?.trim();
  const nextSigningKey = env.QSTASH_NEXT_SIGNING_KEY?.trim();
  const base = env.DASHBOARD_URL?.trim().replace(/\/+$/, "");
  if (!token || !currentSigningKey || !nextSigningKey || !base) return null;
  return { token, currentSigningKey, nextSigningKey, apiUrl: env.QSTASH_URL?.trim() || undefined, jobsUrl: `${base}/api/jobs` };
}

/** True once QStash is set up, so the old CRON_SECRET endpoints step aside. */
export const qstashConfigured = (env: NodeJS.ProcessEnv = process.env): boolean => readQueueConfig(env) !== null;

export interface OutgoingMessage {
  body: JobMessage;
  /** Seconds to wait before delivery. */
  delaySeconds?: number;
  /** QStash drops a second message with the same id, so a repeated dispatch doesn't run a piece twice. */
  dedupeId?: string;
}

export interface Queue {
  send(messages: OutgoingMessage[]): Promise<void>;
}

/** QStash allows up to 100 messages in one batch call. */
const BATCH = 100;

export class QStashQueue implements Queue {
  private readonly client: Client;

  constructor(
    private readonly cfg: QueueConfig,
    client?: Client,
  ) {
    this.client = client ?? new Client({ token: cfg.token, ...(cfg.apiUrl ? { baseUrl: cfg.apiUrl } : {}) });
  }

  async send(messages: OutgoingMessage[]): Promise<void> {
    for (let i = 0; i < messages.length; i += BATCH) {
      await this.client.batchJSON(
        messages.slice(i, i + BATCH).map((m) => ({
          url: this.cfg.jobsUrl,
          body: m.body,
          retries: 2,
          ...(m.delaySeconds ? { delay: m.delaySeconds } : {}),
          ...(m.dedupeId ? { deduplicationId: m.dedupeId } : {}),
        })),
      );
    }
  }
}

/** Checks the Upstash-Signature header against the raw body and the jobs URL. */
export async function verifyQStashSignature(cfg: Pick<QueueConfig, "currentSigningKey" | "nextSigningKey" | "jobsUrl">, signature: string | null, rawBody: string, receiver?: Pick<Receiver, "verify">): Promise<boolean> {
  if (!signature || signature.length > 4096) return false;
  const r = receiver ?? new Receiver({ currentSigningKey: cfg.currentSigningKey, nextSigningKey: cfg.nextSigningKey, devMode: false });
  try {
    return await r.verify({ signature, body: rawBody, url: cfg.jobsUrl, clockTolerance: 5 });
  } catch {
    return false;
  }
}

/**
 * The old CRON_SECRET endpoints (Vercel Cron, the GitHub Actions timer) step
 * aside once QStash is set up, so a job never runs from two schedulers at once.
 * Add ?force=1 to run one by hand anyway.
 */
export function deferToQStash(url: string | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!qstashConfigured(env)) return false;
  return new URL(url ?? "/", "http://localhost").searchParams.get("force") !== "1";
}

export const DEFERRED_BODY = { ok: true, skipped: "QStash schedules run this job now (POST /api/jobs). Add ?force=1 to run it here anyway." };
