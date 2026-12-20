/**
 * Keyword rank tracker: the keywords each account (or client) tracks, and
 * one position per keyword per day, checked by the daily job with the
 * account's own DataForSEO connection.
 */
export const RANK_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS mcpx_rank_keywords (
    id              TEXT PRIMARY KEY,
    account_id      TEXT NOT NULL REFERENCES mcpx_accounts(id) ON DELETE CASCADE,
    keyword         TEXT NOT NULL,
    market          TEXT NOT NULL,
    location_code   INTEGER,
    location_name   TEXT,
    device          TEXT NOT NULL,
    depth           INTEGER NOT NULL,
    created_at      TIMESTAMPTZ NOT NULL,
    attempted_day   TEXT,
    last_error      TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS mcpx_rank_keywords_account_idx ON mcpx_rank_keywords (account_id)`,
  `CREATE INDEX IF NOT EXISTS mcpx_rank_keywords_due_idx ON mcpx_rank_keywords (attempted_day)`,
  // One row per keyword per UTC day. position NULL: not in the results read (beyond depth).
  `CREATE TABLE IF NOT EXISTS mcpx_rank_checks (
    keyword_id   TEXT NOT NULL REFERENCES mcpx_rank_keywords(id) ON DELETE CASCADE,
    account_id   TEXT NOT NULL REFERENCES mcpx_accounts(id) ON DELETE CASCADE,
    day          TEXT NOT NULL,
    position     INTEGER,
    url          TEXT,
    domain       TEXT NOT NULL,
    cost_micros  INTEGER NOT NULL,
    checked_at   TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (keyword_id, day)
  )`,
  `CREATE INDEX IF NOT EXISTS mcpx_rank_checks_account_idx ON mcpx_rank_checks (account_id, day)`,
];
