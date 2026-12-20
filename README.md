# Shipsar external MCP

A web app anyone can sign up for, and an MCP server for Claude. Each account
connects **its own** Google Search Console and Analytics, Bing Webmaster
Tools, Microsoft Clarity, DataForSEO, PageSpeed and Instagram, sets its
website, makes connector tokens, and then uses 36 tools from Claude on its own
data. Visitors who aren't signed in see a public landing page at `/` (always
at `/about`, `src/dashboard/landing.ts`) listing every service and tool and
the free Claude skills at https://github.com/shipsar/claude_skills.

It is completely separate from the admin panel: its own Vercel project, its
own Postgres database (not the admin panel's `crm_public`), its own Upstash
Redis for short-lived things, its own accounts and tokens. The **admin MCP** (Shipsar's
own blog posts, services, area pages, FAQs, projects, purge cache) runs inside
the admin panel at `https://admin.shipsar.com/mcp` (see
`admin-panel/app/mcp/route.ts`), with tokens from the admin panel's Settings →
MCP.

## Where data lives

| Store | Holds |
|---|---|
| **Postgres**, its own database `mcp_external` (`EXTERNAL_DATABASE_URL`) | Accounts, connector tokens (hashed), each account's switch, connections (encrypted) and activity log. Tables `mcpx_*` (`src/external/schema.ts`), created by the app on first use or by `pnpm db:migrate`. |
| **Redis**, its own Upstash database (`EXTERNAL_REDIS_REST_*`) | Only what expires by itself: rate-limit counters and one-time email links (confirm email 24 h, password reset 1 h). |

## How it works

- **Accounts.** Sign up with Google, or with email and password (12+
  characters, scrypt hash) and a confirmation email. Forgotten passwords are
  reset by an emailed one-time link (1 hour). Sign-up says the same thing
  whether or not an email already has an account; the owner is emailed
  instead. Sign-in, sign-up and reset are rate limited per IP and per email.
- **Sessions.** A signed, HttpOnly, SameSite=Lax cookie for 12 hours, naming
  the account and its session version; changing or resetting the password
  signs out every other session. Forms are refused unless they come from the
  app's own pages; pages run no scripts and send a strict
  Content-Security-Policy.
- **Each account is separate.** Its own website, on/off switch (starts off),
  connector tokens (shown once, kept only as a SHA-256 hash, revocable), and
  activity log (the last 1,000 calls: tool, arguments, result; never keys or
  answers). A token names its account; the tools then run only on that
  account's connections, never on another account's or the server's.
- **Claude signs in with OAuth 2.1** (the MCP authorization spec). Add
  `<DASHBOARD_URL>/mcp` as a custom connector; Claude finds the sign-in
  through `/.well-known/oauth-protected-resource/mcp` and
  `/.well-known/oauth-authorization-server`, registers itself (`/register`),
  sends the account to `/authorize` to sign in and approve, and trades the code
  at `/token` (PKCE S256 only). Access tokens last an hour, go only in the
  `Authorization` header and only work for this server's `/mcp`; refresh tokens
  last 90 days and rotate on every use, and a reused one revokes the app.
  Only hashes are stored (`src/oauth/server.ts`, tables `mcpx_oauth_*`). Each
  approval is listed under Connected apps and can be disconnected.
  Header tokens (`Authorization: Bearer shp_mcpx_…`) remain for scripts;
  `?key=` in the URL is legacy and goes away with `ALLOW_URL_TOKENS=false`.
- **Connections are encrypted.** Each service's key or Google refresh token is
  stored with AES-256-GCM under `ENCRYPTION_KEY`, and never shown again on the
  page (only replace or remove).
- **Google is read only.** "Connect Google" asks for exactly
  `webmasters.readonly` and `analytics.readonly`, and the app refuses a grant
  with anything more. The account then ticks which Search Console properties
  the tools may read and enters its GA4 property id.
- **Instagram acts only after a dry run.** "Connect Instagram" uses Facebook
  Login for Business with the app's login configuration (`META_CONFIG_ID`,
  a user access token). The long-lived token lasts about 60 days and Meta
  can't renew it from the server, so the dashboard shows the expiry and the
  account reconnects. `ig_profile`, `ig_media`, `ig_media_insights`,
  `ig_account_insights`, `ig_lookup` and `ig_comments` read;
  `ig_comment_reply`, `ig_comment_hide` and `ig_publish` default to
  `dry_run: true`. Instagram tools don't need the website to be set. Until
  Meta's App Review grants Advanced Access, only people with a role on the
  Meta app (admins, developers, testers) can connect.
