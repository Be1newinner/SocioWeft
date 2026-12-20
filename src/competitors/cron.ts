import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { DashboardConfig } from "../external/config.js";
import type { ExternalStore } from "../external/store.js";
import { runDailySnapshots, type ClientFor } from "./job.js";
import { CompetitorStore } from "./store.js";

/**
 * The daily competitor snapshot, called by Vercel Cron (vercel.json) with
 * `Authorization: Bearer <CRON_SECRET>`. Without CRON_SECRET set, it refuses
 * every call, so nobody else can make the server spend its Graph calls.
 */

/** Seconds the run may start new work for; the function itself may run 60. */
const BUDGET_MS = 45_000;

export function cronAuthorized(secret: string | undefined, header: string | string[] | undefined): boolean {
  if (!secret || secret.length < 16 || typeof header !== "string") return false;
  const want = Buffer.from(`Bearer ${secret}`);
  const got = Buffer.from(header);
  return got.length === want.length && timingSafeEqual(got, want);
}

export async function handleCompetitorCron(
  req: IncomingMessage,
  res: ServerResponse,
  d: { store: ExternalStore; config: DashboardConfig },
  opts: { secret?: string; clientFor?: ClientFor; now?: () => number } = {},
): Promise<void> {
  const json = (status: number, body: unknown): void => {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(body));
  };
  const secret = opts.secret ?? process.env.CRON_SECRET?.trim();
  if (!secret) return json(503, { error: "CRON_SECRET isn't set, so the competitor snapshot job can't run." });
  if (!cronAuthorized(secret, req.headers.authorization)) return json(401, { error: "Unauthorized" });
  if (req.method !== "GET" && req.method !== "POST") return json(405, { error: "Method not allowed" });
  const now = opts.now ?? Date.now;
  try {
    const summary = await runDailySnapshots({
      external: d.store,
      competitors: new CompetitorStore(d.store.parts().db),
      meta: d.config.meta,
      deadline: now() + BUDGET_MS,
      clientFor: opts.clientFor,
      clock: now,
    });
    return json(200, summary);
  } catch (e) {
    console.error("Competitor snapshots failed:", e);
    return json(500, { error: "The competitor snapshot job failed." });
  }
}
