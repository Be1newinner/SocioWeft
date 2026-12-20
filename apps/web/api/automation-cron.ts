import { handleAutomationCron, readAutomationConfig } from "../../../packages/core/src/automation/webhook.js";
import { deps } from "../../../packages/core/src/handler.js";
import { DEFERRED_BODY, deferToQStash } from "../../../packages/core/src/queue/qstash.js";

/**
 * Vercel function at /api/automation-cron: runs due follow-ups and comments
 * queued by the hourly limit. Call it every few minutes with
 * `Authorization: Bearer <CRON_SECRET>` (Vercel Cron sends that header itself).
 */
export async function GET(request: Request): Promise<Response> {
  if (deferToQStash(request.url)) return new Response(JSON.stringify(DEFERRED_BODY), { status: 200, headers: { "content-type": "application/json", "cache-control": "no-store" } });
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
