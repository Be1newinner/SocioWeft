import { createHash, randomBytes } from "node:crypto";
import { normalEmail, type Account, type Db, type ExternalStore } from "../external/store.js";
import { ensureTables } from "../external/tables.js";
import { WORKSPACE_EMAIL_DOMAIN, WORKSPACE_SCHEMA } from "./schema.js";

/**
 * Individual and agency accounts, clients, team and assignments (see
 * schema.ts). The dashboard signs a person in as their own account, then works
 * on the data of the workspace they picked: their own account, or a client
 * they own (agency admin) or are assigned to (team member).
 */

export type Kind = "individual" | "agency";
/** owner: the agency's admin (or an account's own self). editor and viewer: a team member assigned to a client. */
export type Role = "owner" | "editor" | "viewer";
export type AssignRole = "editor" | "viewer";
export const ASSIGN_ROLES: AssignRole[] = ["editor", "viewer"];
export const ROLE_NAMES: Record<Role, string> = { owner: "Admin", editor: "Editor", viewer: "Viewer" };
export const ROLE_HELP: Record<Role, string> = {
  owner: "Everything, including clients and the team",
  editor: "Changes the client's settings, connections, automations and posts",
  viewer: "Sees the client's numbers and settings, changes nothing",
};

export const MAX_CLIENTS = 100;
export const MAX_TEAM = 50;
export const INVITE_DAYS = 7;

export interface Profile {
  kind: Kind;
  agencyName: string | null;
}

export interface WorkspaceSummary {
  id: string;
  name: string;
  role: Role;
  /** The person's own account. */
  personal: boolean;
  /** For a client: the agency it belongs to. */
  agencyId: string | null;
}

/** What the signed-in pages show about the workspace in use (the top bar's picker and the sidebar). */
export interface WorkspaceBadge {
  current: WorkspaceSummary;
  all: WorkspaceSummary[];
  me: { id: string; email: string };
  /** The person's own account type. */
  kind: Kind;
  /** True when the person is on some agency's team (so the sidebar shows their clients). */
  onTeam: boolean;
}

export interface Client {
  id: string;
  name: string;
  createdAt: string;
  assigned: { accountId: string; email: string; role: AssignRole }[];
}

export interface TeamMember {
  accountId: string;
  email: string;
  joinedAt: string;
}

export interface Invite {
  id: string;
  email: string;
  invitedBy: string;
  expiresAt: string;
}

const hash = (v: string) => createHash("sha256").update(v).digest("hex");
const iso = (v: unknown) => new Date(v as string).toISOString();
const asAssign = (r: unknown): AssignRole => (r === "editor" ? "editor" : "viewer");
const asRole = (r: unknown): Role => (r === "owner" ? "owner" : asAssign(r));

export const isWorkspaceEmail = (email: string) => normalEmail(email).endsWith(`@${WORKSPACE_EMAIL_DOMAIN}`);

/** A client or agency name: one line, 1 to 60 characters. */
export function cleanWorkspaceName(input: string): string | null {
  const n = input.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 60);
  return n || null;
}

/**
 * What a role may post on the dashboard. A viewer may only switch, accept an
 * invite, leave a team, sign out, and change or delete their own account.
 * Everyone else may post; the agency pages check admin-only steps themselves.
 */
export function mayPost(role: Role, route: string): boolean {
  if (role !== "viewer") return true;
  return ["logout", "workspaces/switch", "agency/leave", "invite/accept", "password", "account/delete"].includes(route);
}

export class WorkspaceStore {
  private readonly db: Db;

  constructor(
    private readonly store: ExternalStore,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.db = store.parts().db;
  }

  private async q<R = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<R[]> {
    await ensureTables(this.store, "workspaces", WORKSPACE_SCHEMA);
    return (await this.db.query<R>(sql, params)).rows;
  }

  private at = () => this.now().toISOString();

  // ---------- Account type ----------
  async profile(accountId: string): Promise<Profile> {
    const [r] = await this.q<{ kind: string; agency_name: string | null }>(`SELECT kind, agency_name FROM mcpx_account_profiles WHERE account_id = $1`, [accountId]);
    return { kind: r?.kind === "agency" ? "agency" : "individual", agencyName: r?.agency_name ?? null };
  }

