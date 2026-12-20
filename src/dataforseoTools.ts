import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { ExternalCallEntry, ExternalGate } from "./gate.js";
import {
  adsKeyword,
  callDataForSeo,
  cleanDomain,
  DATAFORSEO_SETUP,
  inBatches,
  labsKeyword,
  MARKET_NAMES,
  MARKETS,
  readDataForSeoConfig,
  roundCost,
  sameSite,
  summarizeSerp,
  type DataForSeoConfig,
  type Market,
} from "./dataforseo/client.js";
import {
  AI_ENGINE_NAMES,
  AI_ENGINES,
  AI_PRICE,
  askLive,
  brandCheck,
  estimateCost,
  fetchQueued,
  LIVE_MAX_PAIRS,
  queuePrompts,
  rollUp,
  summarizeAnswer,
  type AiEngine,
  type AiTask,
} from "./dataforseo/llm.js";
import { guard } from "./result.js";
import { defaultHttp, type SeoHttp } from "./seo/http.js";

/** Google's location list for the last country asked about (it is long and rarely changes; free to fetch again). */
let locationCache: { country: string; rows: Record<string, any>[] } | undefined;

export interface DataForSeoDeps {
  config: DataForSeoConfig;
  http: SeoHttp;
}

export const defaultDataForSeoDeps = (): DataForSeoDeps => ({ config: readDataForSeoConfig(), http: defaultHttp() });

/** Read only, and the data comes from outside SocioWeft (DataForSEO). */
const OUTSIDE_READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const;

const keyword = z.string().trim().min(1).max(80);
const domainArg = z.string().trim().min(3).max(200).optional();

/**
 * DataForSEO (pay per call): keyword volumes and ideas, live Google results
 * and rank checks, ranked keywords, competitors and backlinks. All read only.
 * Like the other outside tools, each call is first allowed and logged by the
 * gate (the external MCP's switch and activity log), then made from
 * here, and every answer says what DataForSEO charged for it.
 */
