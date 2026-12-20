import type { DashboardConfig } from "../external/config.js";
import type { Mailer } from "../external/mail.js";
import type { Connections, ExternalStore } from "../external/store.js";
import { defaultHttp, type SeoHttp } from "../seo/http.js";
import { checkAlerts } from "./alerts.js";
import { collectWeekly, sourcesFor, type ReportSources } from "./collect.js";
import { alertEmail, reportEmail } from "./email.js";
import { unsubscribeFor } from "./unsubscribe.js";
import { WorkspaceStore } from "../workspaces/store.js";

/**
 * The scheduled job (api/cron/reports.ts, once a day): sends the weekly
 * reports that are due and runs each account's SEO checks, a few accounts at
 * a time, and stops starting new ones before the function's time runs out.
 * An account that isn't reached today is first in line tomorrow. Every send
 * and failure goes in that account's activity log.
 */

export interface JobDeps {
  store: ExternalStore;
  config: DashboardConfig;
  mailer: Mailer | null;
  http?: SeoHttp;
  now?: () => Date;
  /** Builds an account's sources from its connections (tests replace it). */
  sources?: (c: Connections) => ReportSources;
}

export const WHO = "Reports & alerts";
/** A report counts as sent for the week once this long has passed since the last one. */
const WEEKLY_GAP_MS = 5 * 86_400_000;
/** Days after the chosen weekday on which a report that wasn't sent yet still goes. */
export const CATCH_UP_DAYS = 2;

/** True on the chosen weekday (UTC) and the CATCH_UP_DAYS after it. */
export function weeklyDue(weekday: number, now: Date): boolean {
  return (now.getUTCDay() - weekday + 7) % 7 <= CATCH_UP_DAYS;
}
/** Alerts are checked about once a day. */
const ALERTS_GAP_MS = 20 * 3_600_000;
const PARALLEL = 3;

const message = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 500);

function sources(d: JobDeps, c: Connections): ReportSources {
  return d.sources ? d.sources(c) : sourcesFor(c, d.config);
}

/** Where an account's mail goes: its own address, or for an agency's client workspace the agency admin's. */
async function mailTo(d: JobDeps, accountId: string): Promise<string | null> {
  return (await new WorkspaceStore(d.store).contactEmails(accountId))[0] ?? null;
}

export type SendResult = { ok: true } | { ok: false; error: string };

/** Builds and emails one account's weekly report to its own address. */
export async function sendWeeklyReport(d: JobDeps, accountId: string, opts: { manual?: boolean } = {}): Promise<SendResult> {
  const now = d.now?.() ?? new Date();
  const account = await d.store.account(accountId);
  if (!account?.verified) return { ok: false, error: "The account isn't confirmed." };
  const target = opts.manual ? "weekly report (sent by hand)" : "weekly report";
  const fail = async (error: string): Promise<SendResult> => {
    await d.store.log(accountId, { who: WHO, tool: null, resource: "reports", target, outcome: "failed", error });
    return { ok: false, error };
  };
  if (!d.mailer) return fail("Email isn't set up on this server (SMTP), so reports can't be sent.");
  const to = await mailTo(d, accountId);
  if (!to) return fail("No email address to send this workspace's report to.");
  try {
    const report = await collectWeekly(sources(d, await d.store.connections(accountId)), now);
    if (report.sections.every((s) => s.problem)) return fail("Nothing to report yet: connect Google or Instagram first.");
    const unsub = unsubscribeFor(d.config, { accountId, kind: "weekly", email: "" });
    const mail = reportEmail(report, d.config.publicUrl, unsub?.url);
    await d.mailer.send(to, mail.subject, mail.text, unsub ? { headers: unsub.headers } : undefined);
    const missing = report.sections.filter((s) => s.problem).map((s) => s.title);
    await d.store.log(accountId, { who: WHO, tool: null, resource: "reports", target, outcome: "applied", params: { to, ...(missing.length ? { left_out: missing } : {}) } });
    return { ok: true };
  } catch (e) {
    return fail(message(e));
  }
}

