import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { MARKET_NAMES, MARKETS } from "./dataforseo/client.js";
import type { ExternalGate } from "./gate.js";
import { DEPTHS, estimateMonthly, MAX_KEYWORDS, type RankStore } from "./ranks/store.js";
import { guard } from "./result.js";

/**
 * Rank tracker (rank_*) tools: the keywords this account tracks every day and
 * their position history. Reading is free (it reads stored checks). Adding a
 * keyword commits the account to a paid DataForSEO search every day, so
 * rank_track and rank_untrack default to dry_run: true.
 */
export interface RankDeps {
  store: RankStore;
  accountId: string;
}

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const DELETE = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false } as const;
const id = z.string().regex(/^[A-Za-z0-9_-]{6,30}$/);

export function registerRankTools(server: McpServer, gate: ExternalGate, r?: RankDeps): void {
  const need = () => {
    if (!r) throw new Error("The rank tracker isn't available on this server.");
    return r;
  };

  server.registerTool(
    "rank_tracked",
    {
      title: "Tracked keyword positions",
      description:
        "Every keyword the rank tracker checks daily for this account: place, device, depth, latest Google position and page, change over 7 and 30 days (positive = moved up), best position, " +
        "and any error from the last check. Free: it reads stored checks. Use rank_history for one keyword's day-by-day positions.",
      inputSchema: {},
      annotations: READ,
    },
    guard(async () => {
      const d = need();
      await gate.allowExternal({ resource: "rank-tracker", target: "tracked keywords", params: {}, outcome: "read" });
      const rows = await d.store.summary(d.accountId);
      return {
        count: rows.length,
        estimated_cost_usd_per_month: estimateMonthly(rows),
        spent_last_30_days_usd: await d.store.spent(d.accountId, 30),
        keywords: rows.map((k) => ({
          id: k.id,
          keyword: k.keyword,
          market: k.market,
          location: k.locationName ?? MARKETS[k.market].label,
          device: k.device,
          depth: k.depth,
          position: k.latest ? k.latest.position : null,
          checked_day: k.latest?.day ?? null,
          url: k.latest?.url ?? null,
          change_7_days: k.change7,
          change_30_days: k.change30,
          best: k.best,
          last_error: k.lastError,
        })),
      };
    }),
  );

  server.registerTool(
    "rank_history",
    {
      title: "Rank history for a keyword",
      description: "One tracked keyword's Google position per day (null = not within its depth) and the page that ranked, over the last `days` days. Free. keyword_id comes from rank_tracked.",
      inputSchema: { keyword_id: id, days: z.number().int().min(1).max(730).default(90) },
      annotations: READ,
    },
    guard(async (a: { keyword_id: string; days: number }) => {
      const d = need();
      const k = await d.store.keyword(d.accountId, a.keyword_id);
      if (!k) throw new Error("No tracked keyword with that id. rank_tracked lists them.");
      await gate.allowExternal({ resource: "rank-tracker", target: k.keyword, params: a, outcome: "read" });
      return { keyword: k.keyword, location: k.locationName ?? MARKETS[k.market].label, device: k.device, depth: k.depth, history: await d.store.history(d.accountId, k.id, a.days) };
    }),
  );

  server.registerTool(
    "rank_track",
    {
      title: "Track keywords daily",
      description:
        "Adds keywords to the daily rank tracker. Each one costs a paid DataForSEO search every day from this account's own balance (about $0.002 per 10 results read: depth 30 is about $0.18 a month per keyword). " +
        `At most ${MAX_KEYWORDS} keywords. Defaults to dry_run: true, which shows the monthly cost; say it to the user and send dry_run: false only once they agree.`,
      inputSchema: {
        keywords: z.array(z.string().trim().min(1).max(120)).min(1).max(50),
        market: z.enum(MARKET_NAMES).default("india"),
        location_code: z.number().int().min(1000).max(99_999_999).optional().describe("A city or region from dataforseo_find_location"),
        location_name: z.string().trim().max(60).optional(),
        device: z.enum(["mobile", "desktop"]).default("mobile"),
        depth: z.union(DEPTHS.map((n) => z.literal(n)) as unknown as [z.ZodLiteral<10>, z.ZodLiteral<30>, z.ZodLiteral<50>, z.ZodLiteral<100>]).default(30),
        dry_run: z.boolean().default(true),
      },
      annotations: WRITE,
    },
    guard(async (a: { keywords: string[]; market: (typeof MARKET_NAMES)[number]; location_code?: number; location_name?: string; device: "mobile" | "desktop"; depth: 10 | 30 | 50 | 100; dry_run: boolean }) => {
      const d = need();
      const params = { keywords: a.keywords.slice(0, 20), market: a.market, device: a.device, depth: a.depth };
      const perMonth = estimateMonthly(a.keywords.map(() => ({ depth: a.depth })));
      if (a.dry_run) {
        await gate.allowExternal({ resource: "rank-tracker", target: "track keywords", params, outcome: "dry_run" });
        return { dry_run: true, would_track: a.keywords, estimated_cost_usd_per_month: perMonth, note: "Nothing was added. Send dry_run: false once the user agrees to the daily cost." };
      }
      await gate.allowExternal({ resource: "rank-tracker", target: "track keywords", params, outcome: "applied" });
      const got = await d.store.add(d.accountId, a.keywords, { market: a.market, locationCode: a.location_code ?? null, locationName: a.location_code ? (a.location_name ?? null) : null, device: a.device, depth: a.depth });
      if ("error" in got) throw new Error(got.error);
      return { added: got.added.map((k) => ({ id: k.id, keyword: k.keyword })), already_tracked: got.skipped, estimated_cost_usd_per_month: estimateMonthly(got.added), note: "They're checked in the next daily run." };
    }),
  );

  server.registerTool(
    "rank_untrack",
    {
      title: "Stop tracking a keyword",
      description: "Removes a keyword from the daily rank tracker, with its position history. Defaults to dry_run: true; send false only once the user agrees.",
      inputSchema: { keyword_id: id, dry_run: z.boolean().default(true) },
      annotations: DELETE,
    },
    guard(async (a: { keyword_id: string; dry_run: boolean }) => {
      const d = need();
      const k = await d.store.keyword(d.accountId, a.keyword_id);
      if (!k) throw new Error("No tracked keyword with that id. rank_tracked lists them.");
      await gate.allowExternal({ resource: "rank-tracker", target: k.keyword, params: { keyword_id: k.id, remove: true }, outcome: a.dry_run ? "dry_run" : "applied" });
      if (a.dry_run) return { dry_run: true, would_remove: k.keyword, note: "Its history would be deleted too." };
      await d.store.remove(d.accountId, k.id);
      return { removed: k.keyword };
    }),
  );
}