- **Safe to crawl.** The website must be a public domain name (no IP address,
  port, localhost or internal name), because the site audit and the IndexNow
  key check fetch it from this server. The audit never follows a redirect to
  another site.
- **Accounts pay their own way.** DataForSEO calls charge the account's own
  DataForSEO balance; Clarity and PageSpeed use its own token and key.
- **Deleting an account** removes its tokens, connections and log at once.

## Set up (once, for the app)

1. **Its own Postgres database**, on the same Postgres server as the admin
   panel but with its own login that can't see `crm_public`. On the VPS
   (`ssh oracle`), with a strong password (`openssl rand -hex 24`):

   ```bash
   docker exec -i postgres-db psql -U shipcr -d postgres <<'SQL'
   CREATE ROLE mcpx LOGIN PASSWORD 'CHANGE_ME';
   CREATE DATABASE mcp_external OWNER mcpx;
   SQL
   ```

   `mcpx` owns only `mcp_external` and is granted nothing on `crm_public`, so
   it can't read or change the admin panel's tables. (If `shipcr` can't create
   roles or databases, run it as the Postgres superuser.) The connection string is then
   `postgres://mcpx:CHANGE_ME@80.225.232.219:5432/mcp_external`, the same host
   the admin panel's Vercel project uses. Run `pnpm db:migrate` once with it
   to check (it creates the `mcpx_*` tables; the app also does on first use).

   Then **Upstash Redis** for rate limits and email links:
   https://console.upstash.com → Create database (name
   `shipsar-mcp-external`, region near the Vercel functions). Open it → REST
   API: copy the URL and the token (not the read-only one).
2. **Two secrets:** run `openssl rand -hex 32` twice, one for `SESSION_SECRET`
   and one for `ENCRYPTION_KEY`. Keep `ENCRYPTION_KEY` safe and never change
   it: without it saved connections can't be read.
3. **Google OAuth client** (Google Cloud → APIs & Services):
   - Enable the **Google Search Console API** and the **Google Analytics Data
     API** in the project.
   - OAuth consent screen: External, app name `Shipsar MCP`, support email,
     your privacy policy and terms URLs, scopes `openid`, `email`,
     `webmasters.readonly`, `analytics.readonly`. Publish it. The two read-only
     scopes are "sensitive": until Google verifies the app, people see an
     "unverified app" warning and Google allows up to 100 users. Submit it for
     verification before inviting the public.
   - Credentials → Create credentials → OAuth client ID → **Web application**.
     Authorised redirect URIs: `https://<app address>/login/google/callback`
     and `https://<app address>/connect/google/callback`.
4. **SMTP** for confirmation and reset emails (any provider; a no-reply
   mailbox on your domain is best). Without it, only Google sign-in works.
5. **Vercel**, the `mcp-shipsar` project → Settings → Environment Variables
   (Production), secrets marked Sensitive:

   | Name | Value |
   |---|---|
   | `EXTERNAL_DATABASE_URL` | Step 1 (Postgres) |
   | `EXTERNAL_REDIS_REST_URL`, `EXTERNAL_REDIS_REST_TOKEN` | Step 1 (Upstash) |
   | `ENCRYPTION_KEY`, `SESSION_SECRET` | Step 2 |
   | `DASHBOARD_URL` | The app's address, no trailing slash, e.g. `https://mcp.shipsar.com` |
   | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Step 3 |
   | `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `MAIL_FROM` | Step 4 |

   Delete the old server-wide variables, which are no longer read:
   `ADMIN_URL`, `MCP_API_KEY`, `GOOGLE_SERVICE_ACCOUNT_JSON`, `GA4_PROPERTY_ID`,
   `GSC_SITES`, `GOOGLE_OAUTH_*`, `BING_*`, `PAGESPEED_API_KEY`,
   `CLARITY_API_TOKEN`, `DATAFORSEO_*`, `SITE_URL`, `INDEXNOW_KEY`,
   `DASHBOARD_EMAILS`, `GOOGLE_LOGIN_*`.
6. **Redeploy**, then sign up at the app's address. For Shipsar itself: set
   the website to `https://www.shipsar.com`, connect Google, Bing, Clarity and
   DataForSEO, and replace the IndexNow key file in `frontend/public/` with
   the one the page shows (or keep using the old one by adding a file with the
   new key).

## Use it (each account)

