/**
 * Individual and agency accounts, an agency's clients and its team.
 *
 * - Every account is Individual unless it signed up as an Agency
 *   (mcpx_account_profiles; no row means Individual, so existing accounts
 *   stay as they are). An individual manages only their own account.
 * - An agency's creator is its admin, for good: the agency is their account.
 * - A client is a workspace: an account row in mcpx_accounts that nobody signs
 *   in to (a made-up address on the .invalid domain, no password), named in
 *   mcpx_workspaces. Because it's an account row, every existing table keyed
 *   by account_id (connections, tokens, log, automation, link-in-bio, rank
 *   tracker, reports…) works per client without changing.
 * - The admin invites team members (mcpx_agency_team) and assigns each client
 *   to some of them, as editor or viewer (mcpx_workspace_members). A team
 *   member sees and works on only the clients assigned to them.
 */
export const WORKSPACE_EMAIL_DOMAIN = "workspaces.socioweft.invalid";

export const WORKSPACE_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS mcpx_account_profiles (
    account_id   TEXT PRIMARY KEY REFERENCES mcpx_accounts(id) ON DELETE CASCADE,
    kind         TEXT NOT NULL,
    agency_name  TEXT,
    created_at   TIMESTAMPTZ NOT NULL
  )`,
  // Clients: created_by is the agency (its admin's account).
  `CREATE TABLE IF NOT EXISTS mcpx_workspaces (
    id          TEXT PRIMARY KEY REFERENCES mcpx_accounts(id) ON DELETE CASCADE,
    name        TEXT NOT NULL,
    created_by  TEXT NOT NULL REFERENCES mcpx_accounts(id) ON DELETE CASCADE,
    created_at  TIMESTAMPTZ NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS mcpx_workspaces_agency_idx ON mcpx_workspaces (created_by)`,
  `CREATE TABLE IF NOT EXISTS mcpx_agency_team (
    agency_id   TEXT NOT NULL REFERENCES mcpx_accounts(id) ON DELETE CASCADE,
    account_id  TEXT NOT NULL REFERENCES mcpx_accounts(id) ON DELETE CASCADE,
    created_at  TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (agency_id, account_id)
  )`,
  `CREATE INDEX IF NOT EXISTS mcpx_agency_team_account_idx ON mcpx_agency_team (account_id)`,
  // Who may use a client: the admin (owner) and the team members it is assigned to (editor or viewer).
  `CREATE TABLE IF NOT EXISTS mcpx_workspace_members (
    workspace_id  TEXT NOT NULL REFERENCES mcpx_accounts(id) ON DELETE CASCADE,
    account_id    TEXT NOT NULL REFERENCES mcpx_accounts(id) ON DELETE CASCADE,
    role          TEXT NOT NULL,
    added_by      TEXT NOT NULL,
    created_at    TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (workspace_id, account_id)
  )`,
  `CREATE INDEX IF NOT EXISTS mcpx_workspace_members_account_idx ON mcpx_workspace_members (account_id)`,
  // Team invites. Only a hash of each link's token is kept.
  `CREATE TABLE IF NOT EXISTS mcpx_workspace_invites (
    token_hash   TEXT PRIMARY KEY,
    id           TEXT NOT NULL UNIQUE,
    agency_id    TEXT NOT NULL REFERENCES mcpx_accounts(id) ON DELETE CASCADE,
    email        TEXT NOT NULL,
    invited_by   TEXT NOT NULL,
    created_at   TIMESTAMPTZ NOT NULL,
    expires_at   TIMESTAMPTZ NOT NULL,
    accepted_at  TIMESTAMPTZ
  )`,
  `CREATE INDEX IF NOT EXISTS mcpx_workspace_invites_agency_idx ON mcpx_workspace_invites (agency_id)`,
];
