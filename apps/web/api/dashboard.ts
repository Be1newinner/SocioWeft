import type { VercelRequest, VercelResponse } from "@vercel/node";
import { handleDashboard, type Form } from "../../../packages/core/src/dashboard/handler.js";
import { deps } from "../../../packages/core/src/handler.js";

/**
 * Vercel function for the web app (/, /login, /signup and the rest; see
 * vercel.json's rewrite, which passes the page as ?route=).
 */
export default async function handler(req: VercelRequest, res: VercelResponse) {
  let d;
  try {
    d = deps();
  } catch (e) {
    console.error(e);
    res.status(500).send("The external MCP isn't configured: set EXTERNAL_REDIS_REST_URL, EXTERNAL_REDIS_REST_TOKEN and ENCRYPTION_KEY (see mcp-server/README.md).");
    return;
  }
  // Vercel parses url-encoded forms into an object (a repeated field becomes an array).
  const form = req.method === "POST" && req.body && typeof req.body === "object" ? (req.body as Form) : undefined;
  await handleDashboard(req, res, form, { store: d.store, config: d.config, mailer: d.mailer });
}
