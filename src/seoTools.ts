import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { ExternalCallEntry, ExternalGate } from "./gate.js";
import { guard } from "./result.js";
import { AUDIT_DEFAULTS, SiteAuditor } from "./seo/audit.js";
import {
  aggregateSearchRows,
  BingApiError,
  bingDate,
  callBing,
  crawlIssueNames,
  sendBing,
  linkingDomains,
  readLinkCounts,
  readUrlLinks,
  withPlainDates,
  type BingSignIn,
  type InboundLink,
  type LinkedPage,
} from "./seo/bing.js";
import { BingAuthError } from "./seo/bingAuth.js";
import { readSeoConfig, type SeoConfig } from "./seo/config.js";
import { defaultHttp, type SeoHttp } from "./seo/http.js";
import { CLARITY_DIMENSION_NAMES, CLARITY_SETUP, fetchClarity, readClarity } from "./seo/clarity.js";
import { checkKeyFile, INDEXNOW_ENDPOINT, keyLocation, siteUrls, submitIndexNow } from "./seo/indexnow.js";
import { queryCrux, runPageSpeed, type Strategy } from "./seo/pagespeed.js";

export interface SeoDeps {
  config: SeoConfig;
  http: SeoHttp;
}

/** Settings from the environment and the real network. */
export const defaultSeoDeps = (): SeoDeps => ({ config: readSeoConfig(), http: defaultHttp() });

/** Read only, data from outside SocioWeft. */
const OUTSIDE_READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const;
/** Sends to an outside service; it changes nothing on the site and can be repeated. */
const OUTSIDE_SEND = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const;

const BING_SETUP =
  "Bing isn't connected for this account. On the external MCP's settings page, Connections > Bing Webmaster Tools, paste an API key (bing.com/webmasters > Settings > API access > API Key).";

/** Bing refused the sign-in (not the request), so the other sign-in may work. */
const signInFailed = (e: unknown) => e instanceof BingAuthError || (e instanceof BingApiError && e.signInRefused);

/**
 * PageSpeed Insights, Bing Webmaster Tools, IndexNow and a site audit crawl.
 * Like the Google tools, every call is first allowed and logged by the gate
 * (the external MCP's switch and activity log), then made from here.
 */
