import { unsubscribeFor } from "../reports/unsubscribe.js";
import { alert, APP, appShell, esc, field } from "../dashboard/pages.js";
import { uploadsOn } from "../media/storage.js";
import { imageUploadField } from "../media/uploadScript.js";
import type { DashboardConfig } from "../external/config.js";
import type { Mailer } from "../external/mail.js";
import { normalEmail, validEmail, type Account, type ExternalStore } from "../external/store.js";
import type { FetchLike } from "../gate.js";
import type { WorkspaceBadge, WorkspaceStore } from "../workspaces/store.js";
import { collectMonthly, lastMonth, monthRange, validMonth } from "./collect.js";
import { fetchLogo, type Lookup } from "./logo.js";
import { renderReport } from "./render.js";
import { MAX_RECIPIENTS, ReportStore, validHex, type Branding, type Schedule } from "./store.js";

/**
 * Client reports in the dashboard (/reports/client): branding, a PDF for any
 * of the last 12 months to download or email, and an automatic email on the
 * first days of each month.
 */

export interface ClientReportDeps {
  route: string;
  method: string;
  query: URLSearchParams;
  form: Record<string, string>;
  /** The workspace in use, with the signed-in person's email laid over it. */
  account: Account & { workspace?: WorkspaceBadge };
  me: Account;
  canEdit: boolean;
  store: ExternalStore;
  workspaces: WorkspaceStore;
  config: DashboardConfig;
  mailer: Mailer | null;
  fetch?: FetchLike;
  lookup?: Lookup;
  html: (status: number, body: string) => void;
  redirect: (to: string) => void;
  /** Sends a file as the response. */
  file: (body: Buffer, contentType: string, filename: string) => void;
}

const NOTICES: Record<string, string> = {
  branding: "Branding saved. Every report uses it.",
  sent: "Report emailed.",
  schedule: "Monthly email saved.",
};

/** The name a report is for: the client's name, else the website, else the agency or brand. */
export async function reportName(store: ExternalStore, workspaces: WorkspaceStore, accountId: string, branding: Branding): Promise<string> {
  const agency = await workspaces.agencyOf(accountId);
  if (agency) {
    const client = (await workspaces.clients(agency)).find((c) => c.id === accountId);
    if (client) return client.name;
  }
  const site = (await store.connections(accountId)).site;
  return site ? new URL(site.url).hostname.replace(/^www\./, "") : (branding.brandName ?? "Your business");
}

/** Builds one month's PDF for a workspace, with its agency's branding. */
export async function buildReportPdf(o: { store: ExternalStore; workspaces: WorkspaceStore; config: Pick<DashboardConfig, "google" | "meta">; accountId: string; month: string; fetch?: FetchLike }): Promise<{ pdf: Buffer; clientName: string; monthName: string }> {
  const reports = new ReportStore(o.store);
  const owner = (await o.workspaces.agencyOf(o.accountId)) ?? o.accountId;
  const branding = await reports.branding(owner);
  const [report, clientName] = await Promise.all([collectMonthly(o.accountId, o.month, { store: o.store, config: o.config, fetch: o.fetch }), reportName(o.store, o.workspaces, o.accountId, branding)]);
  return { pdf: renderReport({ report, branding, clientName }), clientName, monthName: report.monthName };
}

const fileName = (name: string, month: string) => `${name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "report"}-${month}.pdf`;

/** The last 12 full months, newest first. */
function months(now: Date): string[] {
  const out: string[] = [];
  for (let i = 1; i <= 12; i++) out.push(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1)).toISOString().slice(0, 7));
  return out;
}

/** Up to five email addresses, from a comma, space or line separated list. */
export function parseRecipients(input: string): { list: string[] } | { error: string } {
  const list = [...new Set(input.split(/[\s,;]+/).map(normalEmail).filter(Boolean))];
  if (!list.length) return { error: "Enter at least one email address." };
  if (list.length > MAX_RECIPIENTS) return { error: `Send to at most ${MAX_RECIPIENTS} addresses.` };
  const bad = list.find((e) => !validEmail(e) || e.endsWith(".invalid"));
  return bad ? { error: `"${bad}" isn't a valid email address.` } : { list };
}

