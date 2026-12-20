import { cleanDomain, MARKET_NAMES, type Market } from "../dataforseo/client.js";
import type { Account, ExternalStore } from "../external/store.js";
import { defaultHttp, type SeoHttp } from "../seo/http.js";
import { estimate, isTrackEngine, type TrackEngine } from "./engines.js";
import { collect, queueAccount } from "./job.js";
import { aiVisibilityPage, BASE, type AiVisibilityView } from "./page.js";
import { buildReport } from "./report.js";
import { parseCompetitor } from "./score.js";
import { addDays, AiVisibilityStore, EVERY_DAYS, MAX_COMPETITORS } from "./store.js";

/**
 * The signed-in /ai-visibility pages. The dashboard's handler has already
 * checked the session and that a posted form came from this app.
 */

export interface AiVisibilityRouteDeps {
  account: Account;
  store: ExternalStore;
  /** Every value of a form field (checkboxes). */
  all: (k: string) => string[];
  html: (status: number, body: string) => void;
  redirect: (to: string) => void;
  /** Tests hand in a fake DataForSEO and clock. */
  http?: SeoHttp;
  now?: () => Date;
}

const NOTICES: Record<string, string> = {
  added: "Prompts added. They're checked on the next run.",
  removed: "Prompt removed, with its saved checks.",
  saved: "Settings saved.",
  on: "Tracking is on. The first check runs on the next daily run, or press Check now.",
  off: "Tracking is off. Nothing more is checked or spent; your history is kept.",
  checked: "Check started. Answers take up to 45 minutes; reload this page to see them.",
};