/** Runs one account's SEO checks and emails it only the alerts that are new. */
export async function runAccountAlerts(d: JobDeps, accountId: string, skipSlow = false): Promise<{ sent: number; error?: string }> {
  const now = d.now?.() ?? new Date();
  const account = await d.store.account(accountId);
  if (!account?.verified) return { sent: 0, error: "The account isn't confirmed." };
  const row = await d.store.reports(accountId);
  const c = await d.store.connections(accountId);
  const s = sources(d, c);
  const result = await checkAlerts(row.settings, row.state, { ...s, http: d.http ?? defaultHttp(), pagespeedKey: c.pagespeed?.apiKey }, now, skipSlow);
  const problems = result.problems.length ? result.problems.join(" | ").slice(0, 900) : null;
  if (!result.alerts.length) {
    await d.store.saveAlertState(accountId, result.state);
    await d.store.log(accountId, { who: WHO, tool: null, resource: "reports", target: "SEO checks", outcome: problems ? "failed" : "read", params: { alerts: 0 }, error: problems });
    return { sent: 0, error: problems ?? undefined };
  }
  if (!d.mailer) {
    // Keep the old state, so these alerts go out once email works.
    await d.store.saveAlertState(accountId, row.state);
    await d.store.log(accountId, { who: WHO, tool: null, resource: "reports", target: "SEO alerts", outcome: "failed", error: "Email isn't set up on this server (SMTP), so alerts can't be sent." });
    return { sent: 0, error: "no mailer" };
  }
  const site = s.site ? new URL(s.site).hostname : "your website";
  const unsub = unsubscribeFor(d.config, { accountId, kind: "alerts", email: "" });
  const mail = alertEmail(site, result.alerts, d.config.publicUrl, unsub?.url);
  const to = await mailTo(d, accountId);
  try {
    if (!to) throw new Error("No email address to send this workspace's alerts to.");
    await d.mailer.send(to, mail.subject, mail.text, unsub ? { headers: unsub.headers } : undefined);
  } catch (e) {
    // The old state is kept, so the same alerts are tried again at the next check.
    await d.store.saveAlertState(accountId, row.state);
    await d.store.log(accountId, { who: WHO, tool: null, resource: "reports", target: "SEO alerts", outcome: "failed", error: message(e) });
    return { sent: 0, error: message(e) };
  }
  await d.store.saveAlertState(accountId, result.state);
  await d.store.log(accountId, {
    who: WHO,
    tool: null,
    resource: "reports",
    target: "SEO alerts",
    outcome: "applied",
    params: { to, alerts: result.alerts.length, kinds: [...new Set(result.alerts.map((a) => a.kind))] },
    error: problems,
  });
  return { sent: result.alerts.length };
}

export interface RunSummary {
  reports: { sent: number; failed: number };
  alerts: { checked: number; sent: number; failed: number };
  /** Accounts still due when the time ran out; they go first next run. */
  left: number;
}

/** Runs `work` over `items`, a few at a time, starting nothing new once `stop()` says so. Returns how many were not started. */
async function pool<T>(items: T[], stop: () => boolean, work: (item: T) => Promise<void>): Promise<number> {
  let next = 0;
  const lane = async () => {
    while (next < items.length && !stop()) await work(items[next++]);
  };
  await Promise.all(Array.from({ length: Math.min(PARALLEL, items.length) }, lane));
  return items.length - next;
}

/** The accounts with a weekly report or SEO checks due now (the queue makes one piece per account). */
export async function dueReportAccounts(d: JobDeps, accountId?: string): Promise<{ weekly: string[]; alerts: string[] }> {
  const now = d.now?.() ?? new Date();
  const weekly: string[] = [];
  for (const id of await d.store.dueReports("weekly", new Date(now.getTime() - WEEKLY_GAP_MS), 1000)) {
    if (accountId && id !== accountId) continue;
    if (weeklyDue((await d.store.reports(id)).settings.weekly.weekday, now)) weekly.push(id);
  }
  const alerts = (await d.store.dueReports("alerts", new Date(now.getTime() - ALERTS_GAP_MS), 1000)).filter((id) => !accountId || id === accountId);
  return { weekly, alerts };
}

/**
 * One run of the job. `budgetMs` is how long it may keep starting accounts;
 * PageSpeed (10 to 40 seconds a page) is left out for accounts started near the end.
 */
export async function runDue(d: JobDeps, budgetMs: number, /** Only this account (one queued piece). */ accountId?: string): Promise<RunSummary> {
  const started = Date.now();
  const left = () => budgetMs - (Date.now() - started);
  const summary: RunSummary = { reports: { sent: 0, failed: 0 }, alerts: { checked: 0, sent: 0, failed: 0 }, left: 0 };

  // Weekly reports: due on the account's chosen day (UTC), once a week. A report a run
  // couldn't reach (out of time, or a missed run) is still sent on the next CATCH_UP_DAYS days;
  // the 5-day gap since the last send stops it going twice.
  const { weekly: dueWeekly, alerts: dueAlerts } = await dueReportAccounts(d, accountId);
  summary.left += await pool(dueWeekly, () => left() <= 0, async (id) => {
    const r = await sendWeeklyReport(d, id);
    // Stamped either way, so a failing account doesn't block the others or retry all day.
    await d.store.markReportSent(id);
    if (r.ok) summary.reports.sent++;
    else summary.reports.failed++;
  });

  summary.left += await pool(dueAlerts, () => left() <= 0, async (id) => {
    try {
      const r = await runAccountAlerts(d, id, left() < 70_000);
      summary.alerts.checked++;
      summary.alerts.sent += r.sent;
      if (r.error) summary.alerts.failed++;
    } catch (e) {
      summary.alerts.failed++;
      await d.store.saveAlertState(id, (await d.store.reports(id)).state).catch(() => undefined);
      await d.store.log(id, { who: WHO, tool: null, resource: "reports", target: "SEO checks", outcome: "failed", error: message(e) });
    }
  });
  return summary;
}