function reportsPage(v: { account: Account & { workspace?: WorkspaceBadge }; canEdit: boolean; brandOwner: boolean; branding: Branding; schedule: Schedule; clientName: string; notice?: string | null; error?: string | null }): string {
  const ms = months(new Date());
  const monthSelect = (name: string) => `<select name="${name}">${ms.map((m) => `<option value="${m}">${esc(monthRange(m).name)}</option>`).join("")}</select>`;
  const b = v.branding;
  const download = `<section class="panel" id="download"><header><h2>Report for ${esc(v.clientName)}</h2><p>Search, website visitors, Instagram, Business Profile, keyword rankings and link-in-bio for one month, compared with the month before. Sections that aren't connected say so.</p></header>
    <div class="body"><form method="get" action="/reports/client/pdf"><div class="fields">${field("Month", monthSelect("month"))}<button class="btn primary" type="submit">Download PDF</button></div></form>
    ${
      v.canEdit
        ? `<form method="post" action="/reports/client/email"><div class="fields">${field("Email it to", `<input name="to" required maxlength="500" placeholder="client@example.com, boss@client.com">`, `up to ${MAX_RECIPIENTS} addresses`)}${field("Month", monthSelect("month"))}<button class="btn" type="submit">Send report</button></div></form>`
        : ""
    }</div></section>`;
  const s = v.schedule;
  const schedule = `<section class="panel" id="schedule"><header><h2>Monthly email</h2><p>Sends last month's report on the 1st (or within the first week if a day is missed), from this app, with your email as the reply address.</p></header>
    <div class="body">${s.lastSentMonth ? `<p class="small soft">Last sent: ${esc(monthRange(s.lastSentMonth).name)}${s.lastError ? `, but it failed: ${esc(s.lastError)}` : ""}.</p>` : ""}
    ${
      v.canEdit
        ? `<form method="post" action="/reports/client/schedule" style="display:grid;gap:10px">${field("Send to", `<input name="to" maxlength="500" value="${esc(s.recipients.join(", "))}" placeholder="client@example.com">`, `up to ${MAX_RECIPIENTS} addresses`)}
      <label class="checks" style="margin:0"><span style="display:flex;gap:10px;align-items:center;font-size:14px"><input type="checkbox" name="enabled" value="1"${s.enabled ? " checked" : ""}> Email the report every month</span></label><div><button class="btn" type="submit">Save</button></div></form>`
        : `<p class="small soft">${s.enabled ? `Goes to ${esc(s.recipients.join(", "))}.` : "Off."}</p>`
    }</div></section>`;
  const branding = v.brandOwner
    ? `<section class="panel" id="branding"><header><h2>Branding</h2><p>Your logo, colours and name on every report${v.account.workspace?.kind === "agency" ? ", for all your clients" : ""}.</p></header>
      <div class="body"><form method="post" action="/reports/client/branding" style="display:grid;gap:12px"><div class="fields">${field("Name on the report", `<input name="name" maxlength="60" value="${esc(b.brandName ?? "")}" placeholder="Your agency">`)}${field("Footer", `<input name="footer" maxlength="120" value="${esc(b.footer ?? "")}" placeholder="Prepared by … · hello@agency.com">`)}</div>
      <div class="fields">${field("Main colour", `<input name="primary" type="color" value="${esc(b.primary)}" style="min-width:80px">`)}${field("Accent colour", `<input name="accent" type="color" value="${esc(b.accent)}" style="min-width:80px">`)}</div>
      ${field("Logo address", `<input name="logo" type="url" maxlength="2000" value="${esc(b.logoSource ?? "")}" placeholder="https://…/logo.png">`, "a PNG or JPEG under 1 MB, on a public https address; it's downloaded once and kept")}
      ${uploadsOn() ? imageUploadField("report-logo", "logo") : ""}
      ${b.logo ? `<label class="checks" style="margin:0"><span style="display:flex;gap:10px;align-items:center;font-size:14px"><input type="checkbox" name="remove_logo" value="1"> Remove the logo</span></label>` : ""}
      <div><button class="btn primary" type="submit">Save branding</button></div></form></div></section>`
    : `<section class="panel" id="branding"><header><h2>Branding</h2><p>Your agency's admin sets the logo and colours.</p></header><div class="body"></div></section>`;
  return appShell({
    account: v.account,
    active: "client-reports",
    title: `Client reports · ${APP}`,
    main: `<div class="pagehead"><div><h1>Client reports</h1><p>A branded monthly PDF, ready to send to your client.</p></div></div>${alert("ok", v.notice)}${alert("error", v.error)}<div class="work">${download}${schedule}${branding}
      <p class="small soft">Reports use the standard PDF fonts, which can't show some scripts (such as Devanagari) or emoji; those characters print as "?".</p></div>`,
  });
}

