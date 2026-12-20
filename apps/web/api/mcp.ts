import type { VercelRequest, VercelResponse } from "@vercel/node";
import { handleMcp } from "../../../packages/core/src/handler.js";

/** Vercel function at /api/mcp (and /mcp, see vercel.json): the external MCP. */
export default async function handler(req: VercelRequest, res: VercelResponse) {
  await handleMcp(req, res, req.method === "POST" ? req.body : undefined);
}
