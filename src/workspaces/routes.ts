import { purgeAccountMedia } from "../media/storage.js";
import type { Account, ExternalStore } from "../external/store.js";
import type { Mailer } from "../external/mail.js";
import { agencyPage, invitePage } from "./pages.js";
import { ASSIGN_ROLES, cleanWorkspaceName, ROLE_NAMES, type AssignRole, type WorkspaceBadge, type WorkspaceStore } from "./store.js";

/** The cookie naming the workspace a person is working in (checked against their access on every request). */
export const WORKSPACE_COOKIE = "mcpx_ws";

export interface WorkspaceRouteDeps {
  route: string;
  method: string;
  query: URLSearchParams;
  form: Record<string, string>;
  /** The signed-in person. */
  me: Account;
  /** The workspace in use (with the person's email laid over it). */
  account: Account & { workspace: WorkspaceBadge };
  store: ExternalStore;
  workspaces: WorkspaceStore;
  mailer: Mailer | null;
  base: string;
  html: (status: number, body: string) => void;
  /** Redirects, optionally setting the workspace cookie (null clears it). */
  redirect: (to: string, workspaceId?: string | null) => void;
}

const NOTICES: Record<string, string> = {
  added: "Client added. You're working in it now: set its website and connections under Settings.",
  renamed: "Client renamed.",
  named: "Agency name saved.",
  deleted: "Client deleted with all its data.",
  assigned: "Client assigned.",
  unassigned: "Client unassigned.",
  invited: "Invite sent. It works for a week.",
  cancelled: "Invite cancelled.",
  removed: "Removed from the team and from every client.",
  left: "You left the team.",
  joined: "You joined the team. The admin assigns you clients.",
};

