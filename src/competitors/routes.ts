import { instagramDeps } from "../external/accountEnv.js";
import type { DashboardConfig } from "../external/config.js";
import type { Account, Connections, ExternalStore } from "../external/store.js";
import { cleanUsername } from "./discovery.js";
import { snapshotOne, type ClientFor } from "./job.js";
import { competitorsPage, type CompetitorsView } from "./page.js";
import { CompetitorLimit, CompetitorStore, daysBefore } from "./store.js";
import { summarize, summarizeAll, summarySince } from "./summary.js";

/**
 * The signed-in /competitors pages. The dashboard's handler has already
 * checked the session and that a posted form came from this app.
 */

export interface CompetitorRouteDeps {
  account: Account;
  store: ExternalStore;
  config: DashboardConfig;
  html: (status: number, body: string) => void;
  redirect: (to: string) => void;
  /** Tests hand in a fake Instagram client. */
  clientFor?: ClientFor;
}

const NOTICES: Record<string, string> = {
  added: "Now tracking it. Its first snapshot is below; a new one is taken every day.",
  already: "You're already tracking that account.",
  removed: "Stopped tracking it. Its saved history was deleted.",
  refreshed: "Refreshed with Instagram's latest numbers.",
};
const ERRORS: Record<string, string> = {
  limit: "That account was refreshed recently. Try again in an hour.",
  failed: "Instagram didn't answer for that account. The error is shown beside it.",
  missing: "No such tracked account.",
};

/** Handles /competitors and /competitors/*; false for any other route. */
export async function handleCompetitorRoutes(route: string, method: string, form: Record<string, string>, query: URLSearchParams, d: CompetitorRouteDeps): Promise<boolean> {
  if (route !== "competitors" && !route.startsWith("competitors/")) return false;
  const { account, store } = d;
  const competitors = new CompetitorStore(store.parts().db);
  const who = account.email;
  const ig = async () => {
    const connections = await store.connections(account.id);
    return { connections, deps: (d.clientFor ?? ((c: Connections) => instagramDeps(c, d.config.meta)))(connections) };
  };

  const show = async (extra: Partial<CompetitorsView> = {}, status = 200) => {
    const [{ connections, deps }, list, history] = await Promise.all([ig(), competitors.list(account.id), competitors.accountHistory(account.id, summarySince(competitors.now()))]);
    const summaries = summarizeAll(list, history);
    let selected: CompetitorsView["selected"] = null;
    const pick = query.get("c");
    const c = pick ? list.find((x) => x.id === pick) : undefined;
    if (c) {
      const full = await competitors.history(c.id, daysBefore(competitors.now(), 180));
      selected = { summary: summarize(c, full), history: full, posts: await competitors.posts(c.id, 24) };
    }
    d.html(
      status,
      competitorsPage({
        account,
        igUsername: connections.instagram?.username ?? null,
        igProblem: deps.problem ?? null,
        summaries,
        selected,
        notice: NOTICES[query.get("n") ?? ""],
        error: ERRORS[query.get("e") ?? ""],
        ...extra,
      }),
    );
  };

  if (route === "competitors" && method === "GET") {
    await show();
    return true;
  }

  if (route === "competitors/add" && method === "POST") {
    const typed = (form.username ?? "").slice(0, 200);
    const username = cleanUsername(typed);
    if (!username) {
      await show({ error: "Enter an Instagram username, like @acme.studio, or a link to the profile.", value: typed }, 400);
      return true;
    }
    const { deps } = await ig();
    if (deps.problem) {
      await show({ error: deps.problem, value: typed }, 400);
      return true;
    }
    let added;
    try {
      added = await competitors.add(account.id, username);
    } catch (e) {
      if (e instanceof CompetitorLimit) {
        await show({ error: e.message }, 400);
        return true;
      }
      throw e;
    }
    if (!added.created) {
      d.redirect(`/competitors?n=already&c=${encodeURIComponent(added.competitor.id)}`);
      return true;
    }
    // The first snapshot now, so the page isn't empty until tomorrow. An account Instagram can't find isn't kept.
    const r = await snapshotOne(competitors, deps, added.competitor);
    if (!r.ok && r.kind === "missing") {
      await competitors.remove(account.id, added.competitor.id);
      await show({ error: r.error, value: typed }, 400);
      return true;
    }
    await store.log(account.id, { who, tool: null, resource: "settings", target: `competitor @${username}`, outcome: "applied", params: { added: true } });
    d.redirect(`/competitors?n=added&c=${encodeURIComponent(added.competitor.id)}`);
    return true;
  }

  if (route === "competitors/remove" && method === "POST") {
    const c = await competitors.get(account.id, (form.id ?? "").slice(0, 40));
    if (!c || !(await competitors.remove(account.id, c.id))) {
      d.redirect("/competitors?e=missing");
      return true;
    }
    await store.log(account.id, { who, tool: null, resource: "settings", target: `competitor @${c.username}`, outcome: "applied", params: { removed: true } });
    d.redirect("/competitors?n=removed");
    return true;
  }

  if (route === "competitors/refresh" && method === "POST") {
    const c = await competitors.get(account.id, (form.id ?? "").slice(0, 40));
    if (!c) {
      d.redirect("/competitors?e=missing");
      return true;
    }
    // Each refresh is a Graph call on the account's own hourly limit.
    if (!(await store.underLimit(`competitor-refresh:${c.id}`, 2, 3600))) {
      d.redirect(`/competitors?e=limit&c=${encodeURIComponent(c.id)}`);
      return true;
    }
    const r = await snapshotOne(competitors, (await ig()).deps, c);
    d.redirect(`/competitors?${r.ok ? "n=refreshed" : "e=failed"}&c=${encodeURIComponent(c.id)}`);
    return true;
  }

  return false;
}
