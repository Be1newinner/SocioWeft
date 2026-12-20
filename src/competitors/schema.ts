/**
 * Competitor tracking's tables, beside the external MCP's own (schema.ts).
 * Kept in their own list so this feature never edits the shared schema file;
 * CompetitorStore runs SCHEMA first (the accounts table they point to), then
 * these. Every statement is idempotent. Days are YYYY-MM-DD text in UTC.
 */
export const COMPETITOR_SCHEMA = [
  // The rival Instagram Business or Creator accounts each account follows (at most MAX_COMPETITORS).
  `CREATE TABLE IF NOT EXISTS mcpx_competitors (
    id                TEXT PRIMARY KEY,
    account_id        TEXT NOT NULL REFERENCES mcpx_accounts(id) ON DELETE CASCADE,
    username          TEXT NOT NULL,
    ig_id             TEXT,
    name              TEXT,
    added_at          TIMESTAMPTZ NOT NULL,
    last_attempt_at   TIMESTAMPTZ,
    last_snapshot_at  TIMESTAMPTZ,
    last_error        TEXT,
    UNIQUE (account_id, username)
  )`,
  `CREATE INDEX IF NOT EXISTS mcpx_competitors_attempt_idx ON mcpx_competitors (last_attempt_at)`,
  // One row per competitor per day: public profile numbers and engagement over the latest posts.
  `CREATE TABLE IF NOT EXISTS mcpx_competitor_snapshots (
    competitor_id    TEXT NOT NULL REFERENCES mcpx_competitors(id) ON DELETE CASCADE,
    day              TEXT NOT NULL,
    followers        INTEGER,
    follows          INTEGER,
    media_count      INTEGER,
    posts_sampled    INTEGER NOT NULL,
    avg_likes        DOUBLE PRECISION,
    avg_comments     DOUBLE PRECISION,
    engagement_rate  DOUBLE PRECISION,
    likes_hidden     BOOLEAN NOT NULL DEFAULT false,
    taken_at         TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (competitor_id, day)
  )`,
  // Their latest posts, as last seen (likes and comments are updated on each snapshot).
  `CREATE TABLE IF NOT EXISTS mcpx_competitor_posts (
    competitor_id   TEXT NOT NULL REFERENCES mcpx_competitors(id) ON DELETE CASCADE,
    media_id        TEXT NOT NULL,
    caption         TEXT,
    media_type      TEXT,
    product_type    TEXT,
    permalink       TEXT,
    posted_at       TIMESTAMPTZ,
    like_count      INTEGER,
    comments_count  INTEGER,
    updated_at      TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (competitor_id, media_id)
  )`,
];
