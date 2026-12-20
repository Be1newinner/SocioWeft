import type { VercelRequest, VercelResponse } from "@vercel/node";
import { DEFERRED_BODY, deferToQStash } from "../../../../packages/core/src/queue/qstash.js";
import { handleReportsCron } from "../../../../packages/core/src/reports/cron.js";

/**
 * Vercel cron (vercel.json > crons): weekly report emails and SEO alerts.
 * Vercel calls it with `Authorization: Bearer <CRON_SECRET>`; anything else is refused.
 */
export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (deferToQStash(req.url)) {
    res.status(200).json(DEFERRED_BODY);
    return;
  }
  await handleReportsCron(req, res);
}
