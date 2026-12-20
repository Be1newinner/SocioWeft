import type { DashboardConfig } from "../external/config.js";
import type { Mailer } from "../external/mail.js";
import type { Account, Connections, ExternalStore, ReportRow } from "../external/store.js";
import { sendWeeklyReport } from "../reports/run.js";
import { settingsFromForm } from "../reports/settings.js";
import type { ReportsView } from "./reports.js";

/** The settings page's view of the account's reports and alerts. */
export function reportsView(account: Account, c: Connections, row: ReportRow, mailReady: boolean): ReportsView {
  return { row, siteUrl: c.site?.url, mailReady, googleReady: Boolean(c.google && (c.google.gscSites.length || c.site)), email: account.email };
}

export interface ReportsRouteDeps {
  store: ExternalStore;
  config: DashboardConfig;
  mailer: Mailer | null;
  account: Account;
  who: string;
}

/** What the dashboard should answer: a redirect with a notice, or the page again with an error. Null when the route isn't ours. */
export type ReportsAnswer = { redirect: string } | { error: string; status: number } | null;

const TEST_SENDS_PER_HOUR = 3;

export async function handleReportsRoute(route: string, method: string, form: Record<string, string | string[]>, d: ReportsRouteDeps): Promise<ReportsAnswer> {
  if (method !== "POST") return null;
  if (route === "reports") {
    const site = (await d.store.connections(d.account.id)).site?.url;
    const got = settingsFromForm(form, site);
    if ("error" in got) return { error: got.error, status: 400 };
    await d.store.saveReportSettings(d.account.id, got.settings, d.who);
    return { redirect: "/settings?n=reports#reports" };
  }
  if (route === "reports/test") {
    if (!d.mailer) return { error: "Email isn't set up on this server yet, so the report can't be sent.", status: 503 };
    if (!(await d.store.underLimit(`report-test:${d.account.id}`, TEST_SENDS_PER_HOUR, 3600))) {
      return { error: `You can send the report by hand ${TEST_SENDS_PER_HOUR} times an hour. Try again later.`, status: 429 };
    }
    const r = await sendWeeklyReport({ store: d.store, config: d.config, mailer: d.mailer }, d.account.id, { manual: true });
    if (!r.ok) return { error: `The report wasn't sent: ${r.error}`, status: 502 };
    return { redirect: "/settings?n=reportsent#reports" };
  }
  return null;
}
