/**
 * The external MCP's tables, in its own Postgres database (EXTERNAL_DATABASE_URL),
 * never the admin panel's. Every statement is idempotent: the app runs them
 * once per process before its first query, and `pnpm db:migrate` runs them by
 * hand. Times are written by the app, so the SQL stays plain.
 */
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
];
