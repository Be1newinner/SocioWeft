import type { IncomingMessage, ServerResponse } from "node:http";
import { cronAuthorized as authorized, cronRefusal } from "../cronAuth.js";
import { deps } from "../handler.js";
import { runPublisher } from "./publisher.js";
import { ScheduleInboxStore } from "./scheduleInboxStore.js";

/** True when the request carries `Authorization: Bearer <CRON_SECRET>` (what Vercel's cron sends). */
export function cronAuthorized(req: Pick<IncomingMessage, "headers">, secret = process.env.CRON_SECRET?.trim()): boolean {
  return authorized(secret, req.headers.authorization);
}

/** The publishing job: steps every scheduled post that is due (or due soon enough to prepare). */
export async function handlePublishCron(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const send = (status: number, body: unknown): void => void res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(body));
  const refused = cronRefusal(process.env.CRON_SECRET?.trim(), req.headers.authorization, "publishing job");
  if (refused) return send(refused.status, { error: refused.error });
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
