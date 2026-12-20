import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { ExternalCallEntry, ExternalGate } from "./gate.js";
import { pageForIg, type GraphClient } from "./instagram/graph.js";
import type { InstagramDeps } from "./instagramTools.js";
import { guard } from "./result.js";

/**
 * Meta Ads (ads_*) tools on the same Meta sign-in as Instagram (ads_read and
 * ads_management). Reads run at once. Anything that can spend money or change
 * an ad (create, change status or budget) defaults to dry_run: true; new
 * campaigns, ad sets and ads are always created PAUSED, so nothing is spent
 * until the user turns one on with ads_set_status.
 */

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const;
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true } as const;

const objectId = z.string().regex(/^(act_)?\d{1,40}$/, "A numeric Meta Ads id (an ad account may start with act_)");
const adAccount = z.string().regex(/^(act_)?\d{1,40}$/, "An ad account id such as act_1234567890 (from ads_accounts)");
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "YYYY-MM-DD");
const minor = z.number().int().min(1).max(1_000_000_000);

/** act_123 from 123 or act_123. */
export const actId = (id: string) => (id.startsWith("act_") ? id : `act_${id}`);

export const OBJECTIVES = ["OUTCOME_AWARENESS", "OUTCOME_TRAFFIC", "OUTCOME_ENGAGEMENT", "OUTCOME_LEADS", "OUTCOME_SALES", "OUTCOME_APP_PROMOTION"] as const;
export const OPTIMIZATION_GOALS = [
  "REACH",
  "IMPRESSIONS",
  "LINK_CLICKS",
  "LANDING_PAGE_VIEWS",
  "POST_ENGAGEMENT",
  "THRUPLAY",
  "VISIT_INSTAGRAM_PROFILE",
  "PROFILE_VISIT",
  "LEAD_GENERATION",
  "OFFSITE_CONVERSIONS",
  "CONVERSATIONS",
  "AD_RECALL_LIFT",
] as const;
export const DATE_PRESETS = ["today", "yesterday", "last_7d", "last_14d", "last_28d", "last_30d", "last_90d", "this_month", "last_month", "this_quarter", "last_quarter", "this_year", "last_year", "maximum"] as const;
export const INSIGHT_BREAKDOWNS = ["age", "gender", "country", "region", "publisher_platform", "platform_position", "device_platform", "impression_device"] as const;
const DEFAULT_INSIGHTS = ["spend", "impressions", "reach", "frequency", "clicks", "ctr", "cpc", "cpm", "actions", "cost_per_action_type"];

const LEVEL_FIELDS = {
  campaigns: "id,name,objective,status,effective_status,daily_budget,lifetime_budget,budget_remaining,bid_strategy,start_time,stop_time,special_ad_categories,created_time",
  adsets: "id,name,campaign_id,status,effective_status,daily_budget,lifetime_budget,budget_remaining,optimization_goal,billing_event,bid_strategy,bid_amount,start_time,end_time,targeting",
  ads: "id,name,campaign_id,adset_id,status,effective_status,created_time,creative{id,name,thumbnail_url,instagram_permalink_url,effective_instagram_media_id}",
} as const;

const SPEND_NOTE =
  "It can spend money from the ad account: show the user exactly what would happen, including the budget and currency, and send dry_run: false only once they agree.";

