import { cronAuthorized as authorized, cronRefusal } from "../cronAuth.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { ExternalStore } from "../external/store.js";
import { defaultHttp, type SeoHttp } from "../seo/http.js";
import { runAiVisibility } from "./job.js";
import { AiVisibilityStore } from "./store.js";

/**
 * The daily AI visibility job, called by Vercel Cron (vercel.json) with
 * `Authorization: Bearer <CRON_SECRET>`. Without CRON_SECRET it refuses every
 * call, so nobody else can make accounts spend their DataForSEO balance.
 * Calling it more often is safe: each account is checked at most once a day,
 * and extra calls only fetch answers sooner (free).
 */

/** Milliseconds the run may start new work for; the function itself may run 60 seconds. */
const BUDGET_MS = 45_000;

export function cronAuthorized(secret: string | undefined, header: string | string[] | undefined): boolean {
  return authorized(secret, header);
}

export async function handleAiVisibilityCron(
  req: IncomingMessage,
  res: ServerResponse,
  d: { store: ExternalStore },
  opts: { secret?: string; http?: SeoHttp; now?: () => number } = {},
): Promise<void> {
  const json = (status: number, body: unknown): void => {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(body));
  };
  const secret = opts.secret ?? process.env.CRON_SECRET?.trim();
  const refused = cronRefusal(secret, req.headers.authorization, "AI visibility job");
  if (refused) return json(refused.status, { error: refused.error });
  if (req.method !== "GET" && req.method !== "POST") return json(405, { error: "Method not allowed" });
  const now = opts.now ?? Date.now;
  try {
    const summary = await runAiVisibility({
      external: d.store,
      store: new AiVisibilityStore(d.store, () => new Date(now())),
      http: opts.http ?? defaultHttp(),
      deadline: now() + BUDGET_MS,
      clock: now,
    });
    return json(200, summary);
  } catch (e) {
    console.error("AI visibility job failed:", e);
    return json(500, { error: "The AI visibility job failed." });
  }
}
