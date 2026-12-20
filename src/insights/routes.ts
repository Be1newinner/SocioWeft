import type { ServerResponse } from "node:http";
import { appShell } from "../dashboard/pages.js";
import type { DashboardConfig } from "../external/config.js";
import type { Account, ExternalStore } from "../external/store.js";
import { collectInsights, type InsightsDeps } from "./data.js";
import { readRange, type RangeChoice } from "./range.js";
import { dashboardCards, INSIGHTS_STYLE, rangeBar, reportsPage, tablesOf, toCsv } from "./views.js";

/**
 * Signed-in routes for the Reports page (/reports) and its CSV downloads
 * (/reports/export.csv?table=...), plus the Dashboard's charts. Every number
 * comes from the signed-in account's own connections.
 */

/** "Refresh" (skipping the 30-minute cache) is allowed this often per account per hour. */
export const FRESH_PER_HOUR = 12;

export interface InsightsRouteCtx {
  route: string;
  method: string;
  query: URLSearchParams;
  account: Account;
  store: ExternalStore;
  config: DashboardConfig;
  res: ServerResponse;
  html: (status: number, body: string) => void;
  /** Tests replace the outside calls. */
  deps?: Partial<InsightsDeps>;
}

const deps = (c: Pick<InsightsRouteCtx, "store" | "config" | "account" | "deps">): InsightsDeps => ({ store: c.store, config: c.config, accountId: c.account.id, ...c.deps });

async function wantsFresh(c: InsightsRouteCtx): Promise<boolean> {
  return c.query.get("fresh") === "1" && (await c.store.underLimit(`insights-fresh:${c.account.id}`, FRESH_PER_HOUR, 3600));
}

/** The Dashboard's cards for the chosen range (28 days unless the visitor picked another). */
export async function dashboardOverview(c: Pick<InsightsRouteCtx, "store" | "config" | "account" | "query" | "deps">): Promise<string> {
  const r: RangeChoice = readRange(c.query, c.store.parts().now(), 28);
  const data = await collectInsights(deps(c), r, false);
  return `<style>${INSIGHTS_STYLE}</style>${rangeBar(r, "/")}${dashboardCards(data)}`;
}

export async function handleInsights(c: InsightsRouteCtx): Promise<boolean> {
  if (c.method !== "GET") return false;
  if (c.route === "reports") {
    const r = readRange(c.query, c.store.parts().now(), 28);
    const data = await collectInsights(deps(c), r, true, await wantsFresh(c));
    c.html(200, appShell({ account: c.account, active: "reports", title: "Reports · Shipsar external MCP", main: `<style>${INSIGHTS_STYLE}</style>${reportsPage(data, r)}` }));
    return true;
  }
  if (c.route === "reports/export.csv") {
    const r = readRange(c.query, c.store.parts().now(), 28);
    const id = (c.query.get("table") ?? "").slice(0, 40);
    const data = await collectInsights(deps(c), r, true);
    const table = tablesOf(data).find((t) => t.id === id);
    if (!table) {
      c.res.writeHead(404, { "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff", "cache-control": "no-store" }).end("No such table for these dates.");
      return true;
    }
    const name = `${table.id}_${r.main.start}_${r.main.end}.csv`;
    c.res
      .writeHead(200, { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="${name}"`, "x-content-type-options": "nosniff", "cache-control": "no-store" })
      .end(`\uFEFF${toCsv(table)}`);
    return true;
  }
  return false;
}
