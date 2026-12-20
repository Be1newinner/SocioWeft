import { handleAutomationCron, readAutomationConfig } from "../src/automation/webhook.js";
import { deps } from "../src/handler.js";

/**
 * Vercel function at /api/automation-cron: runs due follow-ups and comments
 * queued by the hourly limit. Call it every few minutes with
 * `Authorization: Bearer <CRON_SECRET>` (Vercel Cron sends that header itself).
 */
export async function GET(request: Request): Promise<Response> {
  let d;
  try {
    d = deps();
  } catch (e) {
    console.error(e);
    return new Response("Not configured", { status: 500 });
  }
  const out = await handleAutomationCron(request.headers.get("authorization") ?? undefined, { store: d.store, config: d.config, automation: readAutomationConfig() });
  return new Response(out.body, { status: out.status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
}
