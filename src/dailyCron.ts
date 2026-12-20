import type { IncomingMessage, ServerResponse } from "node:http";
import { cronAuthorized } from "./automation/publishCron.js";
import { sendMonthlyReports } from "./clientReports/routes.js";
import { deps } from "./handler.js";
import { runDailyRanks } from "./ranks/job.js";
import { RankStore } from "./ranks/store.js";
import { defaultHttp } from "./seo/http.js";
import { WorkspaceStore } from "./workspaces/store.js";

/**
 * The daily job (one Vercel cron, which the free plan allows once a day):
 * checks every tracked keyword not yet checked today, then, in the first week
 * of a month, emails last month's client reports to the workspaces that asked
 * for them. Each part stops before the function's time runs out; what's left
 * is picked up by the next run. Needs `Authorization: Bearer <CRON_SECRET>`.
 */
export async function handleDailyCron(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const send = (status: number, body: unknown): void => void res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(body));
  if (!process.env.CRON_SECRET?.trim()) return send(503, { error: "CRON_SECRET isn't set (16+ characters), so the daily job can't run." });
  if (!cronAuthorized(req)) return send(401, { error: "Unauthorized" });
  let d;
  try {
    d = deps();
  } catch (e) {
    console.error(e);
    return send(500, { error: "The external MCP isn't configured." });
  }
  const started = Date.now();
  try {
    const ranks = await runDailyRanks({ store: d.store, ranks: new RankStore(d.store), http: defaultHttp(), deadline: started + 35_000 });
    const reports = await sendMonthlyReports({ store: d.store, workspaces: new WorkspaceStore(d.store), config: d.config, mailer: d.mailer, now: new Date(), deadline: started + 50_000 });
    return send(200, { ok: true, ranks, reports });
  } catch (e) {
    console.error("Daily job failed:", e);
    return send(500, { error: "The daily job failed; see the function logs." });
  }
}
