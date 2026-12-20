/**
 * Link-in-bio tables, in the external MCP's own Postgres database. Like
 * src/external/schema.ts, every statement is idempotent; BioStore runs them
 * once per process and `pnpm db:migrate` runs them by hand.
 *
 * Privacy: an event keeps the time, the link, the referring site's host name,
 * a coarse device kind and a country code. No IP address, user agent, cookie
 * or full referring URL is ever stored.
 */
export const BIO_SCHEMA = [
  // One public page per account, at /l/<handle>.
  `CREATE TABLE IF NOT EXISTS mcpx_bio_pages (
    account_id  TEXT PRIMARY KEY REFERENCES mcpx_accounts(id) ON DELETE CASCADE,
    handle      TEXT NOT NULL UNIQUE,
    title       TEXT NOT NULL,
    bio         TEXT NOT NULL,
    avatar_url  TEXT,
    theme       TEXT NOT NULL,
    published   BOOLEAN NOT NULL DEFAULT false,
    created_at  TIMESTAMPTZ NOT NULL,
    updated_at  TIMESTAMPTZ NOT NULL
  )`,
  // Who used each handle. No foreign key on purpose: the row outlives a deleted account,
  // so a released handle stays held for its old owner (HANDLE_HOLD_DAYS) and old links
  // already posted on Instagram can't start showing a stranger's page.
  `CREATE TABLE IF NOT EXISTS mcpx_bio_handles (
    handle       TEXT PRIMARY KEY,
    account_id   TEXT NOT NULL,
    released_at  TIMESTAMPTZ
  )`,
  // The page's links, in order. Visitors are only ever redirected to these.
  `CREATE TABLE IF NOT EXISTS mcpx_bio_links (
    id          TEXT PRIMARY KEY,
    account_id  TEXT NOT NULL REFERENCES mcpx_accounts(id) ON DELETE CASCADE,
    position    INTEGER NOT NULL,
    title       TEXT NOT NULL,
    url         TEXT NOT NULL,
    enabled     BOOLEAN NOT NULL DEFAULT true,
    created_at  TIMESTAMPTZ NOT NULL,
    updated_at  TIMESTAMPTZ NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS mcpx_bio_links_account_idx ON mcpx_bio_links (account_id, position)`,
  // Page views (link_id NULL) and clicks. A deleted link's clicks stay, for history.
  `CREATE TABLE IF NOT EXISTS mcpx_bio_events (
    id          BIGSERIAL PRIMARY KEY,
    account_id  TEXT NOT NULL REFERENCES mcpx_accounts(id) ON DELETE CASCADE,
    kind        TEXT NOT NULL,
    link_id     TEXT,
    at          TIMESTAMPTZ NOT NULL,
    day         TEXT NOT NULL,
    referrer    TEXT,
    device      TEXT NOT NULL,
    country     TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS mcpx_bio_events_account_day_idx ON mcpx_bio_events (account_id, day)`,
];
