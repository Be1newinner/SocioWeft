import type { VercelRequest, VercelResponse } from "@vercel/node";
import { DEFERRED_BODY, deferToQStash } from "../../../../packages/core/src/queue/qstash.js";
import { handleDailyCron } from "../../../../packages/core/src/dailyCron.js";

/**
 * Vercel cron (vercel.json, once a day): the rank tracker's checks and the
 * monthly client report emails. Vercel sends `Authorization: Bearer <CRON_SECRET>`;
 * anything else is refused.
 */
export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (deferToQStash(req.url)) {
    res.status(200).json(DEFERRED_BODY);
    return;
  }
  await handleDailyCron(req, res);
}
