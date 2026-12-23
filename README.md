# SocioWeft

A web app anyone can sign up for, and an MCP server for Claude. Each account
connects **its own** Google Search Console and Analytics, Bing Webmaster
Tools, Microsoft Clarity, DataForSEO, PageSpeed and Instagram (with Meta
Ads on the same sign-in), sets its website, makes connector tokens, and then
uses 107 tools from Claude on its own data. Visitors who aren't signed in see the public site (see
[Public site and admin panel](#public-site-and-admin-panel)), and the owners
manage it, and see how many people use SocioWeft, from a separate admin app
on its own domain. Anyone
can also open `/privacy`, `/terms`, `/data-deletion` (the data deletion
instructions URL for Meta's app settings) and `/contact`, a form that emails
the developer (`packages/core/src/dashboard/legal.ts`).

It is completely separate from Shipsar's main admin panel (admin.shipsar.com; not SocioWeft's own admin app): its own Vercel projects, its
own Postgres database (not the admin panel's `crm_public`), its own Upstash
Redis for short-lived things, its own accounts and tokens. The **admin MCP** (Shipsar's
own blog posts, services, area pages, FAQs, projects, purge cache) runs inside
the admin panel at `https://admin.shipsar.com/mcp` (see
`admin-panel/app/mcp/route.ts`), with tokens from the admin panel's Settings →
MCP.

## Two apps in one repo

The repo is a pnpm workspace with two apps, each its own Vercel project, and
the code they share:

| Folder | What | Vercel project |
|---|---|---|
| `apps/web` | The main app: public site, sign-up and the dashboard, the MCP server and its OAuth, Meta's webhook, the scheduled jobs (`apps/web/api/`, `apps/web/vercel.json`, `apps/web/.env.sample`) | Root Directory `apps/web`, the app's domain (`DASHBOARD_URL`) |
| `apps/admin` | The admin app for the owners (`OWNER_EMAILS`): how many users there are and what they use, job health, messages, the blog, pages, users, site settings, admin log (`apps/admin/api/admin.ts`, `apps/admin/vercel.json`, `apps/admin/.env.sample`) | Root Directory `apps/admin`, its own domain (`ADMIN_APP_URL`), e.g. `admin.socioweft.com` |
| `packages/core` | Everything both use: database stores, sign-in, the MCP tools and service clients, the public site and dashboard pages, and most tests | none (imported by both apps through relative paths, no build step) |

Both apps read the same Postgres database and Redis. The admin app never
reads or saves an account's connections, so it gets no `ENCRYPTION_KEY`, no
service keys and no SMTP. From the repo root: `pnpm install`, `pnpm dev` (main
app), `pnpm dev:admin` (admin app), `pnpm typecheck`, `pnpm test`.

A root `vercel.json` and `api/` folder only forward to `apps/web`, so a Vercel
project whose Root Directory is still the repo root keeps working. Delete both
once the main app's project uses Root Directory `apps/web`.

## Where data lives

| Store | Holds |
|---|---|
| **Postgres**, its own database `mcp_external` (`EXTERNAL_DATABASE_URL`) | Accounts, connector tokens (hashed), each account's switch, connections (encrypted) and activity log. Tables `mcpx_*` (`packages/core/src/external/schema.ts`), created by the app on first use or by `pnpm db:migrate`. |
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
  Only hashes are stored (`packages/core/src/oauth/server.ts`, tables `mcpx_oauth_*`). Each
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
  account reconnects. Every `ig_*` tool that publishes, comments, deletes,
  moderates or sends a Direct message defaults to `dry_run: true`; the rest
  only read. The `ads_*` tools use the same sign-in for the account's Meta ad
  accounts: reads run at once, and creating or changing anything defaults to
  `dry_run: true`, with new campaigns, ad sets and ads always created
  **paused**, so nothing is spent until `ads_set_status` turns one on.
  Instagram and Ads tools don't need the website to be set. Until Meta's App
  Review grants Advanced Access, only people with a role on the Meta app
  (admins, developers, testers) can connect.
- **Safe to crawl.** The website must be a public domain name (no IP address,
  port, localhost or internal name), because the site audit and the IndexNow
  key check fetch it from this server. The audit never follows a redirect to
  another site.
- **Accounts pay their own way.** DataForSEO calls charge the account's own
  DataForSEO balance; Clarity and PageSpeed use its own token and key.
- **Deleting an account** removes its tokens, connections and log at once.
- **Contact form.** `/contact` takes a message, an email and an optional
  phone number, and emails them to `CONTACT_EMAIL` (default
  `info@shipsar.com`) with Reply-To set to the visitor, so you answer by
  replying. Nothing is stored. It needs SMTP, has a hidden spam trap, and
  allows 5 messages an hour per IP and 3 per email address.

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
   - Enable the **Google Search Console API**, the **Google Analytics Data
     API** and the **Google Analytics Admin API** (for `ga_list_properties` and
     `ga_property_details`) in the project. All are read with the same
     `analytics.readonly` and `webmasters.readonly` scopes.
   - OAuth consent screen: External, app name `SocioWeft`, support email,
     your privacy policy and terms URLs, scopes `openid`, `email`,
     `webmasters.readonly`, `analytics.readonly`. Publish it. The two read-only
     scopes are "sensitive": until Google verifies the app, people see an
     "unverified app" warning and Google allows up to 100 users. Submit it for
     verification before inviting the public.
   - Credentials → Create credentials → OAuth client ID → **Web application**.
     Authorised redirect URIs: `https://<app address>/login/google/callback`
     and `https://<app address>/connect/google/callback`.
4. **SMTP** for confirmation, reset and contact form emails (any provider; a
   no-reply mailbox on your domain is best). Without it, only Google sign-in
   works and the contact form says to email instead.
   **Meta app** (developers.facebook.com): the login configuration behind
   `META_CONFIG_ID` must list every permission the tools use:
   `instagram_basic`, `instagram_manage_insights`, `instagram_manage_comments`,
   `instagram_content_publish`, `instagram_manage_messages`, `pages_show_list`,
   `pages_read_engagement`, `pages_manage_metadata`, `business_management`,
   `ads_read` and `ads_management`. Accounts connected before a permission was
   added press Reconnect Instagram. Direct messages also need the Instagram
   account's Settings > Messages and story replies > Message controls >
   Connected tools > Allow access to messages. `ig_hashtag_media` needs the
   Instagram Public Content Access feature. In the app's Basic settings, set
   Privacy Policy URL `<DASHBOARD_URL>/privacy`, Terms of Service URL
   `<DASHBOARD_URL>/terms` and User data deletion > Data deletion instructions
   URL `<DASHBOARD_URL>/data-deletion`.
5. **Vercel, the main app**: the `mcp-shipsar` project → Settings → Build and
   Deployment → **Root Directory `apps/web`** (keep "Include files outside the
   root directory" on, Framework Preset Other, Node.js 22.x), then Settings →
   Environment Variables (Production), secrets marked Sensitive. Every
   variable is listed with notes in `apps/web/.env.sample`:

   | Name | Value |
   |---|---|
   | `EXTERNAL_DATABASE_URL` | Step 1 (Postgres) |
   | `EXTERNAL_REDIS_REST_URL`, `EXTERNAL_REDIS_REST_TOKEN` | Step 1 (Upstash) |
   | `ENCRYPTION_KEY`, `SESSION_SECRET` | Step 2 |
   | `DASHBOARD_URL` | The app's address, no trailing slash, e.g. `https://mcp.shipsar.com` |
   | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Step 3 |
   | `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `MAIL_FROM` | Step 4 |
   | `META_APP_ID`, `META_APP_SECRET`, `META_CONFIG_ID` | Step 4 (Meta app) |
   | `META_FB_CONFIG_ID` | Optional: the Facebook Pages login configuration ([Facebook Pages](#facebook-pages)) |
   | `LINKEDIN_CLIENT_ID`, `LINKEDIN_CLIENT_SECRET` | Optional: the LinkedIn app ([LinkedIn Pages](#linkedin-pages)) |
   | `META_WEBHOOK_VERIFY_TOKEN` | Any long random string; the same Verify Token goes in the Meta app's Webhooks settings ([Instagram automation](#instagram-automation)) |
   | `CRON_SECRET` | Protects `/api/automation-cron` (follow-ups and queued DMs) and `/api/cron/competitors` (daily competitor snapshots) and `/api/cron/reports` (weekly reports and SEO alerts; required for those, at least 16 characters). Vercel Cron sends it as `Authorization: Bearer` by itself |
   | `IG_AUTOMATION_HOURLY_LIMIT` | Optional: comment flows started per Instagram account per hour, default 190 |
   | `ANTHROPIC_API_KEY` | Optional: an Anthropic API key (Claude Console, API keys); turns on the scheduler's caption helper. Without it the helper is hidden |
   | `CONTACT_EMAIL` | Where `/contact` messages go (default `info@shipsar.com`) |
   | `LEGAL_NAME`, `LEGAL_ADDRESS` | The operator named on `/privacy`, `/terms` and `/data-deletion` (default `Shipsar`, no address) |
   | `OWNER_EMAILS` | The owners' emails, comma separated (they may upload the site's images; `/admin` sends them to the admin app) |
   | `ADMIN_APP_URL` | The admin app's address, e.g. `https://admin.socioweft.com` |

   Delete the old server-wide variables, which are no longer read:
   `ADMIN_URL`, `MCP_API_KEY`, `GOOGLE_SERVICE_ACCOUNT_JSON`, `GA4_PROPERTY_ID`,
   `GSC_SITES`, `GOOGLE_OAUTH_*`, `BING_*`, `PAGESPEED_API_KEY`,
   `CLARITY_API_TOKEN`, `DATAFORSEO_*`, `SITE_URL`, `INDEXNOW_KEY`,
   `DASHBOARD_EMAILS`, `GOOGLE_LOGIN_*`.
6. **Vercel, the admin app**: Add New → Project → import the same GitHub
   repo → Root Directory **`apps/admin`**, Framework Preset Other. Environment
   Variables (all in `apps/admin/.env.sample`): `EXTERNAL_DATABASE_URL`,
   `EXTERNAL_REDIS_REST_URL`, `EXTERNAL_REDIS_REST_TOKEN`, `SESSION_SECRET`
   and `OWNER_EMAILS` with the same values as the main app, `ADMIN_APP_URL`
   (this project's own address), `DASHBOARD_URL` (the main app's), and
   optionally `GOOGLE_CLIENT_ID`/`GOOGLE_CLIENT_SECRET` (add
   `<ADMIN_APP_URL>/login/google/callback` to the OAuth client's redirect URIs),
   the `MEDIA_S3_*` values for the share-image upload button, and
   `LEGAL_NAME`, `LEGAL_ADDRESS`, `CONTACT_EMAIL`. Then Settings → Domains:
   add e.g. `admin.socioweft.com`.
7. **Redeploy**, then sign up at the app's address. For Shipsar itself: set
   the website to `https://www.shipsar.com`, connect Google, Bing, Clarity and
   DataForSEO, and replace the IndexNow key file in `frontend/public/` with
   the one the page shows (or keep using the old one by adding a file with the
   new key).

## Scheduled jobs: Upstash QStash

Every scheduled job runs through **Upstash QStash**, which works on Vercel's
free plan at any frequency. QStash schedules call `POST /api/jobs`
(`apps/web/api/jobs.ts`) with a small JSON body such as `{"job":"tick"}`:

| Schedule | When (UTC) | What |
| - | - | - |
| `socioweft-tick` | every 3 minutes | publishes scheduled posts, runs Instagram follow-ups and queued comments |
| `socioweft-competitors` | 00:30 | competitor snapshots |
| `socioweft-daily` | 01:10 | rank tracker checks, monthly client report emails |
| `socioweft-ai-visibility` | 01:15 | AI visibility answers and checks |
| `socioweft-reports` | 02:30 | weekly report emails and SEO alerts |

A daily job doesn't do every account in one call: it queues one message per
account with work due (de-duplicated per day), and a piece that runs out of
time queues its next part (up to 10 a day). So no call nears the function's
60 seconds however many accounts there are. Each piece only does what is still
due, so a retry or a repeated message is harmless.

`/api/jobs` runs a message only when its `Upstash-Signature` is valid for
`<DASHBOARD_URL>/api/jobs` and that body, and refuses a signature it has
already seen (a replay). For a manual run, `Authorization: Bearer <CRON_SECRET>`
also works.

**Set it up (once):**

1. In the Upstash console, open QStash and copy `QSTASH_TOKEN`,
   `QSTASH_CURRENT_SIGNING_KEY`, `QSTASH_NEXT_SIGNING_KEY` and, if it shows a
   regional address, `QSTASH_URL`. Add them to the Vercel project (and `.env`)
   and redeploy. `DASHBOARD_URL` must be the address QStash should call.
2. Run `pnpm qstash:setup` to see the schedules, then
   `pnpm qstash:setup --apply` to create them (running it again updates the
   same schedules). `--tick-every 2` changes the tick's minutes.
3. Once QStash's logs show the first tick, the old schedulers can go: the
   GitHub Actions workflow `.github/workflows/publish-scheduled-posts.yml` and
   the `crons` in `apps/web/vercel.json`. Until then they keep working; as soon as the
   QStash variables are set, `/api/cron/*` and `/api/automation-cron` step
   aside (they answer `skipped`) so nothing runs twice. Add `?force=1` to run
   one of them by hand anyway.

QStash's free plan allows 10 schedules and 1,000 messages a day. The tick every
3 minutes uses 480; each daily job uses one message plus one per account with
work that day. Above that, QStash's pay-as-you-go plan applies.

## Rate limits: Upstash Ratelimit

Every limit (sign-in tries, sign-ups, report emails, uploads and so on) goes
through `ExternalStore.underLimit`, which uses **Upstash Ratelimit**
(`@upstash/ratelimit`, fixed windows) on the app's own Upstash Redis
(`EXTERNAL_REDIS_REST_URL` / `_TOKEN`); nothing new to set. Tests and local
runs without Upstash count in memory with the same rule (`packages/core/src/external/ratelimit.ts`).

## Media uploads: Neon Object Storage

The post scheduler can take photos and videos uploaded from the device. The
browser asks the app for a signed upload link (10 minutes, signed for that
file's type and size) and sends the file straight to the bucket, so big reels
never pass through a Vercel function. Files are kept under
`accounts/<account id>/` in one bucket. Without these settings the upload
button doesn't show and links work as before.

Neon Object Storage is S3-compatible; any S3-compatible storage (Cloudflare R2,
AWS S3, Backblaze B2) works with its own endpoint and keys.

1. In the Neon Console, open the project and its production branch, then
   **Object storage**: create a bucket (private is the default; or
   `neon buckets create socioweft-media`). Object storage is offered in
   AWS us-east-1, us-east-2, eu-central-1 and ap-southeast-1; the free plan
   includes 5 GB.
2. Create a credential with storage read and write
   (`neon credentials create --scope storage:read --scope storage:write`) and
   note the branch's storage endpoint (Neon shows it, e.g.
   `https://br-....storage.c-10.us-east-2.aws.neon.tech`).
3. Set in Vercel: `MEDIA_S3_ENDPOINT`, `MEDIA_S3_REGION` (e.g. `us-east-2`),
   `MEDIA_S3_BUCKET`, `MEDIA_S3_ACCESS_KEY_ID` (Neon's `token_id`),
   `MEDIA_S3_SECRET_ACCESS_KEY` (Neon's `s3_secret_access_key`). These use their
   own names, not `AWS_*`, so no other AWS client picks them up.

**How Instagram gets the file.** With a private bucket (the default) a post
keeps the app's own link, `<DASHBOARD_URL>/automation/instagram/scheduler/media/<key>`,
which only that account can open (it redirects to a 5-minute signed link). When
the publisher hands the post to Instagram it swaps that link for a signed
download link good for 6 hours, so scheduled posts work however far ahead they
are. With a `public_read` bucket (or a CDN in front of one), set
`MEDIA_PUBLIC_BASE_URL` to its address and posts keep the public link instead.

**Image uploads elsewhere.** The same storage adds an upload button next to
every image field: the link-in-bio picture, the client report logo, Business
Profile post photos, and blog share images in the admin panel (owners only).
Pasting a link still works. These images are public (they show on public pages
or are downloaded by Google or the report builder), so they live under
`public/accounts/<account id>/<kind>/` (or `public/site/` for the admin panel)
and the app serves them at `<DASHBOARD_URL>/media/<key>` with their type taken
from the file name, cached for a year. Limits: picture 2 MB (JPEG, PNG, WebP),
logo 1 MB (PNG, JPEG), post photo 4 MB (JPEG, PNG), blog image 4 MB.

Neon-created buckets allow uploads from any web origin (CORS), so nothing more
is needed. Pages with an upload button allow scripts from the app itself
(`/uploads/upload.js`) and connections to the bucket's address only; other
pages still run no scripts.

## Use it (each account)

1. Sign up and confirm your email (or use Google).
2. **Your website:** enter it. Tools stay off until it is set.
3. **Connections:** connect the services you use (all optional).
4. **MCP access:** turn it on.
5. **Connector tokens:** make one per Claude connector and copy it.
6. In Claude: Settings → Connectors → Add custom connector, URL
   `https://<app address>/mcp?key=YOUR_TOKEN`. In Claude Code:

   ```bash
   claude mcp add --transport http socioweft https://<app address>/mcp --header "Authorization: Bearer YOUR_TOKEN"
   ```

## Post scheduler and inbox (Automation > Instagram)

Two pages for each account's connected Instagram, under Automation:

- **Scheduler** (`/automation/instagram/scheduler`): queue a photo, reel,
  carousel (2–10 photos or videos) or story with a caption, date, time and
  time zone, or publish it now. A month calendar shows what's scheduled,
  published and failed; scheduled posts can be changed, published early or
  cancelled until they go out. Captions are checked against Instagram's
  limits (2,200 characters, 30 hashtags, 20 @mentions).
- **Inbox** (`/automation/instagram/inbox`): Instagram direct messages and
  the comments on the latest posts in one place. Answer DMs (only within 24
  hours of the person's last message, as Instagram requires), reply to
  comments publicly or by DM (once, within 7 days), hide comments, keep saved
  replies (`{username}` is filled in), and give people a lead status, tags and
  a private note; the conversation list filters by status and tag, and marks
  what's unread since it was last opened (comments since the last visit are
  marked new).

**Best times and caption helper.** Inside the scheduler form:

- **Suggest best times** reads the account's last 50 posts and reels with
  their reach and interactions (or likes and comments, without the insights
  permission), scores each against the account's typical post, and groups
  them into 3-hour blocks per weekday on the clock of the form's time zone.
  A block with few posts is pulled toward the average, so one lucky post
  doesn't win. It shows the top three blocks (each with a button that puts
  the next such time in the form), a weekday-by-time heat map, and the best
  day and time of day. It needs at least 8 posts and no extra setup
  (`packages/core/src/automation/bestTimes.ts`, `packages/core/src/automation/postStats.ts`).
- **Caption helper** (only when the server has `ANTHROPIC_API_KEY`): from a
  short description of the post and a tone, Claude (`claude-opus-5-5`)
  drafts three captions with 5 to 15 hashtags each, in the voice of the
  account's eight best-performing past captions, or improves the caption
  already typed. "Use this caption" puts a draft in the caption box to edit.
  Limited to 20 drafts an hour and 60 a day per account; each draft is
  billed to the key's Anthropic account (`packages/core/src/automation/captionAssist.ts`).
  The request has server-side fallbacks on, so if Claude declines a brief
  for safety reasons the API retries it on another model.

Both are buttons in the form that send it back to the server
(`/automation/instagram/scheduler/assist`) and return the page with the form
as it was plus the result; neither saves or posts anything. A post still goes
out only when Schedule or Publish now is pressed.

**Media links.** Instagram downloads each photo or video itself, so the
scheduler takes public `https://` links (your site, a CDN, S3, Cloudinary),
and, once object storage is set up (see "Media uploads" below), files uploaded
from the device straight into the bucket. Photos must be JPEG; videos MP4 or MOV.

**Publishing job.** With Upstash QStash set up (see "Scheduled jobs" below),
the `tick` schedule publishes what is due every few minutes and the rest of
this paragraph is only the fallback. `apps/web/api/cron/publish.ts` publishes what is due. It needs
`CRON_SECRET` (16+ characters) in the Vercel project and must be called with
`Authorization: Bearer <CRON_SECRET>` every 5 minutes. Vercel's free plan runs
its own crons only once a day (a more frequent one fails the deploy), so the
GitHub Actions workflow `.github/workflows/publish-scheduled-posts.yml` calls
it instead; give the repository the secrets `DASHBOARD_URL` and `CRON_SECRET`.
On Vercel Pro you can use a Vercel cron instead (`"crons": [{ "path":
"/api/cron/publish", "schedule": "*/5 * * * *" }]` in `apps/web/vercel.json`). Each run
makes a post's media container up to 20 minutes early so reels are processed
by their time, publishes when the time comes, waits while the account is at
Instagram's 24-hour limit (100 posts), retries Meta's passing errors three
times, and marks a post failed with Instagram's reason otherwise.

**Where it's kept.** Postgres tables `mcpx_scheduled_posts`,
`mcpx_saved_replies`, `mcpx_inbox_contacts` and `mcpx_inbox_reads`
(`packages/core/src/automation/scheduleInboxStore.ts`), deleted with the account. Messages
and comments themselves stay at Instagram and are read live when the inbox
opens, so the inbox needs no webhook; `/api/meta-webhook` stays the only one,
for the auto-reply rules. Messages go out through the
Facebook Page linked to the Instagram account, with that Page's token.

## AI visibility (Insights > AI visibility)

Tracks whether AI answers name the account's brand when buyers ask its
prompts, every day or less often, through the account's own DataForSEO.

- **Prompts:** up to 50 per account, the way a buyer would ask ("best SEO
  agency in Delhi"), added on the page or with the `ai_visibility_prompts` tool.
- **Engines:** ChatGPT and Gemini (DataForSEO's LLM Scraper, the answer a
  person sees in the app, with its sources) and Google AI Overviews (Google's
  results page with `load_async_ai_overview`). The LLM Scraper takes only
  ChatGPT and Gemini, and Perplexity is only in DataForSEO's live, token-priced
  LLM Responses API, so it isn't offered.
- **What's saved per answer:** whether the brand is named and its place among
  the brands named (brand plus up to 10 competitors), whether its site is
  cited and at which source, the same for each competitor, the cited sites and
  a short excerpt. The page shows mention rate, average place and cited rate
  over 7, 30 or 90 days against the period before, a chart by day, a table by
  engine, competitors side by side, the most cited sites and each prompt's
  latest answer; `ai_visibility` gives Claude the same.
- **Cost:** every check queues each prompt on each engine in DataForSEO's
  standard queue: about $0.0012 a prompt per engine (Google's AI Overview:
  $0.0006 plus $0.0006, refunded when no AI Overview loads; list prices read
  December 2026). The page shows the cost of one check and of a month before
  tracking can be turned on, and turning on only works at the cost shown. The
  account picks the engines, how often (every day, 2 or 3 days, or weekly)
  and an optional monthly cap; accounts without DataForSEO or a website are
  skipped. Each check's real charge is saved and the month's spend is shown.

**Daily job.** `apps/web/api/cron/ai-visibility.ts`, a Vercel cron at 01:15 UTC
(`apps/web/vercel.json`; the free plan allows daily crons), needs `CRON_SECRET` (16+
characters). Each run first fetches the answers queued earlier (free) and then
queues the checks that are due. DataForSEO takes up to 45 minutes to answer, so
a check is scored on the next run, or as soon as someone opens the page or
asks Claude, which fetch finished answers too. Each account is marked as
checked for the day before anything is queued, so overlapping runs never pay
twice; calling the job more often is safe and only fetches answers sooner.
A run where DataForSEO refuses everything (for example an empty balance) is
tried again the next day.

**Where it's kept.** Postgres tables `mcpx_aivis_settings`,
`mcpx_aivis_prompts` and `mcpx_aivis_checks` (`packages/core/src/aivis/store.ts`, also run by
`pnpm db:migrate`), deleted with the account; checks older than 400 days are
removed.

## Tools

### Google Search Console and Analytics (connect Google)

| Tool | What it returns |
|---|---|
| `gsc_search_analytics` | Clicks, impressions, CTR and position by date, query, page, country, device or search appearance, with filters and any date range |
| `gsc_list_sites` | The Search Console properties the connected Google account can see |
| `gsc_list_sitemaps` | Submitted sitemaps with their last read date, errors and warnings |
| `gsc_inspect_url` | Index status of one page: indexed or not, Google's canonical, last crawl, rich results (Google allows about 2,000 a day per property) |
| `gsc_inspect_urls` | The same for up to 20 pages at once, one row each |
| `ga_run_report` | Any GA4 report: dimensions, metrics, filters, ordering, and an optional comparison period |
| `ga_key_events` | Key events (lead forms and other conversions) with counts, optionally split by source, landing page or channel |
| `ga_realtime` | Active users in the last 30 minutes |
| `ga_list_fields` | Every dimension and metric name the property accepts, custom ones included |
| `ga_pivot_report` | A pivot table: rows split by some dimensions, columns by others |
| `ga_funnel_report` | Users at each step of a funnel of events or pages, open or closed, optionally split by a dimension (GA's alpha funnel API) |
| `ga_check_compatibility` | Whether given dimensions and metrics can be used together, and which can't |
| `ga_list_properties` | Every GA4 account and property the connected Google account can read, with property ids (Admin API) |
| `ga_property_details` | The property's time zone, currency, data streams, key events, custom dimensions and metrics (Admin API) |

Submitting or deleting sitemaps, adding sites and changing GA4 settings need
Google's write scopes, which the app refuses on purpose, so there are no tools
for them.

### PageSpeed, Chrome UX Report, Bing, IndexNow and site audit

| Tool | What it does |
|---|---|
| `pagespeed_check` | Google PageSpeed Insights for one page, mobile and desktop: Lighthouse scores (performance, SEO, accessibility, best practices), lab timings, real-user Core Web Vitals (LCP, CLS, INP at the 75th percentile) for the page and the whole site, the biggest speed fixes, and failing SEO audits |
| `bing_search_stats` | Bing top queries or top pages (clicks, impressions, CTR, Bing's positions) over the last 7–180 days, or daily clicks and impressions |
| `bing_crawl_issues` | Pages Bing had trouble crawling (redirects, 4xx, 5xx, robots.txt, DNS, timeouts) and Bing's daily crawl totals |
| `bing_list_sites` | The sites on the Bing account, to check the set-up |
| `bing_query_details` | The site's pages that showed for one Bing query, or the queries one page showed for |
| `bing_keyword_research` | Free Bing keyword data: weekly impressions for a keyword and related keywords, per country and language |
| `bing_url_info` | One page in Bing's index: discovered and last crawled dates, HTTP status, size, anchors, clicks and impressions |
| `bing_sitemaps` | The sitemaps Bing reads, with status and URL counts |
| `bing_site_settings` | Bing's crawl settings, blocked URLs and ignored URL parameters |
| `bing_submit_urls` | Bing Webmaster URL submission for new or changed pages, `dry_run: true` by default (shows the daily quota) |
| `bing_submit_sitemap` | Adds or resubmits a sitemap in Bing, `dry_run: true` by default |
| `crux_history` | Real-user Core Web Vitals (LCP, INP, CLS, FCP, TTFB at p75) over the last 25 weekly periods from the Chrome UX Report, for a page or the whole site, phone or desktop. Needs the account's Google API key (Connections > PageSpeed) with the **Chrome UX Report API** enabled |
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

Clarity's Data Export API has this one endpoint, so this tool covers all of it.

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
| `keyword_difficulty` | Difficulty (0–100) for up to 1,000 keywords | about $0.01 + $0.0001 per keyword |
| `search_intent` | Informational, navigational, commercial or transactional, with probability, for up to 1,000 keywords | under a cent |
| `domain_overview` | A domain's keywords by position band, estimated traffic and its value, paid numbers; `history: true` adds month by month | about $0.01 per part |
| `top_pages` | A domain's pages with the most estimated traffic | about $0.01 + $0.0001 per page |
| `keyword_gap` | Keywords a competitor ranks for and the site doesn't (or both rank for) | about $0.01 + $0.0001 per keyword |
| `google_trends` | Google Trends interest over time for up to 5 keywords, on web, YouTube, news, images or shopping | about $0.01 |
| `page_audit` | DataForSEO's on-page check of any one URL: score, meta, headings, timing, size and failed checks | a fraction of a cent |
| `backlinks_list` | Backlinks (one per linking domain), referring domains or anchor texts | needs the Backlinks API ($100 monthly minimum) |
| `business_profile` | A Google Business Profile by name and place: category, contacts, rating, reviews, hours | about $0.005 |
| `domain_technologies` | The technologies a site uses (CMS, analytics, ads, payments, hosting) | about $0.01 |
| `brand_mentions` | Pages on the web that mention a brand or phrase, newest first, with sentiment | a few cents |

DataForSEO also sells app store, merchant, YouTube and review-scraping data;
they aren't tools here because they aren't about the account's website.

### Instagram (connect Instagram)

Reads run at once; everything that acts defaults to `dry_run: true`.

| Tool | What it does |
|---|---|
| `ig_profile` | The account's username, bio, website, followers, following and post count |
| `ig_media` | Posts, newest first, with likes and comments |
| `ig_media_details` | One post in full: media URLs, shortcode, whether comments are on, carousel items |
| `ig_stories` | Stories from the last 24 hours |
| `ig_tagged_media` | Other accounts' posts the account is tagged in |
| `ig_media_insights` | Reach, views, likes, saves, shares and more for one post, reel or story |
| `ig_account_insights` | Account totals over up to 30 days, optionally split by post type, follower or not, or button |
| `ig_audience` | Followers, engaged or reached audience by age, gender, country or city |
| `ig_lookup` | Another Business or Creator account's public numbers and latest posts |
| `ig_hashtag_media` | Top or recent public posts for a hashtag (needs Instagram Public Content Access) |
| `ig_comments` | Comments and replies on a post |
| `ig_comment_reply`, `ig_comment_post` | Reply under a comment, or comment on the account's own post |
| `ig_comment_hide`, `ig_comment_delete` | Hide or unhide a comment, or delete it for good |
| `ig_comments_toggle` | Turn commenting on or off for a post |
| `ig_mention_reply` | Reply where the account was @mentioned, in a caption or a comment |
| `ig_conversations`, `ig_messages` | Direct conversations and their messages (through the linked Facebook Page's token) |
| `ig_send_message` | A Direct message to someone who wrote in the last 24 hours, or a private reply to a commenter |
| `ig_publish` | A photo, reel, story (photo or video) or carousel of photos and videos, with alt text, user tags, location, collaborators, cover and audio name |

### Meta Ads (the same Meta sign-in, ads_read and ads_management)

Money is in the currency's smallest unit (50000 is 500.00). New campaigns, ad
sets and ads are always created paused.

| Tool | What it does |
|---|---|
| `ads_accounts` | Ad accounts with currency, status, spend, balance and spend cap |
| `ads_campaigns`, `ads_adsets`, `ads_ads` | Campaigns, ad sets and ads of an account (or of a campaign or ad set), with status, budgets, targeting and creative |
| `ads_insights` | Spend, impressions, reach, clicks, CTR, CPC, CPM and results, by level, day and age, gender, country, platform or placement |
| `ads_audiences` | Custom and lookalike audiences with sizes |
| `ads_targeting_search` | Interest and location ids for targeting |
| `ads_preview` | How an ad looks in an Instagram or Facebook placement |
| `ads_create_campaign` | A paused campaign with an objective and optional shared budget, `dry_run: true` by default |
| `ads_create_adset` | A paused ad set with budget, goal and targeting (countries, places, ages, genders, interests, audiences, Instagram placements), `dry_run: true` by default |
| `ads_create_ad` | A paused ad that promotes one of the account's Instagram posts, with an optional call to action, `dry_run: true` by default |
| `ads_update` | Rename, or change a budget, end time or bid, `dry_run: true` by default |
| `ads_set_status` | Turn on (spends money), pause, archive or delete, `dry_run: true` by default |

## Instagram automation

Signed in, the app has a sidebar: **Dashboard** (setup and activity),
**MCP** (access switch, connected apps, tokens), **Settings** (website,
connections, account) and **Automation > Instagram**. There each account
builds ManyChat-style automations for the Instagram account its tools use:

| Trigger | What it sends |
|---|---|
| Comment on a post or reel (any post, chosen posts, or the next one published) | Optional public reply (up to 3 variations, one picked at random), then the **opening DM** as a private reply with a button. Tapping it opens the conversation; then the follow check, the question and the link |
| Comment during an Instagram Live | The same, while the Live is on |
| Keyword in a DM, reply to a story | The follow check, the question and the link at once (they wrote first) |
| Mention in a story | A thank-you DM, with or without links |

Every automation can match keywords (whole words, any case, emoji too) or
anything, skip messages with excluded words, ask the person to follow before
the link (checked with Instagram's `is_user_follow_business`, asked at most 3
times), ask for an email or phone number (checked, saved on the contact; after
two bad answers the link goes anyway), send up to 3 link buttons (each through
`/r/<token>`, which counts the click), send a follow-up if no link was opened,
answer each person once, and tag contacts. Each automation shows how many
comments matched, opening DMs went, buttons were tapped, links went, links
were opened and emails or phones were collected. Contacts are listed and
download as CSV; the activity page lists every step and why any was skipped.

**What Instagram allows, and so what it does:**

- A comment gets **one private reply**, within 7 days (during the broadcast
  for Live). That's the opening DM. If Instagram refuses a button in it, the
  app sends quick replies, then plain text where any reply opens the flow.
- Everything after that waits until they tap the button or write, and goes
  only **within 24 hours** of their last message. A follow-up outside that
  window is skipped and logged, never forced (no message tags).
- The follow check works only after they've messaged the account, which the
  opening DM's button makes them do.
- **Rate limits:** at most `IG_AUTOMATION_HOURLY_LIMIT` comment flows per
  Instagram account per hour (default 190, under Instagram's limit for
  automated DMs). More wait in a queue, and so does anything Instagram
  answers with "slow down". Queued comments and follow-ups run on the next
  webhook for that account and on `/api/automation-cron`.
- Each comment and message is handled **once**: Meta's retries are ignored
  (`mcpx_ig_events`). The account's own comments and its own messages
  (echoes) never trigger anything.

**Set it up in the Meta app** (the one behind `META_APP_ID`):

1. Login configuration (`META_CONFIG_ID`): besides the permissions above,
   add **`pages_messaging`** (sending DMs as the Page). The app needs
   Advanced Access for `instagram_manage_messages`,
   `instagram_manage_comments`, `pages_messaging` and `pages_manage_metadata`
   to reach people without a role on the app, and the Human Agent feature
   is not used. Accounts press Reconnect Instagram afterwards.
2. **Webhooks**, product Instagram: Callback URL
   `<DASHBOARD_URL>/api/meta-webhook`, Verify Token = `META_WEBHOOK_VERIFY_TOKEN`.
   Subscribe the fields **`comments`, `live_comments`, `messages`,
   `messaging_postbacks`** (and `mentions` if you like; story mentions arrive
   as `messages`). Deliveries are checked against `X-Hub-Signature-256` with
   `META_APP_SECRET`; unsigned ones get 401.
3. The app must be **Live**, with Business Verification, for webhooks from
   accounts that have no role on it.
4. Each Instagram account: Settings > Messages and story replies > Message
   controls > Connected tools > **Allow access to messages**.
5. In the app: Automation > Instagram > **Turn on automation**. That finds the
   Page linked to the Instagram account, keeps its Page token (encrypted with
   `ENCRYPTION_KEY`), turns on the Page's webhooks (`subscribed_apps`) and
   routes that Instagram account's webhooks to this account. One Instagram
   account belongs to one app account at a time.
6. Optional, for follow-ups on time: call `GET /api/automation-cron` every 5
   to 10 minutes with `Authorization: Bearer <CRON_SECRET>`. Vercel Cron
   sends that header itself on Pro plans (Hobby runs cron once a day, so use
   an outside scheduler such as Upstash QStash or cron-job.org there).
   Without it, follow-ups go out when that Instagram account's next webhook
   arrives.

Tables: `mcpx_ig_routes`, `mcpx_ig_rules`, `mcpx_ig_events`,
`mcpx_ig_contacts`, `mcpx_ig_sends`, `mcpx_ig_links`, `mcpx_ig_jobs`
(`packages/core/src/automation/schema.ts`), created with the rest. Deleting an account
deletes its automations, contacts and logs.

The dashboard stays script-free: the builder shows and hides its sections
with CSS (`:has()`), so the CSP is unchanged except that the builder page
adds `https://*.cdninstagram.com https://*.fbcdn.net` to `img-src` for post
thumbnails.
## Weekly reports and SEO alerts

Each account can switch these on under **Settings > Reports & alerts**. Emails go only to the account's own address, and only free sources are
read (Search Console, GA4, Instagram insights, URL Inspection, PageSpeed), so
nothing spends DataForSEO credit.

- **Weekly report:** the last 7 days of Search Console (clicks, impressions,
  CTR, average position, top queries), GA4 (users, sessions, views, key events)
  and Instagram (reach, views, engagement, link taps, followers), each against
  the week before, on the weekday the account picks. Search Console runs about
  3 days behind, so its week ends 3 days ago. "Email me this week's report now"
  sends one at once (3 an hour).
- **SEO alerts**, checked once a day, each emailed once when it changes:
  - rankings: a query's average position drops by N places week over week
    (default 3), counting only queries with at least M impressions in both weeks
    (default 100); a query is alerted again after 7 days at the earliest;
  - indexing: a watched page's URL Inspection verdict stops being PASS;
  - PageSpeed: a watched page's mobile performance score falls below a floor
    (default 50) or by N points since the last check (default 10). Only the first
    2 watched pages are measured, since each run takes 10 to 40 seconds.
  Watched pages are up to 5 pages of the account's website (default: its home page).

The job is `apps/web/api/cron/reports.ts`, run by Vercel Cron once a day at 02:30 UTC
(08:00 India time; `apps/web/vercel.json` > `crons`). It uses the same **`CRON_SECRET`** as the
automation job (16+ characters): Vercel Cron sends it as `Authorization: Bearer …`,
the job refuses anything else, and it stays off without it. Once a day fits
Vercel's Hobby plan. It also needs SMTP. It works through due accounts three at a time
and stops starting new ones 75 seconds before its 300-second limit; accounts it
doesn't reach go first the next day. Every send, check and failure shows in that
account's activity log as "Reports & alerts". On a Hobby plan without Fluid
Compute the limit is 60 seconds: lower `maxDuration` and `CRON_MAX_SECONDS` in
`packages/core/src/reports/cron.ts` to match.

## Facebook Pages

Settings > Connections > Facebook Pages connects the Pages a person manages,
for the `fb_*` tools: posts, comments and insights; publishing or scheduling
text, links, photos and videos; editing and deleting posts; replying to, hiding
and deleting comments. Everything that changes something defaults to
`dry_run: true`. It is separate from the Instagram connection, and only the
Pages' own tokens are kept (encrypted), not the person's.

**Set it up in the Meta app** (the one behind `META_APP_ID`):

1. Use case "Manage everything on your Page": add `pages_manage_posts`,
   `pages_manage_engagement`, `pages_read_user_content` and `read_insights`.
2. Facebook Login for Business > Configurations > Create: General, **User
   access token**, with those four plus `pages_show_list`,
   `pages_read_engagement` and `business_management`. Its id is
   `META_FB_CONFIG_ID`.
3. Facebook Login for Business > Settings > Valid OAuth Redirect URIs: add
   `<DASHBOARD_URL>/connect/facebook/callback`.
4. People without a role on the app can connect only once App Review grants
   Advanced Access to those permissions.

### Facebook automation

Automation > Facebook works like [Instagram automation](#instagram-automation)
for the Page picked in Settings, with two triggers: a comment on a Page post,
and a keyword in a Messenger message. It uses the same rules, tables and
follow-up jobs (a Page's id stands where the Instagram account's would). There
is no follow check: Facebook doesn't tell apps who follows a Page.

1. Add **`pages_messaging`** and **`pages_manage_metadata`** to the
   `META_FB_CONFIG_ID` login configuration, then press Reconnect Facebook.
2. Press **Turn on automation**. That points the Meta app's own Page webhooks
   at `<DASHBOARD_URL>/api/meta-webhook` with `META_WEBHOOK_VERIFY_TOKEN`
   (refused if they already go to another address) and subscribes the Page to
   `feed`, `messages` and `messaging_postbacks`, keeping any fields already on.
3. Commenters and writers without a role on the app are reached only once App
   Review grants Advanced Access to these permissions.

Facebook gives insights only for Pages with 100 or more likes, and lets an app
edit only the posts it published itself.

## LinkedIn Pages

Settings > Connections > LinkedIn Pages connects every Page a person is a Super
admin of. **Insights > LinkedIn** (`/linkedin`) reports on each: followers and
new followers, impressions, engagement, clicks, Page views, posts and audience,
for any dates in the last 12 months, with CSV files. The `li_*` tools
(`li_pages`, `li_page_profile`, `li_page_insights`, `li_posts`, `li_audience`)
give Claude the same numbers. Nothing here can post to LinkedIn.

**Set it up:** in a LinkedIn app with the **Community Management API**, Auth
tab, add the redirect URL `<DASHBOARD_URL>/connect/linkedin/callback`, and set
`LINKEDIN_CLIENT_ID` and `LINKEDIN_CLIENT_SECRET`. The permissions asked for are
`rw_organization_admin` (LinkedIn has no read-only one for statistics in this
product) and `r_organization_social`.

- **Daily limits.** The Development tier allows 500 calls a day for the whole
  app and 100 per person. A Page is read whole in about 8 calls and kept for 6
  hours in `mcpx_linkedin_pages`; changing dates or asking Claude reads that
  copy. Refresh is allowed 3 times a day. Ask for the Standard tier before
  opening this to many customers.
- **Members' data.** LinkedIn doesn't let apps export it, so there is no tool
  for who commented, reacted or follows, only counts.
- **Countries and industries** of followers aren't shown: naming them needs
  extra calls, and LinkedIn's location names may not be stored.
- `LINKEDIN_VERSION` in `packages/core/src/linkedin/api.ts` is the API version;
  LinkedIn supports each for at least a year.

## Competitor tracking

Insights > Competitors on the dashboard. Each account follows up to 10 rival
Instagram **Business or Creator** accounts (personal and private accounts
can't be read) and sees their followers, follower change over 7 and 30 days,
posts in 30 days and engagement rate, with charts and their best and latest
posts. Engagement rate is the average likes plus comments over the latest 12
posts, as a share of followers; where an account hides likes, only comments
count and the page says so.

- **Data:** the Graph API's `business_discovery` field, on the account's own
  connected Instagram (`instagram_basic` is enough). One call per competitor
  per day; it counts against that Instagram account's hourly Graph limit.
- **Daily job:** `GET /api/cron/competitors` with
  `Authorization: Bearer <CRON_SECRET>`. `apps/web/vercel.json` runs it daily at 00:30
  UTC (06:00 IST), which Hobby plans allow. Each run works in small batches
  for up to 45 seconds; each competitor is tried once per UTC day, so if a run
  stops early, calling it again (more often on Pro, or from an outside
  scheduler) finishes the rest and does nothing else.
- **Now:** adding an account takes its first snapshot at once, and Refresh
  takes a new one (twice an hour at most per competitor).
- **Tables:** `mcpx_competitors`, `mcpx_competitor_snapshots` (one row per
  day, about a year kept) and `mcpx_competitor_posts` (the newest 60), in
  `packages/core/src/competitors/schema.ts`. They go when the account is deleted.
- **In Claude:** `ig_competitors`, `ig_competitor_history` and
  `ig_competitor_track` (adds or removes a tracked account; posts nothing).

## Post conversions (Insights > Post conversions)

Which Instagram posts, DM automations and bio links led to visits, key
events and revenue in the account's GA4 property (read only, the same
Google connection). It works from UTM tags, one convention everywhere
(`packages/core/src/attribution/utm.ts`):

| Tag | Value |
|---|---|
| `utm_source` | `instagram` |
| `utm_medium` | `dm`, `bio`, `story` or `social` |
| `utm_campaign` | `post_<media id>` when the link belongs to one post, else `sw_<medium>` |
| `utm_content` | `rule_<id>` (a DM automation), `link_<id>` (a bio link) or a short label |

Link buttons in DM automations get these tags when the DM is sent; a link
the user already tagged with any `utm_` parameter stays as it is. A rule
for exactly one post (or "next post", once bound) credits that post. The
page also makes tracked links for story stickers and other places.

The report reads GA4 sessions whose source is Instagram (`instagram`,
`l.instagram.com`, `ig`…), by `sessionSource/Medium/CampaignName/ManualAdContent`
(or the `firstUser…` versions), with sessions, users, engaged sessions, key
events (all, or one such as `purchase`), transactions and revenue, then joins
the posts (caption, link, thumbnail) and reach for the top posts.

| Tool | What it does |
|---|---|
| `ig_conversions` | The report: totals (tagged, tagged by hand, untagged), by post, by DM automation or bio link, by medium |
| `utm_link` | Adds the tags to a link, tied to a post if given; no outside call |

What it can't show: visits from untagged links can't be traced to a post;
purchases finished later in another browser than Instagram's in-app browser
usually count as direct; revenue needs GA4 ecommerce purchase events.

## Dashboard, Reports and Activity

- **Dashboard** (`/`): the top numbers for the last 28 days (or 7, 90, or any dates), each against the period before, with a chart: Google search clicks, website sessions and key events, Instagram reach and followers, automation links sent and clicked, AI visibility, and competitors. Each card links to its details. A service that isn't connected shows a short prompt to connect it.
- **Reports** (`/reports`): the same sources in detail, for a preset or custom date range, with or without the period before: Search Console (by day, top searches, top pages), Google Analytics (by day, channels, key events, landing pages), Bing (by day, top searches), page speed from the Chrome UX Report, Instagram (by day, posts with reach, live stories), automations (by day, by automation), post conversions, AI visibility and competitors. Every table downloads as CSV (`/reports/export.csv?table=...`), with formula-looking cells made safe for spreadsheets.
- **Activity** (`/activity`): the account's activity log, moved off the Dashboard.
- Numbers come only from the account's own connections and free sources (no DataForSEO spend), and are kept for 30 minutes per account and range in `mcpx_insights_cache` (`packages/core/src/insights/`). Refresh skips the cache, up to 12 times an hour. Each fresh read writes one "Reports" line to the activity log.
- **Sidebar**: on phones it's a menu behind the Menu button (a checkbox, no script). On wider screens Collapse shrinks it to icons; the choice is kept in a cookie (`sw_nav`) by a small form post to `/ui/sidebar`. The top bar stays put and the sidebar and page scroll separately. The admin panel uses the same frame.

## Public site and admin panel

Visitors who aren't signed in get the public site (`packages/core/src/site/`), server
rendered with no scripts under the same strict CSP as the app:

- `/` home, `/features`, `/pricing`, `/about`, `/contact`, `/privacy`,
  `/terms`, `/data-deletion`. Feature copy lives in `packages/core/src/site/features.ts`;
  features still in review carry `live: false` and show "Coming soon".
- `/docs` and `/docs/mcp`: how to add the MCP server to Claude, and every tool
  with its arguments, read from the tool registry at runtime
  (`packages/core/src/site/catalog.ts`), so the list can't drift. Tools are grouped by the
  service lists in `packages/core/src/dashboard/landing.ts`; anything not listed there shows
  under "More tools".
- `/blog`, `/blog/<slug>`, `/blog/category/<slug>`, `/blog/tag/<slug>` and
  `/blog/rss.xml`, with Open Graph, article meta and JSON-LD.
- `/pages/<slug>` for pages written in the admin app.
- `/robots.txt`, `/sitemap.xml`, `/llms.txt` and `/llms-full.txt`
  (https://llmstxt.org; the second lists every MCP tool for AI assistants).

The **admin app** (`apps/admin`) is its own Vercel project on its own domain
(`ADMIN_APP_URL`), for the owners only: accounts whose email is in
`OWNER_EMAILS` and confirmed. Owners sign in there with their SocioWeft email
and password, or Google when it's set up; nobody can sign up there. Its
session cookie is its own, signed with a key made from `SESSION_SECRET`, so a
main-app session doesn't open it, and a password change on the main app signs
the owner out here too. Forms go through a same-origin check, and every
change is written to an admin log. The main app's old `/admin` addresses send
owners to the admin app (everyone else still gets a 404). Sidebar:

- **Overview**: users, new users in 7 and 30 days, active in 7 days,
  individual and agency accounts, client workspaces, sign-ups per day,
  connected services (how many accounts use each), MCP use and tokens,
  automations, scheduled posts, link-in-bio pages, unread messages, and
  background job health (overdue scheduled posts and automation follow-ups,
  failed posts).
- **Blog posts**: write in Markdown, preview, save drafts, publish now or at a
  time (India time); scheduled posts go live by themselves when the time comes.
- **Pages**: replace the text of About, Pricing, Privacy, Terms or Data
  deletion (the editor starts from the built-in text), or add pages at
  `/pages/<slug>`. Removing your text brings the built-in text back.
- **Messages**: contact-form messages (kept 12 months; still emailed to
  `CONTACT_EMAIL` when SMTP is set).
- **Users**: every account with what it has connected (never keys or data),
  and disable / enable. Disabling signs the account out, turns its MCP access
  off and refuses sign-in; nothing is deleted. Owner accounts can't be disabled.
- **Settings**: site name, tagline, announcement bar, pricing note, social links.
- **Admin log**.

Tables: `mcpx_site_posts`, `mcpx_site_pages`, `mcpx_site_messages`,
`mcpx_site_settings`, `mcpx_site_account_flags` and `mcpx_admin_log`
(`packages/core/src/site/store.ts`), created on first use or by `pnpm db:migrate`.

## Link-in-bio

Each account can make one public page for its Instagram bio, at
`/l/<handle>`: a picture (any https address), a title, a short bio and its
links in order. It's edited in the sidebar under **Link-in-bio** (`/links`),
where the same page shows views, clicks per link and per day, clicks per
view, and where visitors came from (referring site, device kind, country),
for the last 7, 30 or 90 days. Claude reads the same through `bio_page` and
`bio_stats` (read only; behind the account's switch, but no website needed).

- **Handles** are 3 to 30 of a-z, 0-9, dot and underscore, lower-cased, one
  account each (a unique column, so two accounts can't claim one at once).
  A few names like `admin` and `shipsar` are reserved. A page stays hidden
  until **Published** is ticked.
- **Links** must be `http://` or `https://`, with no user name or password in
  them (`https://bank.com@evil.example` tricks people), up to 2,000
  characters; at most 50 per page.
- **Clicks** go through `/l/<handle>/<link id>`, which counts the click and
  redirects with a 302 to the address saved for that link. The destination
  never comes from the request, and the link must belong to that handle's
  published page and be shown, so the address can't be used as an open
  redirect. The saved address is checked again before redirecting. The
  redirect adds SocioWeft's UTM tags (`utm_medium=bio`,
  `utm_content=link_<id>`, see `packages/core/src/attribution/utm.ts`) so the post-to-sale
  report can credit sales to each bio link; a saved link that already has its
  own `utm_` tags is left as written.
- **What's counted, and what isn't kept**: each view or click keeps its time,
  the link, the referring site's host name only (`instagram.com`, never the
  full URL), the device kind (phone, tablet, computer) and the country code
  from Vercel's `x-vercel-ip-country` header. No IP address, user agent or
  cookie is stored. Since a click's own Referer is the bio page itself, the
  page passes the visitor's source on to each link as `?s=`.
- **Not counted**: bots and link previews (Instagram's and WhatsApp's
  crawlers, Googlebot and the like), prefetches, and HEAD requests. Each
  visitor counts at most 20 views of a page and 10 clicks per link in 10
  minutes, and a page at most 5,000 events an hour; the visitor's IP is used
  only, hashed, inside those Redis counters, which expire in minutes. Over a
  limit the visitor still gets the page or the redirect, just uncounted. If
  counting fails, the visit isn't held up.
- The public page has its own CSP: inline styles, and images from any https
  host for the picture; no scripts. Events older than about 400 days are
  trimmed.

Tables: `mcpx_bio_pages`, `mcpx_bio_links`, `mcpx_bio_events`
(`packages/core/src/linkbio/schema.ts`), created by the app on first use or by
`pnpm db:migrate`. Deleting an account deletes its page, links and counts.

## Individual and agency accounts

At sign-up (email or Google) a person picks **Individual** (manages only
their own account, sees no team features; every account made before this is
Individual) or **Agency** (manages accounts for clients, with a team).

- **The agency's creator is its admin, for good.** The admin adds a client
  account for each client (Clients & team), invites team members by email,
  and assigns each client to team members as **Editor** (changes settings,
  connections, automations and posts) or **Viewer** (sees everything, changes
  nothing; every form post is refused). A team member sees only the clients
  assigned to them, in the top bar's picker; removing them from the team
  takes all their clients away at once.
- **A client is a full account of its own:** website, connections, MCP
  access switch, tokens and connected apps, automations, link-in-bio, rank
  tracker and reports. Under the hood it's a row in `mcpx_accounts` that
  nobody signs in to (an address on the `.invalid` domain, no password), so
  every feature keyed by account works per client without changes. The page
  works on the client picked in the top bar (cookie `mcpx_ws`, checked
  against the person's access on every request), and logs name the person.
- Invite links work once, for 7 days, only for the invited address. Deleting
  the admin's account deletes the agency's clients.
- Tables: `mcpx_account_profiles`, `mcpx_workspaces`, `mcpx_agency_team`,
  `mcpx_workspace_members`, `mcpx_workspace_invites` (`packages/core/src/workspaces/`).

## Google Business Profile (Growth > Business Profile)

A **separate Google sign-in** that holds only `business.manage`, so the main
Google connection stays read-only. In the dashboard: pick the location, read
reviews and post or change replies, post updates ("What's new", with an
optional button and photo), and see the last 28 days' views, calls, website
clicks and directions. Pressing Reply or Post there acts at once; Claude's
`gbp_review_reply`, `gbp_post_create` and the delete tools default to
`dry_run: true`. Setup: the redirect URI `<DASHBOARD_URL>/connect/gbp/callback`
on the Google OAuth client, the four Business Profile APIs enabled, and
**Google's approval of the project's Business Profile API access** (until
then every call fails with 403 or a zero quota).

## Rank tracker (Growth > Rank tracker)

Keywords (up to 100 per account) checked once a day on Google with the
account's own DataForSEO balance: country or city, phone or computer, and
how deep to look (top 10 to 100; about $0.002 per 10 results, so top 30 is
about $0.18 a month per keyword; the page shows the monthly estimate and the
last 30 days' spend). The table shows position, page, change over 7 and 30
days and a 30-day line; each keyword has a history chart. "Check now" checks
up to 15 keywords not yet checked today (5 times a day). Each keyword is
tried once a day at most, so a missing connection or an empty balance isn't
retried in a loop. Claude: `rank_tracked`, `rank_history` (free), and
`rank_track` / `rank_untrack` (dry run first, with the monthly cost).

## Client reports (Growth > Client reports)

A branded monthly PDF for any of the last 12 months: Search Console (with
clicks per day, top searches and pages), GA4 (with channels), Instagram (with
top posts), Business Profile, the rank tracker and link-in-bio, each compared
with the month before; a section that isn't connected says why. Download it,
email it (up to 5 addresses, the person as Reply-To), or turn on the monthly
email, which goes out in the first week of each month.

- **Branding** (name, logo, two colours, footer) belongs to the agency, or to
  an individual's own account, and is used for all its clients; only the
  admin changes it. The logo is a public https PNG or JPEG under 1 MB,
  downloaded once when saved (private and internal addresses refused,
  redirects not followed) and kept decoded in the database.
- The PDF is written by `packages/core/src/pdf/writer.ts`, with no new dependency: the
  standard Helvetica fonts, so characters outside Latin script (such as
  Devanagari) and emoji print as "?".

## Daily job

With QStash set up, the `socioweft-daily` schedule runs this, one account per
queued message (see "Scheduled jobs"). Fallback: `/api/cron/daily` (Vercel cron in `apps/web/vercel.json`, once a day at 01:10 UTC,
which the free plan allows) runs the rank tracker's checks, then the monthly
report emails. It needs `CRON_SECRET`, which Vercel sends by itself. Work
that doesn't fit in the function's 60 seconds is picked up the next day.

## Run locally

```bash
pnpm install
cp apps/web/.env.sample apps/web/.env       # EXTERNAL_DATABASE_URL is required; without EXTERNAL_REDIS_* rate limits and links are in memory
pnpm db:migrate                             # creates the mcpx_* tables (the app also does on first use)
pnpm dev                                    # main app http://127.0.0.1:3333/, MCP http://127.0.0.1:3333/mcp
cp apps/admin/.env.sample apps/admin/.env   # same database, SESSION_SECRET and OWNER_EMAILS
pnpm dev:admin                              # admin app http://127.0.0.1:3334/
pnpm typecheck
pnpm test
```

Set `DASHBOARD_URL=http://127.0.0.1:3333` and `SESSION_SECRET` in
`apps/web/.env`, and in `apps/admin/.env` the same `SESSION_SECRET`,
`DASHBOARD_URL=http://127.0.0.1:3333` and `ADMIN_APP_URL=http://127.0.0.1:3334`.
Without SMTP, a local run prints the confirmation and reset emails to the
terminal. For Google, add the `http://127.0.0.1:3333/...` redirect URIs to the
OAuth client.

## Layout

| Path | What |
|---|---|
| `apps/admin/src/app.ts` | The admin app: owner sign-in (password or Google), its own session, uploads, routing |
| `apps/admin/src/routes.ts`, `views.ts` | The admin app's pages: overview with usage stats, posts, pages, messages, users, settings, log |
| `apps/admin/api/admin.ts`, `apps/admin/local.ts` | The admin app's Vercel function and local server |
| `apps/admin/test/` | The admin app's tests, run beside the main app on one database |
| `apps/web/api/mcp.ts` | Vercel function for `/mcp` |
| `apps/web/api/dashboard.ts` | Vercel function for the web app (every other path; the rewrite passes `?route=`) |
| `packages/core/src/handler.ts` | Token → account, the account's tool settings, stateless Streamable HTTP transport |
| `packages/core/src/tools.ts` | Builds the server with all 107 tools |
| `packages/core/src/gate.ts` | The account's switch, website check and activity log before every outside call |
| `packages/core/src/external/store.ts` | Accounts, tokens, switch, log, encrypted connections (Postgres); rate limits and one-time links (Redis) |
| `packages/core/src/external/schema.ts`, `apps/web/scripts/migrate.ts` | The `mcpx_*` tables, and `pnpm db:migrate` |
| `packages/core/src/external/accountEnv.ts` | One account's connections → the tools' settings |
| `packages/core/src/external/config.ts`, `mail.ts`, `redis.ts` | Env and the Postgres pool, SMTP, Upstash REST client (and an in-memory one) |
| `packages/core/src/dashboard/` | The web app: sign-in and Google (`auth.ts`), routes (`handler.ts`), HTML (`pages.ts`) |
| `packages/core/src/workspaces/` | Individual and agency accounts, clients, team, assignments and the top bar's picker |
| `packages/core/src/gbp/`, `packages/core/src/gbpTools.ts` | Google Business Profile: its own sign-in, reviews, replies, updates, performance |
| `packages/core/src/ranks/`, `packages/core/src/rankTools.ts`, `packages/core/src/dailyCron.ts` | Rank tracker and the daily job |
| `packages/core/src/clientReports/`, `packages/core/src/pdf/writer.ts` | Branded monthly PDF reports and the PDF writer |
| `packages/core/src/linkbio/`, `packages/core/src/linkbioTools.ts` | Link-in-bio: rules, tables, store, public page and editor, routes, and the `bio_*` tools |
| `packages/core/src/googleTools.ts`, `packages/core/src/google/` | Search Console and GA4 |
| `packages/core/src/seoTools.ts`, `packages/core/src/seo/` | PageSpeed, Bing, IndexNow, site audit, Clarity |
| `packages/core/src/dataforseoTools.ts`, `packages/core/src/dataforseoMoreTools.ts`, `packages/core/src/dataforseo/` | DataForSEO tools and the AI answer check |
| `packages/core/src/instagramTools.ts`, `packages/core/src/instagram/` | Instagram tools and Meta's sign-in |
| `packages/core/src/metaAdsTools.ts` | Meta Ads tools |
| `packages/core/src/dashboard/legal.ts` | Privacy, terms, data deletion and contact pages |
| `apps/web/api/meta-webhook.ts`, `apps/web/api/automation-cron.ts` | Meta's webhook (Web handler, so the raw body can be signature-checked) and the job runner |
| `apps/web/api/jobs.ts`, `packages/core/src/queue/`, `apps/web/scripts/qstash-setup.ts` | Upstash QStash: the signed job endpoint, what each job does and how it splits per account, and the script that creates the schedules |
| `packages/core/src/external/ratelimit.ts` | Upstash Ratelimit behind `underLimit` |
| `packages/core/src/media/` | Scheduler uploads to S3-compatible storage (Neon Object Storage): signed upload and download links, the upload button's script |
| `packages/core/src/automation/` | Instagram automation: rules (`rules.ts`), webhook parsing and flows (`engine.ts`), Graph messaging calls (`messenger.ts`), tables (`store.ts`, `schema.ts`), webhook and cron (`webhook.ts`) |
| `packages/core/src/dashboard/automation.ts` | The Automation > Instagram pages and `/r/<token>` click tracking |
| `packages/core/src/competitors/`, `packages/core/src/competitorTools.ts`, `apps/web/api/cron/competitors.ts` | Competitor tracking: Graph reads (`discovery.ts`), tables (`schema.ts`, `store.ts`), daily job (`job.ts`, `cron.ts`), page and SVG charts (`page.ts`, `charts.ts`, `routes.ts`) and the MCP tools |
| `packages/core/src/aivis/`, `packages/core/src/aiVisibilityTools.ts`, `apps/web/api/cron/ai-visibility.ts` | AI visibility: engines and costs (`engines.ts`), scoring (`score.ts`), tables (`store.ts`), daily job (`job.ts`, `cron.ts`), reports (`report.ts`), page (`page.ts`, `routes.ts`) and its two tools |
| `apps/web/api/cron/reports.ts`, `packages/core/src/reports/` | Weekly report emails and SEO alerts: the daily job (`cron.ts`, `run.ts`), data (`collect.ts`), checks (`alerts.ts`), emails (`email.ts`), settings (`settings.ts`) |
| `packages/core/src/dashboard/reports.ts`, `reportsRoutes.ts` | The Reports & alerts settings section and its form routes |
| `packages/core/src/automation/postStats.ts`, `bestTimes.ts`, `captionAssist.ts`; `packages/core/src/dashboard/schedulerAssist.ts`, `schedulerAssistPages.ts` | The scheduler's best posting times and Claude caption helper |
| `apps/web/local.ts` | Plain Node server for local runs or a VPS |
