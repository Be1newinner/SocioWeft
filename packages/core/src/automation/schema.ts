/**
 * Tables for Instagram automation (comment-to-DM and the rest), beside the
 * external MCP's own tables and in the same database. Idempotent, like
 * SCHEMA in ../external/schema.ts, which runs these too.
 */
export const AUTOMATION_SCHEMA = [
  // Which account an Instagram professional account's webhooks belong to, with its Page and sealed Page token.
  `CREATE TABLE IF NOT EXISTS mcpx_ig_routes (
    ig_user_id     TEXT PRIMARY KEY,
    account_id     TEXT NOT NULL REFERENCES mcpx_accounts(id) ON DELETE CASCADE,
    username       TEXT NOT NULL,
    page_id        TEXT NOT NULL,
    sealed         TEXT NOT NULL,
    enabled        BOOLEAN NOT NULL DEFAULT true,
    subscribed_at  TIMESTAMPTZ,
    updated_at     TIMESTAMPTZ NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS mcpx_ig_routes_account_idx ON mcpx_ig_routes (account_id)`,
  // Rules: what triggers them and what they send. config is JSON (no secrets).
  `CREATE TABLE IF NOT EXISTS mcpx_ig_rules (
    id            TEXT PRIMARY KEY,
    account_id    TEXT NOT NULL REFERENCES mcpx_accounts(id) ON DELETE CASCADE,
    ig_user_id    TEXT NOT NULL,
    name          TEXT NOT NULL,
    kind          TEXT NOT NULL,
    enabled       BOOLEAN NOT NULL DEFAULT false,
    config        TEXT NOT NULL,
    created_at    TIMESTAMPTZ NOT NULL,
    updated_at    TIMESTAMPTZ NOT NULL,
    activated_at  TIMESTAMPTZ
  )`,
  `CREATE INDEX IF NOT EXISTS mcpx_ig_rules_ig_idx ON mcpx_ig_rules (ig_user_id, enabled)`,
  `CREATE INDEX IF NOT EXISTS mcpx_ig_rules_account_idx ON mcpx_ig_rules (account_id)`,
  // Every webhook event handled once: a comment id or message id may arrive again (Meta retries).
  `CREATE TABLE IF NOT EXISTS mcpx_ig_events (
    ig_user_id  TEXT NOT NULL,
    event_key   TEXT NOT NULL,
    at          TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (ig_user_id, event_key)
  )`,
  // People who interacted, per Instagram account (IGSID = Instagram-scoped id).
  `CREATE TABLE IF NOT EXISTS mcpx_ig_contacts (
    ig_user_id       TEXT NOT NULL,
    igsid            TEXT NOT NULL,
    account_id       TEXT NOT NULL REFERENCES mcpx_accounts(id) ON DELETE CASCADE,
    username         TEXT,
    email            TEXT,
    phone            TEXT,
    follows          BOOLEAN,
    tags             TEXT NOT NULL DEFAULT '[]',
    state            TEXT,
    first_seen_at    TIMESTAMPTZ NOT NULL,
    last_inbound_at  TIMESTAMPTZ,
    last_seen_at     TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (ig_user_id, igsid)
  )`,
  `CREATE INDEX IF NOT EXISTS mcpx_ig_contacts_account_idx ON mcpx_ig_contacts (account_id, last_seen_at)`,
  // What each rule sent, or why it didn't.
  `CREATE TABLE IF NOT EXISTS mcpx_ig_sends (
    id          BIGSERIAL PRIMARY KEY,
    account_id  TEXT NOT NULL REFERENCES mcpx_accounts(id) ON DELETE CASCADE,
    ig_user_id  TEXT NOT NULL,
    rule_id     TEXT,
    igsid       TEXT,
    step        TEXT NOT NULL,
    status      TEXT NOT NULL,
    detail      TEXT,
    at          TIMESTAMPTZ NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS mcpx_ig_sends_account_idx ON mcpx_ig_sends (account_id, id)`,
  `CREATE INDEX IF NOT EXISTS mcpx_ig_sends_rule_idx ON mcpx_ig_sends (rule_id, igsid, step)`,
  // Tracked links: each button in a link DM points to /r/<token>, which counts the click and redirects.
  `CREATE TABLE IF NOT EXISTS mcpx_ig_links (
    token       TEXT PRIMARY KEY,
    account_id  TEXT NOT NULL REFERENCES mcpx_accounts(id) ON DELETE CASCADE,
    ig_user_id  TEXT NOT NULL,
    rule_id     TEXT NOT NULL,
    igsid       TEXT NOT NULL,
    url         TEXT NOT NULL,
    clicks      INTEGER NOT NULL DEFAULT 0,
    created_at  TIMESTAMPTZ NOT NULL,
    clicked_at  TIMESTAMPTZ
  )`,
  `CREATE INDEX IF NOT EXISTS mcpx_ig_links_rule_idx ON mcpx_ig_links (rule_id, igsid)`,
  // Work for later: follow-ups, and comments held back by the hourly send limit.
  `CREATE TABLE IF NOT EXISTS mcpx_ig_jobs (
    id          BIGSERIAL PRIMARY KEY,
    account_id  TEXT NOT NULL REFERENCES mcpx_accounts(id) ON DELETE CASCADE,
    ig_user_id  TEXT NOT NULL,
    kind        TEXT NOT NULL,
    payload     TEXT NOT NULL,
    due_at      TIMESTAMPTZ NOT NULL,
    tries       INTEGER NOT NULL DEFAULT 0,
    done_at     TIMESTAMPTZ
  )`,
  `CREATE INDEX IF NOT EXISTS mcpx_ig_jobs_due_idx ON mcpx_ig_jobs (done_at, due_at)`,
];
