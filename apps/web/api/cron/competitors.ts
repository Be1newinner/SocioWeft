import type { VercelRequest, VercelResponse } from "@vercel/node";
import { DEFERRED_BODY, deferToQStash } from "../../../../packages/core/src/queue/qstash.js";
import { handleCompetitorCron } from "../../../../packages/core/src/competitors/cron.js";
import { deps } from "../../../../packages/core/src/handler.js";

/** Vercel Cron at /api/cron/competitors (see vercel.json): each tracked competitor's daily snapshot. */
export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (deferToQStash(req.url)) {
    res.status(200).json(DEFERRED_BODY);
    return;
  }
  let d;
  try {
    d = deps();
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "The external MCP isn't configured." });
    return;
  }
  await handleCompetitorCron(req, res, d);
}
