import type { VercelRequest, VercelResponse } from "@vercel/node";
import { DEFERRED_BODY, deferToQStash } from "../../../../packages/core/src/queue/qstash.js";
import { handlePublishCron } from "../../../../packages/core/src/automation/publishCron.js";

/**
 * Vercel cron (vercel.json, every 5 minutes): publishes the Instagram posts
 * whose time has come. Vercel sends `Authorization: Bearer <CRON_SECRET>`;
 * anything else is refused.
 */
export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (deferToQStash(req.url)) {
    res.status(200).json(DEFERRED_BODY);
    return;
  }
  await handlePublishCron(req, res);
}