1. Sign up and confirm your email (or use Google).
2. **Your website:** enter it. Tools stay off until it is set.
3. **Connections:** connect the services you use (all optional).
4. **MCP access:** turn it on.
5. **Connector tokens:** make one per Claude connector and copy it.
6. In Claude: Settings → Connectors → Add custom connector, URL
   `https://<app address>/mcp?key=YOUR_TOKEN`. In Claude Code:

   ```bash
   claude mcp add --transport http shipsar-external https://<app address>/mcp --header "Authorization: Bearer YOUR_TOKEN"
   ```

## Tools

### Google Search Console and Analytics (connect Google)

| Tool | What it returns |
|---|---|
| `gsc_search_analytics` | Clicks, impressions, CTR and position by date, query, page, country, device or search appearance, with filters and any date range |
| `gsc_list_sites` | The Search Console properties the connected Google account can see |
| `gsc_list_sitemaps` | Submitted sitemaps with their last read date, errors and warnings |
| `gsc_inspect_url` | Index status of one page: indexed or not, Google's canonical, last crawl, rich results (Google allows about 2,000 a day per property) |
| `ga_run_report` | Any GA4 report: dimensions, metrics, filters, ordering, and an optional comparison period |
| `ga_key_events` | Key events (lead forms and other conversions) with counts, optionally split by source, landing page or channel |
| `ga_realtime` | Active users in the last 30 minutes |
| `ga_list_fields` | Every dimension and metric name the property accepts, custom ones included |

### PageSpeed, Bing, IndexNow and site audit

| Tool | What it does |
|---|---|
| `pagespeed_check` | Google PageSpeed Insights for one page, mobile and desktop: Lighthouse scores (performance, SEO, accessibility, best practices), lab timings, real-user Core Web Vitals (LCP, CLS, INP at the 75th percentile) for the page and the whole site, the biggest speed fixes, and failing SEO audits |
| `bing_search_stats` | Bing top queries or top pages (clicks, impressions, CTR, Bing's positions) over the last 7–180 days, or daily clicks and impressions |
| `bing_crawl_issues` | Pages Bing had trouble crawling (redirects, 4xx, 5xx, robots.txt, DNS, timeouts) and Bing's daily crawl totals |
| `bing_list_sites` | The sites on the Bing account, to check the set-up |
| `bing_backlinks` | Free backlinks from Bing's link index. Without `url`: the site's pages that have inbound links, most first, with the linking pages, domains and anchor texts of the top few. With `url` (full URL or a path such as `/services/saas-development`): every inbound link Bing has for that page. Try it before any paid backlink tool. |
| `indexnow_submit` | Sends new or changed pages to IndexNow (Bing, Yandex, Seznam, Naver, Yep). `dry_run: true` by default: checks the URLs and the live key file and shows what would be sent; only `dry_run: false` sends. Google doesn't use IndexNow. |
| `site_audit` | Crawls the account's website from its sitemap (up to 200 pages, 50 by default) and lists pages with: not 200, redirects in the sitemap, noindex, missing / duplicate / too long or short titles and descriptions, missing or wrong canonicals, no JSON-LD or broken JSON-LD, missing or extra h1, images without alt, broken or redirecting internal links, missing Open Graph or Twitter card tags (and `og:image` that isn't a full https URL), thin pages (fewer than `thin_words` words of main content, default 300; header, nav, footer and scripts don't count), and hreflang mistakes (invalid codes, no entry for the page itself, alternates that don't link back or don't answer 200). When one run reads the whole sitemap (no `urls` or `path_prefix`, `max_pages` at least the sitemap's size, no time-out), it also lists orphan pages (no internal links in from the other pages) and pages linked internally but missing from the sitemap. |

IndexNow needs the account's key file on its site, at the address the
settings page shows. PageSpeed works without a key on Google's shared quota,
which often answers 429; a Google API key with the PageSpeed Insights API
enabled avoids that.

### Microsoft Clarity (paste a Data Export token)

| Tool | What it does |
|---|---|
| `clarity_insights` | Sessions, bot sessions, pages per session, scroll depth, engagement time, popular pages, referrers and frustration signals (rage and dead clicks, quick backs, excessive scrolling, script errors) for the last 1–3 days, split by up to three of url, source, medium, campaign, channel, device, browser, os and country. Clarity allows 10 export calls a day per project. |

### DataForSEO (paste the API login and password; paid per call)

Every paid tool says `PAID:` in its description, so Claude tries the free
tools first, and every answer includes `cost_usd`. Searches default to the
account's chosen country; `serp_check` and `rank_check` take a city
`location_code` from `dataforseo_find_location`.

