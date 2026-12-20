import { cleanDomain, MARKETS, roundCost } from "../dataforseo/client.js";
import type { Connections, ExternalStore } from "../external/store.js";
import type { SeoHttp } from "../seo/http.js";
import { estimate, fetchEngine, queueEngine, TRACK_ENGINES, type Creds } from "./engines.js";
import { scoreAnswer, type Tracked } from "./score.js";
import { isDue, type AiVisibilityStore, type PendingCheck, type Settings } from "./store.js";

/**
 * The daily AI visibility job, in two steps:
 *
 * 1. Collect: fetches the answers queued on earlier runs (free: DataForSEO
 *    charged when they were queued) and scores them.
 * 2. Queue: for every account with tracking on whose check is due, queues
 *    each saved prompt on each chosen engine (paid), unless the account's
 *    DataForSEO or website is missing or its monthly cap would be passed.
 *
 * Answers take up to 45 minutes, so a day's check is scored on the next run,
 * or sooner when someone opens the page or asks Claude (both collect too).
 * Each account is claimed for the day before anything is queued, so two runs
 * at once never pay twice.
 */

export interface JobDeps {
  external: ExternalStore;
  store: AiVisibilityStore;
  http: SeoHttp;
  /** Stop starting new work after this time (ms since epoch). */
  deadline: number;
  clock?: () => number;
  /**
   * With the queue the job runs in pieces: "collect" fetches the answers that are
   * ready (free) and lists nothing else; "queue" checks accounts without collecting.
   * Left out, it does both, as one run.
   */
  phase?: "collect" | "queue";
  /** Only this account (one queued piece). */
  accountId?: string;
}

/** The accounts whose AI visibility checks are due today. */
export async function dueAiVisibilityAccounts(store: AiVisibilityStore): Promise<string[]> {
  const today = store.today();
  return (await store.candidates(today, 2000)).filter((s) => isDue(s.lastQueuedDay, s.everyDays, today)).map((s) => s.accountId);
}

export interface JobSummary {
  collected: number;
  still_pending: number;
  accounts_checked: number;
  queued: number;
  skipped: { account_id: string; why: string }[];
  cost_usd: number;
  unfinished: boolean;
}

const credsOf = (c: Connections): Creds | null => (c.dataforseo?.login && c.dataforseo.password ? { login: c.dataforseo.login, password: c.dataforseo.password } : null);

/** What the account tracks: its site, brand names and competitors. Null without a website. */
export function trackedOf(c: Connections, s: Settings): Tracked | null {
  if (!c.site?.url) return null;
  let domain: string;
  try {
    domain = cleanDomain(c.site.url);
  } catch {
    return null;
  }
  return { domain, brandNames: s.brandNames, competitors: s.competitors };
}

export const NO_DATAFORSEO = "DataForSEO isn't connected. On the settings page, Connections > DataForSEO, enter the API login and password.";
export const NO_SITE = "Set your website first, on the settings page (Your website).";

/** Fetches and scores queued answers (all accounts, or one). Free. */
export async function collect(d: Omit<JobDeps, "store"> & { store: AiVisibilityStore }, opts: { accountId?: string; limit?: number } = {}): Promise<{ collected: number; pending: number }> {
  const clock = d.clock ?? Date.now;
  const list = await d.store.pending(opts.limit ?? 200, opts.accountId);
  const byAccount = new Map<string, PendingCheck[]>();
  for (const p of list) byAccount.set(p.accountId, [...(byAccount.get(p.accountId) ?? []), p]);
  let collected = 0;
  let pending = 0;
  for (const [accountId, checks] of byAccount) {
    if (clock() >= d.deadline) {
      pending += checks.length;
      continue;
    }
    const connections = await d.external.connections(accountId);
    const creds = credsOf(connections);
    const settings = await d.store.settings(accountId);
    const tracked = trackedOf(connections, settings);
    for (let i = 0; i < checks.length; i += 10) {
      const batch = checks.slice(i, i + 10);
      if (clock() >= d.deadline) {
        pending += checks.length - i;
        break;
      }
      await Promise.all(
        batch.map(async (p) => {
          if (!creds) return d.store.failed(p, "DataForSEO was disconnected before this answer was fetched.", true);
          if (!tracked) return d.store.failed(p, "The website was removed before this answer was fetched.", true);
          try {
            const r = await fetchEngine(d.http, creds, p.engine, p.taskId);
            if (r.status === "pending") {
              pending++;
              return;
            }
            if (r.status === "error") return d.store.failed(p, `DataForSEO couldn't answer: ${r.error}`, true);
            await d.store.finish(p.id, scoreAnswer(r.answer, tracked));
            collected++;
          } catch (e) {
            pending++;
            await d.store.failed(p, e instanceof Error ? e.message : String(e));
          }
        }),
      );
    }
  }
  return { collected, pending };
}

/**
 * Queues one account's check for today. Returns what was queued and spent,
 * or why nothing was. `force` (Check now) still checks at most once a day.
 */
