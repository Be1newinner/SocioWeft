import type { VercelRequest, VercelResponse } from "@vercel/node";
import { handleAiVisibilityCron } from "../../src/aivis/cron.js";
import { deps } from "../../src/handler.js";

/** Vercel Cron at /api/cron/ai-visibility (see vercel.json): scores yesterday's AI answers and queues today's checks. */
export default async function handler(req: VercelRequest, res: VercelResponse) {
  let d;
  try {
    d = deps();
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "The external MCP isn't configured." });
    return;
  }
  await handleAiVisibilityCron(req, res, d);
}
