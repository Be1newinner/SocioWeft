import type { VercelRequest, VercelResponse } from "@vercel/node";
import { handleDailyCron } from "../../src/dailyCron.js";

/**
 * Vercel cron (vercel.json, once a day): the rank tracker's checks and the
 * monthly client report emails. Vercel sends `Authorization: Bearer <CRON_SECRET>`;
 * anything else is refused.
 */
export default async function handler(req: VercelRequest, res: VercelResponse) {
  await handleDailyCron(req, res);
}
