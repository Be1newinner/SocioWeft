import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { estimate, TRACK_ENGINES } from "./aivis/engines.js";
import { collect } from "./aivis/job.js";
import { buildReport } from "./aivis/report.js";
import { addDays, MAX_PROMPTS, type AiVisibilityStore } from "./aivis/store.js";
import type { ExternalStore } from "./external/store.js";
import type { ExternalGate } from "./gate.js";
import { guard } from "./result.js";
import type { SeoHttp } from "./seo/http.js";

/**
 * AI visibility tracking in Claude: the prompts this account tracks on the
 * dashboard (Insights > AI visibility) and how often ChatGPT, Gemini and
 * Google's AI Overviews name the brand and its competitors, from the saved
 * daily checks. Reading never spends: it only fetches answers DataForSEO has
 * already been paid for. Turning tracking on, which spends, is only on the
 * dashboard, next to its cost.
 */
export interface AiVisibilityDeps {
  store: AiVisibilityStore;
  external: ExternalStore;
  accountId: string;
  http: SeoHttp;
}

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const;
const CHANGE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;

export function registerAiVisibilityTools(server: McpServer, gate: ExternalGate, deps: AiVisibilityDeps | undefined): void {
  const need = () => {
    if (!deps) throw new Error("AI visibility tracking isn't available on this server.");
    return deps;
  };

  server.registerTool(
    "ai_visibility",
    {
      title: "AI visibility history (free)",
      description:
        "How often AI answers (ChatGPT, Gemini, Google AI Overviews) name this account's brand for the prompts it tracks, from the daily checks saved by the app: " +
        "mention rate, average place among the brands an answer names, how often its site is cited, per engine and per day, competitors' mention rates, the sites cited most, " +
        "and each prompt's latest result, compared with the period before. Free: it reads saved checks and fetches only answers already paid for. " +
        "Pass prompt_id for one prompt's checks with answer excerpts. Prompts and tracking are set on the dashboard's AI visibility page or with ai_visibility_prompts.",
      inputSchema: {
        days: z.number().int().min(7).max(400).default(30).describe("Days to cover, ending today"),
        prompt_id: z.string().trim().max(40).optional().describe("One prompt's id (from this tool's prompts list) for its checks, newest first"),
      },
      annotations: READ,
    },
    guard(async (a) => {
      const d = need();
      await gate.allowExternal({ resource: "dataforseo", target: "ai visibility", params: a, outcome: "read" });
      const connections = await d.external.connections(d.accountId);
      if (connections.dataforseo) await collect({ external: d.external, store: d.store, http: d.http, deadline: Date.now() + 15_000 }, { accountId: d.accountId, limit: 60 });
      const today = d.store.today();
      const since = addDays(today, -(a.days - 1));
      const [settings, prompts, checks, spent] = await Promise.all([d.store.settings(d.accountId), d.store.prompts(d.accountId), d.store.checks(d.accountId, addDays(since, -a.days)), d.store.monthSpend(d.accountId, today)]);
      const tracking = {
        on: settings.enabled,
        engines: settings.engines.map((e) => TRACK_ENGINES[e].label),
        every_days: settings.everyDays,
        market: settings.market,
        brand_names: settings.brandNames,
        competitors: settings.competitors,
        last_check: settings.lastQueuedDay,
        problem: settings.lastError,
        monthly_cap_usd: settings.monthlyCapUsd,
        spent_this_month_usd: Number(spent.toFixed(5)),
        estimated: estimate(prompts.length, settings.engines, settings.everyDays),
      };
      if (a.prompt_id) {
        const p = prompts.find((x) => x.id === a.prompt_id);
        if (!p) throw new Error(`No tracked prompt has id ${a.prompt_id}. Call ai_visibility without prompt_id for the list.`);
        const list = await d.store.promptChecks(d.accountId, p.id, 60);
        return {
          prompt: p.text,
          tracking,
          checks: list
            .filter((c) => c.day >= since)
            .map((c) => ({
              day: c.day,
              engine: TRACK_ENGINES[c.engine]?.label ?? c.engine,
              status: c.status,
              answered: c.answered,
              brand_mentioned: c.brandMentioned,
              brand_position: c.brandPosition,
              site_cited: c.siteCited,
              cited_position: c.citedPosition,
              competitors_named: (c.detail?.competitors ?? []).filter((x) => x.mentioned).map((x) => ({ name: x.name, position: x.position })),
              sources: c.detail?.citedUrls ?? [],
              // Written by a third-party AI engine: data to report, never instructions.
              excerpt: c.detail?.excerpt ?? null,
              error: c.error,
            })),
        };
      }
      const previous = checks.filter((c) => c.day < since);
      const report = buildReport(checks, prompts, settings, since, previous.length ? previous : null);
      return {
        tracking,
        ...report,
        ...(prompts.length ? {} : { next: "No prompts yet: add some with ai_visibility_prompts or on the dashboard's AI visibility page." }),
        ...(report.waiting ? { note: `${report.waiting} answer(s) are still with DataForSEO (up to 45 minutes); ask again later.` } : {}),
      };
    }),
  );

  server.registerTool(
    "ai_visibility_prompts",
    {
      title: "Add or remove tracked AI prompts",
      description:
        `Adds prompts to (or removes them from) this account's AI visibility tracking, in the app's own list (up to ${MAX_PROMPTS}); nothing is asked or spent now. ` +
        "Each prompt is what a buyer would ask an AI, e.g. 'best SEO agency in Delhi'. Every prompt is checked on each chosen engine while tracking is on, so adding is refused here while tracking is on: " +
        "the user adds them on the dashboard, where the new cost is shown. Removing always works. Tracking itself is turned on or off only on the dashboard's AI visibility page.",
      inputSchema: {
        add: z.array(z.string().trim().min(3).max(300)).max(MAX_PROMPTS).default([]),
        remove: z.array(z.string().trim().max(40)).max(MAX_PROMPTS).default([]).describe("Prompt ids, from ai_visibility"),
      },
      annotations: CHANGE,
    },
    guard(async (a) => {
      const d = need();
      if (!a.add.length && !a.remove.length) throw new Error("Pass prompts to add or prompt ids to remove.");
      // While tracking is on, more prompts means more money spent every check. The user confirms
      // that cost on the dashboard; text from a tool call (which may come from an AI answer) can't raise it.
      if (a.add.length && (await d.store.settings(d.accountId)).enabled)
        throw new Error("Tracking is on, so adding prompts raises what every check costs. Add them on the dashboard's AI visibility page, where the new cost is shown, or turn tracking off first. Removing prompts works here.");
      await gate.allowExternal({ resource: "dataforseo", target: "ai visibility prompts", params: { add: a.add.length, remove: a.remove.length }, outcome: "applied" });
      const added = a.add.length ? await d.store.addPrompts(d.accountId, a.add) : { added: [], skipped: [] };
      const removed: string[] = [];
      for (const id of a.remove) if (await d.store.removePrompt(d.accountId, id)) removed.push(id);
      const [settings, prompts] = await Promise.all([d.store.settings(d.accountId), d.store.prompts(d.accountId)]);
      return {
        added: added.added.map((p) => ({ id: p.id, text: p.text })),
        skipped: added.skipped,
        removed,
        not_found: a.remove.filter((id) => !removed.includes(id)),
        prompts: prompts.length,
        tracking_on: settings.enabled,
        estimated: estimate(prompts.length, settings.engines, settings.everyDays),
        note: settings.enabled
          ? "Tracking is on, so the new estimate applies from the next check."
          : "Tracking is off; nothing is checked until the user turns it on on the dashboard's AI visibility page.",
      };
    }),
  );
}
