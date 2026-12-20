import { dueAiVisibilityAccounts, runAiVisibility } from "../aivis/job.js";
import { AiVisibilityStore } from "../aivis/store.js";
import { runPublisher } from "../automation/publisher.js";
import { ScheduleInboxStore } from "../automation/scheduleInboxStore.js";
import { engineFor, readAutomationConfig } from "../automation/webhook.js";
import { lastMonth } from "../clientReports/collect.js";
import { sendMonthlyReports } from "../clientReports/routes.js";
import { ReportStore } from "../clientReports/store.js";
import { runDailySnapshots, type ClientFor } from "../competitors/job.js";
import { CompetitorStore } from "../competitors/store.js";
import type { DashboardConfig } from "../external/config.js";
import type { Mailer } from "../external/mail.js";
import type { ExternalStore } from "../external/store.js";
import { runDailyRanks } from "../ranks/job.js";
import { RankStore } from "../ranks/store.js";
import { dueReportAccounts, runDue } from "../reports/run.js";
import { defaultHttp, type SeoHttp } from "../seo/http.js";
import { WorkspaceStore } from "../workspaces/store.js";
import type { FanoutJob, JobMessage, OutgoingMessage, Queue } from "./qstash.js";

/**
 * What each queued job does. The schedule's call (no accountId) is the
 * dispatcher: it lists the accounts with work due and queues one piece per
 * account. A piece runs that account's work within PIECE_BUDGET_MS; if it runs
 * out of time it queues its next part, up to MAX_PARTS. Every job only does
 * work that is still due, so a retried or repeated message is harmless.
 *
 * Without a queue (a CRON_SECRET call before QStash is set up), a dispatcher
 * runs the whole job in one go, as the old crons did.
 */

/** Time a piece may start new work for; api/jobs.ts may run 60 seconds. */
export const PIECE_BUDGET_MS = 45_000;
/** Parts one account's piece may take in a day before it waits for tomorrow. */
export const MAX_PARTS = 10;
/** Seconds between one part and the next. */
const NEXT_PART_DELAY = 5;

export interface JobRunDeps {
  store: ExternalStore;
  config: DashboardConfig;
  mailer: Mailer | null;
  queue: Queue | null;
  now?: () => Date;
  http?: SeoHttp;
  /** Tests replace the Instagram client for competitor snapshots. */
  competitorClient?: ClientFor;
}

export type JobOutcome = Record<string, unknown> & { job: string };

const dayOf = (d: Date) => d.toISOString().slice(0, 10);

export async function runJob(msg: JobMessage, d: JobRunDeps): Promise<JobOutcome> {
  const now = d.now?.() ?? new Date();
  switch (msg.job) {
    case "tick": {
      // One tick at a time: an overlapping one (a slow run, a retry) does nothing.
      const lock = await d.store.takeLock("job:tick", 60);
      if (!lock) return { job: "tick", skipped: "A tick is already running." };
      try {
        const publish = await publish_(d);
        const automation = await automation_(d);
        return { job: "tick", publish, automation };
      } finally {
        await d.store.releaseLock("job:tick", lock);
      }
    }
    case "publish":
      return { job: "publish", ...(await publish_(d)) };
    case "automation":
      return { job: "automation", ...(await automation_(d)) };
    default:
      return msg.accountId ? runPiece(msg as JobMessage & { job: FanoutJob; accountId: string }, d, now) : dispatch(msg.job, d, now);
  }
}

async function publish_(d: JobRunDeps) {
  return runPublisher({ automation: new ScheduleInboxStore(d.store), store: d.store, meta: d.config.meta }, 25_000);
}

async function automation_(d: JobRunDeps) {
  const ran = await engineFor({ store: d.store, config: d.config, automation: readAutomationConfig() }).runJobs(100);
  return { ran };
}

