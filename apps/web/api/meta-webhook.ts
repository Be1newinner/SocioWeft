import { waitUntil } from "@vercel/functions";
import { handleMetaWebhook, readAutomationConfig } from "../../../packages/core/src/automation/webhook.js";
import { deps } from "../../../packages/core/src/handler.js";

/**
 * Vercel function at /api/meta-webhook: Meta's webhook for Instagram
 * (comments, Live comments, messages, button taps). A Web-standard handler,
 * so the raw body is read as sent and its X-Hub-Signature-256 can be checked.
 * The reply goes at once; the rules run after it (waitUntil).
 */
async function handle(request: Request): Promise<Response> {
  let d;
  try {
    d = deps();
  } catch (e) {
    console.error(e);
    return new Response("Not configured", { status: 500 });
  }
  const headers: Record<string, string> = {};
  request.headers.forEach((v, k) => (headers[k] = v));
  const out = await handleMetaWebhook(
    { method: request.method, url: request.url, headers, rawBody: request.method === "POST" ? await request.text() : "" },
    { store: d.store, config: d.config, automation: readAutomationConfig() },
  );
  if (out.work) waitUntil(out.work);
  return new Response(out.body, { status: out.status, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" } });
}

export const GET = handle;
export const POST = handle;