/** Answers /reports/client and /reports/client/*; false for any other route. */
export async function handleClientReports(d: ClientReportDeps): Promise<boolean> {
  const { route, method, form: f, account, me, store, workspaces } = d;
  if (route !== "reports/client" && !route.startsWith("reports/client/")) return false;
  const reports = new ReportStore(store);
  const owner = (await workspaces.agencyOf(account.id)) ?? account.id;
  // The branding belongs to the agency (or the account itself): only its admin changes it.
  const brandOwner = owner === me.id;

  const show = async (status: number, error?: string) => {
    const [branding, schedule] = await Promise.all([reports.branding(owner), reports.schedule(account.id)]);
    d.html(status, reportsPage({ account, canEdit: d.canEdit, brandOwner, branding, schedule, clientName: await reportName(store, workspaces, account.id, branding), notice: NOTICES[d.query.get("n") ?? ""], error }));
    return true;
  };
  const build = (month: string) => buildReportPdf({ store, workspaces, config: d.config, accountId: account.id, month, fetch: d.fetch });

  if (route === "reports/client" && method === "GET") return show(200);

  if (route === "reports/client/pdf" && method === "GET") {
    const month = d.query.get("month");
    if (!validMonth(month)) return show(400, "Pick a month.");
    if (!(await store.underLimit(`reports:pdf:${account.id}`, 30, 3600))) return show(429, "Too many reports in an hour. Wait a bit and try again.");
    const { pdf, clientName } = await build(month);
    await store.log(account.id, { who: me.email, tool: null, resource: "client-report", target: monthRange(month).name, outcome: "read", params: { month, downloaded: true } });
    d.file(pdf, "application/pdf", fileName(clientName, month));
    return true;
  }
  if (method !== "POST") return false;

  if (route === "reports/client/branding") {
    if (!brandOwner) return show(403, "Only your agency's admin can change the branding.");
    const primary = validHex(f.primary ?? "") ? f.primary!.trim() : "#14213d";
    const accent = validHex(f.accent ?? "") ? f.accent!.trim() : "#ef6a4c";
    const line = (s: string | undefined, max: number) => (s ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max) || null;
    const current = await reports.branding(owner);
    let logo: { json: string; source: string } | null | undefined;
    const wanted = (f.logo ?? "").trim();
    if (f.remove_logo === "1") logo = null;
    else if (wanted && wanted !== current.logoSource) {
      if (!(await store.underLimit(`reports:logo:${me.id}`, 20, 3600))) return show(429, "Too many logo changes in an hour.");
      const got = await fetchLogo(wanted, { fetch: d.fetch, lookup: d.lookup });
      if ("error" in got) return show(400, got.error);
      logo = got;
    }
    await reports.saveBranding(owner, { brandName: line(f.name, 60), primary, accent, footer: line(f.footer, 120), logo });
    await store.log(owner, { who: me.email, tool: null, resource: "client-report", target: "branding", outcome: "applied", params: { logo: logo === undefined ? "kept" : logo ? "changed" : "removed" } });
    d.redirect("/reports/client?n=branding");
    return true;
  }

  if (route === "reports/client/email") {
    if (!d.mailer) return show(503, "This server can't send emails yet (SMTP isn't set up). Download the PDF instead.");
    const to = parseRecipients(f.to ?? "");
    if ("error" in to) return show(400, to.error);
    if (!validMonth(f.month)) return show(400, "Pick a month.");
    if (!(await store.underLimit(`reports:email:${account.id}`, 20, 86_400))) return show(429, "Too many report emails today. Try again tomorrow.");
    // Per person too: the per-workspace limit alone multiplies with an agency's clients (up to 100).
    if (!(await store.underLimit(`reports:email:person:${me.id}`, 30, 86_400))) return show(429, "You've sent many report emails today. Try again tomorrow.");
    const { pdf, clientName, monthName } = await build(f.month!);
    try {
      await d.mailer.send(to.list.join(", "), `${clientName}: ${monthName} report`, `Hello,\n\nAttached is the ${monthName} report for ${clientName}.\n\nReply to this email with any questions.\n`, {
        replyTo: me.email,
        attachments: [{ filename: fileName(clientName, f.month!), content: pdf, contentType: "application/pdf" }],
      });
    } catch (e) {
      console.error("Could not email a report:", e);
      return show(502, "The report couldn't be emailed just now. Try again, or download it.");
    }
    await store.log(account.id, { who: me.email, tool: null, resource: "client-report", target: monthName, outcome: "applied", params: { emailed: to.list } });
    d.redirect("/reports/client?n=sent");
    return true;
  }

  if (route === "reports/client/schedule") {
    const enabled = f.enabled === "1";
    const raw = (f.to ?? "").trim();
    let list: string[] = [];
    if (raw || enabled) {
      const to = parseRecipients(raw);
      if ("error" in to) return show(400, to.error);
      list = to.list;
    }
    await reports.saveSchedule(account.id, list, enabled);
    await store.log(account.id, { who: me.email, tool: null, resource: "client-report", target: "monthly email", outcome: "applied", params: { enabled, to: list } });
    d.redirect("/reports/client?n=schedule");
    return true;
  }
  return false;
}