export function registerSeoTools(server: McpServer, api: ExternalGate, deps: SeoDeps): void {
  const { config, http } = deps;

  async function call<T>(entry: ExternalCallEntry, run: () => Promise<T>): Promise<T> {
    await api.allowExternal(entry);
    try {
      return await run();
    } catch (e) {
      await api.logExternalFailure({ resource: entry.resource, target: entry.target, params: entry.params, error: e instanceof Error ? e.message : String(e) });
      throw e;
    }
  }

  // ---------- PageSpeed Insights ----------
  server.registerTool(
    "pagespeed_check",
    {
      title: "PageSpeed and Core Web Vitals",
      description:
        "Runs Google PageSpeed Insights on one page: Lighthouse scores (performance, SEO, accessibility, best practices), lab timings, and real-user Core Web Vitals " +
        "(LCP, CLS, INP at the 75th percentile over 28 days) for the page and for the whole site, with the biggest speed fixes and any failing SEO audits. " +
        "Google passes Core Web Vitals at LCP ≤ 2500 ms, CLS ≤ 0.1, INP ≤ 200 ms. Real-user data is null when the page has too few Chrome visitors. Each strategy takes 10–30 seconds.",
      inputSchema: {
        url: z.string().url().max(2000).refine((u) => /^https?:\/\//i.test(u), "http or https URL"),
        strategy: z.enum(["mobile", "desktop", "both"]).default("both").describe("Google ranks on mobile; both runs them side by side"),
      },
      annotations: OUTSIDE_READ,
    },
    guard(async (a) =>
      call({ resource: "pagespeed", target: a.url, params: a, outcome: "read" }, async () => {
        const strategies: Strategy[] = a.strategy === "both" ? ["mobile", "desktop"] : [a.strategy];
        const results = await Promise.all(strategies.map((s) => runPageSpeed(http, a.url, s, config.pagespeedKey)));
        return { url: a.url, results };
      }),
    ),
  );

  // ---------- Bing Webmaster Tools ----------
  // OAuth is the default sign-in; the API key is used when OAuth isn't set up, or when Bing refuses the OAuth sign-in.
  const bing = <T extends object>(params: Record<string, unknown>, run: (signIn: BingSignIn) => Promise<T>, outcome: ExternalCallEntry["outcome"] = "read") => {
    const { bingOAuth, bingKey, bingOAuthMissing } = config;
    if (!bingOAuth && !bingKey) throw new Error(bingOAuthMissing.length ? `Bing OAuth is only partly set up: ${bingOAuthMissing.join(", ")} missing. ${BING_SETUP}` : BING_SETUP);
    return call({ resource: "bing", target: config.bingSiteUrl, params, outcome }, async () => {
      if (bingOAuth) {
        try {
          return { ...(await run({ kind: "oauth", creds: bingOAuth })), bing_sign_in: "oauth" };
        } catch (e) {
          if (!bingKey || !signInFailed(e)) throw e;
          const why = e instanceof Error ? e.message : String(e);
          return { ...(await run({ kind: "api_key", key: bingKey })), bing_sign_in: "api_key", bing_sign_in_note: `OAuth sign-in failed, so the API key was used. ${why}` };
        }
      }
      const note = bingOAuthMissing.length ? { bing_sign_in_note: `Bing OAuth is only partly set up (${bingOAuthMissing.join(", ")} missing), so the API key was used.` } : {};
      return { ...(await run({ kind: "api_key", key: bingKey! })), bing_sign_in: "api_key", ...note };
    });
  };
  const site = { siteUrl: config.bingSiteUrl };

  server.registerTool(
    "bing_search_stats",
    {
      title: "Bing search performance",
      description:
        `Bing (and so ChatGPT search and Copilot) performance for ${config.bingSiteUrl}: top queries or top pages with clicks, impressions, CTR and Bing's average positions, ` +
        "or the site's daily clicks and impressions (report: traffic). Bing keeps about six months, in weekly rows that are added up here over the last `days`.",
      inputSchema: {
        report: z.enum(["queries", "pages", "traffic"]).default("queries"),
        days: z.number().int().min(7).max(180).default(90),
        q: z.string().max(200).optional().describe("Only queries or pages containing this text"),
        limit: z.number().int().min(1).max(1000).default(50),
      },
      annotations: OUTSIDE_READ,
    },
    guard(async (a) =>
      bing(a, async (signIn) => {
        const since = new Date(http.now() - a.days * 86_400_000).toISOString().slice(0, 10);
        if (a.report === "traffic") {
          const rows = ((await callBing(http, signIn, "GetRankAndTrafficStats", site)) as Record<string, unknown>[]) ?? [];
          const days = rows
            .map((r) => ({ date: bingDate(r.Date), clicks: Number(r.Clicks) || 0, impressions: Number(r.Impressions) || 0 }))
            .filter((r) => r.date && r.date >= since)
            .sort((x, y) => String(x.date).localeCompare(String(y.date)));
          const total = days.reduce((t, d) => ({ clicks: t.clicks + d.clicks, impressions: t.impressions + d.impressions }), { clicks: 0, impressions: 0 });
          return { site: config.bingSiteUrl, since, total, days };
        }
        const method = a.report === "queries" ? "GetQueryStats" : "GetPageStats";
        const raw = ((await callBing(http, signIn, method, site)) as Record<string, unknown>[]) ?? [];
        let rows = aggregateSearchRows(raw, since);
        if (a.q) rows = rows.filter((r) => r.key.toLowerCase().includes(a.q!.toLowerCase()));
        return {
          site: config.bingSiteUrl,
          since,
          report: a.report,
          row_count: rows.length,
          rows: rows.slice(0, a.limit).map(({ key, ...r }) => ({ [a.report === "queries" ? "query" : "page"]: key, ...r })),
          note: "Positions are Bing's own averages as its API reports them.",
        };
      }),
    ),
  );

  server.registerTool(
    "bing_crawl_issues",
    {
      title: "Bing crawl issues",
      description:
        "Pages Bing had trouble crawling (redirects, 4xx, 5xx, robots.txt blocks, DNS errors, timeouts, malware) with the HTTP code and how many links point at each, " +
        "plus Bing's daily crawl totals (pages crawled, crawl errors, pages in index) for the last `days`.",
      inputSchema: { limit: z.number().int().min(1).max(1000).default(100), days: z.number().int().min(1).max(180).default(30) },
      annotations: OUTSIDE_READ,
    },
    guard(async (a) =>
      bing(a, async (signIn) => {
        const [issues, stats] = await Promise.all([callBing(http, signIn, "GetCrawlIssues", site), callBing(http, signIn, "GetCrawlStats", site)]);
        const list = ((issues as Record<string, unknown>[]) ?? []).map((r) => ({
          url: String(r.Url ?? ""),
          http_code: Number(r.HttpCode) || null,
          issues: crawlIssueNames(Number(r.Issues) || 0),
          inbound_links: Number(r.InLinks) || 0,
        }));
        const since = new Date(http.now() - a.days * 86_400_000).toISOString().slice(0, 10);
        const crawl = (withPlainDates(stats ?? []) as Record<string, unknown>[])
          .filter((r) => typeof r.Date === "string" && r.Date >= since)
          .sort((x, y) => String(x.Date).localeCompare(String(y.Date)));
        return { site: config.bingSiteUrl, issue_count: list.length, issues: list.slice(0, a.limit), crawl_stats: crawl };
      }),
    ),
  );

  server.registerTool(
    "bing_list_sites",
    {
      title: "Bing Webmaster sites",
      description: "The sites on the Bing Webmaster Tools account the MCP signs in as (OAuth, or the API key as the fallback), with whether each is verified. Use it to check the Bing set-up.",
      inputSchema: {},
      annotations: OUTSIDE_READ,
    },
    guard(async () =>
      bing({}, async (signIn) => {
        const sites = withPlainDates((await callBing(http, signIn, "GetUserSites")) ?? []) as Record<string, unknown>[];
        const configured = sites.find((s) => String(s.Url ?? "").replace(/\/+$/, "") === config.bingSiteUrl.replace(/\/+$/, ""));
        return {
          configured_site: config.bingSiteUrl,
          configured_site_found: !!configured,
          configured_site_verified: configured ? configured.IsVerified === true : false,
          sites,
        };
      }),
    ),
  );

  server.registerTool(
    "bing_backlinks",
    {
      title: "Backlinks Bing knows of (free)",
      description:
        `Free backlink data from Bing Webmaster Tools for ${config.bingSiteUrl}. Without url: the site's pages that have inbound links, with how many each has, ` +
        "most linked first, plus the linking pages, domains and anchor texts for the top few (sources_for_top). With url (a full URL or a path such as /services/saas-development): " +
        "every inbound link Bing has for that one page, with the linking page, its domain and the anchor text, and the linking domains counted. " +
        "Bing's own link index, so counts differ from Ahrefs or DataForSEO, but it costs nothing; use it before any paid backlink tool.",
      inputSchema: {
        url: z.string().trim().min(1).max(2000).optional().describe("One page of the site; leave out for the whole site"),
        max_pages: z.number().int().min(1).max(10).default(3).describe("How many pages of Bing's answer to read (Bing pages its link lists)"),
        sources_for_top: z.number().int().min(0).max(10).default(5).describe("Without url: also list the inbound links of this many top pages"),
        limit: z.number().int().min(1).max(1000).default(100),
      },
      annotations: OUTSIDE_READ,
    },
    guard(async (a) =>
      bing(a, async (signIn) => {
        const origin = new URL(config.bingSiteUrl).origin;
        const linksTo = async (link: string) => {
          const links: InboundLink[] = [];
          let totalPages = 1;
          for (let page = 0; page < Math.min(a.max_pages, totalPages || 1); page++) {
            const got = readUrlLinks(await callBing(http, signIn, "GetUrlLinks", { ...site, link, page: String(page) }));
            links.push(...got.links);
            totalPages = got.totalPages;
            if (!got.links.length) break;
          }
          return { links, bingPages: totalPages };
        };

        if (a.url) {
          const link = /^https?:\/\//i.test(a.url) ? a.url : `${origin}${a.url.startsWith("/") ? "" : "/"}${a.url}`;
          const { links, bingPages } = await linksTo(link);
          return {
            site: config.bingSiteUrl,
            page: link,
            inbound_links: links.length,
            linking_domains: linkingDomains(links),
            links: links.slice(0, a.limit),
            ...(bingPages > a.max_pages ? { note: `Bing has ${bingPages} pages of links; ${a.max_pages} were read. Raise max_pages for the rest.` } : {}),
          };
        }

        const pages: LinkedPage[] = [];
        let totalPages = 1;
        for (let page = 0; page < Math.min(a.max_pages, totalPages || 1); page++) {
          const got = readLinkCounts(await callBing(http, signIn, "GetLinkCounts", { ...site, page: String(page) }));
          pages.push(...got.pages);
          totalPages = got.totalPages;
          if (!got.pages.length) break;
        }
        pages.sort((x, y) => y.inbound_links - x.inbound_links);
        const top = pages.slice(0, a.sources_for_top);
        const sources = await Promise.all(top.map(async (p) => ({ page: p.url, ...(await linksTo(p.url)) })));
        const all = sources.flatMap((s) => s.links);
        return {
          site: config.bingSiteUrl,
          pages_with_links: pages.length,
          total_inbound_links: pages.reduce((t, p) => t + p.inbound_links, 0),
          pages: pages.slice(0, a.limit),
          top_pages_sources: sources.map((s) => ({ page: s.page, linking_domains: linkingDomains(s.links), links: s.links.slice(0, 25) })),
          linking_domains_of_top_pages: linkingDomains(all),
          ...(totalPages > a.max_pages ? { note: `Bing has ${totalPages} pages of linked URLs; ${a.max_pages} were read. Raise max_pages for the rest.` } : {}),
          ...(pages.length ? {} : { note: "Bing reports no inbound links yet. If BING_SITE_URL isn't exactly the site as Bing lists it (bing_list_sites), set it to that." }),
        };
      }),
    ),
  );

  server.registerTool(
    "bing_url_info",
    {
      title: "One page in Bing's index",
      description:
        "What Bing knows of one page of the site: when it was discovered and last crawled, the HTTP status Bing got, size, inbound anchor count, whether it is indexed as a page, how many child URLs it has, " +
        "and its Bing clicks and impressions. Give a full URL or a path such as /services/saas-development.",
      inputSchema: { url: z.string().trim().min(1).max(2000) },
      annotations: OUTSIDE_READ,
    },
    guard(async (a) =>
      bing(a, async (signIn) => {
        const origin = new URL(config.bingSiteUrl).origin;
        const url = /^https?:\/\//i.test(a.url) ? a.url : `${origin}${a.url.startsWith("/") ? "" : "/"}${a.url}`;
        const [info, traffic] = await Promise.all([
          callBing(http, signIn, "GetUrlInfo", { ...site, url }),
          callBing(http, signIn, "GetUrlTrafficInfo", { ...site, url }).catch((e: unknown) => ({ error: e instanceof Error ? e.message : String(e) })),
        ]);
        return { site: config.bingSiteUrl, url, index: withPlainDates(info), traffic: withPlainDates(traffic) };
      }),
    ),
  );

  server.registerTool(
    "bing_query_details",
    {
      title: "Bing: pages for a query, or queries for a page",
      description:
        "Drills into Bing search data: with query, the site's pages that showed for that search; with page (a full URL), the searches that page showed for. Clicks, impressions, CTR and Bing's positions over the last `days`.",
      inputSchema: {
        query: z.string().trim().min(1).max(200).optional(),
        page: z.string().url().max(2000).optional(),
        days: z.number().int().min(7).max(180).default(90),
        limit: z.number().int().min(1).max(1000).default(50),
      },
      annotations: OUTSIDE_READ,
    },
    guard(async (a) => {
      if (!!a.query === !!a.page) throw new Error("Give query or page, one of them.");
      return bing(a, async (signIn) => {
        const since = new Date(http.now() - a.days * 86_400_000).toISOString().slice(0, 10);
        const raw = (a.query
          ? await callBing(http, signIn, "GetQueryPageStats", { ...site, query: a.query })
          : await callBing(http, signIn, "GetPageQueryStats", { ...site, page: a.page! })) as Record<string, unknown>[];
        const rows = aggregateSearchRows(raw ?? [], since);
        return {
          site: config.bingSiteUrl,
          since,
          ...(a.query ? { query: a.query } : { page: a.page }),
          row_count: rows.length,
          rows: rows.slice(0, a.limit).map(({ key, ...r }) => ({ [a.query ? "page" : "query"]: key, ...r })),
        };
      });
    }),
  );

  server.registerTool(
    "bing_keyword_research",
    {
      title: "Bing keyword research (free)",
      description:
        "Free keyword data from Bing: weekly Bing search impressions for a keyword (exact and broad match) and related keywords with their impressions, for a country and language. " +
        "Bing's numbers, not Google's, but costless; try it before the paid keyword_volume and keyword_ideas.",
      inputSchema: {
        keyword: z.string().trim().min(1).max(100),
        country: z.string().regex(/^[a-z]{2}$/i).default("in").describe("Two-letter country code, e.g. in, us, gb"),
        language: z.string().regex(/^[a-z]{2}(-[A-Z]{2})?$/).default("en-US"),
        days: z.number().int().min(7).max(180).default(90),
        limit: z.number().int().min(1).max(200).default(50),
      },
      annotations: OUTSIDE_READ,
    },
    guard(async (a) =>
      bing(a, async (signIn) => {
        const end = new Date(http.now()).toISOString().slice(0, 10);
        const start = new Date(http.now() - a.days * 86_400_000).toISOString().slice(0, 10);
        const params = { q: a.keyword, country: a.country.toLowerCase(), language: a.language };
        const [stats, related] = await Promise.all([
          callBing(http, signIn, "GetKeywordStats", params),
          callBing(http, signIn, "GetRelatedKeywords", { ...params, startDate: start, endDate: end }),
        ]);
        const rel = ((withPlainDates(related ?? []) as Record<string, unknown>[]) ?? [])
          .map((r) => ({ keyword: String(r.Query ?? ""), impressions: Number(r.Impressions) || 0, broad_impressions: Number(r.BroadImpressions) || 0 }))
          .filter((r) => r.keyword)
          .sort((x, y) => y.impressions - x.impressions);
        return { keyword: a.keyword, country: params.country, language: a.language, weekly: withPlainDates(stats ?? []), related: rel.slice(0, a.limit) };
      }),
    ),
  );

  server.registerTool(
    "bing_sitemaps",
    {
      title: "Sitemaps Bing reads",
      description: "The sitemaps and feeds submitted to Bing for the site, with status, when Bing last crawled each, and how many URLs it found.",
      inputSchema: {},
      annotations: OUTSIDE_READ,
    },
    guard(async () => bing({}, async (signIn) => ({ site: config.bingSiteUrl, sitemaps: withPlainDates((await callBing(http, signIn, "GetFeeds", site)) ?? []) }))),
  );

  server.registerTool(
    "bing_site_settings",
    {
      title: "Bing crawl settings for the site",
      description: "How Bing is set to crawl the site: crawl rate settings, URLs blocked from Bing's results, and URL parameters Bing is told to ignore. Read only.",
      inputSchema: {},
      annotations: OUTSIDE_READ,
    },
    guard(async () =>
      bing({}, async (signIn) => {
        const safe = (p: Promise<unknown>) => p.then(withPlainDates).catch((e: unknown) => ({ error: e instanceof Error ? e.message : String(e) }));
        const [crawl, blocked, parameters] = await Promise.all([
          safe(callBing(http, signIn, "GetCrawlSettings", site)),
          safe(callBing(http, signIn, "GetBlockedUrls", site)),
          safe(callBing(http, signIn, "GetQueryParameters", site)),
        ]);
        return { site: config.bingSiteUrl, crawl_settings: crawl, blocked_urls: blocked, ignored_parameters: parameters };
      }),
    ),
  );

  server.registerTool(
    "bing_submit_urls",
    {
      title: "Submit pages to Bing for crawling",
      description:
        "Asks Bing to crawl new or changed pages of the site through Bing Webmaster Tools' URL submission (a daily quota per site, often 100 or more). IndexNow (indexnow_submit) does the same for several engines. " +
        "dry_run: true (the default) checks the URLs and shows the remaining quota; send dry_run: false only once the user agrees.",
      inputSchema: { urls: z.array(z.string().min(1).max(2000)).min(1).max(500), dry_run: z.boolean().default(true) },
      annotations: OUTSIDE_SEND,
    },
    guard(async (a) => {
      const { urls, refused } = siteUrls(config, a.urls);
      if (!urls.length) throw new Error(`None of the URLs can be sent: ${refused.map((r) => `${r.url} (${r.reason})`).join(", ")}`);
      const params = { urls, dry_run: a.dry_run };
      if (a.dry_run) {
        return bing(params, async (signIn) => ({
          dry_run: true,
          site: config.bingSiteUrl,
          urls,
          refused,
          quota: withPlainDates(await callBing(http, signIn, "GetUrlSubmissionQuota", site)),
          next: "Call again with dry_run: false to submit these URLs.",
        }), "dry_run");
      }
      return bing(params, async (signIn) => {
        await sendBing(http, signIn, "SubmitUrlBatch", { siteUrl: config.bingSiteUrl, urlList: urls });
        return { submitted: true, site: config.bingSiteUrl, urls, refused };
      }, "applied");
    }),
  );

  server.registerTool(
    "bing_submit_sitemap",
    {
      title: "Submit a sitemap to Bing",
      description: "Adds (or resubmits) a sitemap of the site in Bing Webmaster Tools. dry_run: true (the default) only checks the address; send dry_run: false only once the user agrees.",
      inputSchema: { sitemap_url: z.string().min(1).max(2000).describe("Full URL or a path such as /sitemap.xml"), dry_run: z.boolean().default(true) },
      annotations: OUTSIDE_SEND,
    },
    guard(async (a) => {
      const { urls, refused } = siteUrls(config, [a.sitemap_url]);
      if (!urls.length) throw new Error(`That sitemap can't be sent: ${refused.map((r) => r.reason).join(", ")}.`);
      const feedUrl = urls[0];
      if (a.dry_run) return bing({ sitemap_url: feedUrl, dry_run: true }, async () => ({ dry_run: true, site: config.bingSiteUrl, would_submit: feedUrl, next: "Call again with dry_run: false to submit it." }), "dry_run");
      return bing({ sitemap_url: feedUrl, dry_run: false }, async (signIn) => {
        await sendBing(http, signIn, "SubmitFeed", { siteUrl: config.bingSiteUrl, feedUrl });
        return { submitted: true, site: config.bingSiteUrl, sitemap: feedUrl };
      }, "applied");
    }),
  );

  // ---------- Chrome UX Report ----------
  server.registerTool(
    "crux_history",
    {
      title: "Core Web Vitals history (Chrome UX Report)",
      description:
        "Real-user Core Web Vitals over time from Google's Chrome UX Report: the 75th percentile of LCP, INP, CLS, FCP and TTFB for each of the last 25 weekly 28-day periods (or only the latest with history: false), " +
        "for one page (url) or the whole site (origin), on phones, desktops or all. Needs the account's Google API key (Connections > PageSpeed) with the Chrome UX Report API enabled on it. " +
        "Null when the page has too few Chrome visitors.",
      inputSchema: {
        url: z.string().url().max(2000).optional().describe("One page; leave out for the whole site"),
        form_factor: z.enum(["PHONE", "DESKTOP", "ALL"]).default("PHONE"),
        history: z.boolean().default(true),
      },
      annotations: OUTSIDE_READ,
    },
    guard(async (a) => {
      if (!config.pagespeedKey) throw new Error("The Chrome UX Report needs a Google API key. On the settings page, Connections > PageSpeed, add a key with the Chrome UX Report API enabled in its Google Cloud project.");
      const target = a.url ?? config.siteOrigin;
      return call({ resource: "pagespeed", target, params: a, outcome: "read" }, () => queryCrux(http, config.pagespeedKey!, { url: a.url, origin: a.url ? undefined : config.siteOrigin, formFactor: a.form_factor, history: a.history }));
    }),
  );

  // ---------- IndexNow ----------
  server.registerTool(
    "indexnow_submit",
    {
      title: "Tell Bing and other engines about new or changed pages (IndexNow)",
      description:
        `Submits pages of ${config.siteHosts.join(" / ")} to IndexNow, which passes them to Bing, Yandex, Seznam, Naver and Yep straight away, so new or updated pages are crawled sooner. ` +
        "Google doesn't use IndexNow. Only submit pages that are new, changed or removed; IndexNow treats repeated submissions of unchanged pages as spam. " +
        "dry_run: true (the default) checks the URLs and the live key file and shows what would be sent; show it to the user and send dry_run: false only once they agree.",
      inputSchema: {
        urls: z.array(z.string().min(1).max(2000)).min(1).max(100).describe("Full URLs or paths such as /insights/my-post"),
        dry_run: z.boolean().default(true).describe("true (the default) only shows what would be sent. Send false to submit."),
      },
      annotations: OUTSIDE_SEND,
    },
    guard(async (a) => {
      const { urls, refused } = siteUrls(config, a.urls);
      if (!urls.length) throw new Error(`None of the URLs can be sent: ${refused.map((r) => `${r.url} (${r.reason})`).join(", ")}`);
      const host = new URL(config.siteOrigin).hostname;
      const params = { urls, dry_run: a.dry_run };
      if (a.dry_run) {
        return call({ resource: "indexnow", target: host, params, outcome: "dry_run" }, async () => {
          const keyFile = await checkKeyFile(http, config);
          return {
            dry_run: true,
            would_send_to: INDEXNOW_ENDPOINT,
            host,
            key_location: keyLocation(config),
            key_file: keyFile,
            urls,
            refused,
            next: keyFile.ok
              ? "Call again with dry_run: false to submit these URLs."
              : "Fix the key file first (see key_file); IndexNow will refuse the submission until it is live.",
          };
        });
      }
      return call({ resource: "indexnow", target: host, params, outcome: "applied" }, async () => {
        const answer = await submitIndexNow(http, config, urls);
        return { submitted: true, host, urls, refused, indexnow: answer };
      });
    }),
  );

  // ---------- Microsoft Clarity ----------
  server.registerTool(
    "clarity_insights",
    {
      title: "Clarity visitor behaviour (last 1–3 days)",
      description:
        "Microsoft Clarity's numbers for the account's Clarity project over the last 1, 2 or 3 days (UTC): sessions and bot sessions, pages per session, scroll depth, engagement time, " +
        "popular pages, referrers, and frustration signals (rage clicks, dead clicks, quick backs, excessive scrolling, script errors), broken down by up to three of " +
        "url, source, medium, campaign, channel, device, browser, os and country. Free, but Clarity allows only 10 export calls a day for the project and keeps only " +
        "the last 3 days here, so ask for what you need in one call (e.g. dimensions [url] to find pages with rage or dead clicks). Read only.",
      inputSchema: {
        days: z.union([z.literal(1), z.literal(2), z.literal(3)]).default(3),
        dimensions: z.array(z.enum(CLARITY_DIMENSION_NAMES)).max(3).default([]).describe("Break the numbers down by these (at most 3)"),
        metrics: z.array(z.string().trim().min(2).max(40)).max(16).optional().describe("Only metrics whose name contains one of these, e.g. Traffic, Rage Click, Dead Click"),
        limit: z.number().int().min(1).max(1000).default(50).describe("Rows per metric"),
      },
      annotations: OUTSIDE_READ,
    },
    guard(async (a) => {
      if (!config.clarityToken) throw new Error(CLARITY_SETUP);
      const dims = [...new Set(a.dimensions)];
      return call({ resource: "clarity", target: `clarity:${a.days}d${dims.length ? `:${dims.join(",")}` : ""}`, params: a, outcome: "read" }, async () => {
        const metrics = readClarity(await fetchClarity(http, config.clarityToken!, a.days, dims), a.limit, a.metrics);
        return {
          days: a.days,
          period: `last ${a.days * 24} hours (UTC)`,
          dimensions: dims,
          metrics,
          note: "Clarity allows 10 export calls a day for the project; each call here uses one.",
        };
      });
    }),
  );

  // ---------- Site audit ----------
  server.registerTool(
    "site_audit",
    {
      title: "Site audit crawl",
      description:
        `Crawls ${config.siteOrigin} from its sitemap (or the URLs given) and reports, per issue type with the pages affected: pages that don't answer 200 or redirect from the sitemap, ` +
        "noindex, missing / duplicate / too long or short titles and meta descriptions, missing or wrong canonicals, pages with no JSON-LD schema or broken schema, missing or extra h1, " +
        "images without alt, missing Open Graph / Twitter card tags, thin pages (few words of main content), hreflang mistakes (bad codes, no self entry, alternates that " +
        "don't link back or don't answer 200), internal links that are broken or redirect, and, when the whole sitemap is read in one run, orphan pages (no internal links in) " +
        "and linked pages missing from the sitemap. Free. Read only: it only fetches public pages of the account's website (with and without www). " +
        "It stops starting new fetches after about 45 seconds; narrow it with path_prefix (e.g. /insights) for big sections.",
      inputSchema: {
        max_pages: z.number().int().min(1).max(200).default(AUDIT_DEFAULTS.maxPages),
        path_prefix: z.string().startsWith("/").max(200).optional().describe("Only sitemap pages under this path, e.g. /insights or /services"),
        urls: z.array(z.string().url().max(2000)).max(200).optional().describe("Audit these pages instead of the sitemap (the account's website only)"),
        check_links: z.boolean().default(true).describe("Also check internal links found on the pages"),
        max_link_checks: z.number().int().min(0).max(500).default(AUDIT_DEFAULTS.maxLinkChecks),
        include_pages: z.boolean().default(false).describe("Add each page's title, description, canonical, schema types, word count and internal links in"),
        thin_words: z.number().int().min(0).max(5000).default(AUDIT_DEFAULTS.thinWords).describe("Pages with fewer words of main content count as thin"),
      },
      annotations: { ...OUTSIDE_READ, openWorldHint: false },
    },
    guard(async (a) =>
      call({ resource: "site-audit", target: config.siteOrigin, params: a, outcome: "read" }, () =>
        new SiteAuditor(http, config, {
          ...AUDIT_DEFAULTS,
          maxPages: a.max_pages,
          pathPrefix: a.path_prefix,
          urls: a.urls,
          checkLinks: a.check_links,
          maxLinkChecks: a.max_link_checks,
          includePages: a.include_pages,
          thinWords: a.thin_words,
        }).run(),
      ),
    ),
  );
}
