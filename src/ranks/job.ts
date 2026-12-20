import { callDataForSeo, cleanDomain, inBatches, MARKETS, summarizeSerp } from "../dataforseo/client.js";
import type { ExternalStore } from "../external/store.js";
import type { SeoHttp } from "../seo/http.js";
import type { RankStore, TrackedKeyword } from "./store.js";

/**
 * Checks tracked keywords with the account's own DataForSEO connection: one
 * live Google search per keyword, read to the keyword's depth, recording
 * where the account's website ranks. Each keyword is tried at most once per
 * UTC day, so a failure (no balance, no connection) isn't retried in a loop.
 */

export interface CheckResult {
  checked: number;
  failed: number;
  costUsd: number;
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Checks some of one account's keywords, stopping when the time budget runs out. */
export async function checkAccount(o: { store: ExternalStore; ranks: RankStore; http: SeoHttp; accountId: string; keywords: TrackedKeyword[]; deadline: number; who?: string }): Promise<CheckResult> {
  const out: CheckResult = { checked: 0, failed: 0, costUsd: 0 };
  if (!o.keywords.length) return out;
  const c = await o.store.connections(o.accountId);
  const fail = async (why: string) => {
    for (const k of o.keywords) await o.ranks.attempted(k.id, why);
    out.failed += o.keywords.length;
    return out;
  };
  if (!c.dataforseo) return fail("DataForSEO isn't connected for this account (Settings > Connections > DataForSEO).");
  if (!c.site) return fail("Set this account's website first (Settings > Your website).");
  let domain: string;
  try {
    domain = cleanDomain(c.site.url);
  } catch {
    return fail("This account's website isn't a domain the tracker can look for.");
  }
  const creds = { login: c.dataforseo.login, password: c.dataforseo.password };
  await inBatches(o.keywords, 5, async (k) => {
    // Leave time for the rest of the request; anything left waits for the next run.
    if (Date.now() > o.deadline) return;
    try {
      const r = await callDataForSeo(
        o.http,
        creds,
        "/serp/google/organic/live/advanced",
        { keyword: k.keyword, location_code: k.locationCode ?? MARKETS[k.market].location_code, language_code: "en", device: k.device, depth: k.depth },
        Math.max(5_000, Math.min(45_000, o.deadline - Date.now())),
      );
      const s = summarizeSerp(r.result[0] ?? {}, domain, 3);
      await o.ranks.record(o.accountId, k.id, { position: s.position, url: s.url, domain, cost: r.cost });
      await o.ranks.attempted(k.id, null);
      out.checked++;
      out.costUsd += r.cost;
    } catch (e) {
      await o.ranks.attempted(k.id, message(e));
      out.failed++;
    }
  });
  if (out.checked || out.failed) {
    await o.store.log(o.accountId, {
      who: o.who ?? "rank tracker",
      tool: null,
      resource: "dataforseo",
      target: `rank tracker: ${out.checked} keyword${out.checked === 1 ? "" : "s"} checked`,
      outcome: out.failed && !out.checked ? "failed" : "read",
      params: { checked: out.checked, failed: out.failed, cost_usd: Number(out.costUsd.toFixed(4)) },
    });
  }
  return out;
}

/** The daily job: every account's keywords not yet tried today, within the time budget. */
export async function runDailyRanks(o: { store: ExternalStore; ranks: RankStore; http: SeoHttp; deadline: number; /** Only this account (one queued piece). */ accountId?: string }): Promise<CheckResult & { accounts: number; left: number }> {
  const due = await o.ranks.due(2000, o.accountId);
  const total: CheckResult & { accounts: number; left: number } = { checked: 0, failed: 0, costUsd: 0, accounts: 0, left: 0 };
  for (const { accountId, keywords } of due) {
    if (Date.now() > o.deadline) break;
    const r = await checkAccount({ ...o, accountId, keywords });
    total.accounts++;
    total.checked += r.checked;
    total.failed += r.failed;
    total.costUsd += r.costUsd;
  }
  // Anything not reached is tried on the next run.
  total.left = (await o.ranks.due(2000, o.accountId)).reduce((t, a) => t + a.keywords.length, 0);
  total.costUsd = Number(total.costUsd.toFixed(4));
  return total;
}
