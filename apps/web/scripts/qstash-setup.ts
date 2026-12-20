/**
 * Creates (or updates) the app's Upstash QStash schedules. Run it yourself,
 * once, after setting QSTASH_TOKEN (and QSTASH_URL if your QStash console
 * shows a regional URL) and DASHBOARD_URL in .env:
 *
 *   pnpm qstash:setup             # shows what it would create, changes nothing
 *   pnpm qstash:setup --apply     # creates or updates the schedules
 *   pnpm qstash:setup --apply --tick-every 2
 *
 * Every schedule calls POST <DASHBOARD_URL>/api/jobs with {"job": "..."}.
 * Running it again updates the same schedules (fixed schedule ids), so it is
 * safe to repeat. QStash's free plan allows 10 schedules and 1,000 messages a
 * day: the tick every 3 minutes uses 480 of them, and each daily job uses one
 * message plus one per account with work that day.
 */
import { Client } from "@upstash/qstash";

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const everyArg = args.indexOf("--tick-every");
const tickEvery = everyArg >= 0 ? Number(args[everyArg + 1]) : 3;
if (!Number.isInteger(tickEvery) || tickEvery < 1 || tickEvery > 30) {
  console.error("--tick-every takes whole minutes from 1 to 30.");
  process.exit(1);
}

const token = process.env.QSTASH_TOKEN?.trim();
const base = process.env.DASHBOARD_URL?.trim().replace(/\/+$/, "");
if (!token || !base) {
  console.error("Set QSTASH_TOKEN and DASHBOARD_URL in .env first.");
  process.exit(1);
}
const destination = `${base}/api/jobs`;

/** Times are UTC, the same as the old Vercel crons. */
const SCHEDULES = [
  { id: "socioweft-tick", cron: tickEvery === 1 ? "* * * * *" : `*/${tickEvery} * * * *`, job: "tick", what: "publishes scheduled posts and runs Instagram follow-ups" },
  { id: "socioweft-competitors", cron: "30 0 * * *", job: "competitors", what: "daily competitor snapshots" },
  { id: "socioweft-daily", cron: "10 1 * * *", job: "daily", what: "rank tracker checks and monthly client report emails" },
  { id: "socioweft-ai-visibility", cron: "15 1 * * *", job: "ai-visibility", what: "AI visibility answers and checks" },
  { id: "socioweft-reports", cron: "30 2 * * *", job: "reports", what: "weekly report emails and SEO alerts" },
] as const;

console.log(`Destination: ${destination}\n`);
for (const s of SCHEDULES) console.log(`${s.id.padEnd(26)} ${s.cron.padEnd(14)} ${s.what}`);

if (!apply) {
  console.log("\nNothing changed. Add --apply to create or update these schedules.");
  process.exit(0);
}

const qstashUrl = process.env.QSTASH_URL?.trim();
const client = new Client({ token, ...(qstashUrl ? { baseUrl: qstashUrl } : {}) });
for (const s of SCHEDULES) {
  await client.schedules.create({
    scheduleId: s.id,
    destination,
    cron: s.cron,
    method: "POST",
    body: JSON.stringify({ job: s.job }),
    headers: { "content-type": "application/json" },
    retries: 2,
  });
  console.log(`Saved ${s.id}`);
}
console.log("\nDone. Once the first tick shows in QStash's logs, you can delete .github/workflows/publish-scheduled-posts.yml and the crons in vercel.json (they already step aside).");
