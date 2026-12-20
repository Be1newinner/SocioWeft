import { inspectUrl, searchAnalytics, urlBelongsTo } from "../google/searchConsole.js";
import type { SeoHttp } from "../seo/http.js";
import { runPageSpeed } from "../seo/pagespeed.js";
import { searchText, weeks, type ReportSources } from "./collect.js";
import type { Alert } from "./email.js";
import { PAGESPEED_PAGES, watchedPages, type ReportSettings, type ReportState } from "./settings.js";

/**
 * The daily SEO checks, on free sources only: Search Console positions
 * (rankings), URL Inspection (indexing) and PageSpeed Insights. Each check
 * remembers what it saw in the state, so an alert goes out once, when
 * something changes, and not every day after.
 */

export interface AlertSources extends ReportSources {
  http: SeoHttp;
  pagespeedKey?: string;
}

export interface AlertResult {
  alerts: Alert[];
  state: ReportState;
  /** Checks that couldn't run, for the activity log. */
  problems: string[];
}

const DAY = 86_400_000;
/** A query that dropped is reported again only after this long. */
const RANK_QUIET_DAYS = 7;
const MAX_RANK_ALERTS = 10;

const message = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 300);

/** Queries whose average position got worse by at least the threshold, this week against last. */
export async function checkRankings(s: ReportSources, settings: ReportSettings, state: ReportState, now: Date): Promise<{ alerts: Alert[]; rank: Record<string, string> }> {
  const r = settings.alerts.rankings;
  const w = weeks(now, 3);
  const q = (range: { start: string; end: string }) =>
    searchAnalytics(s.google!, { site: s.gscSite!, startDate: range.start, endDate: range.end, dimensions: ["query"], filters: [], searchType: "web", rowLimit: 1000, startRow: 0, dataState: "all" });
  const [a, b] = await Promise.all([q(w.now), q(w.before)]);
  const before = new Map(b.rows.map((row) => [String((row as Record<string, unknown>).query), row]));
  // Forget queries alerted long ago.
  const rank: Record<string, string> = {};
  for (const [query, at] of Object.entries(state.rank ?? {})) if (now.getTime() - Date.parse(at) < 2 * RANK_QUIET_DAYS * DAY) rank[query] = at;
  const dropped = a.rows
    .map((row) => ({ query: String((row as Record<string, unknown>).query), now: row, then: before.get(String((row as Record<string, unknown>).query)) }))
    .filter((x) => x.then && x.now.impressions >= r.minImpressions && x.then.impressions >= r.minImpressions)
    .map((x) => ({ ...x, drop: Math.round((x.now.position - x.then!.position) * 10) / 10 }))
    .filter((x) => x.drop >= r.dropPositions)
    .filter((x) => !rank[x.query] || now.getTime() - Date.parse(rank[x.query]) >= RANK_QUIET_DAYS * DAY)
    .sort((x, y) => y.drop - x.drop);
  const shown = dropped.slice(0, MAX_RANK_ALERTS);
  for (const x of shown) rank[x.query] = now.toISOString();
  const alerts: Alert[] = shown.map((x) => ({
    kind: "rankings",
    text: `"${searchText(x.query)}" went from position ${x.then!.position} to ${x.now.position} (${x.now.impressions.toLocaleString("en-US")} impressions this week)`,
  }));
  if (dropped.length > shown.length) alerts.push({ kind: "rankings", text: `…and ${dropped.length - shown.length} more queries dropped by ${r.dropPositions}+ places.` });
  return { alerts, rank };
}

