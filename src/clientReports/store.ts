import type { ExternalStore } from "../external/store.js";
import { ensureTables } from "../external/tables.js";
import { imageFromJson, type PdfImage } from "../pdf/writer.js";

/**
 * Client report settings: the branding (logo, colours, name, footer), kept on
 * the agency (or the individual's own account) and used for all its clients;
 * and each workspace's monthly email (who gets it, and the last month sent).
 */
export const REPORT_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS mcpx_report_branding (
    account_id     TEXT PRIMARY KEY REFERENCES mcpx_accounts(id) ON DELETE CASCADE,
    brand_name     TEXT,
    logo           TEXT,
    logo_source    TEXT,
    primary_color  TEXT NOT NULL,
    accent_color   TEXT NOT NULL,
    footer         TEXT,
    updated_at     TIMESTAMPTZ NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS mcpx_report_schedule (
    account_id       TEXT PRIMARY KEY REFERENCES mcpx_accounts(id) ON DELETE CASCADE,
    recipients       TEXT NOT NULL,
    enabled          BOOLEAN NOT NULL,
    last_sent_month  TEXT,
    last_error       TEXT,
    updated_at       TIMESTAMPTZ NOT NULL
  )`,
];

export interface Branding {
  brandName: string | null;
  logo: PdfImage | null;
  logoSource: string | null;
  primary: string;
  accent: string;
  footer: string | null;
}

export interface Schedule {
  recipients: string[];
  enabled: boolean;
  lastSentMonth: string | null;
  lastError: string | null;
}

export const DEFAULT_BRANDING: Branding = { brandName: null, logo: null, logoSource: null, primary: "#14213d", accent: "#ef6a4c", footer: null };
export const MAX_RECIPIENTS = 5;
export const validHex = (v: string) => /^#[0-9a-f]{6}$/i.test(v.trim());

export class ReportStore {
  constructor(
    private readonly store: ExternalStore,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private async q<R = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<R[]> {
    await ensureTables(this.store, "client-reports", REPORT_SCHEMA);
    return (await this.store.parts().db.query<R>(sql, params)).rows;
  }

  async branding(ownerId: string): Promise<Branding> {
    const [r] = await this.q<{ brand_name: string | null; logo: string | null; logo_source: string | null; primary_color: string; accent_color: string; footer: string | null }>(
      `SELECT brand_name, logo, logo_source, primary_color, accent_color, footer FROM mcpx_report_branding WHERE account_id = $1`,
      [ownerId],
    );
    if (!r) return DEFAULT_BRANDING;
    return {
      brandName: r.brand_name,
      logo: imageFromJson(r.logo),
      logoSource: r.logo_source,
      primary: validHex(r.primary_color) ? r.primary_color : DEFAULT_BRANDING.primary,
      accent: validHex(r.accent_color) ? r.accent_color : DEFAULT_BRANDING.accent,
      footer: r.footer,
    };
  }

  /** Saves the branding. `logo` undefined keeps the current logo; null removes it. */
  async saveBranding(ownerId: string, b: { brandName: string | null; primary: string; accent: string; footer: string | null; logo?: { json: string; source: string } | null }): Promise<void> {
    const at = this.now().toISOString();
    const [had] = await this.q(`SELECT 1 FROM mcpx_report_branding WHERE account_id = $1`, [ownerId]);
    if (!had) await this.q(`INSERT INTO mcpx_report_branding (account_id, primary_color, accent_color, updated_at) VALUES ($1, $2, $3, $4)`, [ownerId, b.primary, b.accent, at]);
    await this.q(`UPDATE mcpx_report_branding SET brand_name = $2, primary_color = $3, accent_color = $4, footer = $5, updated_at = $6 WHERE account_id = $1`, [ownerId, b.brandName, b.primary, b.accent, b.footer, at]);
    if (b.logo !== undefined) await this.q(`UPDATE mcpx_report_branding SET logo = $2, logo_source = $3 WHERE account_id = $1`, [ownerId, b.logo?.json ?? null, b.logo?.source ?? null]);
  }

  async schedule(accountId: string): Promise<Schedule> {
    const [r] = await this.q<{ recipients: string; enabled: boolean; last_sent_month: string | null; last_error: string | null }>(
      `SELECT recipients, enabled, last_sent_month, last_error FROM mcpx_report_schedule WHERE account_id = $1`,
      [accountId],
    );
    return r ? { recipients: r.recipients.split(",").filter(Boolean), enabled: r.enabled === true, lastSentMonth: r.last_sent_month, lastError: r.last_error } : { recipients: [], enabled: false, lastSentMonth: null, lastError: null };
  }

  async saveSchedule(accountId: string, recipients: string[], enabled: boolean): Promise<void> {
    const at = this.now().toISOString();
    const updated = await this.q(`UPDATE mcpx_report_schedule SET recipients = $2, enabled = $3, updated_at = $4 WHERE account_id = $1 RETURNING account_id`, [accountId, recipients.join(","), enabled, at]);
    if (!updated.length) await this.q(`INSERT INTO mcpx_report_schedule (account_id, recipients, enabled, updated_at) VALUES ($1, $2, $3, $4)`, [accountId, recipients.join(","), enabled, at]);
  }

  /** Workspaces whose monthly email for `month` hasn't gone yet. */
  async dueSchedules(month: string, limit = 50, accountId?: string): Promise<{ accountId: string; recipients: string[] }[]> {
    const lim = Math.max(1, Math.min(500, Math.floor(limit)));
    const rows = await this.q<{ account_id: string; recipients: string }>(
      `SELECT account_id, recipients FROM mcpx_report_schedule WHERE enabled = true AND (last_sent_month IS NULL OR last_sent_month < $1)${accountId ? " AND account_id = $2" : ""} ORDER BY updated_at LIMIT ${lim}`,
      accountId ? [month, accountId] : [month],
    );
    return rows.map((r) => ({ accountId: r.account_id, recipients: r.recipients.split(",").filter(Boolean) }));
  }

  /**
   * Takes a workspace's month before anything is sent, so two runs, or a run
   * that was cut off after sending, can't email it twice. True for the run
   * that took it. A month that failed isn't retried every day either.
   */
  async claimMonth(accountId: string, month: string): Promise<boolean> {
    const rows = await this.q(
      `UPDATE mcpx_report_schedule SET last_sent_month = $2, last_error = NULL WHERE account_id = $1 AND enabled = true AND (last_sent_month IS NULL OR last_sent_month < $2) RETURNING account_id`,
      [accountId, month],
    );
    return rows.length > 0;
  }

  /** Marks a month as done for a workspace (sent, or failed: a failure isn't retried every day). */
  async markSent(accountId: string, month: string, error: string | null): Promise<void> {
    await this.q(`UPDATE mcpx_report_schedule SET last_sent_month = $2, last_error = $3 WHERE account_id = $1`, [accountId, month, error ? error.slice(0, 500) : null]);
  }
}
