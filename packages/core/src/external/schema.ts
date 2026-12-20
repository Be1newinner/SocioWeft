/**
 * The external MCP's tables, in its own Postgres database (EXTERNAL_DATABASE_URL),
 * never the admin panel's. Every statement is idempotent: the app runs them
 * once per process before its first query, and `pnpm db:migrate` runs them by
 * hand. Times are written by the app, so the SQL stays plain.
 */
import { AUTOMATION_SCHEMA } from "../automation/schema.js";

export const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS mcpx_accounts (
    id               TEXT PRIMARY KEY,
    email            TEXT NOT NULL UNIQUE,
    password_hash    TEXT,
    verified         BOOLEAN NOT NULL DEFAULT false,
    session_version  INTEGER NOT NULL DEFAULT 0,
    enabled          BOOLEAN NOT NULL DEFAULT false,
    enabled_at       TIMESTAMPTZ,
    created_at       TIMESTAMPTZ NOT NULL
  )`,
  // Connector tokens: only a SHA-256 hash of each token is kept.
  `CREATE TABLE IF NOT EXISTS mcpx_tokens (
    token_hash    TEXT PRIMARY KEY,
    id            TEXT NOT NULL UNIQUE,
    account_id    TEXT NOT NULL REFERENCES mcpx_accounts(id) ON DELETE CASCADE,
    name          TEXT NOT NULL,
    prefix        TEXT NOT NULL,
    created_at    TIMESTAMPTZ NOT NULL,
    last_used_at  TIMESTAMPTZ,
    revoked_at    TIMESTAMPTZ
  )`,
  `CREATE INDEX IF NOT EXISTS mcpx_tokens_account_idx ON mcpx_tokens (account_id)`,
  // Each service's keys or sign-in, sealed with ENCRYPTION_KEY (AES-256-GCM).
  `CREATE TABLE IF NOT EXISTS mcpx_connections (
    account_id  TEXT NOT NULL REFERENCES mcpx_accounts(id) ON DELETE CASCADE,
    service     TEXT NOT NULL,
    sealed      TEXT NOT NULL,
    updated_at  TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (account_id, service)
  )`,
  // What each account's connectors and settings did: tool arguments, never keys or answers.
  `CREATE TABLE IF NOT EXISTS mcpx_activity_log (
    id          BIGSERIAL PRIMARY KEY,
    account_id  TEXT NOT NULL REFERENCES mcpx_accounts(id) ON DELETE CASCADE,
    at          TIMESTAMPTZ NOT NULL,
    who         TEXT NOT NULL,
    tool        TEXT,
    resource    TEXT NOT NULL,
    target      TEXT,
    outcome     TEXT NOT NULL,
    params      TEXT,
    error       TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS mcpx_activity_log_account_idx ON mcpx_activity_log (account_id, id)`,
  // Weekly report emails and SEO alerts: each account's settings (JSON) and what the last checks saw.
  `CREATE TABLE IF NOT EXISTS mcpx_reports (
    account_id         TEXT PRIMARY KEY REFERENCES mcpx_accounts(id) ON DELETE CASCADE,
    settings           TEXT NOT NULL,
    state              TEXT NOT NULL,
    weekly_enabled     BOOLEAN NOT NULL DEFAULT false,
    alerts_enabled     BOOLEAN NOT NULL DEFAULT false,
    report_sent_at     TIMESTAMPTZ,
    alerts_checked_at  TIMESTAMPTZ,
    updated_at         TIMESTAMPTZ NOT NULL
  )`,
  // OAuth clients that registered themselves (RFC 7591), e.g. Claude. Only a hash of a client secret is kept.
  `CREATE TABLE IF NOT EXISTS mcpx_oauth_clients (
    id             TEXT PRIMARY KEY,
    secret_hash    TEXT,
    name           TEXT NOT NULL,
    redirect_uris  TEXT NOT NULL,
    auth_method    TEXT NOT NULL,
    created_at     TIMESTAMPTZ NOT NULL
  )`,
  // One row per app an account approved: its current access and refresh token hashes (rotated on every refresh).
  `CREATE TABLE IF NOT EXISTS mcpx_oauth_grants (
    id                  TEXT PRIMARY KEY,
    account_id          TEXT NOT NULL REFERENCES mcpx_accounts(id) ON DELETE CASCADE,
    client_id           TEXT NOT NULL,
    client_name         TEXT NOT NULL,
    scope               TEXT NOT NULL,
    resource            TEXT NOT NULL,
    access_hash         TEXT,
    access_expires_at   TIMESTAMPTZ,
    refresh_hash        TEXT,
    refresh_expires_at  TIMESTAMPTZ,
    prev_refresh_hash   TEXT,
    created_at          TIMESTAMPTZ NOT NULL,
    last_used_at        TIMESTAMPTZ,
    revoked_at          TIMESTAMPTZ
  )`,
  `CREATE INDEX IF NOT EXISTS mcpx_oauth_grants_account_idx ON mcpx_oauth_grants (account_id)`,
  `CREATE INDEX IF NOT EXISTS mcpx_oauth_grants_access_idx ON mcpx_oauth_grants (access_hash)`,
  `CREATE INDEX IF NOT EXISTS mcpx_oauth_grants_refresh_idx ON mcpx_oauth_grants (refresh_hash)`,
  `CREATE INDEX IF NOT EXISTS mcpx_oauth_grants_prev_idx ON mcpx_oauth_grants (prev_refresh_hash)`,
  // Accounts the owner disabled (the admin panel, src/site/store.ts, writes it). Here too, so every
  // background job can skip them even before the site's own tables were first used.
  `CREATE TABLE IF NOT EXISTS mcpx_site_account_flags (
    account_id   TEXT PRIMARY KEY,
    disabled_at  TIMESTAMPTZ NOT NULL,
    disabled_by  TEXT NOT NULL,
    reason       TEXT
  )`,
  // Instagram automation (src/automation/schema.ts).
  ...AUTOMATION_SCHEMA,
];

/** SQL that is true when the account in `column` was disabled by the owner. Background jobs skip those. */
export const disabledAccount = (column: string) => `${column} IN (SELECT account_id FROM mcpx_site_account_flags)`;