  /** Sets the type chosen at sign-up. */
  async setProfile(accountId: string, p: Profile): Promise<void> {
    await this.q(
      `INSERT INTO mcpx_account_profiles (account_id, kind, agency_name, created_at) VALUES ($1, $2, $3, $4)
       ON CONFLICT (account_id) DO UPDATE SET kind = EXCLUDED.kind, agency_name = EXCLUDED.agency_name`,
      [accountId, p.kind, p.kind === "agency" ? p.agencyName : null, this.at()],
    );
  }

  // ---------- Which workspaces a person may use ----------
  /** Their own account first, then their clients by name. */
  async list(me: Account): Promise<WorkspaceSummary[]> {
    const [profile, rows] = await Promise.all([
      this.profile(me.id),
      this.q<{ workspace_id: string; role: string; name: string; created_by: string }>(
        `SELECT m.workspace_id, m.role, w.name, w.created_by FROM mcpx_workspace_members m JOIN mcpx_workspaces w ON w.id = m.workspace_id WHERE m.account_id = $1`,
        [me.id],
      ),
    ]);
    const own: WorkspaceSummary = { id: me.id, name: profile.kind === "agency" ? (profile.agencyName ?? "Your agency") : "Your account", role: "owner", personal: true, agencyId: null };
    const clients = rows
      .map((r) => ({ id: r.workspace_id, name: r.name, role: asRole(r.role), personal: false, agencyId: r.created_by }))
      .sort((a, b) => a.name.localeCompare(b.name));
    return [own, ...clients];
  }

  /** The person's role in a workspace, or null when they may not use it. */
  async role(me: Account, workspaceId: string): Promise<Role | null> {
    if (workspaceId === me.id) return "owner";
    const [r] = await this.q<{ role: string }>(`SELECT role FROM mcpx_workspace_members WHERE workspace_id = $1 AND account_id = $2`, [workspaceId, me.id]);
    return r ? asRole(r.role) : null;
  }

  /**
   * The workspace a request works on: the one in the person's cookie if they
   * may still use it, else their own account. The account handed back is the
   * workspace's, with the person's email and password state laid over it, so
   * pages and logs name the person while every query uses the workspace's id.
   */
  async resolve(me: Account, wanted: string | undefined): Promise<{ account: Account & { workspace: WorkspaceBadge }; role: Role }> {
    const [all, profile, team] = await Promise.all([this.list(me), this.profile(me.id), this.q(`SELECT 1 FROM mcpx_agency_team WHERE account_id = $1 LIMIT 1`, [me.id])]);
    let current = (wanted && all.find((w) => w.id === wanted)) || all[0];
    let ws: Account | null = current.id === me.id ? me : await this.store.account(current.id);
    if (!ws) {
      current = all[0];
      ws = me;
    }
    return {
      account: { ...ws, email: me.email, hasPassword: me.hasPassword, sessionVersion: me.sessionVersion, workspace: { current, all, me: { id: me.id, email: me.email }, kind: profile.kind, onTeam: team.length > 0 } },
      role: current.role,
    };
  }

  // ---------- Clients (agency admin) ----------
  /** A new client for an agency; its admin owns it. */
  async createClient(agency: Account, name: string): Promise<{ id: string } | { error: string }> {
    if ((await this.profile(agency.id)).kind !== "agency") return { error: "Only an agency account can add clients." };
    const [{ n }] = await this.q<{ n: number }>(`SELECT count(*)::int AS n FROM mcpx_workspaces WHERE created_by = $1`, [agency.id]);
    if (Number(n) >= MAX_CLIENTS) return { error: `An agency can have at most ${MAX_CLIENTS} clients.` };
    // An account row nobody can sign in to: no password, and an address that can't receive mail or come from Google.
    const ws = await this.store.createAccount(`ws-${randomBytes(12).toString("hex")}@${WORKSPACE_EMAIL_DOMAIN}`, { verified: true });
    if (!ws) return { error: "That client couldn't be added. Try again." };
    const at = this.at();
    await this.q(`INSERT INTO mcpx_workspaces (id, name, created_by, created_at) VALUES ($1, $2, $3, $4)`, [ws.id, name, agency.id, at]);
    await this.q(`INSERT INTO mcpx_workspace_members (workspace_id, account_id, role, added_by, created_at) VALUES ($1, $2, 'owner', $2, $3)`, [ws.id, agency.id, at]);
    await this.store.log(agency.id, { who: agency.email, tool: null, resource: "agency", target: `client ${name}`, outcome: "applied", params: { added: true } });
    return { id: ws.id };
  }

