import { createHmac, timingSafeEqual } from "node:crypto";
import type { ExternalStore } from "../external/store.js";
import { ReportStore } from "../clientReports/store.js";

/**
 * One-click unsubscribe for the app's recurring emails (RFC 8058): the weekly
 * report, SEO alerts and the monthly client report. Each email carries a
 * signed link, also sent as List-Unsubscribe with List-Unsubscribe-Post, so a
 * mail app's "Unsubscribe" button works without signing in. The link names
 * the workspace, the kind of email and (for client reports) the address it
 * went to, signed with SESSION_SECRET, and turns off only that.
 */

export type UnsubscribeKind = "weekly" | "alerts" | "client";
const KINDS: UnsubscribeKind[] = ["weekly", "alerts", "client"];

export interface Unsubscribe {
  accountId: string;
  kind: UnsubscribeKind;
  /** The address a client report went to (it is taken off the list); empty for the account's own emails. */
  email: string;
}

const mac = (secret: string, data: string) => createHmac("sha256", `unsubscribe:${secret}`).update(data).digest("base64url");

export function unsubscribeToken(secret: string, u: Unsubscribe): string {
  const data = ["v1", u.accountId, u.kind, Buffer.from(u.email.toLowerCase()).toString("base64url")].join(".");
  return `${data}.${mac(secret, data)}`;
}

/** What a token turns off, or null when it is forged, altered or malformed. */
export function readUnsubscribeToken(secret: string | null, token: string | null | undefined): Unsubscribe | null {
  if (!secret || !token || token.length > 600) return null;
  const i = token.lastIndexOf(".");
  if (i < 0) return null;
  const data = token.slice(0, i);
  const want = Buffer.from(mac(secret, data));
  const got = Buffer.from(token.slice(i + 1));
  if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
  const [v, accountId, kind, email] = data.split(".");
  if (v !== "v1" || !accountId || !KINDS.includes(kind as UnsubscribeKind)) return null;
  return { accountId, kind: kind as UnsubscribeKind, email: Buffer.from(email ?? "", "base64url").toString("utf8") };
}

/** The link and the headers for one email; none when the server has no address or secret to sign with. */
export function unsubscribeFor(config: { publicUrl: string | null; sessionSecret: string | null }, u: Unsubscribe): { url: string; headers: Record<string, string> } | null {
  if (!config.publicUrl || !config.sessionSecret) return null;
  const url = `${config.publicUrl}/unsubscribe?t=${unsubscribeToken(config.sessionSecret, u)}`;
  return { url, headers: { "List-Unsubscribe": `<${url}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" } };
}

export const UNSUBSCRIBE_WHAT: Record<UnsubscribeKind, string> = {
  weekly: "the weekly report",
  alerts: "SEO alerts",
  client: "the monthly client report",
};

/** Turns the email off. Idempotent: a second click (or the mail app's and the person's) changes nothing more. */
export async function applyUnsubscribe(store: ExternalStore, u: Unsubscribe): Promise<void> {
  if (!(await store.account(u.accountId))) return;
  if (u.kind === "client") {
    const reports = new ReportStore(store);
    const s = await reports.schedule(u.accountId);
    const left = s.recipients.filter((r) => r.toLowerCase() !== u.email.toLowerCase());
    if (left.length !== s.recipients.length) await reports.saveSchedule(u.accountId, left, s.enabled && left.length > 0);
  } else {
    const row = await store.reports(u.accountId);
    const settings = { ...row.settings, [u.kind]: { ...row.settings[u.kind], enabled: false } };
    if (row.settings[u.kind].enabled) await store.saveReportSettings(u.accountId, settings, "unsubscribe link");
  }
  await store.log(u.accountId, { who: "unsubscribe link", tool: null, resource: "reports", target: UNSUBSCRIBE_WHAT[u.kind], outcome: "applied", params: { off: true, ...(u.email ? { email: u.email } : {}) } });
}
