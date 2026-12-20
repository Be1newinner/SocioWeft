import { createServer } from "node:http";
import { handleAutomationCron, handleMetaWebhook, readAutomationConfig } from "../../packages/core/src/automation/webhook.js";
import { handleCompetitorCron } from "../../packages/core/src/competitors/cron.js";
import { handleAiVisibilityCron } from "../../packages/core/src/aivis/cron.js";
import { handleDashboard, type Form } from "../../packages/core/src/dashboard/handler.js";
import { handleDailyCron } from "../../packages/core/src/dailyCron.js";
import { deps, handleMcp } from "../../packages/core/src/handler.js";

/**
 * Runs the external MCP and its settings page as a plain Node server, for
 * local testing or a VPS behind an HTTPS reverse proxy. Listens on 127.0.0.1.
 */
const port = Number(process.env.PORT) || 3333;

async function readBody(req: import("node:http").IncomingMessage): Promise<string | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > 4_000_000) return null;
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

createServer(async (req, res) => {
  const path = new URL(req.url ?? "/", "http://localhost").pathname;
  if (path === "/health") return void res.writeHead(200, { "content-type": "text/plain" }).end("ok");
  const raw = req.method === "POST" ? await readBody(req) : "";
  if (raw === null) return void res.writeHead(413).end();

  if (path === "/api/cron/daily") return handleDailyCron(req, res);
  if (path === "/api/cron/competitors") return handleCompetitorCron(req, res, deps());
  if (path === "/api/cron/ai-visibility") return handleAiVisibilityCron(req, res, deps());
  if (path === "/api/meta-webhook" || path === "/api/automation-cron") {
    const d = deps();
    const d2 = { store: d.store, config: d.config, automation: readAutomationConfig() };
    const out =
      path === "/api/meta-webhook"
        ? await handleMetaWebhook({ method: req.method ?? "GET", url: req.url ?? "/", headers: req.headers, rawBody: raw }, d2)
        : await handleAutomationCron(req.headers.authorization, d2);
    res.writeHead(out.status, { "content-type": "text/plain; charset=utf-8" }).end(out.body);
    await out.work;
    return;
  }
  if (path === "/mcp" || path === "/api/mcp") {
    let body: unknown;
    if (req.method === "POST") {
      try {
        body = JSON.parse(raw);
      } catch {
        return void res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: "Body must be JSON" }));
      }
    }
    return handleMcp(req, res, body);
  }
  let form: Form | undefined;
  if (req.method === "POST" && String(req.headers["content-type"] ?? "").includes("application/json")) {
    try {
      form = JSON.parse(raw) as Form; // OAuth client registration
    } catch {
      return void res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: "invalid_request", error_description: "Body must be JSON" }));
    }
  } else if (req.method === "POST") {
    form = {};
    for (const [k, v] of new URLSearchParams(raw)) {
      const had = form[k];
      form[k] = had === undefined ? v : Array.isArray(had) ? [...had, v] : [had, v];
    }
  }
  const d = deps();
  await handleDashboard(req, res, form, { store: d.store, config: d.config, mailer: d.mailer });
}).listen(port, "127.0.0.1", () => console.log(`SocioWeft: http://127.0.0.1:${port}/ (settings) and http://127.0.0.1:${port}/mcp`));