/** Handles /ai-visibility and /ai-visibility/*; false for any other route. */
export async function handleAiVisibilityRoutes(route: string, method: string, f: Record<string, string>, query: URLSearchParams, d: AiVisibilityRouteDeps): Promise<boolean> {
  if (route !== "ai-visibility" && !route.startsWith("ai-visibility/")) return false;
  const { account, store } = d;
  const aiv = new AiVisibilityStore(store, d.now);
  const http = d.http ?? defaultHttp();
  const who = account.email;
  const log = (target: string, params: Record<string, unknown> = {}) =>
    store.log(account.id, { who, tool: null, resource: "settings", target, outcome: "applied", params }).catch((e) => console.error("Could not log:", e));

  const show = async (extra: Partial<AiVisibilityView> = {}, status = 200) => {
    const connections = await store.connections(account.id);
    // Answers that finished since the last run: fetching them is free.
    if (connections.dataforseo) await collect({ external: store, store: aiv, http, deadline: Date.now() + 6_000 }, { accountId: account.id, limit: 60 }).catch((e) => console.error("AI visibility collect failed:", e));
    let domain: string | null = null;
    try {
      domain = connections.site ? cleanDomain(connections.site.url) : null;
    } catch {
      domain = null;
    }
    const days = [7, 30, 90].includes(Number(query.get("days"))) ? Number(query.get("days")) : 30;
    const today = aiv.today();
    const since = addDays(today, -(days - 1));
    const market = (connections.dataforseo?.market && (MARKET_NAMES as readonly string[]).includes(connections.dataforseo.market) ? connections.dataforseo.market : "india") as Market;
    const [settings, prompts, checks, monthSpent] = await Promise.all([aiv.settings(account.id, market), aiv.prompts(account.id), aiv.checks(account.id, addDays(since, -days)), aiv.monthSpend(account.id, today)]);
    const previous = checks.filter((c) => c.day < since);
    const report = buildReport(checks, prompts, settings, since, previous.length ? previous : null);
    const pick = query.get("p");
    const prompt = pick ? prompts.find((p) => p.id === pick) : undefined;
    const selected = prompt ? { prompt, checks: await aiv.promptChecks(account.id, prompt.id, 60) } : null;
    d.html(
      status,
      aiVisibilityPage({ account, settings, prompts, report, days, domain, dataforseo: Boolean(connections.dataforseo), monthSpent, selected, today, notice: NOTICES[query.get("n") ?? ""] ?? null, ...extra }),
    );
  };

  if (route === "ai-visibility" && method === "GET") {
    await show();
    return true;
  }
  if (method !== "POST") return false;

  if (route === "ai-visibility/prompts") {
    const lines = (f.prompts ?? "").split(/\r?\n/);
    const r = await aiv.addPrompts(account.id, lines);
    if (r.added.length) await log("ai visibility prompts", { added: r.added.length });
    if (!r.added.length) {
      await show({ error: r.skipped.length ? r.skipped.map((s) => `"${s.text}": ${s.why}`).join(" ") : "Type at least one prompt." }, 400);
      return true;
    }
    if (r.skipped.length) {
      await show({ notice: `Added ${r.added.length}.`, error: `Skipped ${r.skipped.map((s) => `"${s.text}" (${s.why})`).join(", ")}` });
      return true;
    }
    d.redirect(`${BASE}?n=added`);
    return true;
  }

  if (route === "ai-visibility/prompts/remove") {
    if (!(await aiv.removePrompt(account.id, f.id ?? ""))) {
      await show({ error: "No such prompt." }, 404);
      return true;
    }
    await log("ai visibility prompts", { removed: 1 });
    d.redirect(`${BASE}?n=removed`);
    return true;
  }

  if (route === "ai-visibility/settings") {
    const engines = [...new Set(d.all("engines").filter(isTrackEngine))] as TrackEngine[];
    const everyDays = Number(f.every_days);
    const market = f.market as Market;
    const brandNames = [...new Set((f.brand_names ?? "").split(",").map((s) => s.trim().slice(0, 60)).filter((s) => s.length >= 2))].slice(0, 5);
    const competitors = (f.competitors ?? "")
      .split(/\r?\n/)
      .map(parseCompetitor)
      .filter((c): c is NonNullable<typeof c> => !!c);
    const capText = (f.monthly_cap ?? "").replace(/[$,\s]/g, "");
    const cap = capText ? Math.round(Number(capText) * 100) / 100 : null;
    const errors = [
      engines.length ? "" : "Pick at least one engine.",
      (EVERY_DAYS as readonly number[]).includes(everyDays) ? "" : "Pick how often.",
      (MARKET_NAMES as readonly string[]).includes(market) ? "" : "Pick a country.",
      competitors.length > MAX_COMPETITORS ? `Up to ${MAX_COMPETITORS} competitors.` : "",
      cap !== null && !(Number.isFinite(cap) && cap >= 0.01 && cap <= 10_000) ? "The monthly cap is a dollar amount between 0.01 and 10000, or empty for no cap." : "",
    ].filter(Boolean);
    if (errors.length) {
      await show({ error: errors.join(" ") }, 400);
      return true;
    }
    await aiv.saveSettings(account.id, { engines, everyDays, market, brandNames, competitors, monthlyCapUsd: cap === null ? null : Math.round(cap * 100) / 100 });
    await log("ai visibility settings", { engines, every_days: everyDays, market, competitors: competitors.length, monthly_cap: cap });
    d.redirect(`${BASE}?n=saved`);
    return true;
  }

  if (route === "ai-visibility/on") {
    const [connections, settings, prompts] = await Promise.all([store.connections(account.id), aiv.settings(account.id), aiv.prompts(account.id)]);
    if (!connections.site || !connections.dataforseo || !prompts.length) {
      await show({ error: "Set your website, connect DataForSEO and add a prompt before turning tracking on." }, 400);
      return true;
    }
    // The cost the person saw must be the cost now: if prompts or settings changed in between, show the new one first.
    const est = estimate(prompts.length, settings.engines, settings.everyDays);
    if (Number(f.estimate) !== est.per_month_usd) {
      await show({ error: `The cost changed to about $${est.per_month_usd} a month. Check it and press Turn on again.` }, 409);
      return true;
    }
    await aiv.setEnabled(account.id, true);
    await log("ai visibility tracking on", { prompts: prompts.length, engines: settings.engines, every_days: settings.everyDays, estimated_month_usd: est.per_month_usd });
    d.redirect(`${BASE}?n=on`);
    return true;
  }

  if (route === "ai-visibility/off") {
    await aiv.setEnabled(account.id, false);
    await log("ai visibility tracking off");
    d.redirect(`${BASE}?n=off`);
    return true;
  }

  if (route === "ai-visibility/check-now") {
    const settings = await aiv.settings(account.id);
    if (!settings.enabled) {
      await show({ error: "Turn tracking on first; that's where the cost is shown." }, 400);
      return true;
    }
    const r = await queueAccount({ external: store, store: aiv, http }, settings, true);
    if (!r.queued) {
      await show({ error: r.why ?? "Nothing was checked." }, 400);
      return true;
    }
    d.redirect(`${BASE}?n=checked`);
    return true;
  }
  return false;
}
