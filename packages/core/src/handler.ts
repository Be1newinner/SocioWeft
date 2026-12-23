import type { IncomingMessage, ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CompetitorStore } from "./competitors/store.js";
import { AiVisibilityStore } from "./aivis/store.js";
import { accountToolConfig, instagramDeps } from "./external/accountEnv.js";
import { facebookDeps } from "./facebook/pages.js";
import { openStore, readDashboardConfig, type DashboardConfig } from "./external/config.js";
import { openMailer, type Mailer } from "./external/mail.js";
import { ACCESS_PREFIX, type ExternalStore } from "./external/store.js";
import { resourceMetadataUrl, resourceUrl } from "./oauth/server.js";
import { StoreGate } from "./gate.js";
import { defaultHttp } from "./seo/http.js";
import { BioStore } from "./linkbio/store.js";
import { gbpClientFor } from "./gbp/api.js";
import { RankStore } from "./ranks/store.js";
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

/** The app's own origin: DASHBOARD_URL, else the request's host (local runs). */
function baseOf(config: DashboardConfig, req: IncomingMessage): string {
  if (config.publicUrl) return new URL(config.publicUrl).origin;
  const proto = (req.headers["x-forwarded-proto"] as string | undefined)?.split(",")[0] ?? "http";
  return `${proto}://${req.headers.host ?? "localhost"}`;
}

/** 401 with the pointer MCP clients follow to sign in with OAuth (RFC 9728). */
const unauthorized = (base: string, error?: string) => ({
  "www-authenticate": `Bearer realm="socioweft-mcp", resource_metadata="${resourceMetadataUrl(base)}"${error ? `, error="${error}"` : ""}`,
});

function json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(body));
}

/**
 * A connector token made on the settings page, as `Authorization: Bearer
 * <token>` (Claude Code) or `?key=<token>` (Claude's connector screen takes
 * only a URL).
 */
export function presentedToken(req: Pick<IncomingMessage, "headers" | "url">): string | null {
  return tokenFrom(req)?.token ?? null;
}

/** The token and whether it came in the URL (legacy ?key=, which ends up in logs). */
export function tokenFrom(req: Pick<IncomingMessage, "headers" | "url">): { token: string; inUrl: boolean } | null {
  const header = req.headers.authorization;
  if (typeof header === "string" && /^Bearer /i.test(header)) {
    const token = header.slice(7).trim();
    return token ? { token, inUrl: false } : null;
  }
  const key = new URL(req.url ?? "/", "http://localhost").searchParams.get("key")?.trim();
  return key ? { token: key, inUrl: true } : null;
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
  const base = baseOf(d.config, req);
  const presented = tokenFrom(req);
  if (!presented) return json(res, 401, { error: "Unauthorized" }, unauthorized(base));
  const { token, inUrl } = presented;
  let caller: { accountId: string; name: string } | null = null;
  try {
    if (token.startsWith(ACCESS_PREFIX)) {
      // OAuth access tokens: header only, and only for this server's /mcp.
      const t = inUrl ? null : await d.store.checkAccessToken(token);
      caller = t && t.resource === resourceUrl(base) ? { accountId: t.accountId, name: t.name } : null;
    } else if (!inUrl || d.config.allowUrlTokens !== false) {
      caller = await d.store.checkToken(token);
    }
  } catch (e) {
    console.error("Token check failed:", e);
    return json(res, 503, { error: "Could not check the token." });
  }
  if (!caller) return json(res, 401, { error: "invalid_token", error_description: "Missing, expired or revoked token. Connect again." }, unauthorized(base, "invalid_token"));
  if (req.method !== "POST") {
    return json(res, 405, { jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed. This server is stateless: POST only." }, id: null }, { allow: "POST" });
  }

  // This account's own connections, never anyone else's or the server's.
  const connections = await d.store.connections(caller.accountId);
  const tools = accountToolConfig(connections, d.config.google);
  const notReady = connections.site ? null : "Set this account's website first, on the external MCP's settings page (Your website).";
  const gate = new StoreGate(d.store, caller.accountId, caller.name, notReady);
  const http = defaultHttp();
  const server = buildServer({ gate, google: tools.google, seo: { config: tools.seo, http }, dataforseo: { config: tools.dataforseo, http }, instagram: instagramDeps(connections, d.config.meta), facebook: facebookDeps(connections, d.config.metaPages ?? null), linkedin: { store: d.store, accountId: caller.accountId, app: d.config.linkedin, connection: connections.linkedin }, competitors: { store: new CompetitorStore(d.store), accountId: caller.accountId },
    aiVisibility: { store: new AiVisibilityStore(d.store), external: d.store, accountId: caller.accountId, http },
    bio: { store: new BioStore(d.store), accountId: caller.accountId, origin: base },
    ranks: { store: new RankStore(d.store), accountId: caller.accountId },
    gbp: {
      client: gbpClientFor(connections.gbp, d.config) ?? undefined,
      location: connections.gbp?.location,
      locationsProblem: connections.gbp?.locationsProblem,
      locationTitle: connections.gbp?.locations.find((l) => l.name === connections.gbp?.location)?.title,
      locations: connections.gbp?.locations,
      problem: connections.gbp && !d.config.google ? "Business Profile needs the app's Google sign-in (GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET) on this server." : undefined,
    },
  });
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
