import type { Metric, WeeklyReport } from "./collect.js";

/**
 * Plain-text emails (the mailer sends text only): numbers with their change
 * from the week before, and the alerts that are new since the last check.
 */

const fmt = (m: Metric, v: number) =>
  m.kind === "percent" ? `${v.toFixed(1)}%` : m.kind === "position" ? v.toFixed(1) : Math.round(v).toLocaleString("en-US");

/** "up 12%", "down 0.3 points", "better by 1.2"; empty when there is nothing to compare. */
export function change(m: Metric): string {
  if (m.now === null || m.before === null) return "";
  const d = m.now - m.before;
  if (m.kind === "position") {
    // A lower position is better.
    if (Math.abs(d) < 0.05) return "no change";
    return d < 0 ? `better by ${Math.abs(d).toFixed(1)}` : `worse by ${d.toFixed(1)}`;
  }
  if (m.kind === "percent") {
    if (Math.abs(d) < 0.05) return "no change";
    return `${d > 0 ? "up" : "down"} ${Math.abs(d).toFixed(1)} points`;
  }
  if (d === 0) return "no change";
  if (m.before === 0) return `up from 0`;
  const pct = (d / m.before) * 100;
  return `${d > 0 ? "up" : "down"} ${Math.abs(pct) >= 10 ? Math.round(Math.abs(pct)) : Math.abs(pct).toFixed(1)}%`;
}

export function reportEmail(r: WeeklyReport, dashboardUrl: string | null, unsubscribeUrl?: string): { subject: string; text: string } {
  const out: string[] = [`Your weekly report for ${r.site}`, "Each number is compared with the week before.", ""];
  for (const s of r.sections) {
    out.push(s.subtitle ? `${s.title} (${s.subtitle})` : s.title);
    if (s.problem) {
      out.push(`  Not included: ${s.problem}`, "");
      continue;
    }
    const width = Math.max(...s.metrics.map((m) => m.label.length), 0) + 2;
    for (const m of s.metrics) {
      const value = m.now === null ? "no data" : fmt(m, m.now);
      const c = change(m);
      out.push(`  ${m.label.padEnd(width)}${value}${c ? `  (${c})` : ""}`);
    }
    for (const l of s.lines ?? []) out.push(`  ${l}`);
    out.push("");
  }
  out.push(...footer(dashboardUrl, "the weekly report", unsubscribeUrl));
  return { subject: `Weekly report for ${r.site}`, text: out.join("\n") };
}

export interface Alert {
  kind: "rankings" | "indexing" | "pagespeed";
  text: string;
}

const HEADINGS: Record<Alert["kind"], string> = {
  rankings: "Rankings that dropped (Search Console, this week against last)",
  indexing: "Pages that aren't indexed (Search Console URL Inspection)",
  pagespeed: "PageSpeed scores that slipped (mobile)",
};

export function alertEmail(site: string, alerts: Alert[], dashboardUrl: string | null, unsubscribeUrl?: string): { subject: string; text: string } {
  const out: string[] = [`New SEO alerts for ${site}`, ""];
  for (const kind of ["indexing", "rankings", "pagespeed"] as const) {
    const list = alerts.filter((a) => a.kind === kind);
    if (!list.length) continue;
    out.push(HEADINGS[kind], ...list.map((a) => `  - ${a.text}`), "");
  }
  out.push("Each alert is sent once; you'll hear again only if it changes.", "", ...footer(dashboardUrl, "these alerts or change their thresholds", unsubscribeUrl));
  const n = alerts.length;
  return { subject: `${n} new SEO ${n === 1 ? "alert" : "alerts"} for ${site}`, text: out.join("\n") };
}

function footer(dashboardUrl: string | null, what: string, unsubscribeUrl?: string): string[] {
  const where = dashboardUrl ? `${dashboardUrl}/settings#reports` : "Settings on your SocioWeft account";
  return [`To switch off ${what}, open Reports & alerts at ${where}.`, ...(unsubscribeUrl ? [`Or unsubscribe with one click, no sign-in needed: ${unsubscribeUrl}`] : [])];
}
