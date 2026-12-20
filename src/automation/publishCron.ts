import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { deps } from "../handler.js";
import { runPublisher } from "./publisher.js";
import { ScheduleInboxStore } from "./scheduleInboxStore.js";

/** True when the request carries `Authorization: Bearer <CRON_SECRET>` (what Vercel's cron sends). */
export function cronAuthorized(req: Pick<IncomingMessage, "headers">, secret = process.env.CRON_SECRET?.trim()): boolean {
  if (!secret || secret.length < 16) return false;
  const got = Buffer.from(String(req.headers.authorization ?? ""));
  const want = Buffer.from(`Bearer ${secret}`);
  return got.length === want.length && timingSafeEqual(got, want);
}

/** The publishing job: steps every scheduled post that is due (or due soon enough to prepare). */
export async function handlePublishCron(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const send = (status: number, body: unknown): void => void res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(body));
  if (!process.env.CRON_SECRET?.trim()) return send(503, { error: "CRON_SECRET isn't set (16+ characters), so the publishing job can't run." });
  if (!cronAuthorized(req)) return send(401, { error: "Unauthorized" });
  let d;
  try {
    d = deps();
  } catch (e) {
    console.error(e);
    return send(500, { error: "The external MCP isn't configured." });
  }
  try {
    const counts = await runPublisher({ automation: new ScheduleInboxStore(d.store), store: d.store, meta: d.config.meta });
    return send(200, { ok: true, ...counts });
  } catch (e) {
    console.error("Publishing job failed:", e);
    return send(500, { error: "The publishing job failed; see the function logs." });
  }
}