/** The daily job's part: in the first week of a month, email last month's report to every workspace that asked for it. */
/** Milliseconds before the deadline after which no new monthly report is started. */
const START_MARGIN_MS = 5_000;

export async function sendMonthlyReports(o: {
  store: ExternalStore;
  workspaces: WorkspaceStore;
  config: Pick<DashboardConfig, "google" | "meta"> & Partial<Pick<DashboardConfig, "publicUrl" | "sessionSecret">>;
  mailer: Mailer | null;
  now: Date;
  deadline: number;
  /** Only this workspace (one queued piece). */
  accountId?: string;
}): Promise<{ sent: number; failed: number }> {
  const out = { sent: 0, failed: 0 };
  if (!o.mailer || o.now.getUTCDate() > 7) return out;
  const reports = new ReportStore(o.store);
  const month = lastMonth(o.now);
  for (const due of await reports.dueSchedules(month, o.accountId ? 1 : 50, o.accountId)) {
    // A report takes a moment to build and send; start none right at the deadline.
    if (Date.now() > o.deadline - START_MARGIN_MS) break;
    // Taken before sending: a second run, or a retry after a cut-off run, finds it done.
    if (!(await reports.claimMonth(due.accountId, month))) continue;
    try {
      const { pdf, clientName, monthName } = await buildReportPdf({ ...o, accountId: due.accountId, month });
      const replyTo = (await o.workspaces.contactEmails(due.accountId))[0];
      // One email per address, each with its own one-click unsubscribe.
      for (const to of due.recipients) {
        const unsub = unsubscribeFor({ publicUrl: o.config.publicUrl ?? null, sessionSecret: o.config.sessionSecret ?? null }, { accountId: due.accountId, kind: "client", email: to });
        await o.mailer.send(
          to,
          `${clientName}: ${monthName} report`,
          `Hello,\n\nAttached is the ${monthName} report for ${clientName}.\n${replyTo ? "\nReply to this email with any questions.\n" : ""}${unsub ? `\nTo stop getting this monthly report: ${unsub.url}\n` : ""}`,
          {
            ...(replyTo ? { replyTo } : {}),
            ...(unsub ? { headers: unsub.headers } : {}),
            attachments: [{ filename: fileName(clientName, month), content: pdf, contentType: "application/pdf" }],
          },
        );
      }
      await reports.markSent(due.accountId, month, null);
      await o.store.log(due.accountId, { who: "monthly report", tool: null, resource: "client-report", target: monthName, outcome: "applied", params: { emailed: due.recipients } });
      out.sent++;
    } catch (e) {
      await reports.markSent(due.accountId, month, e instanceof Error ? e.message : String(e));
      out.failed++;
    }
  }
  return out;
}

