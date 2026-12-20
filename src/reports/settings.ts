/**
 * Each account's weekly report and SEO alert settings, kept in mcpx_reports
 * (schema.ts). Everything is off until the account switches it on in
 * Settings > Reports & alerts. Emails go only to the account's own address.
 */

export interface ReportSettings {
  weekly: {
    enabled: boolean;
    /** Day of the week the report goes out, 0 = Sunday … 6 = Saturday (UTC). */
    weekday: number;
  };
  alerts: {
    enabled: boolean;
    rankings: {
      enabled: boolean;
      /** Alert when a query's average position gets worse by at least this many places, week over week. */
      dropPositions: number;
      /** Only queries with at least this many impressions in each week count, so noise doesn't alert. */
      minImpressions: number;
    };
    indexing: { enabled: boolean };
    pagespeed: {
      enabled: boolean;
      /** Alert when the mobile performance score falls below this. */
      minScore: number;
      /** Alert when the score falls by at least this many points since the last check. */
      dropPoints: number;
    };
    /** Pages to inspect for indexing and PageSpeed; empty means the website's home page. */
    pages: string[];
  };
}

/** Per-check memory, so an alert goes out once when something changes and not every day. */
export interface ReportState {
  /** Last URL Inspection verdict per page (PASS, NEUTRAL, FAIL…). */
  index?: Record<string, { verdict: string; coverage: string | null; at: string }>;
  /** Last mobile performance score per page. */
  psi?: Record<string, { score: number; at: string }>;
  /** Queries already alerted, and when, so a drop is reported once a week at most. */
  rank?: Record<string, string>;
}

export const MAX_PAGES = 5;
/** PageSpeed takes 10–40 seconds per page, so only the first pages are measured each day. */
export const PAGESPEED_PAGES = 2;

export const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] as const;

export function defaultSettings(): ReportSettings {
  return {
    weekly: { enabled: false, weekday: 1 },
    alerts: {
      enabled: false,
      rankings: { enabled: true, dropPositions: 3, minImpressions: 100 },
      indexing: { enabled: true },
      pagespeed: { enabled: true, minScore: 50, dropPoints: 10 },
      pages: [],
    },
  };
}

const int = (v: unknown, min: number, max: number, fallback: number) => {
  const n = typeof v === "number" ? v : Number(String(v ?? "").trim());
  return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
};

/** Saved settings, filled in with defaults for anything missing or out of range (older rows, hand edits). */
export function normalizeSettings(raw: unknown): ReportSettings {
  const d = defaultSettings();
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, any>;
  const a: Record<string, any> = r.alerts ?? {};
  return {
    weekly: { enabled: r.weekly?.enabled === true, weekday: int(r.weekly?.weekday, 0, 6, d.weekly.weekday) },
    alerts: {
      enabled: a.enabled === true,
      rankings: {
        enabled: a.rankings?.enabled !== false,
        dropPositions: int(a.rankings?.dropPositions, 1, 50, d.alerts.rankings.dropPositions),
        minImpressions: int(a.rankings?.minImpressions, 10, 1_000_000, d.alerts.rankings.minImpressions),
      },
      indexing: { enabled: a.indexing?.enabled !== false },
      pagespeed: {
        enabled: a.pagespeed?.enabled !== false,
        minScore: int(a.pagespeed?.minScore, 1, 100, d.alerts.pagespeed.minScore),
        dropPoints: int(a.pagespeed?.dropPoints, 1, 100, d.alerts.pagespeed.dropPoints),
      },
      pages: Array.isArray(a.pages) ? a.pages.filter((p: unknown): p is string => typeof p === "string").slice(0, MAX_PAGES) : [],
    },
  };
}

/** The pages to watch: the ones set, else the website's home page. */
export function watchedPages(s: ReportSettings, siteUrl: string | undefined): string[] {
  if (s.alerts.pages.length) return s.alerts.pages;
  return siteUrl ? [`${siteUrl.replace(/\/+$/, "")}/`] : [];
}

type FormValue = string | string[] | undefined;
const one = (v: FormValue) => (Array.isArray(v) ? v[v.length - 1] : v) ?? "";
const on = (v: FormValue) => one(v) === "1" || one(v) === "on";

/**
 * Reads the settings form. Watched pages must be pages of the account's own
 * website (same host or a subdomain), so the job never fetches anyone else's.
 */
export function settingsFromForm(f: Record<string, FormValue>, siteUrl: string | undefined): { settings: ReportSettings } | { error: string } {
  const d = defaultSettings();
  const lines = one(f.pages)
    .split(/[\s,]+/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length > MAX_PAGES) return { error: `Watch at most ${MAX_PAGES} pages.` };
  const site = siteUrl ? new URL(siteUrl) : null;
  const bare = site?.hostname.replace(/^www\./, "");
  const pages: string[] = [];
  for (const l of lines) {
    let u: URL;
    try {
      u = new URL(l);
    } catch {
      return { error: `"${l.slice(0, 80)}" isn't a full address. Use one like https://www.example.com/pricing.` };
    }
    if (u.protocol !== "https:" && u.protocol !== "http:") return { error: "Watched pages must start with https://." };
    if (!bare) return { error: "Set your website first: watched pages must be on it." };
    const host = u.hostname.toLowerCase();
    if (host !== bare && !host.endsWith(`.${bare}`)) return { error: `${u.hostname} isn't part of your website (${site!.hostname}).` };
    u.hash = "";
    if (!pages.includes(u.toString())) pages.push(u.toString());
  }
  const n = (k: string, min: number, max: number, label: string): number | string => {
    const raw = one(f[k]).trim();
    const v = Number(raw);
    return raw && Number.isInteger(v) && v >= min && v <= max ? v : `${label} must be a whole number from ${min} to ${max}.`;
  };
  const weekday = n("weekday", 0, 6, "The day");
  const drop = n("rank_drop", 1, 50, "The ranking drop");
  const minImp = n("rank_min_impressions", 10, 1_000_000, "The minimum impressions");
  const minScore = n("psi_min", 1, 100, "The lowest PageSpeed score");
  const dropPoints = n("psi_drop", 1, 100, "The PageSpeed drop");
  for (const v of [weekday, drop, minImp, minScore, dropPoints]) if (typeof v === "string") return { error: v };
  return {
    settings: {
      weekly: { enabled: on(f.weekly), weekday: weekday as number },
      alerts: {
        enabled: on(f.alerts),
        rankings: { enabled: on(f.rankings), dropPositions: drop as number, minImpressions: minImp as number },
        indexing: { enabled: on(f.indexing) },
        pagespeed: { enabled: on(f.pagespeed), minScore: minScore as number, dropPoints: dropPoints as number },
        pages: pages.length ? pages : d.alerts.pages,
      },
    },
  };
}
