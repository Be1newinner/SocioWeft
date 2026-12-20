import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { deps } from "../handler.js";
import { runDue, type JobDeps } from "./run.js";

/** Seconds the cron function may run (vercel.json > functions > api/cron/reports.ts). */
export const CRON_MAX_SECONDS = 300;
/** Stop starting new accounts this long before the function is cut off. */
const MARGIN_MS = 75_000;

/** True when the request carries `Authorization: Bearer <CRON_SECRET>` (compared in constant time). */
export function cronAuthorized(req: Pick<IncomingMessage, "headers">, secret: string | undefined): boolean {
  const s = secret?.trim();
  if (!s || s.length < 16) return false;
  const header = req.headers.authorization;
  if (typeof header !== "string" || !/^Bearer /i.test(header)) return false;
  const digest = (v: string) => createHash("sha256").update(v).digest();
  return timingSafeEqual(digest(header.slice(7).trim()), digest(s));
}

function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(body));
}

export async function handleReportsCron(req: IncomingMessage, res: ServerResponse, d?: JobDeps, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  if (!env.CRON_SECRET?.trim()) return json(res, 503, { error: "CRON_SECRET isn't set on this server, so the reports job is off." });
  if (!cronAuthorized(req, env.CRON_SECRET)) return json(res, 401, { error: "Unauthorized" });
  if (req.method !== "GET" && req.method !== "POST") return json(res, 405, { error: "Use GET or POST." });
  let jobDeps: JobDeps;
  try {
    jobDeps = d ?? deps();
  } catch (e) {
    console.error(e);
    return json(res, 500, { error: "The server isn't configured." });
  }
  // One run at a time: a second call while one is going (a retry, a manual run) does nothing.
  if (!(await jobDeps.store.underLimit("cron:reports", 1, CRON_MAX_SECONDS))) return json(res, 409, { error: "A run is already going." });
  try {
    const summary = await runDue(jobDeps, CRON_MAX_SECONDS * 1000 - MARGIN_MS);
    return json(res, 200, summary);
  } catch (e) {
    console.error("[reports cron]", e);
    return json(res, 500, { error: "The run failed; see the function logs." });
  }
}