/** Answers /agency/*, /workspaces/switch and /invite; false for any other route. */
export async function handleWorkspaces(d: WorkspaceRouteDeps): Promise<boolean> {
  const { route, method, form: f, me, account, workspaces: ws } = d;
  if (route !== "agency" && !route.startsWith("agency/") && route !== "workspaces/switch" && route !== "invite" && route !== "invite/accept") return false;

  const profile = await ws.profile(me.id);
  const admin = profile.kind === "agency";

  const show = async (status: number, extra: { error?: string; link?: string } = {}) => {
    const all = account.workspace.all;
    const [agencies, agency] = await Promise.all([
      ws.agenciesOf(me),
      admin ? Promise.all([ws.clients(me.id), ws.team(me.id), ws.invites(me.id)]).then(([clients, team, invites]) => ({ name: profile.agencyName ?? "Your agency", clients, team, invites })) : Promise.resolve(null),
    ]);
    const memberOf = agencies.map((ag) => ({ ...ag, clients: all.filter((w) => w.agencyId === ag.id).map((w) => ({ id: w.id, name: w.name, role: ROLE_NAMES[w.role] })) }));
    d.html(status, agencyPage({ account, agency, memberOf, notice: NOTICES[d.query.get("n") ?? ""], ...extra }));
    return true;
  };

  if (route === "agency" && method === "GET") return show(200);

  if (route === "invite" && method === "GET") {
    const token = d.query.get("t") ?? "";
    const invite = await ws.peekInvite(token);
    d.html(invite ? 200 : 404, invitePage({ account, token, invite }));
    return true;
  }
  if (method !== "POST") return false;

  if (route === "invite/accept") {
    const got = await ws.acceptInvite(me, f.t ?? "");
    if ("error" in got) {
      d.html(400, invitePage({ account, token: f.t ?? "", invite: await ws.peekInvite(f.t ?? ""), error: got.error }));
      return true;
    }
    d.redirect("/agency?n=joined");
    return true;
  }

  if (route === "workspaces/switch") {
    const id = (f.id ?? "").slice(0, 60);
    if (!(await ws.role(me, id))) return show(404, { error: "You don't have access to that client." });
    d.redirect("/", id === me.id ? null : id);
    return true;
  }

  if (route === "agency/leave") {
    if (!(await ws.removeFromTeam((f.agency ?? "").slice(0, 60), me.id, me.email))) return show(404, { error: "You aren't on that team." });
    d.redirect("/agency?n=left", null);
    return true;
  }

  // Everything below runs the agency: its admin only.
  if (!admin) return show(403, { error: "Only an agency's admin can do that." });

  if (route === "agency/name") {
    const name = cleanWorkspaceName(f.name ?? "");
    if (!name) return show(400, { error: "Give the agency a name." });
    await ws.setProfile(me.id, { kind: "agency", agencyName: name });
    d.redirect("/agency?n=named");
    return true;
  }

  if (route === "agency/clients/add") {
    const name = cleanWorkspaceName(f.name ?? "");
    if (!name) return show(400, { error: "Give the client a name." });
    if (!(await d.store.underLimit(`agency:client:${me.id}`, 30, 86_400))) return show(429, { error: "Too many clients added today. Try again tomorrow." });
    const made = await ws.createClient(me, name);
    if ("error" in made) return show(400, { error: made.error });
    d.redirect("/settings?n=client", made.id);
    return true;
  }

  if (route === "agency/clients/rename") {
    const name = cleanWorkspaceName(f.name ?? "");
    if (!name) return show(400, { error: "Give the client a name." });
    if (!(await ws.renameClient(me, (f.id ?? "").slice(0, 60), name))) return show(404, { error: "No such client." });
    d.redirect("/agency?n=renamed");
    return true;
  }

  if (route === "agency/clients/delete") {
    const id = (f.id ?? "").slice(0, 60);
    const client = (await ws.clients(me.id)).find((c) => c.id === id);
    if (!client) return show(404, { error: "No such client." });
    if ((f.confirm ?? "").trim() !== client.name) return show(400, { error: "Type the client's name exactly to delete it." });
    await ws.deleteClient(me, id);
    await purgeAccountMedia([id]);
    d.redirect("/agency?n=deleted", account.workspace.current.id === id ? null : undefined);
    return true;
  }

  if (route === "agency/assign") {
    const role: AssignRole = ASSIGN_ROLES.includes(f.role as AssignRole) ? (f.role as AssignRole) : "viewer";
    const done = await ws.assign(me, (f.client ?? "").slice(0, 60), (f.account ?? "").slice(0, 60), role);
    if (done !== true) return show(400, { error: done.error });
    d.redirect("/agency?n=assigned");
    return true;
  }

  if (route === "agency/unassign") {
    if (!(await ws.unassign(me, (f.client ?? "").slice(0, 60), (f.account ?? "").slice(0, 60)))) return show(404, { error: "That person isn't assigned to that client." });
    d.redirect("/agency?n=unassigned");
    return true;
  }

  if (route === "agency/team/invite") {
    const email = (f.email ?? "").trim();
    if (!/^[^@\s]{1,64}@[^@\s.]+(\.[^@\s.]+)+$/.test(email) || email.length > 200) return show(400, { error: "Enter a valid email address." });
    if (!(await d.store.underLimit(`agency:invite:${me.id}`, 30, 86_400))) return show(429, { error: "Too many invites today. Try again tomorrow." });
    const made = await ws.invite(me, email);
    if ("error" in made) return show(400, { error: made.error });
    const link = `${d.base}/invite?t=${made.token}`;
    if (!d.mailer) return show(200, { link });
    const agencyName = profile.agencyName ?? me.email;
    try {
      await d.mailer.send(
        email,
        `${agencyName} invited you to their team on SocioWeft`,
        `${me.email} invited you to join ${agencyName}'s team on SocioWeft. You'll see the clients they assign to you.\n\nAccept the invite (sign in or sign up with this email address first):\n\n${link}\n\nThe link works once, for 7 days. If you weren't expecting this, ignore this email.`,
        { replyTo: me.email },
      );
    } catch (e) {
      console.error("Could not send an invite:", e);
      return show(502, { error: "The invite was made but the email couldn't be sent. Send the link yourself.", link });
    }
    d.redirect("/agency?n=invited");
    return true;
  }

  if (route === "agency/invites/revoke") {
    if (!(await ws.revokeInvite(me.id, (f.id ?? "").slice(0, 40)))) return show(404, { error: "No such invite." });
    d.redirect("/agency?n=cancelled");
    return true;
  }

  if (route === "agency/team/remove") {
    if (!(await ws.removeFromTeam(me.id, (f.account ?? "").slice(0, 60), me.email))) return show(404, { error: "That person isn't on your team." });
    d.redirect("/agency?n=removed");
    return true;
  }

  return false;
}