export async function queueAccount(d: Omit<JobDeps, "deadline">, settings: Settings, force = false): Promise<{ queued: number; cost: number; why?: string }> {
  const { store, external, http } = d;
  const today = store.today();
  if (!force && !isDue(settings.lastQueuedDay, settings.everyDays, today)) return { queued: 0, cost: 0, why: "Not due yet." };
  if (settings.lastQueuedDay === today) return { queued: 0, cost: 0, why: "Already checked today." };
  const connections = await external.connections(settings.accountId);
  const creds = credsOf(connections);
  if (!creds) {
    await store.setError(settings.accountId, NO_DATAFORSEO);
    return { queued: 0, cost: 0, why: NO_DATAFORSEO };
  }
  if (!trackedOf(connections, settings)) {
    await store.setError(settings.accountId, NO_SITE);
    return { queued: 0, cost: 0, why: NO_SITE };
  }
  const prompts = await store.prompts(settings.accountId);
  if (!prompts.length) return { queued: 0, cost: 0, why: "No prompts saved." };
  const est = estimate(prompts.length, settings.engines, settings.everyDays);
  if (settings.monthlyCapUsd !== null) {
    const spent = await store.monthSpend(settings.accountId, today);
    if (spent + est.per_check_usd > settings.monthlyCapUsd + 1e-9) {
      const why = `This month's cap of $${settings.monthlyCapUsd.toFixed(2)} would be passed ($${spent.toFixed(4)} spent, a check costs about $${est.per_check_usd}). Checks start again next month, or raise the cap.`;
      await store.setError(settings.accountId, why);
      return { queued: 0, cost: 0, why };
    }
  }
  if (!(await store.claim(settings.accountId, today, settings.lastQueuedDay))) return { queued: 0, cost: 0, why: "Another run is checking this account." };

  const location = MARKETS[settings.market].location_code;
  let queued = 0;
  let cost = 0;
  const errors: string[] = [];
  // A timeout or dropped connection may come after DataForSEO accepted (and charged for) the tasks.
  let maybeCharged = false;
  for (const engine of settings.engines) {
    try {
      const r = await queueEngine(
        http,
        creds,
        engine,
        prompts.map((p) => ({ keyword: p.text, location_code: location, language_code: "en", tag: "socioweft-aivis" })),
      );
      const ok = r.tasks.filter((t) => t.task_id).length;
      const each = ok ? r.cost / ok : 0;
      cost += r.cost;
      for (let i = 0; i < prompts.length; i++) {
        const t = r.tasks[i] ?? { task_id: null, error: "No task in DataForSEO's answer." };
        await store.addCheck({ accountId: settings.accountId, promptId: prompts[i].id, engine, day: today, taskId: t.task_id, costUsd: t.task_id ? each : 0, error: t.error });
        if (t.task_id) queued++;
      }
    } catch (e) {
      if (uncertainFailure(e)) maybeCharged = true;
      errors.push(`${TRACK_ENGINES[engine].label}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  // Only a definite refusal frees the day for another try; after a timeout the tasks may be
  // paid for already, and trying again would pay twice.
  if (!queued && !maybeCharged) await store.unclaim(settings.accountId, today, settings.lastQueuedDay);
  if (maybeCharged) errors.push("DataForSEO didn't answer in time, so it may have charged for these checks; they aren't tried again today.");
  await store.setError(settings.accountId, errors.length ? errors.join(" ") : null);
  await external
    .log(settings.accountId, {
      who: force ? "AI visibility (check now)" : "AI visibility (daily)",
      tool: null,
      resource: "dataforseo",
      target: `${prompts.length} prompt(s) × ${settings.engines.length} engine(s)`,
      outcome: queued ? "read" : "failed",
      params: { queued, cost_usd: roundCost(cost), engines: settings.engines },
      ...(errors.length ? { error: errors.join(" ").slice(0, 500) } : {}),
    })
    .catch((e) => console.error("Could not log the AI visibility check:", e));
  return { queued, cost: roundCost(cost), ...(queued ? {} : { why: errors.join(" ") || "Nothing was queued." }) };
}

export async function runAiVisibility(d: JobDeps): Promise<JobSummary> {
  const clock = d.clock ?? Date.now;
  const summary: JobSummary = { collected: 0, still_pending: 0, accounts_checked: 0, queued: 0, skipped: [], cost_usd: 0, unfinished: false };

  if (d.phase !== "queue") {
    const got = await collect(d, { limit: 500 });
    summary.collected = got.collected;
    summary.still_pending = got.pending;
  }
  if (d.phase === "collect") {
    await d.store.purge().catch((e) => console.error("Could not purge old AI visibility checks:", e));
    return summary;
  }

  const today = d.store.today();
  const due = (await d.store.candidates(today, 2000)).filter((s) => isDue(s.lastQueuedDay, s.everyDays, today) && (!d.accountId || s.accountId === d.accountId));
  for (const s of due) {
    if (clock() >= d.deadline) {
      summary.unfinished = true;
      break;
    }
    const r = await queueAccount(d, s);
    if (r.queued) {
      summary.accounts_checked++;
      summary.queued += r.queued;
      summary.cost_usd = roundCost(summary.cost_usd + r.cost);
    } else if (r.why) summary.skipped.push({ account_id: s.accountId, why: r.why });
  }
  if (!d.phase) await d.store.purge().catch((e) => console.error("Could not purge old AI visibility checks:", e));
  return summary;
}

/** True for a failure that doesn't show whether the request reached DataForSEO: a timeout, abort or network error. */
export function uncertainFailure(e: unknown): boolean {
  if (!(e instanceof Error)) return false;
  if (e.name === "TimeoutError" || e.name === "AbortError") return true;
  const cause = (e as { cause?: unknown }).cause;
  return e instanceof TypeError || /timed? ?out|aborted|fetch failed|ECONNRESET|socket hang up/i.test(e.message) || (cause instanceof Error && uncertainFailure(cause));
}
