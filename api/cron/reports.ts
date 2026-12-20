import type { VercelRequest, VercelResponse } from "@vercel/node";
import { handleReportsCron } from "../../src/reports/cron.js";

/**
 * Vercel cron (vercel.json > crons): weekly report emails and SEO alerts.
 * Vercel calls it with `Authorization: Bearer <CRON_SECRET>`; anything else is refused.
 */
export default async function handler(req: VercelRequest, res: VercelResponse) {
  await handleReportsCron(req, res);
}