| Tool | What it does | Rough cost |
|---|---|---|
| `keyword_volume` | Monthly Google searches for up to 100 keywords, with CPC, competition, keyword difficulty (0–100), intent and the last 12 months. `source: "labs"` (default, DataForSEO's database) or `"google_ads"` (Keyword Planner directly). | about $0.01 (labs), a few cents (google_ads) |
| `keyword_ideas` | New keywords around up to 20 seeds (`mode: "ideas"`), or longer searches containing one seed (`mode: "suggestions"`), filtered by minimum volume and maximum difficulty | about $0.01 + $0.0001 per keyword |
| `serp_check` | Google's live results for one keyword: organic results, map pack with ratings, People also ask, SERP features, and where the account's site ranks (organic and map pack) | about $0.002 per 10 results read |
| `rank_check` | The site's live position for up to 20 keywords, with map pack position and the top 3 domains; run the same list weekly to track ranks | about $0.002 per 10 results per keyword (20 keywords at depth 30 ≈ $0.12) |
| `ranked_keywords` | Keywords a domain ranks for (the site or a competitor), with position, URL, volume and estimated traffic, and counts by position band | about $0.01 + $0.0001 per keyword |
| `competitors` | With keywords: the domains that rank most for them. Without: domains whose rankings overlap with the site's | about $0.01 + $0.0001 per domain |
| `backlinks_summary` | Backlinks, referring domains, rank (0–100), spam score and top link countries for a domain | needs DataForSEO's Backlinks API, which has a $100 monthly minimum; use the free `bing_backlinks` first |
| `ai_answer_check` | Asks ChatGPT and/or Gemini up to 20 buyer prompts ("best app development company in Delhi") through DataForSEO's LLM Scraper, and reports per answer whether the brand is named, whether the site is cited and where, and which brands and domains are named instead. `dry_run: true` by default: shows the prompts and the estimated cost and spends nothing. `mode: "queue"` (default) returns task ids; `mode: "live"` answers at once, at most 4 prompt × engine pairs per call. It is the LLM Scraper, not the LLM Mentions API (which needs a $100 monthly minimum). | $0.0012 per prompt per engine (queue, a few minutes) or $0.004 (live) |
| `ai_answer_results` | Fetches queued `ai_answer_check` answers by engine and task id, with the same per-answer report and totals; pending ones say so | free |
| `dataforseo_account` | The remaining balance and total deposited | free |
| `dataforseo_find_location` | City, region or neighbourhood location codes (Delhi, Saket, Dallas) for `serp_check` and `rank_check` | free |

## Run locally

```bash
cd mcp-server
pnpm install
cp env.sample .env      # EXTERNAL_DATABASE_URL is required; without EXTERNAL_REDIS_* rate limits and links are in memory
pnpm db:migrate         # creates the mcpx_* tables (the app also does on first use)
pnpm dev                # app http://127.0.0.1:3333/, MCP http://127.0.0.1:3333/mcp
pnpm typecheck
pnpm test
```

Set `DASHBOARD_URL=http://127.0.0.1:3333` and `SESSION_SECRET` in `.env`.
Without SMTP, a local run prints the confirmation and reset emails to the
terminal. For Google, add the two `http://127.0.0.1:3333/...` redirect URIs
to the OAuth client.

## Layout

| Path | What |
|---|---|
| `api/mcp.ts` | Vercel function for `/mcp` |
| `api/dashboard.ts` | Vercel function for the web app (every other path; the rewrite passes `?route=`) |
| `src/handler.ts` | Token → account, the account's tool settings, stateless Streamable HTTP transport |
| `src/tools.ts` | The 27 tools |
| `src/gate.ts` | The account's switch, website check and activity log before every outside call |
| `src/external/store.ts` | Accounts, tokens, switch, log, encrypted connections (Postgres); rate limits and one-time links (Redis) |
| `src/external/schema.ts`, `scripts/migrate.ts` | The `mcpx_*` tables, and `pnpm db:migrate` |
| `src/external/accountEnv.ts` | One account's connections → the tools' settings |
| `src/external/config.ts`, `mail.ts`, `redis.ts` | Env and the Postgres pool, SMTP, Upstash REST client (and an in-memory one) |
| `src/dashboard/` | The web app: sign-in and Google (`auth.ts`), routes (`handler.ts`), HTML (`pages.ts`) |
| `src/googleTools.ts`, `src/google/` | Search Console and GA4 |
| `src/seoTools.ts`, `src/seo/` | PageSpeed, Bing, IndexNow, site audit, Clarity |
| `src/dataforseoTools.ts`, `src/dataforseo/` | DataForSEO tools and the AI answer check |
| `src/local.ts` | Plain Node server for local runs or a VPS |
