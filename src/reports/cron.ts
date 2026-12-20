import type { IncomingMessage, ServerResponse } from "node:http";
import { cronAuthorized as authorized, cronRefusal } from "../cronAuth.js";
import { deps } from "../handler.js";
import { runDue, type JobDeps } from "./run.js";

/** Seconds the cron function may run (vercel.json > functions > api/cron/reports.ts). */
export const CRON_MAX_SECONDS = 300;
/** Stop starting new accounts this long before the function is cut off. */
const MARGIN_MS = 75_000;

/** True when the request carries `Authorization: Bearer <CRON_SECRET>` (compared in constant time). */
export function cronAuthorized(req: Pick<IncomingMessage, "headers">, secret: string | undefined): boolean {
  return authorized(secret?.trim(), req.headers.authorization);
}

function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(body));
}

export async function handleReportsCron(req: IncomingMessage, res: ServerResponse, d?: JobDeps, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const refused = cronRefusal(env.CRON_SECRET?.trim(), req.headers.authorization, "reports job");
  if (refused) return json(res, refused.status, { error: refused.error });
  if (req.method !== "GET" && req.method !== "POST") return json(res, 405, { error: "Use GET or POST." });
  let jobDeps: JobDeps;
  try {
    jobDeps = d ?? deps();
  } catch (e) {
    console.error(e);
    return json(res, 500, { error: "The server isn't configured." });
  }
  // One run at a time: a second call while one is going (a retry, a manual run) does nothing.
  // SET NX EX: the lock always expires, even if this run dies, and is freed when the run ends.
  const lock = await jobDeps.store.takeLock("cron:reports", CRON_MAX_SECONDS);
  if (!lock) return json(res, 409, { error: "A run is already going." });
  try {
    const summary = await runDue(jobDeps, CRON_MAX_SECONDS * 1000 - MARGIN_MS);
    return json(res, 200, summary);
  } catch (e) {
    console.error("[reports cron]", e);
    return json(res, 500, { error: "The run failed; see the function logs." });
  } finally {
    await jobDeps.store.releaseLock("cron:reports", lock).catch((e) => console.error("[reports cron] couldn't free the lock:", e));
  }
}
