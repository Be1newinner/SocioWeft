import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { DataForSeoDeps } from "./dataforseoTools.js";
import { callDataForSeo, cleanDomain, DATAFORSEO_SETUP, labsKeyword, MARKET_NAMES, MARKETS, type Market } from "./dataforseo/client.js";
import type { ExternalCallEntry, ExternalGate } from "./gate.js";
import { guard } from "./result.js";

/**
 * More DataForSEO (pay per call): keyword difficulty and intent, domain
 * overview and history, top pages, keyword gap, Google Trends, a one-page
 * on-page audit, backlink lists, Google Business profiles, a domain's
 * technologies and brand mentions on the web. All read only; every answer
 * gives cost_usd.
 */

const OUTSIDE_READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const;
const PAID =
  "PAID: DataForSEO charges for every call. Use it only when the answer matters most, keep lists short, and prefer the free tools (gsc_search_analytics, bing_*) first. ";
const keyword = z.string().trim().min(1).max(80);
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
type Json = Record<string, any>;

export function registerDataForSeoMoreTools(server: McpServer, api: ExternalGate, deps: DataForSeoDeps): void {
  const { config, http } = deps;
  const market = z.enum(MARKET_NAMES).default(config.defaultMarket).describe(`Country of the searches. ${config.defaultMarket} unless you name another.`);
  const where = (m: Market) => ({ location_code: MARKETS[m].location_code, language_code: "en" });
  const domainOf = (d?: string) => (d ? cleanDomain(d) : config.domain);

  async function call<T>(target: string, params: Record<string, unknown>, run: (c: { login: string; password: string }) => Promise<T>): Promise<T> {
    if (!config.creds) throw new Error(config.missing.length ? `${config.missing.join(", ")} is missing. ${DATAFORSEO_SETUP}` : DATAFORSEO_SETUP);
    const entry: ExternalCallEntry = { resource: "dataforseo", target, params, outcome: "read" };
    await api.allowExternal(entry);
    try {
      return await run(config.creds);
    } catch (e) {
      await api.logExternalFailure({ resource: "dataforseo", target, params, error: e instanceof Error ? e.message : String(e) });
      throw e;
    }
  }

  server.registerTool(
    "keyword_difficulty",
    {
      title: "Keyword difficulty",
      description: PAID + "How hard it is to reach Google's top 10 (0–100) for up to 1,000 keywords in one country, hardest first. About $0.01 per call plus $0.0001 per keyword.",
      inputSchema: { keywords: z.array(keyword).min(1).max(1000), market },
      annotations: OUTSIDE_READ,
    },
    guard(async (a) =>
      call(a.keywords.slice(0, 5).join(", "), a, async (c) => {
        const r = await callDataForSeo(http, c, "/dataforseo_labs/google/bulk_keyword_difficulty/live", { keywords: a.keywords.map((k) => k.toLowerCase()), ...where(a.market) });
        const rows = ((r.result[0]?.items ?? []) as Json[]).map((i) => ({ keyword: String(i.keyword ?? ""), keyword_difficulty: num(i.keyword_difficulty) })).sort((x, y) => (y.keyword_difficulty ?? -1) - (x.keyword_difficulty ?? -1));
        return { market: MARKETS[a.market].label, cost_usd: r.cost, keywords: rows };
      }),
    ),
  );

  server.registerTool(
    "search_intent",
    {
      title: "Search intent",
      description: PAID + "Why people search each of up to 1,000 keywords: informational, navigational, commercial or transactional, with the probability and any second intent. About $0.001 per call plus a fraction of a cent per keyword.",
      inputSchema: { keywords: z.array(keyword).min(1).max(1000) },
      annotations: OUTSIDE_READ,
    },
    guard(async (a) =>
      call(a.keywords.slice(0, 5).join(", "), a, async (c) => {
        const r = await callDataForSeo(http, c, "/dataforseo_labs/google/search_intent/live", { keywords: a.keywords.map((k) => k.toLowerCase()), language_code: "en" });
        const rows = ((r.result[0]?.items ?? []) as Json[]).map((i) => ({
          keyword: String(i.keyword ?? ""),
          intent: i.keyword_intent?.label ?? null,
          probability: num(i.keyword_intent?.probability),
          secondary: ((i.secondary_keyword_intents ?? []) as Json[]).map((s) => ({ intent: s.label, probability: num(s.probability) })),
        }));
        return { cost_usd: r.cost, keywords: rows };
      }),
    ),
  );

  server.registerTool(
    "domain_overview",
    {
      title: "Domain overview",
      description:
        PAID +
        "A domain's Google organic footprint in one country (the account's website unless named; competitors work too): keywords ranked, how many in positions 1, 2–3, 4–10, 11–20 and beyond, estimated monthly traffic and its ad value, " +
        "plus paid search numbers; with history: true, the same month by month (about the last 12 months). About $0.01 per part.",
      inputSchema: { domain: z.string().trim().min(3).max(200).optional(), market, history: z.boolean().default(false) },
      annotations: OUTSIDE_READ,
    },
    guard(async (a) => {
      const target = domainOf(a.domain);
      return call(target, a, async (c) => {
        const shape = (m: Json | undefined) =>
          m
            ? {
                keywords: num(m.count),
                pos_1: num(m.pos_1),
                pos_2_3: num(m.pos_2_3),
                pos_4_10: num(m.pos_4_10),
                pos_11_20: num(m.pos_11_20),
                pos_21_100: [m.pos_21_30, m.pos_31_40, m.pos_41_50, m.pos_51_60, m.pos_61_70, m.pos_71_80, m.pos_81_90, m.pos_91_100].reduce((t: number, v) => t + (Number(v) || 0), 0),
                est_traffic: num(m.etv),
                est_traffic_value_usd: num(m.estimated_paid_traffic_cost),
                new: num(m.is_new),
                up: num(m.is_up),
                down: num(m.is_down),
                lost: num(m.is_lost),
              }
            : null;
        const r = await callDataForSeo(http, c, "/dataforseo_labs/google/domain_rank_overview/live", { target, ...where(a.market) });
        const now = (r.result[0]?.items ?? [])[0] as Json | undefined;
        let cost = r.cost;
        let history: unknown;
        if (a.history) {
          const h = await callDataForSeo(http, c, "/dataforseo_labs/google/historical_rank_overview/live", { target, ...where(a.market) });
          cost += h.cost;
          history = ((h.result[0]?.items ?? []) as Json[])
            .map((i) => ({ month: `${i.year}-${String(i.month).padStart(2, "0")}`, organic: shape(i.metrics?.organic) }))
            .sort((x, y) => x.month.localeCompare(y.month));
        }
        return { domain: target, market: MARKETS[a.market].label, cost_usd: Number(cost.toFixed(5)), organic: shape(now?.metrics?.organic), paid: shape(now?.metrics?.paid), ...(a.history ? { history } : {}) };
      });
    }),
  );

  server.registerTool(
    "top_pages",
    {
      title: "A domain's top pages",
      description: PAID + "The pages of a domain (the account's website unless named) that bring the most estimated Google traffic, with keywords ranked and how many in the top 3 and top 10. About $0.01 plus $0.0001 per page.",
      inputSchema: { domain: z.string().trim().min(3).max(200).optional(), market, limit: z.number().int().min(1).max(200).default(25) },
      annotations: OUTSIDE_READ,
    },
    guard(async (a) => {
      const target = domainOf(a.domain);
      return call(target, a, async (c) => {
        const r = await callDataForSeo(http, c, "/dataforseo_labs/google/relevant_pages/live", { target, ...where(a.market), limit: a.limit, order_by: ["metrics.organic.etv,desc"] });
        const pages = ((r.result[0]?.items ?? []) as Json[]).map((i) => {
          const o: Json = i.metrics?.organic ?? {};
          return { page: String(i.page_address ?? ""), est_traffic: num(o.etv), keywords: num(o.count), top_3: (Number(o.pos_1) || 0) + (Number(o.pos_2_3) || 0), top_10: (Number(o.pos_1) || 0) + (Number(o.pos_2_3) || 0) + (Number(o.pos_4_10) || 0) };
        });
        return { domain: target, market: MARKETS[a.market].label, cost_usd: r.cost, total: r.result[0]?.total_count ?? null, pages };
      });
    }),
  );

  server.registerTool(
    "keyword_gap",
    {
      title: "Keyword gap with a competitor",
      description:
        PAID +
        "Keywords a competitor ranks for on Google and the account's website (or `domain`) doesn't (mode gap, the default), or keywords both rank for with each one's position (mode shared). " +
        "Biggest search volume first, with volume, difficulty and the competitor's ranking URL. About $0.01 plus $0.0001 per keyword.",
      inputSchema: {
        competitor: z.string().trim().min(3).max(200),
        domain: z.string().trim().min(3).max(200).optional(),
        mode: z.enum(["gap", "shared"]).default("gap"),
        market,
        limit: z.number().int().min(1).max(500).default(50),
        min_volume: z.number().int().min(0).default(10),
      },
      annotations: OUTSIDE_READ,
    },
    guard(async (a) => {
      const rival = cleanDomain(a.competitor);
      const mine = domainOf(a.domain);
      return call(`${rival} vs ${mine}`, a, async (c) => {
        const r = await callDataForSeo(http, c, "/dataforseo_labs/google/domain_intersection/live", {
          target1: rival,
          target2: mine,
          intersections: a.mode === "shared",
          ...where(a.market),
          limit: a.limit,
          filters: [["keyword_data.keyword_info.search_volume", ">=", a.min_volume]],
          order_by: ["keyword_data.keyword_info.search_volume,desc"],
        });
        const rows = ((r.result[0]?.items ?? []) as Json[]).map((i) => ({
          ...labsKeyword(i.keyword_data ?? {}, false),
          competitor_position: num(i.first_domain_serp_element?.rank_group),
          competitor_url: i.first_domain_serp_element?.url ?? null,
          ...(a.mode === "shared" ? { your_position: num(i.second_domain_serp_element?.rank_group), your_url: i.second_domain_serp_element?.url ?? null } : {}),
        }));
        return { competitor: rival, domain: mine, mode: a.mode, market: MARKETS[a.market].label, cost_usd: r.cost, total: r.result[0]?.total_count ?? null, keywords: rows };
      });
    }),
  );

  server.registerTool(
    "google_trends",
    {
      title: "Google Trends",
      description:
        PAID + "Google Trends interest over time (0–100) for up to 5 keywords compared, in one country, on web search, YouTube, news, images or shopping, with the average for each. About $0.01 per call.",
      inputSchema: {
        keywords: z.array(keyword).min(1).max(5),
        market,
        time_range: z.enum(["past_hour", "past_4_hours", "past_day", "past_7_days", "past_30_days", "past_90_days", "past_12_months", "past_5_years"]).default("past_12_months"),
        type: z.enum(["web", "youtube", "news", "images", "froogle"]).default("web").describe("froogle is Google Shopping"),
      },
      annotations: OUTSIDE_READ,
    },
    guard(async (a) =>
      call(a.keywords.join(", "), a, async (c) => {
        const r = await callDataForSeo(http, c, "/keywords_data/google_trends/explore/live", { keywords: a.keywords, location_code: MARKETS[a.market].location_code, time_range: a.time_range, type: a.type });
        const graph = ((r.result[0]?.items ?? []) as Json[]).find((i) => i.type === "google_trends_graph") ?? {};
        const points = ((graph.data ?? []) as Json[]).map((d) => ({ from: d.date_from, to: d.date_to, ...Object.fromEntries(a.keywords.map((k, i) => [k, num(d.values?.[i])])) }));
        const averages = Object.fromEntries(a.keywords.map((k, i) => [k, num(graph.averages?.[i])]));
        return { market: MARKETS[a.market].label, time_range: a.time_range, type: a.type, cost_usd: r.cost, averages, points };
      }),
    ),
  );

  server.registerTool(
    "page_audit",
    {
      title: "Audit one page (any site)",
      description:
        PAID +
        "DataForSEO's on-page check of one URL on any site (a competitor's too): on-page score (0–100), title, description, headings, word count, links, images, page timing and size, and every failed check " +
        "(no H1, duplicate meta, missing alt, slow load, and more). With render_js, the page runs JavaScript first. Costs a fraction of a cent (more with render_js). For the account's own site, site_audit is free.",
      inputSchema: { url: z.string().url().max(2000).refine((u) => /^https?:\/\//i.test(u), "http or https URL"), render_js: z.boolean().default(false) },
      annotations: OUTSIDE_READ,
    },
    guard(async (a) =>
      call(a.url, a, async (c) => {
        const r = await callDataForSeo(http, c, "/on_page/instant_pages", { url: a.url, enable_javascript: a.render_js, ...(a.render_js ? { enable_browser_rendering: true } : {}) });
        const p: Json = (r.result[0]?.items ?? [])[0] ?? {};
        const meta: Json = p.meta ?? {};
        const checks: Json = p.checks ?? {};
        // These checks are good when true; every other check flags a problem when true.
        const positive = new Set(["is_https", "is_www", "has_html_doctype", "canonical", "seo_friendly_url", "seo_friendly_url_characters_check", "seo_friendly_url_dynamic_check", "seo_friendly_url_keywords_check", "seo_friendly_url_relative_length_check", "has_meta_title", "has_meta_description"]);
        const failed = Object.entries(checks).filter(([k, v]) => (positive.has(k) ? v === false : v === true)).map(([k]) => k);
        return {
          url: a.url,
          cost_usd: r.cost,
          status_code: p.status_code ?? null,
          onpage_score: num(p.onpage_score),
          title: meta.title ?? null,
          description: meta.description ?? null,
          canonical: meta.canonical ?? null,
          headings: { h1: meta.htags?.h1 ?? [], h2: (meta.htags?.h2 ?? []).slice(0, 15) },
          words: num(meta.content?.plain_text_word_count),
          links: { internal: num(meta.internal_links_count), external: num(meta.external_links_count) },
          images: { count: num(meta.images_count), size_bytes: num(meta.images_size) },
          size: { page_bytes: num(p.size), encoded_bytes: num(p.encoded_size), scripts: num(meta.scripts_count), stylesheets: num(meta.stylesheets_count) },
          timing_ms: p.page_timing ?? null,
          failed_checks: failed,
        };
      }),
    ),
  );

  server.registerTool(
    "backlinks_list",
    {
      title: "Backlinks, referring domains or anchors",
      description:
        PAID +
        "Lists from DataForSEO's link index for a domain or page (the account's website unless named): view backlinks (one strongest link per linking domain, with page, anchor, dofollow and first seen), " +
        "referring_domains (with their rank and link counts) or anchors (anchor texts by how many links use them). Strongest first. Needs DataForSEO's Backlinks API, which has a $100 monthly minimum; try the free bing_backlinks first.",
      inputSchema: {
        target: z.string().trim().min(3).max(2000).optional().describe("Domain or page URL. Default: the site's own"),
        view: z.enum(["backlinks", "referring_domains", "anchors"]).default("backlinks"),
        dofollow_only: z.boolean().default(false),
        limit: z.number().int().min(1).max(500).default(50),
      },
      annotations: OUTSIDE_READ,
    },
    guard(async (a) => {
      const target = a.target && /^https?:\/\//i.test(a.target) ? a.target.trim() : domainOf(a.target);
      return call(target, a, async (c) => {
        const common = { target, limit: a.limit, rank_scale: "one_hundred", ...(a.dofollow_only ? { backlinks_filters: ["dofollow", "=", true] } : {}) };
        if (a.view === "backlinks") {
          const r = await callDataForSeo(http, c, "/backlinks/backlinks/live", { target, limit: a.limit, mode: "one_per_domain", rank_scale: "one_hundred", order_by: ["rank,desc"], ...(a.dofollow_only ? { filters: ["dofollow", "=", true] } : {}) });
          const rows = ((r.result[0]?.items ?? []) as Json[]).map((i) => ({ from_url: i.url_from, from_domain: i.domain_from, to_url: i.url_to, anchor: i.anchor ?? "", dofollow: i.dofollow ?? null, rank: num(i.rank), domain_rank: num(i.domain_from_rank), first_seen: i.first_seen ?? null, spam_score: num(i.backlink_spam_score) }));
          return { target, view: a.view, cost_usd: r.cost, total: r.result[0]?.total_count ?? null, backlinks: rows };
        }
        const path = a.view === "referring_domains" ? "/backlinks/referring_domains/live" : "/backlinks/anchors/live";
        const r = await callDataForSeo(http, c, path, { ...common, order_by: [a.view === "referring_domains" ? "rank,desc" : "backlinks,desc"] });
        const rows = ((r.result[0]?.items ?? []) as Json[]).map((i) =>
          a.view === "referring_domains"
            ? { domain: i.domain, rank: num(i.rank), backlinks: num(i.backlinks), dofollow_backlinks: num(i.backlinks) !== null && num(i.referring_links_attributes?.nofollow) !== null ? Number(i.backlinks) - Number(i.referring_links_attributes.nofollow) : null, first_seen: i.first_seen ?? null, spam_score: num(i.backlinks_spam_score) }
            : { anchor: i.anchor ?? "", backlinks: num(i.backlinks), referring_domains: num(i.referring_domains), rank: num(i.rank), first_seen: i.first_seen ?? null },
        );
        return { target, view: a.view, cost_usd: r.cost, total: r.result[0]?.total_count ?? null, [a.view]: rows };
      });
    }),
  );

  server.registerTool(
    "business_profile",
    {
      title: "Google Business Profile",
      description:
        PAID +
        "A business's Google Business Profile (yours or a competitor's) by name and place (e.g. 'Shipsar Developers Delhi') or cid: category, address, phone, website, rating and review count, " +
        "rating distribution, opening hours, attributes and whether it is claimed. About $0.005 per call.",
      inputSchema: { query: z.string().trim().min(2).max(200).describe("Business name and town, or cid:1234…"), market },
      annotations: OUTSIDE_READ,
    },
    guard(async (a) =>
      call(a.query, a, async (c) => {
        const r = await callDataForSeo(http, c, "/business_data/google/my_business_info/live", { keyword: a.query, ...where(a.market) });
        const items = ((r.result[0]?.items ?? []) as Json[]).slice(0, 3).map((b) => ({
          title: b.title,
          category: b.category,
          additional_categories: b.additional_categories ?? [],
          address: b.address,
          phone: b.phone,
          website: b.url,
          rating: num(b.rating?.value),
          reviews: num(b.rating?.votes_count),
          rating_distribution: b.rating_distribution ?? null,
          claimed: b.is_claimed ?? null,
          cid: b.cid,
          place_id: b.place_id,
          hours: b.work_time?.work_hours?.timetable ?? null,
          attributes: b.attributes?.available_attributes ?? null,
          last_updated: b.last_updated_time ?? null,
        }));
        return { query: a.query, market: MARKETS[a.market].label, cost_usd: r.cost, businesses: items };
      }),
    ),
  );

  server.registerTool(
    "domain_technologies",
    {
      title: "Technologies a site uses",
      description: PAID + "The technologies DataForSEO detected on a domain (CMS, frameworks, analytics, ads, payments, hosting, CDN), grouped, plus its country, language and contact details if public. About $0.01 per call.",
      inputSchema: { domain: z.string().trim().min(3).max(200) },
      annotations: OUTSIDE_READ,
    },
    guard(async (a) => {
      const target = cleanDomain(a.domain);
      return call(target, a, async (c) => {
        const r = await callDataForSeo(http, c, "/domain_analytics/technologies/domain_technologies/live", { target });
        const d: Json = r.result[0] ?? {};
        return { domain: target, cost_usd: r.cost, title: d.title ?? null, country: d.country_iso_code ?? null, language: d.language_code ?? null, technologies: d.technologies ?? {}, emails: d.emails ?? [], phones: d.phone_numbers ?? [], social: d.social_graph_urls ?? [] };
      });
    }),
  );

  server.registerTool(
    "brand_mentions",
    {
      title: "Brand mentions on the web",
      description:
        PAID + "Pages on the web that mention a brand or phrase (e.g. the company name), newest first, with domain, title, date, sentiment and the snippet around the mention. Useful for link-building outreach. About $0.02 per call plus a little per result.",
      inputSchema: { keyword: z.string().trim().min(2).max(100), limit: z.number().int().min(1).max(100).default(20) },
      annotations: OUTSIDE_READ,
    },
    guard(async (a) =>
      call(a.keyword, a, async (c) => {
        const r = await callDataForSeo(http, c, "/content_analysis/search/live", { keyword: a.keyword, search_mode: "as_is", limit: a.limit, order_by: ["content_info.date_published,desc"] });
        const rows = ((r.result[0]?.items ?? []) as Json[]).map((i) => ({
          url: i.url,
          domain: i.main_domain ?? i.domain,
          title: i.content_info?.main_title ?? null,
          published: i.content_info?.date_published ?? null,
          sentiment: i.content_info?.sentiment_connotations ? Object.entries(i.content_info.sentiment_connotations as Record<string, number>).sort((x, y) => y[1] - x[1])[0]?.[0] ?? null : null,
          snippet: i.content_info?.snippet ?? null,
          domain_rank: num(i.domain_rank),
        }));
        return { keyword: a.keyword, cost_usd: r.cost, total: r.result[0]?.total_count ?? null, mentions: rows };
      }),
    ),
  );
}