/** The accounts with this job's work due now. */
export async function dueAccounts(job: FanoutJob, d: JobRunDeps, now: Date): Promise<string[]> {
  const ids = new Set<string>();
  if (job === "competitors") (await new CompetitorStore(d.store).dueAccounts()).forEach((id) => ids.add(id));
  if (job === "daily") {
    for (const r of await new RankStore(d.store).due()) ids.add(r.accountId);
    if (d.mailer && now.getUTCDate() <= 7) for (const s of await new ReportStore(d.store).dueSchedules(lastMonth(now), 500)) ids.add(s.accountId);
  }
  if (job === "ai-visibility") (await dueAiVisibilityAccounts(new AiVisibilityStore(d.store, () => now))).forEach((id) => ids.add(id));
  if (job === "reports") {
    const due = await dueReportAccounts({ store: d.store, config: d.config, mailer: d.mailer, now: () => now });
    [...due.weekly, ...due.alerts].forEach((id) => ids.add(id));
  }
  return [...ids];
}

async function dispatch(job: FanoutJob, d: JobRunDeps, now: Date): Promise<JobOutcome> {
  if (!d.queue) return { job, mode: "whole run", ...(await runWork(job, d, now, undefined)) };
  const day = dayOf(now);
  // AI visibility: fetching yesterday's answers is free and global, so the dispatcher does it.
  const collected = job === "ai-visibility" ? await runWork(job, d, now, undefined, "collect") : undefined;
  const accounts = await dueAccounts(job, d, now);
  const messages: OutgoingMessage[] = accounts.map((accountId) => ({ body: { job, accountId, part: 1, day }, dedupeId: `${job}-${day}-${accountId}-1` }));
  await d.queue.send(messages);
  return { job, mode: "queued", queued: messages.length, ...(collected ? { collected } : {}) };
}

async function runPiece(msg: JobMessage & { job: FanoutJob; accountId: string }, d: JobRunDeps, now: Date): Promise<JobOutcome> {
  const part = msg.part ?? 1;
  const result = await runWork(msg.job, d, now, msg.accountId);
  const unfinished = Boolean(result.unfinished);
  let next: number | null = null;
  if (unfinished && d.queue && part < MAX_PARTS) {
    next = part + 1;
    const day = msg.day ?? dayOf(now);
    await d.queue.send([{ body: { job: msg.job, accountId: msg.accountId, part: next, day }, delaySeconds: NEXT_PART_DELAY, dedupeId: `${msg.job}-${day}-${msg.accountId}-${next}` }]);
  }
  return { job: msg.job, accountId: msg.accountId, part, ...result, next_part: next };
}

/** One job's work, for every account (accountId undefined) or one. `unfinished` says time ran out with work left. */
async function runWork(job: FanoutJob, d: JobRunDeps, now: Date, accountId: string | undefined, phase?: "collect"): Promise<Record<string, unknown> & { unfinished: boolean }> {
  const started = Date.now();
  const deadline = started + PIECE_BUDGET_MS;
  const http = d.http ?? defaultHttp();
  if (job === "competitors") {
    const s = await runDailySnapshots({ external: d.store, competitors: new CompetitorStore(d.store), meta: d.config.meta, deadline, accountId, clientFor: d.competitorClient });
    return { ...s, unfinished: s.unfinished };
  }
  if (job === "daily") {
    const ranks = await runDailyRanks({ store: d.store, ranks: new RankStore(d.store), http, deadline: started + 35_000, accountId });
    const reports = await sendMonthlyReports({ store: d.store, workspaces: new WorkspaceStore(d.store), config: d.config, mailer: d.mailer, now, deadline, accountId });
    return { ranks, reports, unfinished: ranks.left > 0 };
  }
  if (job === "ai-visibility") {
    const s = await runAiVisibility({ external: d.store, store: new AiVisibilityStore(d.store, () => now), http, deadline, phase: phase ?? (accountId ? "queue" : undefined), accountId });
    return { ...s, unfinished: s.unfinished };
  }
  const s = await runDue({ store: d.store, config: d.config, mailer: d.mailer, http, now: () => now }, PIECE_BUDGET_MS, accountId);
  return { ...s, unfinished: s.left > 0 };
}
