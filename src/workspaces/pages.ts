import { alert, APP, appShell, esc, field, messagePage, when } from "../dashboard/pages.js";
import type { Account } from "../external/store.js";
import { ASSIGN_ROLES, ROLE_HELP, ROLE_NAMES, type Client, type Invite, type TeamMember, type WorkspaceBadge } from "./store.js";

/** The Clients & team page (/agency) and the invite page (/invite). No scripts, like the rest of the app. */

type ViewAccount = Account & { workspace: WorkspaceBadge };

export interface AgencyView {
  account: ViewAccount;
  /** The admin's own agency, when the person is an agency admin. */
  agency: { name: string; clients: Client[]; team: TeamMember[]; invites: Invite[] } | null;
  /** Agencies the person is on the team of, with the clients assigned to them. */
  memberOf: { id: string; name: string; clients: { id: string; name: string; role: string }[] }[];
  notice?: string | null;
  error?: string | null;
  /** An invite link to copy when the server can't send email. */
  link?: string | null;
}

const openButton = (id: string, current: string, label = "Open") =>
  id === current ? `<span class="tag on">In use</span>` : `<form method="post" action="/workspaces/switch"><input type="hidden" name="id" value="${esc(id)}"><button class="btn" type="submit">${esc(label)}</button></form>`;

const roleSelect = (name: string, extra = "") => `<select name="${name}"${extra}>${ASSIGN_ROLES.map((r) => `<option value="${r}">${ROLE_NAMES[r]}</option>`).join("")}</select>`;