export function registerMetaAdsTools(server: McpServer, api: ExternalGate, ig: InstagramDeps): void {
  async function call<T>(outcome: ExternalCallEntry["outcome"], target: string, params: Record<string, unknown>, run: (c: GraphClient) => Promise<T>): Promise<T> {
    if (ig.problem || !ig.client) {
      throw new Error(
        (ig.problem ?? "Meta isn't connected for this account.") + " Meta Ads uses the same sign-in: on the settings page, Connections > Instagram, press Connect Instagram and allow ads_read and ads_management.",
      );
    }
    const entry = { resource: "meta-ads" as const, target, params };
    await api.allowExternal({ ...entry, outcome });
    try {
      return await run(ig.client);
    } catch (e) {
      await api.logExternalFailure({ ...entry, error: e instanceof Error ? e.message : String(e) });
      throw e;
    }
  }

  /** The object's name, budgets and its ad account's currency, for dry runs. */
  async function describe(c: GraphClient, id: string) {
    const o = await c.get<Record<string, unknown> & { account_id?: string }>(`/${id}`, { fields: "id,name,status,effective_status,daily_budget,lifetime_budget,account_id" }).catch(() => ({ id }) as Record<string, unknown> & { account_id?: string });
    const acct = o.account_id ? await c.get<{ currency?: string }>(`/${actId(o.account_id)}`, { fields: "currency" }).catch(() => ({ currency: undefined })) : { currency: undefined };
    return { ...o, currency: acct.currency ?? null };
  }

  // ---------- Read ----------
  server.registerTool(
    "ads_accounts",
    {
      title: "Meta ad accounts",
      description:
        "The Meta (Facebook and Instagram) ad accounts the connected sign-in can use: id (act_…), name, status, currency, time zone, amount spent, balance and spend cap (money in the currency's smallest unit, e.g. cents or paise).",
      inputSchema: {},
      annotations: READ,
    },
    guard(async () =>
      call("read", "ad accounts", {}, async (c) => {
        const res = await c.get<{ data?: unknown[] }>("/me/adaccounts", {
          fields: "id,account_id,name,account_status,currency,timezone_name,amount_spent,balance,spend_cap,business{id,name}",
          limit: "100",
        });
        return { ad_accounts: res.data ?? [], account_status_codes: { 1: "active", 2: "disabled", 3: "unsettled", 7: "pending risk review", 9: "in grace period", 101: "closed" } };
      }),
    ),
  );

  for (const level of ["campaigns", "adsets", "ads"] as const) {
    const label = { campaigns: "campaigns", adsets: "ad sets", ads: "ads" }[level];
    server.registerTool(
      `ads_${level}`,
      {
        title: `Meta ${label}`,
        description:
          `The ${label} of an ad account, or of one campaign${level === "ads" ? " or ad set" : ""}, with status, budgets (smallest currency unit)` +
          (level === "adsets" ? ", optimization goal, bid and targeting" : level === "ads" ? " and the creative (with its Instagram post)" : ", objective and dates") +
          ". Filter by effective status. Use ads_insights for spend and results.",
        inputSchema: {
          parent_id: objectId.describe(level === "campaigns" ? "The ad account (act_…)" : level === "adsets" ? "The ad account (act_…) or a campaign id" : "The ad account (act_…), a campaign id or an ad set id"),
          status: z.array(z.enum(["ACTIVE", "PAUSED", "DELETED", "ARCHIVED", "IN_PROCESS", "WITH_ISSUES", "CAMPAIGN_PAUSED", "ADSET_PAUSED", "PENDING_REVIEW", "DISAPPROVED"])).max(10).optional(),
          limit: z.number().int().min(1).max(200).default(50),
          after: z.string().max(500).optional().describe("next_cursor from the previous page"),
        },
        annotations: READ,
      },
      guard(async (a: { parent_id: string; status?: string[]; limit: number; after?: string }) => {
        const parent = level === "campaigns" ? actId(a.parent_id) : a.parent_id;
        return call("read", parent, a, async (c) => {
          const res = await c.get<{ data?: unknown[]; paging?: { cursors?: { after?: string }; next?: string } }>(`/${parent}/${level}`, {
            fields: LEVEL_FIELDS[level],
            limit: String(a.limit),
            after: a.after,
            effective_status: a.status?.length ? JSON.stringify(a.status) : undefined,
          });
          return { parent, [level]: res.data ?? [], next_cursor: res.paging?.next ? (res.paging.cursors?.after ?? null) : null };
        });
      }),
    );
  }

  server.registerTool(
    "ads_insights",
    {
      title: "Meta Ads results",
      description:
        "Spend, impressions, reach, frequency, clicks, CTR, CPC, CPM and results (actions and cost per action) for an ad account, campaign, ad set or ad, " +
        "over a preset or a date range, optionally split by level (one row per campaign, ad set or ad), by day (time_increment) and by age, gender, country, platform or placement.",
      inputSchema: {
        object_id: objectId.describe("Ad account (act_…), campaign, ad set or ad id"),
        date_preset: z.enum(DATE_PRESETS).default("last_30d"),
        since: isoDate.optional().describe("With until: a custom range in place of date_preset"),
        until: isoDate.optional(),
        level: z.enum(["account", "campaign", "adset", "ad"]).optional(),
        fields: z.array(z.string().regex(/^[a-z_]{2,60}$/)).min(1).max(30).default(DEFAULT_INSIGHTS),
        breakdowns: z.array(z.enum(INSIGHT_BREAKDOWNS)).max(2).default([]),
        time_increment: z.union([z.literal("1"), z.literal("7"), z.literal("monthly"), z.literal("all_days")]).default("all_days").describe("1 for daily rows, 7 for weekly, monthly"),
        limit: z.number().int().min(1).max(500).default(100),
      },
      annotations: READ,
    },
    guard(async (a: { object_id: string; date_preset: string; since?: string; until?: string; level?: string; fields: string[]; breakdowns: string[]; time_increment: string; limit: number }) => {
      if (!!a.since !== !!a.until) throw new Error("Give both since and until, or neither.");
      return call("read", a.object_id, a, async (c) => {
        const res = await c.get<{ data?: unknown[]; paging?: { next?: string } }>(`/${a.object_id}/insights`, {
          fields: a.fields.join(","),
          ...(a.since ? { time_range: JSON.stringify({ since: a.since, until: a.until }) } : { date_preset: a.date_preset }),
          level: a.level,
          breakdowns: a.breakdowns.length ? a.breakdowns.join(",") : undefined,
          time_increment: a.time_increment,
          limit: String(a.limit),
        });
        return { object_id: a.object_id, period: a.since ? { since: a.since, until: a.until } : a.date_preset, rows: res.data ?? [], ...(res.paging?.next ? { more: "There are more rows: raise limit or narrow the request." } : {}) };
      });
    }),
  );

  server.registerTool(
    "ads_audiences",
    {
      title: "Meta custom audiences",
      description: "Custom and lookalike audiences in an ad account, with type, approximate size and delivery status. Their ids go in targeting (custom_audiences) when creating an ad set.",
      inputSchema: { ad_account_id: adAccount, limit: z.number().int().min(1).max(200).default(50) },
      annotations: READ,
    },
    guard(async (a: { ad_account_id: string; limit: number }) =>
      call("read", actId(a.ad_account_id), a, async (c) => {
        const res = await c.get<{ data?: unknown[] }>(`/${actId(a.ad_account_id)}/customaudiences`, {
          fields: "id,name,subtype,description,approximate_count_lower_bound,approximate_count_upper_bound,delivery_status,operation_status,time_updated",
          limit: String(a.limit),
        });
        return { ad_account_id: actId(a.ad_account_id), audiences: res.data ?? [] };
      }),
    ),
  );

  server.registerTool(
    "ads_targeting_search",
    {
      title: "Find Meta targeting options",
      description: "Looks up ids for ad set targeting: interests (type interest, e.g. 'mobile app development') or places (type location: countries, regions and cities) with audience sizes.",
      inputSchema: { q: z.string().trim().min(1).max(100), type: z.enum(["interest", "location"]).default("interest"), limit: z.number().int().min(1).max(50).default(15) },
      annotations: READ,
    },
    guard(async (a: { q: string; type: "interest" | "location"; limit: number }) =>
      call("read", `targeting ${a.type}`, a, async (c) => {
        const res = await c.get<{ data?: unknown[] }>("/search", {
          type: a.type === "interest" ? "adinterest" : "adgeolocation",
          q: a.q,
          limit: String(a.limit),
          ...(a.type === "location" ? { location_types: JSON.stringify(["country", "region", "city"]) } : {}),
        });
        return { q: a.q, type: a.type, results: res.data ?? [] };
      }),
    ),
  );

  server.registerTool(
    "ads_preview",
    {
      title: "Preview a Meta ad",
      description: "A preview of how an ad looks in one placement (Instagram feed by default), as the iframe HTML Meta returns; its src link opens the preview for about 24 hours.",
      inputSchema: {
        ad_id: z.string().regex(/^\d{1,40}$/),
        format: z.enum(["INSTAGRAM_STANDARD", "INSTAGRAM_STORY", "INSTAGRAM_REELS", "INSTAGRAM_EXPLORE_CONTEXTUAL", "DESKTOP_FEED_STANDARD", "MOBILE_FEED_STANDARD"]).default("INSTAGRAM_STANDARD"),
      },
      annotations: READ,
    },
    guard(async (a: { ad_id: string; format: string }) =>
      call("read", a.ad_id, a, async (c) => {
        const res = await c.get<{ data?: { body?: string }[] }>(`/${a.ad_id}/previews`, { ad_format: a.format });
        const body = res.data?.[0]?.body ?? "";
        return { ad_id: a.ad_id, format: a.format, preview_url: /src="([^"]+)"/.exec(body)?.[1]?.replace(/&amp;/g, "&") ?? null, html: body };
      }),
    ),
  );

  // ---------- Change (dry run first; new things start PAUSED) ----------
  server.registerTool(
    "ads_set_status",
    {
      title: "Turn a Meta campaign, ad set or ad on or off",
      description:
        "Sets a campaign, ad set or ad to ACTIVE (starts delivery and spending), PAUSED (stops), ARCHIVED, or DELETED (can't be undone). dry_run: true (the default) changes nothing and shows the item and its budget. " +
        SPEND_NOTE,
      inputSchema: { object_id: z.string().regex(/^\d{1,40}$/), status: z.enum(["ACTIVE", "PAUSED", "ARCHIVED", "DELETED"]), dry_run: z.boolean().default(true) },
      annotations: { ...WRITE, destructiveHint: true, idempotentHint: true },
    },
    guard(async (a: { object_id: string; status: string; dry_run: boolean }) => {
      if (a.dry_run) {
        return call("dry_run", a.object_id, a, async (c) => ({
          dry_run: true,
          item: await describe(c, a.object_id),
          would_set_status: a.status,
          ...(a.status === "ACTIVE" ? { warning: "ACTIVE starts delivery: the ad account is charged as the budget is spent." } : {}),
          ...(a.status === "DELETED" ? { warning: "DELETED can't be undone; ARCHIVED keeps the results." } : {}),
          next: "Call again with dry_run: false to do it.",
        }));
      }
      return call("applied", a.object_id, a, async (c) => {
        await c.post(`/${a.object_id}`, { status: a.status });
        return { object_id: a.object_id, status: a.status };
      });
    }),
  );

  server.registerTool(
    "ads_update",
    {
      title: "Change a Meta campaign or ad set",
      description:
        "Renames a campaign, ad set or ad, or changes a campaign's or ad set's daily or lifetime budget (in the currency's smallest unit: 50000 is 500.00), end time or bid amount. " +
        `dry_run: true (the default) shows the current and new values and changes nothing. ${SPEND_NOTE}`,
      inputSchema: {
        object_id: z.string().regex(/^\d{1,40}$/),
        name: z.string().trim().min(1).max(400).optional(),
        daily_budget: minor.optional(),
        lifetime_budget: minor.optional(),
        end_time: z.string().datetime({ offset: true }).optional().describe("ISO time with offset, e.g. 2027-01-31T23:59:00+05:30"),
        bid_amount: minor.optional(),
        dry_run: z.boolean().default(true),
      },
      annotations: WRITE,
    },
    guard(async (a: { object_id: string; name?: string; daily_budget?: number; lifetime_budget?: number; end_time?: string; bid_amount?: number; dry_run: boolean }) => {
      const changes = Object.fromEntries(Object.entries({ name: a.name, daily_budget: a.daily_budget, lifetime_budget: a.lifetime_budget, end_time: a.end_time, bid_amount: a.bid_amount }).filter(([, v]) => v !== undefined));
      if (!Object.keys(changes).length) throw new Error("Give at least one of name, daily_budget, lifetime_budget, end_time or bid_amount.");
      if (a.dry_run) return call("dry_run", a.object_id, a, async (c) => ({ dry_run: true, current: await describe(c, a.object_id), would_change: changes, next: "Call again with dry_run: false to save it." }));
      return call("applied", a.object_id, a, async (c) => {
        await c.post(`/${a.object_id}`, Object.fromEntries(Object.entries(changes).map(([k, v]) => [k, String(v)])));
        return { object_id: a.object_id, changed: changes };
      });
    }),
  );

  server.registerTool(
    "ads_create_campaign",
    {
      title: "Create a Meta campaign (paused)",
      description:
        "Creates a campaign in an ad account, always PAUSED so nothing is spent. Objective: OUTCOME_AWARENESS, OUTCOME_TRAFFIC, OUTCOME_ENGAGEMENT, OUTCOME_LEADS, OUTCOME_SALES or OUTCOME_APP_PROMOTION. " +
        "Give a daily or lifetime budget here (smallest currency unit) to let Meta share it across ad sets, or leave both out and set budgets per ad set. " +
        "Ads about credit, jobs, housing, social issues, elections or politics must name their special_ad_categories. Then ads_create_adset and ads_create_ad. dry_run: true (the default) creates nothing.",
      inputSchema: {
        ad_account_id: adAccount,
        name: z.string().trim().min(1).max(400),
        objective: z.enum(OBJECTIVES),
        special_ad_categories: z.array(z.enum(["CREDIT", "EMPLOYMENT", "HOUSING", "ISSUES_ELECTIONS_POLITICS", "ONLINE_GAMBLING_AND_GAMING", "FINANCIAL_PRODUCTS_SERVICES"])).default([]),
        daily_budget: minor.optional(),
        lifetime_budget: minor.optional(),
        bid_strategy: z.enum(["LOWEST_COST_WITHOUT_CAP", "LOWEST_COST_WITH_BID_CAP", "COST_CAP", "LOWEST_COST_WITH_MIN_ROAS"]).optional(),
        dry_run: z.boolean().default(true),
      },
      annotations: WRITE,
    },
    guard(async (a: { ad_account_id: string; name: string; objective: string; special_ad_categories: string[]; daily_budget?: number; lifetime_budget?: number; bid_strategy?: string; dry_run: boolean }) => {
      if (a.daily_budget && a.lifetime_budget) throw new Error("Give a daily_budget or a lifetime_budget, not both.");
      const act = actId(a.ad_account_id);
      const body = {
        name: a.name,
        objective: a.objective,
        status: "PAUSED",
        special_ad_categories: JSON.stringify(a.special_ad_categories),
        daily_budget: a.daily_budget?.toString(),
        lifetime_budget: a.lifetime_budget?.toString(),
        bid_strategy: a.bid_strategy,
      };
      if (a.dry_run) return call("dry_run", act, a, async () => ({ dry_run: true, would_create_in: act, campaign: body, next: "Call again with dry_run: false to create it (paused)." }));
      return call("applied", act, a, async (c) => ({ created: true, campaign_id: (await c.post<{ id: string }>(`/${act}/campaigns`, body)).id, status: "PAUSED" }));
    }),
  );

  server.registerTool(
    "ads_create_adset",
    {
      title: "Create a Meta ad set (paused)",
      description:
        "Creates an ad set in a campaign, always PAUSED: who sees the ads (countries or location keys, ages, genders, interest ids from ads_targeting_search, custom audience ids), where (Instagram by default), " +
        "the optimization goal, and a daily or lifetime budget (smallest currency unit; leave out when the campaign has its own budget; a lifetime budget needs end_time). " +
        "targeting_json replaces the built targeting with Meta's own targeting spec. dry_run: true (the default) creates nothing and shows the targeting.",
      inputSchema: {
        ad_account_id: adAccount,
        campaign_id: z.string().regex(/^\d{1,40}$/),
        name: z.string().trim().min(1).max(400),
        optimization_goal: z.enum(OPTIMIZATION_GOALS).default("REACH"),
        billing_event: z.enum(["IMPRESSIONS", "LINK_CLICKS", "THRUPLAY"]).default("IMPRESSIONS"),
        bid_strategy: z.enum(["LOWEST_COST_WITHOUT_CAP", "LOWEST_COST_WITH_BID_CAP", "COST_CAP"]).optional(),
        bid_amount: minor.optional(),
        daily_budget: minor.optional(),
        lifetime_budget: minor.optional(),
        start_time: z.string().datetime({ offset: true }).optional(),
        end_time: z.string().datetime({ offset: true }).optional(),
        countries: z.array(z.string().regex(/^[A-Z]{2}$/)).max(25).default([]).describe("Two-letter country codes, e.g. IN, US"),
        location_keys: z.array(z.object({ key: z.string().max(40), type: z.enum(["city", "region"]) })).max(25).default([]).describe("Cities and regions from ads_targeting_search"),
        age_min: z.number().int().min(13).max(65).default(18),
        age_max: z.number().int().min(13).max(65).default(65),
        genders: z.array(z.union([z.literal(1), z.literal(2)])).max(2).default([]).describe("1 men, 2 women; empty for all"),
        interest_ids: z.array(z.string().regex(/^\d{1,40}$/)).max(50).default([]),
        custom_audience_ids: z.array(z.string().regex(/^\d{1,40}$/)).max(20).default([]),
        platforms: z.array(z.enum(["instagram", "facebook", "messenger", "audience_network"])).min(1).default(["instagram"]),
        instagram_positions: z.array(z.enum(["stream", "story", "reels", "explore", "explore_home", "profile_feed", "ig_search"])).optional(),
        targeting_json: z.string().max(10_000).optional().describe("A full Meta targeting spec as JSON, used as is"),
        promoted_object_json: z.string().max(2000).optional().describe("Meta's promoted_object as JSON, needed for some goals (e.g. a pixel for conversions)"),
        dry_run: z.boolean().default(true),
      },
      annotations: WRITE,
    },
    guard(
      async (a: {
        ad_account_id: string;
        campaign_id: string;
        name: string;
        optimization_goal: string;
        billing_event: string;
        bid_strategy?: string;
        bid_amount?: number;
        daily_budget?: number;
        lifetime_budget?: number;
        start_time?: string;
        end_time?: string;
        countries: string[];
        location_keys: { key: string; type: "city" | "region" }[];
        age_min: number;
        age_max: number;
        genders: number[];
        interest_ids: string[];
        custom_audience_ids: string[];
        platforms: string[];
        instagram_positions?: string[];
        targeting_json?: string;
        promoted_object_json?: string;
        dry_run: boolean;
      }) => {
        if (a.daily_budget && a.lifetime_budget) throw new Error("Give a daily_budget or a lifetime_budget, not both.");
        if (a.lifetime_budget && !a.end_time) throw new Error("A lifetime budget needs end_time.");
        if (a.age_min > a.age_max) throw new Error("age_min must not be above age_max.");
        const targeting = a.targeting_json ? parseObject(a.targeting_json, "targeting_json") : buildTargeting(a);
        const act = actId(a.ad_account_id);
        const body = {
          name: a.name,
          campaign_id: a.campaign_id,
          status: "PAUSED",
          optimization_goal: a.optimization_goal,
          billing_event: a.billing_event,
          bid_strategy: a.bid_strategy,
          bid_amount: a.bid_amount?.toString(),
          daily_budget: a.daily_budget?.toString(),
          lifetime_budget: a.lifetime_budget?.toString(),
          start_time: a.start_time,
          end_time: a.end_time,
          targeting: JSON.stringify(targeting),
          promoted_object: a.promoted_object_json ? JSON.stringify(parseObject(a.promoted_object_json, "promoted_object_json")) : undefined,
        };
        if (a.dry_run) return call("dry_run", act, a, async () => ({ dry_run: true, would_create_in: a.campaign_id, ad_set: { ...body, targeting }, next: "Call again with dry_run: false to create it (paused)." }));
        return call("applied", act, a, async (c) => ({ created: true, adset_id: (await c.post<{ id: string }>(`/${act}/adsets`, body)).id, status: "PAUSED" }));
      },
    ),
  );

  server.registerTool(
    "ads_create_ad",
    {
      title: "Create a Meta ad from an Instagram post (paused)",
      description:
        "Creates an ad in an ad set, always PAUSED, that promotes one of the connected Instagram account's posts (instagram_media_id from ig_media), or uses an existing creative_id. " +
        "An optional call to action (e.g. LEARN_MORE with a link) is added to a post's ad. Turn it on with ads_set_status once the user agrees. dry_run: true (the default) creates nothing.",
      inputSchema: {
        ad_account_id: adAccount,
        adset_id: z.string().regex(/^\d{1,40}$/),
        name: z.string().trim().min(1).max(400),
        instagram_media_id: z.string().regex(/^\d{1,40}$/).optional(),
        creative_id: z.string().regex(/^\d{1,40}$/).optional(),
        call_to_action: z.enum(["LEARN_MORE", "SHOP_NOW", "SIGN_UP", "CONTACT_US", "BOOK_NOW", "SEND_MESSAGE", "GET_QUOTE", "APPLY_NOW", "DOWNLOAD", "WATCH_MORE"]).optional(),
        link: z.string().url().max(2000).refine((u) => u.startsWith("https://"), "https only").optional().describe("Where the call to action goes"),
        dry_run: z.boolean().default(true),
      },
      annotations: WRITE,
    },
    guard(async (a: { ad_account_id: string; adset_id: string; name: string; instagram_media_id?: string; creative_id?: string; call_to_action?: string; link?: string; dry_run: boolean }) => {
      if (!!a.instagram_media_id === !!a.creative_id) throw new Error("Give instagram_media_id or creative_id, one of them.");
      if (a.call_to_action && !a.link && a.call_to_action !== "SEND_MESSAGE") throw new Error("A call to action needs a link.");
      const act = actId(a.ad_account_id);
      if (a.dry_run) {
        return call("dry_run", act, a, async () => ({
          dry_run: true,
          would_create_in: a.adset_id,
          ad: { name: a.name, status: "PAUSED", promotes: a.instagram_media_id ? { instagram_media_id: a.instagram_media_id } : { creative_id: a.creative_id }, call_to_action: a.call_to_action ?? null, link: a.link ?? null },
          next: "Call again with dry_run: false to create it (paused).",
        }));
      }
      return call("applied", act, a, async (c) => {
        let creative = a.creative_id;
        if (!creative) {
          if (!ig.igUserId) throw new Error("No Instagram account is chosen for this connection.");
          const page = await pageForIg(c, ig.igUserId);
          creative = (
            await c.post<{ id: string }>(`/${act}/adcreatives`, {
              name: `${a.name} creative`,
              object_id: page.pageId,
              instagram_user_id: ig.igUserId,
              source_instagram_media_id: a.instagram_media_id,
              call_to_action: a.call_to_action ? JSON.stringify({ type: a.call_to_action, ...(a.link ? { value: { link: a.link } } : {}) }) : undefined,
            })
          ).id;
        }
        const ad = await c.post<{ id: string }>(`/${act}/ads`, { name: a.name, adset_id: a.adset_id, creative: JSON.stringify({ creative_id: creative }), status: "PAUSED" });
        return { created: true, ad_id: ad.id, creative_id: creative, status: "PAUSED" };
      });
    }),
  );
}

