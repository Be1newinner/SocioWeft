import { instagramDeps } from "../external/accountEnv.js";
import type { Connections, ExternalStore } from "../external/store.js";
import type { MetaApp } from "../instagram/graph.js";
import type { InstagramDeps } from "../instagramTools.js";
import { discover, DiscoveryError, metrics } from "./discovery.js";
import type { Competitor, CompetitorStore } from "./store.js";

/**
 * Takes the day's snapshot of every tracked competitor, on each account's
 * own connected Instagram. Each competitor is tried once per UTC day (Refresh
 * on the page tries again); the job takes small batches until its time runs
 * out, so a run that stops early is finished by the next one.
 */

export type ClientFor = (connections: Connections) => InstagramDeps;

export interface SnapshotResult {
  ok: boolean;
  error?: string;
  kind?: DiscoveryError["kind"];
}

/** One competitor, now: reads its profile and posts, then saves the day's snapshot or the error. */
export async function snapshotOne(store: CompetitorStore, ig: InstagramDeps, c: Competitor): Promise<SnapshotResult> {
  if (ig.problem || !ig.client || !ig.igUserId) {
    const error = ig.problem ?? "Instagram isn't connected for this account.";
    await store.recordError(c.id, error);
    return { ok: false, error, kind: "expired" };
  }
  try {
    const d = await discover(ig.client, ig.igUserId, c.username);
    await store.record(c.id, d, metrics(d));
    return { ok: true };
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    await store.recordError(c.id, error);
    return { ok: false, error, kind: e instanceof DiscoveryError ? e.kind : "other" };
  }
}

export interface RunOptions {
  external: ExternalStore;
  competitors: CompetitorStore;
  meta: MetaApp | null;
  /** Stop starting new work after this time (ms since epoch). */
  deadline: number;
  /** Competitors read per batch. */
  batch?: number;
  /** Graph calls at once. */
  concurrency?: number;
  /** Builds an account's Instagram client from its connections (tests use a fake fetch). */
  clientFor?: ClientFor;
  clock?: () => number;
  /** Only this account's competitors (one queued piece). */
  accountId?: string;
}

export interface RunSummary {
  checked: number;
  saved: number;
  failed: number;
  accounts: number;
  /** True when time ran out with competitors still due. */
  unfinished: boolean;
}

/** Runs `work` over `items`, at most `limit` at once. */
async function pool<T>(items: T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) await work(items[next++]);
  });
  await Promise.all(workers);
}

export async function runDailySnapshots(o: RunOptions): Promise<RunSummary> {
  const clock = o.clock ?? Date.now;
  const clientFor: ClientFor = o.clientFor ?? ((c) => instagramDeps(c, o.meta));
  const seen = new Set<string>();
  const perAccount = new Map<string, { saved: number; failed: number }>();
  const summary: RunSummary = { checked: 0, saved: 0, failed: 0, accounts: 0, unfinished: false };

  // An account whose hourly limit runs out is skipped for the rest of the run, across batches.
  const limited = new Set<string>();
  while (clock() < o.deadline) {
    const due = (await o.competitors.due(o.batch ?? 25, o.accountId)).filter((c) => !seen.has(c.id));
    if (!due.length) break;
    // One Instagram client per account. One account whose connections can't be read must not stop the others.
    const byAccount = new Map<string, Competitor[]>();
    for (const c of due) byAccount.set(c.accountId, [...(byAccount.get(c.accountId) ?? []), c]);
    const clients = new Map<string, InstagramDeps>();
    for (const accountId of byAccount.keys()) {
      try {
        clients.set(accountId, clientFor(await o.external.connections(accountId)));
      } catch (e) {
        console.error(`Competitor snapshots: couldn't read the connections of ${accountId}:`, e);
      }
    }

    await pool(due, o.concurrency ?? 4, async (c) => {
      // Out of time: leave it due, for the next run.
      if (clock() >= o.deadline) return;
      seen.add(c.id);
      const tally = perAccount.get(c.accountId) ?? { saved: 0, failed: 0 };
      perAccount.set(c.accountId, tally);
      summary.checked++;
      if (limited.has(c.accountId)) {
        await o.competitors.recordError(c.id, "Instagram's hourly limit for this account was reached. It tries again on the next run.");
        summary.failed++;
        tally.failed++;
        return;
      }
      const client = clients.get(c.accountId);
      let r: Awaited<ReturnType<typeof snapshotOne>>;
      try {
        if (!client) throw new Error("This account's connections couldn't be read. It tries again on the next run.");
        r = await snapshotOne(o.competitors, client, c);
      } catch (e) {
        await o.competitors.recordError(c.id, e instanceof Error ? e.message : String(e)).catch((err) => console.error("Couldn't record a competitor error:", err));
        r = { ok: false, error: e instanceof Error ? e.message : String(e), kind: "other" };
      }
      if (r.ok) {
        summary.saved++;
        tally.saved++;
      } else {
        summary.failed++;
        tally.failed++;
        if (r.kind === "limited") limited.add(c.accountId);
      }
    });
  }
  summary.unfinished = clock() >= o.deadline && (await o.competitors.due(1, o.accountId)).length > 0;
  summary.accounts = perAccount.size;

  // One line per account in its activity log, not one per competitor.
  for (const [accountId, t] of perAccount) {
    await o.external
      .log(accountId, { who: "Competitor tracking (daily)", tool: null, resource: "instagram", target: "competitor snapshots", outcome: t.failed && !t.saved ? "failed" : "read", params: { saved: t.saved, failed: t.failed } })
      .catch((e) => console.error("Could not log the competitor snapshots:", e));
  }
  return summary;
}