function adminSections(v: AgencyView): string {
  const a = v.agency!;
  const cur = v.account.workspace.current.id;
  const me = v.account.workspace.me;
  const teamOptions = a.team.map((m) => `<option value="${esc(m.accountId)}">${esc(m.email)}</option>`).join("");

  const clientRows = a.clients.length
    ? `<div class="bays">${a.clients
        .map(
          (c) => `<div class="bay" id="c-${esc(c.id)}"><div class="bay-head"><div class="bay-name"><div><h3>${esc(c.name)}</h3><span class="small soft">Added ${esc(when(c.createdAt))}</span></div></div>${openButton(c.id, cur)}</div>
          <p>${c.assigned.length ? `Assigned to: ${c.assigned.map((x) => `${esc(x.email)} (${ROLE_NAMES[x.role].toLowerCase()})`).join(", ")}.` : "Not assigned to anyone yet; only you can see it."}</p>
          ${c.assigned
            .map(
              (x) =>
                `<form method="post" action="/agency/unassign" class="row" style="display:flex;gap:8px;align-items:center"><input type="hidden" name="client" value="${esc(c.id)}"><input type="hidden" name="account" value="${esc(x.accountId)}"><span class="small">${esc(x.email)}</span><button class="btn danger" type="submit" style="min-height:34px;padding:4px 10px">Unassign</button></form>`,
            )
            .join("")}
          ${
            a.team.length
              ? `<form method="post" action="/agency/assign"><input type="hidden" name="client" value="${esc(c.id)}"><div class="fields">${field("Assign to", `<select name="account">${teamOptions}</select>`)}${field("As", roleSelect("role"))}<button class="btn" type="submit">Assign</button></div></form>`
              : ""
          }
          <details><summary class="small">Rename or delete</summary><div style="display:grid;gap:10px;margin-top:10px">
            <form method="post" action="/agency/clients/rename"><input type="hidden" name="id" value="${esc(c.id)}"><div class="fields">${field("Name", `<input name="name" required maxlength="60" value="${esc(c.name)}">`)}<button class="btn" type="submit">Rename</button></div></form>
            <form method="post" action="/agency/clients/delete"><input type="hidden" name="id" value="${esc(c.id)}"><div class="fields">${field("Type the client's name to delete it and all its data", `<input name="confirm" required autocomplete="off">`)}<button class="btn danger" type="submit">Delete client</button></div></form>
          </div></details></div>`,
        )
        .join("")}</div>`
    : `<div class="empty">No clients yet. Each client gets its own website, connections, MCP access, automations, link-in-bio and reports.</div>`;

  const clients = `<section class="panel" id="clients"><header><h2>Clients</h2><p>Add an account for each client, then assign it to team members. You're the admin, so every client is yours.</p></header>
    <div class="body">${clientRows}
    <form method="post" action="/agency/clients/add"><div class="fields">${field("New client", `<input name="name" required maxlength="60" placeholder="Client or brand name">`)}<button class="btn primary" type="submit">Add client</button></div></form></div></section>`;

  const teamRows = `<div class="table"><table><thead><tr><th>Member</th><th>Role</th><th>Joined</th><th><span class="sr">Remove</span></th></tr></thead><tbody>
    <tr><td data-label="Member"><strong>${esc(me.email)}</strong> <span class="soft small">(you)</span></td><td data-label="Role">${ROLE_NAMES.owner}</td><td data-label="Joined" class="num">Created the agency</td><td class="wide"></td></tr>
    ${a.team
      .map(
        (m) =>
          `<tr><td data-label="Member"><strong>${esc(m.email)}</strong></td><td data-label="Role">Team member</td><td data-label="Joined" class="num">${esc(when(m.joinedAt))}</td><td class="wide"><form method="post" action="/agency/team/remove"><input type="hidden" name="account" value="${esc(m.accountId)}"><button class="btn danger" type="submit">Remove</button></form></td></tr>`,
      )
      .join("")}</tbody></table></div>`;
  const invites = a.invites.length
    ? `<div class="table"><table><thead><tr><th>Invited</th><th>Expires</th><th><span class="sr">Cancel</span></th></tr></thead><tbody>${a.invites
        .map(
          (i) =>
            `<tr><td data-label="Invited">${esc(i.email)}</td><td data-label="Expires" class="num">${esc(when(i.expiresAt))}</td><td class="wide"><form method="post" action="/agency/invites/revoke"><input type="hidden" name="id" value="${esc(i.id)}"><button class="btn danger" type="submit">Cancel</button></form></td></tr>`,
        )
        .join("")}</tbody></table></div>`
    : "";
  const team = `<section class="panel" id="team"><header><h2>Team</h2><p>Team members see only the clients you assign them. ${ASSIGN_ROLES.map((r) => `<strong>${ROLE_NAMES[r]}:</strong> ${esc(ROLE_HELP[r])}.`).join(" ")}</p></header>
    <div class="body">${teamRows}
    <form method="post" action="/agency/team/invite"><div class="fields">${field("Invite a team member", `<input name="email" type="email" required maxlength="200" placeholder="teammate@agency.com">`)}<button class="btn primary" type="submit">Send invite</button></div></form>
    <p class="small soft">The link works once, for a week, and only for that email address. They sign in or sign up with it to join; then assign them clients above.</p>
    ${v.link ? `<div class="fresh" role="status"><p><strong>This server can't send email, so send this link yourself.</strong></p><input readonly value="${esc(v.link)}" aria-label="Invite link"></div>` : ""}
    ${invites}</div></section>`;
  const name = `<section class="panel" id="agency-name"><header><h2>Agency</h2><p>Shown to your team and on invites. You created this agency, so you're its admin for good.</p></header>
    <div class="body"><form method="post" action="/agency/name"><div class="fields">${field("Agency name", `<input name="name" required maxlength="60" value="${esc(a.name)}">`)}<button class="btn" type="submit">Save</button></div></form></div></section>`;
  return clients + team + name;
}

function memberSections(v: AgencyView): string {
  const cur = v.account.workspace.current.id;
  return v.memberOf
    .map(
      (ag) => `<section class="panel" id="a-${esc(ag.id)}"><header><h2>${esc(ag.name)}</h2><p>You're on this agency's team. You see only the clients its admin assigned to you.</p></header>
      <div class="body">${
        ag.clients.length
          ? `<div class="table"><table><thead><tr><th>Client</th><th>Your role</th><th><span class="sr">Open</span></th></tr></thead><tbody>${ag.clients
              .map((c) => `<tr><td data-label="Client"><strong>${esc(c.name)}</strong></td><td data-label="Your role">${esc(c.role)}</td><td class="wide">${openButton(c.id, cur)}</td></tr>`)
              .join("")}</tbody></table></div>`
          : `<div class="empty">No clients assigned to you yet.</div>`
      }
      <form method="post" action="/agency/leave"><input type="hidden" name="agency" value="${esc(ag.id)}"><button class="btn danger" type="submit">Leave this team</button></form></div></section>`,
    )
    .join("");
}

export function agencyPage(v: AgencyView): string {
  const body = (v.agency ? adminSections(v) : "") + memberSections(v);
  const own = v.account.workspace.all[0];
  return appShell({
    account: v.account,
    active: "workspaces",
    title: `Clients and team · ${APP}`,
    main: `<div class="pagehead"><div><h1>${v.agency ? esc(v.agency.name) : "Your clients"}</h1><p>${
      v.agency ? "Your clients and your team. Open a client to work on its settings, connections and reports." : "The clients your agencies assigned to you."
    }</p></div>${v.account.workspace.current.id === own.id ? "" : openButton(own.id, "", `Back to ${own.name}`)}</div>${alert("ok", v.notice)}${alert("error", v.error)}<div class="work">${body || `<div class="empty">This is an individual account: it manages only itself.</div>`}</div>`,
  });
}

export function invitePage(o: { account: ViewAccount; token: string; invite: { agencyName: string; email: string; invitedBy: string } | null; error?: string | null }): string {
  if (!o.invite) return messagePage("Invite not found", o.error ?? "That invite has expired, was cancelled or was already used. Ask for a new one.", { href: "/", label: "Go to your account" });
  const i = o.invite;
  return appShell({
    account: o.account,
    active: "workspaces",
    title: `Join ${i.agencyName} · ${APP}`,
    main: `<div class="pagehead"><div><h1>Join ${esc(i.agencyName)}</h1><p>${esc(i.invitedBy)} invited ${esc(i.email)} to the agency's team. Once you join, you'll see the clients they assign to you.</p></div></div>${alert("error", o.error)}
      <div class="work"><form method="post" action="/invite/accept"><input type="hidden" name="t" value="${esc(o.token)}"><button class="btn primary" type="submit">Join the team</button> <a class="btn" href="/">Not now</a></form></div>`,
  });
}
