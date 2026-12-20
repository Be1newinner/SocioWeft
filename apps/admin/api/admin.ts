import type { VercelRequest, VercelResponse } from "@vercel/node";
import { openStore, readDashboardConfig } from "../../../packages/core/src/external/config.js";
import type { ExternalStore } from "../../../packages/core/src/external/store.js";
import type { Form } from "../../../packages/core/src/dashboard/handler.js";
import { handleAdminApp } from "../src/app.js";

/**
 * Vercel function for every page of the admin app (vercel.json passes the
 * page as ?route=). It opens the same database and Redis as the main app; it
 * never reads connections, so it needs no ENCRYPTION_KEY.
 */
let store: ExternalStore | undefined;

export default async function handler(req: VercelRequest, res: VercelResponse) {
  try {
    store ??= openStore(process.env, { connections: false });
  } catch (e) {
    console.error(e);
    res.status(500).send("The admin app isn't configured: set EXTERNAL_DATABASE_URL, EXTERNAL_REDIS_REST_URL and EXTERNAL_REDIS_REST_TOKEN (see apps/admin/.env.sample).");
    return;
  }
  // Vercel parses url-encoded forms into an object (a repeated field becomes an array).
  const form = req.method === "POST" && req.body && typeof req.body === "object" ? (req.body as Form) : undefined;
  await handleAdminApp(req, res, form, { store, config: readDashboardConfig() });
}
