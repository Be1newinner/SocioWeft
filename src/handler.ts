import type { IncomingMessage, ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { accountToolConfig, instagramDeps } from "./external/accountEnv.js";
import { openStore, readDashboardConfig, type DashboardConfig } from "./external/config.js";
import { openMailer, type Mailer } from "./external/mail.js";
import type { ExternalStore } from "./external/store.js";
import { StoreGate } from "./gate.js";
import { defaultHttp } from "./seo/http.js";
import { buildServer } from "./tools.js";

let cached: { store: ExternalStore; config: DashboardConfig; mailer: Mailer | null } | undefined;

/** The store, settings and mailer, once per warm function. */
export function deps(): { store: ExternalStore; config: DashboardConfig; mailer: Mailer | null } {
  cached ??= { store: openStore(), config: readDashboardConfig(), mailer: openMailer() };
  return cached;
}

/** Tests hand in their own store (an in-memory Postgres and Redis). */
export function setDepsForTests(d: { store: ExternalStore; config: DashboardConfig; mailer: Mailer | null }): void {
  cached = d;
}

const unauthorized = { "www-authenticate": 'Bearer realm="shipsar-external-mcp"' };

function json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(body));
}

/**
 * A connector token made on the settings page, as `Authorization: Bearer
 * <token>` (Claude Code) or `?key=<token>` (Claude's connector screen takes
 * only a URL).
 */
export function presentedToken(req: Pick<IncomingMessage, "headers" | "url">): string | null {
  const header = req.headers.authorization;
  if (typeof header === "string" && header.startsWith("Bearer ")) return header.slice(7).trim() || null;
  return new URL(req.url ?? "/", "http://localhost").searchParams.get("key")?.trim() || null;
}

/**
 * One MCP request, stateless: a fresh server and transport per request, so it
 * runs the same on a Vercel function and on a long-lived Node process. The
 * token is checked against the external MCP's own store on every request and
 * names the account; the tools then run on that account's connections, and
 * the gate checks the account's switch on every tool call.
 */
export async function handleMcp(req: IncomingMessage, res: ServerResponse, body?: unknown): Promise<void> {
  let d;
  try {
    d = deps();
  } catch (e) {
    console.error(e);
    return json(res, 500, { error: "Server is not configured. See mcp-server/README.md." });
  }
  const token = presentedToken(req);
  if (!token) return json(res, 401, { error: "Unauthorized" }, unauthorized);
  let caller;
  try {
    caller = await d.store.checkToken(token);
  } catch (e) {
    console.error("Token check failed:", e);
    return json(res, 503, { error: "Could not check the token." });
  }
  if (!caller) return json(res, 401, { error: "Unauthorized" }, unauthorized);
  if (req.method !== "POST") {
    return json(res, 405, { jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed. This server is stateless: POST only." }, id: null }, { allow: "POST" });
  }

  // This account's own connections, never anyone else's or the server's.
  const connections = await d.store.connections(caller.accountId);
  const tools = accountToolConfig(connections, d.config.google);
  const notReady = connections.site ? null : "Set this account's website first, on the external MCP's settings page (Your website).";
  const gate = new StoreGate(d.store, caller.accountId, caller.name, notReady);
  const http = defaultHttp();
  const server = buildServer({ gate, google: tools.google, seo: { config: tools.seo, http }, dataforseo: { config: tools.dataforseo, http }, instagram: instagramDeps(connections, d.config.meta) });
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on("close", () => {
    void transport.close();
    void server.close();
  });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  } catch (e) {
    console.error("MCP request failed:", e);
    if (!res.headersSent) json(res, 500, { jsonrpc: "2.0", error: { code: -32603, message: "Internal server error" }, id: null });
  }
}