  /** The agency's clients, with who each is assigned to. */
  async clients(agencyId: string): Promise<Client[]> {
    const [rows, assigned] = await Promise.all([
      this.q<{ id: string; name: string; created_at: unknown }>(`SELECT id, name, created_at FROM mcpx_workspaces WHERE created_by = $1 ORDER BY name`, [agencyId]),
      this.q<{ workspace_id: string; account_id: string; role: string; email: string }>(
        `SELECT m.workspace_id, m.account_id, m.role, a.email FROM mcpx_workspace_members m JOIN mcpx_workspaces w ON w.id = m.workspace_id JOIN mcpx_accounts a ON a.id = m.account_id
         WHERE w.created_by = $1 AND m.role <> 'owner' ORDER BY a.email`,
        [agencyId],
      ),
    ]);
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      createdAt: iso(r.created_at),
      assigned: assigned.filter((a) => a.workspace_id === r.id).map((a) => ({ accountId: a.account_id, email: a.email, role: asAssign(a.role) })),
    }));
  }

  private async ownsClient(agencyId: string, clientId: string): Promise<string | null> {
    const [r] = await this.q<{ name: string }>(`SELECT name FROM mcpx_workspaces WHERE id = $1 AND created_by = $2`, [clientId, agencyId]);
    return r?.name ?? null;
  }

  async renameClient(agency: Account, clientId: string, name: string): Promise<boolean> {
    const rows = await this.q(`UPDATE mcpx_workspaces SET name = $3 WHERE id = $1 AND created_by = $2 RETURNING id`, [clientId, agency.id, name]);
    if (rows.length) await this.store.log(agency.id, { who: agency.email, tool: null, resource: "agency", target: `client ${name}`, outcome: "applied", params: { renamed: true } });
    return rows.length > 0;
  }

  /** Deletes a client and everything it owns (its account row cascades). */
  async deleteClient(agency: Account, clientId: string): Promise<boolean> {
    const name = await this.ownsClient(agency.id, clientId);
    if (!name) return false;
    await this.store.deleteAccount(clientId);
    await this.store.log(agency.id, { who: agency.email, tool: null, resource: "agency", target: `client ${name}`, outcome: "applied", params: { deleted: true } });
    return true;
  }

  /** Gives a team member a client, as editor or viewer (or changes their role on it). */
  async assign(agency: Account, clientId: string, accountId: string, role: AssignRole): Promise<true | { error: string }> {
    const name = await this.ownsClient(agency.id, clientId);
    if (!name) return { error: "No such client." };
    if (accountId === agency.id) return { error: "You're the admin: every client is already yours." };
    const [member] = await this.q<{ email: string }>(`SELECT a.email FROM mcpx_agency_team t JOIN mcpx_accounts a ON a.id = t.account_id WHERE t.agency_id = $1 AND t.account_id = $2`, [agency.id, accountId]);
    if (!member) return { error: "That person isn't on your team." };
    await this.q(
      `INSERT INTO mcpx_workspace_members (workspace_id, account_id, role, added_by, created_at) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (workspace_id, account_id) DO UPDATE SET role = EXCLUDED.role`,
      [clientId, accountId, role, agency.id, this.at()],
    );
    await this.store.log(clientId, { who: agency.email, tool: null, resource: "agency", target: `assigned ${member.email}`, outcome: "applied", params: { role } });
    return true;
  }

  async unassign(agency: Account, clientId: string, accountId: string): Promise<boolean> {
    if (accountId === agency.id || !(await this.ownsClient(agency.id, clientId))) return false;
    const rows = await this.q(`DELETE FROM mcpx_workspace_members WHERE workspace_id = $1 AND account_id = $2 AND role <> 'owner' RETURNING account_id`, [clientId, accountId]);
    if (rows.length) await this.store.log(clientId, { who: agency.email, tool: null, resource: "agency", target: `unassigned ${accountId}`, outcome: "applied" });
    return rows.length > 0;
  }

  // ---------- Team ----------
  async team(agencyId: string): Promise<TeamMember[]> {
    const rows = await this.q<{ account_id: string; email: string; created_at: unknown }>(
      `SELECT t.account_id, a.email, t.created_at FROM mcpx_agency_team t JOIN mcpx_accounts a ON a.id = t.account_id WHERE t.agency_id = $1 ORDER BY a.email`,
      [agencyId],
    );
    return rows.map((r) => ({ accountId: r.account_id, email: r.email, joinedAt: iso(r.created_at) }));
  }

  /** Agencies the person is on the team of. */
  async agenciesOf(me: Account): Promise<{ id: string; name: string }[]> {
    const rows = await this.q<{ agency_id: string; agency_name: string | null; email: string }>(
      `SELECT t.agency_id, p.agency_name, a.email FROM mcpx_agency_team t JOIN mcpx_accounts a ON a.id = t.agency_id LEFT JOIN mcpx_account_profiles p ON p.account_id = t.agency_id WHERE t.account_id = $1`,
      [me.id],
    );
    return rows.map((r) => ({ id: r.agency_id, name: r.agency_name ?? `${r.email}'s agency` }));
  }

  /** Takes someone off the team, and off every client of the agency. The admin can't be removed. */
  async removeFromTeam(agencyId: string, accountId: string, by: string): Promise<boolean> {
    if (accountId === agencyId) return false;
    const mine = await this.q<{ id: string }>(`SELECT id FROM mcpx_workspaces WHERE created_by = $1`, [agencyId]);
    for (const c of mine) await this.q(`DELETE FROM mcpx_workspace_members WHERE workspace_id = $1 AND account_id = $2 AND role <> 'owner'`, [c.id, accountId]);
    const rows = await this.q(`DELETE FROM mcpx_agency_team WHERE agency_id = $1 AND account_id = $2 RETURNING account_id`, [agencyId, accountId]);
    if (rows.length) await this.store.log(agencyId, { who: by, tool: null, resource: "agency", target: `team ${accountId}`, outcome: "applied", params: { removed: true } });
    return rows.length > 0;
  }

  // ---------- Team invites ----------
  /** A one-week invite to join the agency's team; the token is returned only here. */
  async invite(agency: Account, email: string): Promise<{ token: string } | { error: string }> {
    const e = normalEmail(email);
    if (isWorkspaceEmail(e) || e === normalEmail(agency.email)) return { error: "Enter the team member's own email address." };
    const team = await this.team(agency.id);
    if (team.some((m) => m.email === e)) return { error: "That person is already on your team." };
    if (team.length >= MAX_TEAM) return { error: `A team can have at most ${MAX_TEAM} members.` };
    // A new invite to the same address replaces the old one.
    await this.q(`DELETE FROM mcpx_workspace_invites WHERE agency_id = $1 AND email = $2 AND accepted_at IS NULL`, [agency.id, e]);
    const token = randomBytes(32).toString("base64url");
    const at = this.now();
    await this.q(`INSERT INTO mcpx_workspace_invites (token_hash, id, agency_id, email, invited_by, created_at, expires_at) VALUES ($1, $2, $3, $4, $5, $6, $7)`, [
      hash(token),
      randomBytes(8).toString("hex"),
      agency.id,
      e,
      agency.email,
      at.toISOString(),
      new Date(at.getTime() + INVITE_DAYS * 86_400_000).toISOString(),
    ]);
    await this.store.log(agency.id, { who: agency.email, tool: null, resource: "agency", target: `invite ${e}`, outcome: "applied" });
    return { token };
  }

  async invites(agencyId: string): Promise<Invite[]> {
    const rows = await this.q<{ id: string; email: string; invited_by: string; expires_at: unknown }>(
      `SELECT id, email, invited_by, expires_at FROM mcpx_workspace_invites WHERE agency_id = $1 AND accepted_at IS NULL AND expires_at > $2 ORDER BY created_at DESC`,
      [agencyId, this.at()],
    );
    return rows.map((r) => ({ id: r.id, email: r.email, invitedBy: r.invited_by, expiresAt: iso(r.expires_at) }));
  }

  async revokeInvite(agencyId: string, id: string): Promise<boolean> {
    return (await this.q(`DELETE FROM mcpx_workspace_invites WHERE agency_id = $1 AND id = $2 AND accepted_at IS NULL RETURNING id`, [agencyId, id])).length > 0;
  }

  /** What an invite link is for, while it's live. */
  async peekInvite(token: string): Promise<{ agencyId: string; agencyName: string; email: string; invitedBy: string } | null> {
    if (!token || token.length > 100) return null;
    const [r] = await this.q<{ agency_id: string; email: string; invited_by: string; agency_name: string | null; agency_email: string }>(
      `SELECT i.agency_id, i.email, i.invited_by, p.agency_name, a.email AS agency_email FROM mcpx_workspace_invites i
       JOIN mcpx_accounts a ON a.id = i.agency_id LEFT JOIN mcpx_account_profiles p ON p.account_id = i.agency_id
       WHERE i.token_hash = $1 AND i.accepted_at IS NULL AND i.expires_at > $2`,
      [hash(token), this.at()],
    );
    return r ? { agencyId: r.agency_id, agencyName: r.agency_name ?? `${r.agency_email}'s agency`, email: r.email, invitedBy: r.invited_by } : null;
  }

  /**
   * Joins the person to the agency's team. The invite must be for their own
   * email address, so a forwarded link can't be used by someone else. The
   * admin then assigns them clients.
   */
  async acceptInvite(me: Account, token: string): Promise<{ agencyId: string } | { error: string }> {
    const inv = await this.peekInvite(token);
    if (!inv) return { error: "That invite has expired, was cancelled or was already used." };
    if (inv.email !== normalEmail(me.email)) return { error: `This invite is for ${inv.email}. Sign in with that address to accept it.` };
    if (inv.agencyId === me.id) return { error: "That's your own agency." };
    // Only the request that marks it used may add the member, so two clicks can't both pass.
    const used = await this.q(`UPDATE mcpx_workspace_invites SET accepted_at = $2 WHERE token_hash = $1 AND accepted_at IS NULL RETURNING id`, [hash(token), this.at()]);
    if (!used.length) return { error: "That invite was already used." };
    if (!(await this.q(`SELECT 1 FROM mcpx_agency_team WHERE agency_id = $1 AND account_id = $2`, [inv.agencyId, me.id])).length) {
      await this.q(`INSERT INTO mcpx_agency_team (agency_id, account_id, created_at) VALUES ($1, $2, $3)`, [inv.agencyId, me.id, this.at()]);
    }
    await this.store.log(inv.agencyId, { who: me.email, tool: null, resource: "agency", target: `team ${me.email}`, outcome: "applied", params: { joined: true } });
    return { agencyId: inv.agencyId };
  }

  /** Before a person's account is deleted: an agency's clients go with its admin. */
  async deleteOwnedClients(me: Account): Promise<number> {
    const rows = await this.q<{ id: string }>(`SELECT id FROM mcpx_workspaces WHERE created_by = $1`, [me.id]);
    for (const r of rows) await this.store.deleteAccount(r.id);
    return rows.length;
  }

  /** The agency a client belongs to, or null for anyone's own account. */
  async agencyOf(workspaceId: string): Promise<string | null> {
    const [w] = await this.q<{ created_by: string }>(`SELECT created_by FROM mcpx_workspaces WHERE id = $1`, [workspaceId]);
    return w?.created_by ?? null;
  }

  /** Who should hear about a workspace by email: a client's agency admin, or the account itself. Never a client's made-up address. */
  async contactEmails(workspaceId: string): Promise<string[]> {
    const [w] = await this.q<{ created_by: string }>(`SELECT created_by FROM mcpx_workspaces WHERE id = $1`, [workspaceId]);
    const a = await this.store.account(w ? w.created_by : workspaceId);
    return a && !isWorkspaceEmail(a.email) ? [a.email] : [];
  }
}
