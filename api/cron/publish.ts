import type { VercelRequest, VercelResponse } from "@vercel/node";
import { handlePublishCron } from "../../src/automation/publishCron.js";

/**
 * Vercel cron (vercel.json, every 5 minutes): publishes the Instagram posts
 * whose time has come. Vercel sends `Authorization: Bearer <CRON_SECRET>`;
 * anything else is refused.
 */
export default async function handler(req: VercelRequest, res: VercelResponse) {
  await handlePublishCron(req, res);
}