/** Watched pages whose URL Inspection verdict stopped being PASS (or isn't PASS the first time it is checked). */
export async function checkIndexing(s: ReportSources, pages: string[], state: ReportState, now: Date): Promise<{ alerts: Alert[]; index: NonNullable<ReportState["index"]>; problems: string[] }> {
  const index = { ...(state.index ?? {}) };
  const alerts: Alert[] = [];
  const problems: string[] = [];
  for (const url of pages) {
    if (!urlBelongsTo(url, s.gscSite!)) {
      problems.push(`${url} isn't in the Search Console property ${s.gscSite}`);
      continue;
    }
    try {
      const res = (await inspectUrl(s.google!, s.gscSite!, url)) as { indexStatusResult?: { verdict?: string; coverageState?: string } };
      const verdict = res.indexStatusResult?.verdict ?? "VERDICT_UNSPECIFIED";
      const coverage = res.indexStatusResult?.coverageState ?? null;
      const prev = index[url];
      if (verdict !== "PASS" && (!prev || prev.verdict === "PASS")) {
        alerts.push({ kind: "indexing", text: `${url} isn't indexed${coverage ? `: ${coverage}` : ""}${prev ? " (it was indexed at the last check)" : ""}` });
      }
      index[url] = { verdict, coverage, at: now.toISOString() };
    } catch (e) {
      problems.push(`URL Inspection for ${url}: ${message(e)}`);
    }
  }
  return { alerts, index, problems };
}

/** Mobile performance scores that fell below the floor, or by the set number of points since the last check. */
export async function checkPageSpeed(s: AlertSources, pages: string[], settings: ReportSettings, state: ReportState, now: Date): Promise<{ alerts: Alert[]; psi: NonNullable<ReportState["psi"]>; problems: string[] }> {
  const p = settings.alerts.pagespeed;
  const psi = { ...(state.psi ?? {}) };
  const alerts: Alert[] = [];
  const problems: string[] = [];
  const results = await Promise.allSettled(pages.slice(0, PAGESPEED_PAGES).map((url) => runPageSpeed(s.http, url, "mobile", s.pagespeedKey)));
  results.forEach((r, i) => {
    const url = pages[i];
    if (r.status === "rejected") return void problems.push(`PageSpeed for ${url}: ${message(r.reason)}`);
    const score = r.value.scores.performance;
    if (typeof score !== "number") return void problems.push(`PageSpeed gave no performance score for ${url}`);
    const prev = psi[url];
    if (score < p.minScore && (!prev || prev.score >= p.minScore)) {
      alerts.push({ kind: "pagespeed", text: `${url} scores ${score}, below your floor of ${p.minScore}${prev ? ` (it was ${prev.score})` : ""}` });
    } else if (prev && prev.score - score >= p.dropPoints) {
      alerts.push({ kind: "pagespeed", text: `${url} fell from ${prev.score} to ${score}` });
    }
    psi[url] = { score, at: now.toISOString() };
  });
  return { alerts, psi, problems };
}

/** Runs the checks the account switched on. `skipSlow` leaves out PageSpeed when the job is short of time. */
export async function checkAlerts(settings: ReportSettings, state: ReportState, s: AlertSources, now: Date = new Date(), skipSlow = false): Promise<AlertResult> {
  const out: AlertResult = { alerts: [], state: { ...state }, problems: [] };
  const a = settings.alerts;
  const pages = watchedPages(settings, s.site);
  const googleReady = Boolean(s.google && s.gscSite);
  const jobs: Promise<void>[] = [];
  if (a.rankings.enabled) {
    if (!googleReady) out.problems.push(`Rankings: ${s.gscProblem ?? "Google isn't connected."}`);
    else
      jobs.push(
        checkRankings(s, settings, state, now).then(
          (r) => void (out.alerts.push(...r.alerts), (out.state.rank = r.rank)),
          (e) => void out.problems.push(`Rankings: ${message(e)}`),
        ),
      );
  }
  if (a.indexing.enabled) {
    if (!googleReady) out.problems.push(`Indexing: ${s.gscProblem ?? "Google isn't connected."}`);
    else if (!pages.length) out.problems.push("Indexing: no website or pages to watch are set.");
    else jobs.push(checkIndexing(s, pages, state, now).then((r) => void (out.alerts.push(...r.alerts), out.problems.push(...r.problems), (out.state.index = r.index))));
  }
  if (a.pagespeed.enabled && !skipSlow) {
    if (!pages.length) out.problems.push("PageSpeed: no website or pages to watch are set.");
    else jobs.push(checkPageSpeed(s, pages, settings, state, now).then((r) => void (out.alerts.push(...r.alerts), out.problems.push(...r.problems), (out.state.psi = r.psi))));
  }
  await Promise.all(jobs);
  return out;
}