function parseObject(text: string, name: string): Record<string, unknown> {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    throw new Error(`${name} isn't valid JSON.`);
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error(`${name} must be a JSON object.`);
  return v as Record<string, unknown>;
}

/** Meta's targeting spec from the simple fields. */
export function buildTargeting(a: {
  countries: string[];
  location_keys: { key: string; type: "city" | "region" }[];
  age_min: number;
  age_max: number;
  genders: number[];
  interest_ids: string[];
  custom_audience_ids: string[];
  platforms: string[];
  instagram_positions?: string[];
}): Record<string, unknown> {
  const cities = a.location_keys.filter((l) => l.type === "city").map((l) => ({ key: l.key }));
  const regions = a.location_keys.filter((l) => l.type === "region").map((l) => ({ key: l.key }));
  if (!a.countries.length && !cities.length && !regions.length) throw new Error("Give at least one country or location key (or targeting_json).");
  return {
    geo_locations: { ...(a.countries.length ? { countries: a.countries } : {}), ...(cities.length ? { cities } : {}), ...(regions.length ? { regions } : {}) },
    age_min: a.age_min,
    age_max: a.age_max,
    ...(a.genders.length ? { genders: a.genders } : {}),
    ...(a.interest_ids.length ? { flexible_spec: [{ interests: a.interest_ids.map((id) => ({ id })) }] } : {}),
    ...(a.custom_audience_ids.length ? { custom_audiences: a.custom_audience_ids.map((id) => ({ id })) } : {}),
    publisher_platforms: a.platforms,
    ...(a.instagram_positions?.length ? { instagram_positions: a.instagram_positions } : {}),
  };
}