export function registerDataForSeoTools(server: McpServer, api: ExternalGate, deps: DataForSeoDeps): void {
  const { config, http } = deps;
  const market = z
    .enum(MARKET_NAMES)
    .default(config.defaultMarket)
    .describe(`Country of the searches. ${config.defaultMarket} unless you name another.`);
  const locationCode = z
    .number()
    .int()
    .min(1000)
    .max(99_999_999)
    .optional()
    .describe("A city or region location_code from dataforseo_find_location (e.g. Delhi), in place of the whole country");

  const creds = () => {
    if (!config.creds) throw new Error(config.missing.length ? `${config.missing.join(", ")} is missing. ${DATAFORSEO_SETUP}` : DATAFORSEO_SETUP);
    return config.creds;
  };

  async function call<T>(
    target: string,
    params: Record<string, unknown>,
    run: (c: { login: string; password: string }) => Promise<T>,
    outcome: "read" | "dry_run" = "read",
  ): Promise<T> {
    const c = creds();
    const entry: ExternalCallEntry = { resource: "dataforseo", target, params, outcome };
    await api.allowExternal(entry);
    try {
      return await run(c);
    } catch (e) {
      await api.logExternalFailure({ resource: entry.resource, target, params, error: e instanceof Error ? e.message : String(e) });
      throw e;
    }
  }
  const where = (m: Market, code?: number) => ({ location_code: code ?? MARKETS[m].location_code, language_code: "en" });
  const domainOf = (d?: string) => (d ? cleanDomain(d) : config.domain);

  // ---------- Keyword volume ----------
  server.registerTool(
    "keyword_volume",
    {
      title: "Keyword search volume",
      description:
        "PAID: DataForSEO charges for every call. Use it only when the answer matters most, keep lists short, and prefer the free tools (gsc_search_analytics, bing_*) first. " +
        "Monthly Google searches for up to 100 keywords in one country, with CPC (USD), competition, keyword difficulty (0–100, DataForSEO's estimate of how hard the top 10 is) " +
        "and search intent, plus the last 12 months. source labs (the default) is DataForSEO's keyword database and the cheapest (about $0.01 per call); " +
        "google_ads asks Google Ads Keyword Planner directly (a few cents per call, no difficulty or intent) and also covers keywords labs doesn't know. " +
        "Keywords the database doesn't have come back under not_found and aren't charged. Every answer gives cost_usd.",
      inputSchema: {
        keywords: z.array(keyword).min(1).max(100),
        market,
        source: z.enum(["labs", "google_ads"]).default("labs"),
        include_trend: z.boolean().default(true).describe("Add the last 12 months of volume per keyword"),
      },
      annotations: OUTSIDE_READ,
    },
    guard(async (a) =>
      call(a.keywords.slice(0, 5).join(", "), a, async (c) => {
        const wanted = [...new Set(a.keywords.map((k) => k.toLowerCase()))];
        let rows: Record<string, unknown>[];
        let cost: number;
        if (a.source === "google_ads") {
          const r = await callDataForSeo(http, c, "/keywords_data/google_ads/search_volume/live", { keywords: wanted, ...where(a.market) });
          rows = r.result.map((i) => {
            const row = adsKeyword(i);
            return a.include_trend ? row : { ...row, trend: undefined };
          });
          cost = r.cost;
        } else {
          const r = await callDataForSeo(http, c, "/dataforseo_labs/google/keyword_overview/live", { keywords: wanted, ...where(a.market) });
          rows = (r.result[0]?.items ?? []).map((i: Record<string, unknown>) => labsKeyword(i, a.include_trend));
          cost = r.cost;
        }
        rows.sort((x, y) => (Number(y.search_volume) || 0) - (Number(x.search_volume) || 0));
        const found = new Set(rows.map((r) => String(r.keyword).toLowerCase()));
        return {
          market: MARKETS[a.market].label,
          source: a.source,
          cost_usd: cost,
          keywords: rows,
          not_found: wanted.filter((k) => !found.has(k)),
        };
      }),
    ),
  );

  // ---------- Keyword ideas ----------
  server.registerTool(
    "keyword_ideas",
    {
      title: "Keyword ideas",
      description:
        "PAID: DataForSEO charges for every call. Use it only when the answer matters most, keep lists short, and prefer the free tools (gsc_search_analytics, bing_*) first. " +
        "New keywords to target, with volume, CPC, difficulty and intent, biggest first. mode ideas (the default) finds keywords in the same topic as up to 20 seed keywords; " +
        "mode suggestions finds longer searches that contain one seed keyword (e.g. 'app development company' → 'app development company in delhi'). " +
        "Costs about $0.01 per call plus $0.0001 per keyword returned; cost_usd gives the real charge.",
      inputSchema: {
        seeds: z.array(keyword).min(1).max(20).describe("Seed keywords; mode suggestions uses only the first"),
        mode: z.enum(["ideas", "suggestions"]).default("ideas"),
        market,
        limit: z.number().int().min(1).max(300).default(50),
        min_volume: z.number().int().min(0).max(1_000_000).default(10).describe("Leave out keywords searched fewer times a month"),
        max_difficulty: z.number().int().min(0).max(100).optional().describe("Leave out keywords harder than this (0–100)"),
      },
      annotations: OUTSIDE_READ,
    },
    guard(async (a) =>
      call(a.seeds.slice(0, 5).join(", "), a, async (c) => {
        const filters: unknown[] = [["keyword_info.search_volume", ">=", a.min_volume]];
        if (a.max_difficulty !== undefined) filters.push("and", ["keyword_properties.keyword_difficulty", "<=", a.max_difficulty]);
        const common = { ...where(a.market), limit: a.limit, filters, order_by: ["keyword_info.search_volume,desc"] };
        const r =
          a.mode === "suggestions"
            ? await callDataForSeo(http, c, "/dataforseo_labs/google/keyword_suggestions/live", { keyword: a.seeds[0].toLowerCase(), include_seed_keyword: true, ...common })
            : await callDataForSeo(http, c, "/dataforseo_labs/google/keyword_ideas/live", { keywords: a.seeds.map((s) => s.toLowerCase()), ...common });
        const result = r.result[0] ?? {};
        return {
          market: MARKETS[a.market].label,
          mode: a.mode,
          seeds: a.mode === "suggestions" ? [a.seeds[0]] : a.seeds,
          seed: result.seed_keyword_data ? labsKeyword(result.seed_keyword_data, false) : undefined,
          total_matching: result.total_count ?? null,
          cost_usd: r.cost,
          keywords: (result.items ?? []).map((i: Record<string, unknown>) => labsKeyword(i, false)),
        };
      }),
    ),
  );

  // ---------- Live Google results ----------
  const serpTask = (kw: string, m: Market, code: number | undefined, device: string, depth: number) => ({
    keyword: kw,
    ...where(m, code),
    device,
    depth,
  });
  const runSerp = async (c: { login: string; password: string }, kw: string, m: Market, code: number | undefined, device: string, depth: number, domain: string, organicLimit: number) => {
    const r = await callDataForSeo(http, c, "/serp/google/organic/live/advanced", serpTask(kw, m, code, device, depth), 55_000);
    return { ...summarizeSerp(r.result[0] ?? {}, domain, organicLimit), cost_usd: r.cost };
  };

  server.registerTool(
    "serp_check",
    {
      title: "Live Google results for a keyword",
      description:
        "PAID: DataForSEO charges for every call. Use it only when the answer matters most, keep lists short, and prefer the free tools (gsc_search_analytics, bing_*) first. " +
        "Google's results for one keyword right now, in a country or a city (location_code from dataforseo_find_location): the organic results with domain, URL and title, " +
        "the map pack with ratings, People also ask questions, the SERP features shown (ai_overview, local_pack, …), and where the domain (the account's website unless named) ranks, " +
        "organic and in the map pack. depth is how many results to read, in steps of 10; each 10 costs about $0.002. Use it to see who outranks the site and why.",
      inputSchema: {
        keyword,
        market,
        location_code: locationCode,
        device: z.enum(["mobile", "desktop"]).default("mobile").describe("Google ranks on mobile"),
        depth: z.number().int().min(10).max(100).default(20),
        domain: domainArg.describe("Domain to look for. Default: the site's own"),
      },
      annotations: OUTSIDE_READ,
    },
    guard(async (a) =>
      call(a.keyword, a, async (c) => ({
        market: MARKETS[a.market].label,
        device: a.device,
        domain: domainOf(a.domain),
        ...(await runSerp(c, a.keyword, a.market, a.location_code, a.device, a.depth, domainOf(a.domain), a.depth)),
      })),
    ),
  );

  server.registerTool(
    "rank_check",
    {
      title: "Rank check for target keywords",
      description:
        "PAID: DataForSEO charges for every call. Use it only when the answer matters most, keep lists short, and prefer the free tools (gsc_search_analytics, bing_*) first. " +
        "Where the domain (the account's website unless named) ranks on Google right now for up to 20 keywords: organic position and URL, map pack position, the top 3 domains above it, " +
        "and the SERP features. One live search per keyword (about $0.002 per 10 results read, so 20 keywords at depth 30 is about $0.12). " +
        "Position null means not in the results read (beyond depth). Use it for rank tracking: run the same list each week and compare.",
      inputSchema: {
        keywords: z.array(keyword).min(1).max(20),
        market,
        location_code: locationCode,
        device: z.enum(["mobile", "desktop"]).default("mobile"),
        depth: z.number().int().min(10).max(100).default(30),
        domain: domainArg.describe("Domain to look for. Default: the site's own"),
      },
      annotations: OUTSIDE_READ,
    },
    guard(async (a) =>
      call(a.keywords.slice(0, 5).join(", "), a, async (c) => {
        const domain = domainOf(a.domain);
        const kws = [...new Set(a.keywords)];
        const settled = await inBatches(kws, 5, async (kw) => {
          try {
            const s = await runSerp(c, kw, a.market, a.location_code, a.device, a.depth, domain, 3);
            return {
              keyword: kw,
              position: s.position,
              url: s.url,
              map_pack_position: s.local_pack.position,
              top_3: s.organic.map((o) => o.domain),
              features: s.features,
              cost_usd: s.cost_usd,
            };
          } catch (e) {
            return { keyword: kw, error: e instanceof Error ? e.message : String(e), cost_usd: 0 };
          }
        });
        const ok = settled.filter((r) => !("error" in r)) as { position: number | null }[];
        const failed = settled.filter((r) => "error" in r);
        if (!ok.length && failed.length) throw new Error(String((failed[0] as { error: string }).error));
        const pos = ok.map((r) => r.position).filter((p): p is number => p !== null);
        return {
          domain,
          market: MARKETS[a.market].label,
          location_code: a.location_code ?? MARKETS[a.market].location_code,
          device: a.device,
          depth: a.depth,
          checked_at: new Date(http.now()).toISOString(),
          summary: {
            keywords: ok.length,
            top_3: pos.filter((p) => p <= 3).length,
            top_10: pos.filter((p) => p <= 10).length,
            top_20: pos.filter((p) => p <= 20).length,
            not_found: ok.length - pos.length,
            failed: failed.length,
          },
          cost_usd: roundCost(settled.reduce((t, r) => t + (r.cost_usd ?? 0), 0)),
          results: settled,
        };
      }),
    ),
  );

  // ---------- Domains ----------
  server.registerTool(
    "ranked_keywords",
    {
      title: "Keywords a domain ranks for",
      description:
        "PAID: DataForSEO charges for every call. Use it only when the answer matters most, keep lists short, and prefer the free tools (gsc_search_analytics, bing_*) first. " +
        "The Google keywords a domain (the account's website unless named; a competitor works too) ranks for in a country, from DataForSEO's database: keyword, position, URL, " +
        "monthly volume and estimated traffic, plus totals by position band. Its database updates about monthly and covers keywords with some volume, so a new site may show few. " +
        "About $0.01 per call plus $0.0001 per keyword.",
      inputSchema: {
        domain: domainArg.describe("Domain or page URL. Default: the site's own"),
        market,
        limit: z.number().int().min(1).max(300).default(50),
        max_position: z.number().int().min(1).max(100).optional().describe("Only keywords at this position or better, e.g. 20"),
        order: z.enum(["volume", "position", "traffic"]).default("volume"),
      },
      annotations: OUTSIDE_READ,
    },
    guard(async (a) => {
      const target = a.domain && /^https?:\/\//i.test(a.domain) ? a.domain.trim() : domainOf(a.domain);
      return call(target, a, async (c) => {
        const order = {
          volume: "keyword_data.keyword_info.search_volume,desc",
          position: "ranked_serp_element.serp_item.rank_group,asc",
          traffic: "ranked_serp_element.serp_item.etv,desc",
        }[a.order];
        const task: Record<string, unknown> = { target, ...where(a.market), limit: a.limit, order_by: [order], item_types: ["organic"] };
        if (a.max_position) task.filters = [["ranked_serp_element.serp_item.rank_group", "<=", a.max_position]];
        const r = await callDataForSeo(http, c, "/dataforseo_labs/google/ranked_keywords/live", task);
        const result = r.result[0] ?? {};
        const organic = result.metrics?.organic ?? null;
        return {
          target,
          market: MARKETS[a.market].label,
          cost_usd: r.cost,
          total_keywords: result.total_count ?? 0,
          by_position: organic,
          keywords: (result.items ?? []).map((i: Record<string, any>) => ({
            keyword: i.keyword_data?.keyword ?? null,
            position: i.ranked_serp_element?.serp_item?.rank_group ?? null,
            url: i.ranked_serp_element?.serp_item?.url ?? null,
            search_volume: i.keyword_data?.keyword_info?.search_volume ?? null,
            estimated_traffic: i.ranked_serp_element?.serp_item?.etv ?? null,
            difficulty: i.keyword_data?.keyword_properties?.keyword_difficulty ?? null,
            intent: i.keyword_data?.search_intent_info?.main_intent ?? null,
          })),
        };
      });
    }),
  );

  server.registerTool(
    "competitors",
    {
      title: "SEO competitors",
      description:
        "PAID: DataForSEO charges for every call. Use it only when the answer matters most, keep lists short, and prefer the free tools (gsc_search_analytics, bing_*) first. " +
        "Who competes with the account's website in Google. With keywords (up to 50): the domains that rank most for those keywords, with average and median position, how many of them each ranks for, " +
        "estimated traffic and a visibility score; the best way to find rivals for a new site. Without keywords: domains whose rankings overlap most with the domain's own " +
        "(the account's website unless named), which needs the domain to rank for some keywords already. About $0.01 per call plus $0.0001 per domain.",
      inputSchema: {
        keywords: z.array(keyword).max(50).optional(),
        domain: domainArg.describe("For the no-keywords mode. Default: the site's own"),
        market,
        limit: z.number().int().min(1).max(100).default(20),
        include_map_pack: z.boolean().default(true).describe("With keywords: count map pack places too, not only organic results"),
      },
      annotations: OUTSIDE_READ,
    },
    guard(async (a) => {
      if (a.keywords?.length) {
        return call(a.keywords.slice(0, 5).join(", "), a, async (c) => {
          const r = await callDataForSeo(http, c, "/dataforseo_labs/google/serp_competitors/live", {
            keywords: [...new Set(a.keywords!.map((k) => k.toLowerCase()))],
            ...where(a.market),
            item_types: a.include_map_pack ? ["organic", "local_pack"] : ["organic"],
            limit: a.limit,
          });
          const items: Record<string, any>[] = r.result[0]?.items ?? [];
          return {
            mode: "keywords",
            market: MARKETS[a.market].label,
            cost_usd: r.cost,
            own_domain: config.domain,
            own_domain_listed: items.some((i) => sameSite(i.domain, config.domain)),
            competitors: items.map((i) => ({
              domain: i.domain,
              is_own_site: sameSite(i.domain, config.domain),
              keywords_ranked: i.keywords_count ?? null,
              avg_position: i.avg_position ?? null,
              median_position: i.median_position ?? null,
              estimated_traffic: i.etv ?? null,
              visibility: i.visibility ?? null,
            })),
          };
        });
      }
      const target = domainOf(a.domain);
      return call(target, a, async (c) => {
        const r = await callDataForSeo(http, c, "/dataforseo_labs/google/competitors_domain/live", { target, ...where(a.market), limit: a.limit + 1, item_types: ["organic"] });
        const items: Record<string, any>[] = (r.result[0]?.items ?? []).filter((i: Record<string, any>) => !sameSite(i.domain, target)).slice(0, a.limit);
        return {
          mode: "domain",
          target,
          market: MARKETS[a.market].label,
          cost_usd: r.cost,
          note: items.length ? undefined : "No overlap found: the domain may rank for too few keywords yet. Try again with keywords.",
          competitors: items.map((i) => ({
            domain: i.domain,
            shared_keywords: i.intersections ?? null,
            avg_position_on_shared: i.avg_position ?? null,
            their_total_keywords: i.full_domain_metrics?.organic?.count ?? null,
            their_estimated_traffic: i.full_domain_metrics?.organic?.etv ?? null,
          })),
        };
      });
    }),
  );

  server.registerTool(
    "backlinks_summary",
    {
      title: "Backlinks summary",
      description:
        "PAID: DataForSEO charges for every call. Use it only when the answer matters most, keep lists short, and prefer the free tools (gsc_search_analytics, bing_*) first. " +
        "Backlink totals for a domain (the account's website unless named; competitors work too): DataForSEO rank (0–100), backlinks, referring domains and main domains, nofollow counts, " +
        "broken backlinks, spam score, first seen, and the top link countries and TLDs. DataForSEO's Backlinks API is billed separately: it needs a $100 monthly minimum " +
        "at DataForSEO before it works, and the error says so when it isn't active. bing_backlinks is free and should be tried first.",
      inputSchema: { domain: domainArg.describe("Domain or page URL. Default: the site's own") },
      annotations: OUTSIDE_READ,
    },
    guard(async (a) => {
      const target = a.domain && /^https?:\/\//i.test(a.domain) ? a.domain.trim() : domainOf(a.domain);
      return call(target, a, async (c) => {
        const r = await callDataForSeo(http, c, "/backlinks/summary/live", { target, internal_list_limit: 5, rank_scale: "one_hundred", include_subdomains: true });
        const s: Record<string, any> = r.result[0] ?? {};
        const top = (o: unknown) =>
          Object.entries((o as Record<string, number>) ?? {})
            .sort((x, y) => y[1] - x[1])
            .slice(0, 5)
            .map(([k, v]) => ({ [k]: v }));
        return {
          target,
          cost_usd: r.cost,
          rank: s.rank ?? null,
          backlinks: s.backlinks ?? null,
          referring_domains: s.referring_domains ?? null,
          referring_main_domains: s.referring_main_domains ?? null,
          referring_domains_nofollow: s.referring_domains_nofollow ?? null,
          referring_ips: s.referring_ips ?? null,
          broken_backlinks: s.broken_backlinks ?? null,
          backlinks_spam_score: s.backlinks_spam_score ?? null,
          first_seen: s.first_seen ?? null,
          top_link_countries: top(s.referring_links_countries),
          top_link_tlds: top(s.referring_links_tld),
          link_types: s.referring_links_types ?? null,
        };
      });
    }),
  );

  // ---------- AI answers (ChatGPT, Gemini) ----------
  const brandArgs = {
    domain: domainArg.describe("Site to look for in the cited sources. Default: the site's own"),
    brand_names: z.array(z.string().trim().min(2).max(60)).max(5).optional().describe("Names that count as a mention, e.g. Acme. Default: the domain's first word"),
  };
  const brandOf = (domain?: string, names?: string[]) => brandCheck(domain ? cleanDomain(domain) : config.domain, names);

  server.registerTool(
    "ai_answer_check",
    {
      title: "Ask ChatGPT and Gemini (AI answer check)",
      description:
        "PAID: DataForSEO charges for every prompt; use it only when the answer matters most (e.g. a monthly check of 10–20 buyer prompts), never as a quick lookup. " +
        "Asks ChatGPT and/or Gemini the prompts a buyer would type (e.g. 'best app development company in Delhi') and reports, per answer, whether the brand is named, " +
        "whether the site is cited and at which place among the sources, which brands and domains the answer names instead, and the start of the answer, plus totals. " +
        `dry_run: true (the default) spends nothing and shows the prompts and the estimated cost; show it to the user and send dry_run: false only once they agree. ` +
        `mode queue (the default) costs about $${AI_PRICE.queue} per prompt per engine and answers in a few minutes (up to 45): it returns task ids to pass to ai_answer_results, which is free. ` +
        `mode live costs about $${AI_PRICE.live} per prompt per engine and answers at once, for at most ${LIVE_MAX_PAIRS} prompt × engine pairs per call. cost_usd gives the real charge.`,
      inputSchema: {
        prompts: z.array(z.string().trim().min(3).max(500)).min(1).max(20),
        engines: z.array(z.enum(AI_ENGINE_NAMES)).min(1).max(2).default(["chatgpt", "gemini"]),
        market,
        mode: z.enum(["queue", "live"]).default("queue"),
        force_web_search: z.boolean().default(true).describe("ChatGPT only: make it search the web and cite sources, as it does for most buying questions"),
        ...brandArgs,
        dry_run: z.boolean().default(true).describe("true (the default) only estimates the cost. Send false to ask and pay."),
      },
      annotations: OUTSIDE_READ,
    },
    guard(async (a) => {
      const engines = [...new Set(a.engines)] as AiEngine[];
      const prompts = [...new Set(a.prompts)];
      const pairs = prompts.length * engines.length;
      if (a.mode === "live" && pairs > LIVE_MAX_PAIRS)
        throw new Error(`Live mode takes at most ${LIVE_MAX_PAIRS} prompt × engine pairs per call (this is ${pairs}). Use mode queue, which is also cheaper.`);
      const brand = brandOf(a.domain, a.brand_names);
      const tasks: AiTask[] = engines.flatMap((engine) =>
        prompts.map((keyword) => ({ engine, keyword, location_code: MARKETS[a.market].location_code, language_code: "en", force_web_search: a.force_web_search, tag: "socioweft" })),
      );
      const params = { ...a, prompts, engines };
      const target = prompts.slice(0, 3).join(" | ");
      if (a.dry_run) {
        return call(
          target,
          params,
          async () => ({
            dry_run: true,
            mode: a.mode,
            market: MARKETS[a.market].label,
            engines: engines.map((e) => AI_ENGINES[e].label),
            prompts,
            prompt_engine_pairs: pairs,
            estimated_cost_usd: estimateCost(pairs, a.mode),
            price_per_pair_usd: AI_PRICE[a.mode],
            looking_for: brand,
            next: "Nothing was spent. Show this to the user, and call again with dry_run: false only once they agree to the cost.",
          }),
          "dry_run",
        );
      }
      return call(target, params, async (c) => {
        if (a.mode === "queue") {
          const queued = await Promise.all(engines.map((e) => queuePrompts(http, c, e, tasks.filter((t) => t.engine === e))));
          const list = queued.flatMap((q) => q.tasks);
          return {
            mode: "queue",
            market: MARKETS[a.market].label,
            cost_usd: roundCost(queued.reduce((t, q) => t + q.cost, 0)),
            queued: list.filter((t) => t.task_id).length,
            tasks: list,
            next: "Call ai_answer_results with these tasks (engine and task_id) in a few minutes; fetching them is free. DataForSEO keeps them for 30 days.",
          };
        }
        const answers = await Promise.all(
          tasks.map(async (t) => {
            try {
              const r = await askLive(http, c, t);
              return { engine: t.engine, prompt: t.keyword, cost_usd: r.cost, summary: summarizeAnswer(r.result, brand) };
            } catch (e) {
              const timedOut = e instanceof Error && /abort|timeout/i.test(e.name + e.message);
              return {
                engine: t.engine,
                prompt: t.keyword,
                cost_usd: 0,
                error: timedOut ? "No answer within 55 seconds; DataForSEO may still have charged for it. Use mode queue for this prompt." : e instanceof Error ? e.message : String(e),
              };
            }
          }),
        );
        if (answers.every((x) => "error" in x)) throw new Error(String((answers[0] as { error: string }).error));
        return {
          mode: "live",
          market: MARKETS[a.market].label,
          looking_for: brand,
          cost_usd: roundCost(answers.reduce((t, x) => t + x.cost_usd, 0)),
          totals: rollUp(answers),
          answers,
        };
      });
    }),
  );

  server.registerTool(
    "ai_answer_results",
    {
      title: "Fetch queued AI answers (free)",
      description:
        "Fetches the ChatGPT and Gemini answers that ai_answer_check queued (mode queue), by engine and task_id. Free: DataForSEO charged when the prompts were queued. " +
        "Per answer: whether the brand is named, whether the site is cited and where, the brands and domains named instead, and the start of the answer; plus totals. " +
        "Answers not finished yet come back as pending; ask again a few minutes later.",
      inputSchema: {
        tasks: z
          .array(z.object({ engine: z.enum(AI_ENGINE_NAMES), task_id: z.string().trim().min(20).max(60), prompt: z.string().max(500).optional() }))
          .min(1)
          .max(40),
        ...brandArgs,
      },
      annotations: OUTSIDE_READ,
    },
    guard(async (a) =>
      call(`${a.tasks.length} queued answer(s)`, a, async (c) => {
        const brand = brandOf(a.domain, a.brand_names);
        const answers = await inBatches(a.tasks, 10, async (t) => {
          try {
            const r = await fetchQueued(http, c, t.engine, t.task_id);
            if (r.status !== "done") return { engine: t.engine, task_id: t.task_id, prompt: t.prompt ?? null, status: r.status, ...(r.status === "error" ? { error: r.error } : {}) };
            return { engine: t.engine, task_id: t.task_id, prompt: t.prompt ?? r.result.keyword ?? null, status: "done", summary: summarizeAnswer(r.result, brand) };
          } catch (e) {
            return { engine: t.engine, task_id: t.task_id, prompt: t.prompt ?? null, status: "error", error: e instanceof Error ? e.message : String(e) };
          }
        });
        const pending = answers.filter((x) => x.status === "pending").length;
        return {
          looking_for: brand,
          cost_usd: 0,
          done: answers.filter((x) => x.status === "done").length,
          pending,
          failed: answers.filter((x) => x.status === "error").length,
          totals: rollUp(answers as { engine: AiEngine; summary?: ReturnType<typeof summarizeAnswer> }[]),
          answers,
          ...(pending ? { next: "Some answers aren't ready yet; call again with the pending tasks in a few minutes." } : {}),
        };
      }),
    ),
  );

  // ---------- Account and locations (free) ----------
  server.registerTool(
    "dataforseo_account",
    {
      title: "DataForSEO balance",
      description: "The DataForSEO account's remaining balance and total deposited, in US dollars, to check before a big run. Free.",
      inputSchema: {},
      annotations: OUTSIDE_READ,
    },
    guard(async () =>
      call("account", {}, async (c) => {
        const r = await callDataForSeo(http, c, "/appendix/user_data");
        const u: Record<string, any> = r.result[0] ?? {};
        return {
          login: u.login ?? null,
          balance_usd: u.money?.balance ?? null,
          total_deposited_usd: u.money?.total ?? null,
          spent_today_usd: u.money?.statistics?.day?.total ?? null,
          cost_usd: r.cost,
        };
      }),
    ),
  );

  server.registerTool(
    "dataforseo_find_location",
    {
      title: "Find a DataForSEO location code",
      description:
        "Looks up Google location codes for a city, region or neighbourhood (e.g. Delhi, Saket, Dallas) to pass as location_code to serp_check or rank_check, " +
        "so results match what someone searching there sees. Free.",
      inputSchema: {
        q: z.string().trim().min(2).max(80).describe("Part of the place name, e.g. Delhi"),
        country: z.string().regex(/^[A-Za-z]{2}$/, "Two-letter country code such as in or us").default("in"),
        limit: z.number().int().min(1).max(50).default(15),
      },
      annotations: OUTSIDE_READ,
    },
    guard(async (a) => {
      const country = a.country.toLowerCase();
      return call(`locations/${country}`, a, async (c) => {
        let cost = 0;
        if (locationCache?.country !== country) {
          const r = await callDataForSeo(http, c, `/serp/google/locations/${country}`);
          locationCache = { country, rows: r.result as Record<string, any>[] };
          cost = r.cost;
        }
        const q = a.q.toLowerCase();
        const matches = locationCache.rows.filter((l) => String(l.location_name ?? "").toLowerCase().includes(q));
        const rankType = (t: string) => ["City", "Neighborhood", "District"].indexOf(t) + 1 || 9;
        matches.sort((x, y) => rankType(String(x.location_type)) - rankType(String(y.location_type)) || String(x.location_name).length - String(y.location_name).length);
        return {
          country,
          cost_usd: cost,
          match_count: matches.length,
          locations: matches.slice(0, a.limit).map((l) => ({ location_code: l.location_code, name: l.location_name, type: l.location_type })),
        };
      });
    }),
  );
}
