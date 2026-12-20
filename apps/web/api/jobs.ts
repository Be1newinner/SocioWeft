import { timingSafeEqual } from "node:crypto";
import { deps } from "../../../packages/core/src/handler.js";
import { runJob } from "../../../packages/core/src/queue/jobs.js";
import { parseJobMessage, QStashQueue, readQueueConfig, verifyQStashSignature } from "../../../packages/core/src/queue/qstash.js";

/**
 * POST /api/jobs: every scheduled and queued job, sent by Upstash QStash
 * (schedules made by scripts/qstash-setup.ts). The body names the job, e.g.
 * {"job":"tick"} or {"job":"daily","accountId":"…","part":1}.
 *
 * Accepted when the Upstash-Signature header is valid for this URL and body
 * (and not seen before), or, for manual runs, with
 * `Authorization: Bearer <CRON_SECRET>`.
 */
export async function POST(request: Request): Promise<Response> {
  const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
  const raw = await request.text();
  if (raw.length > 10_000) return reply(413, { error: "Body too large." });
  const cfg = readQueueConfig();
  const signature = request.headers.get("upstash-signature");

  let d;
  try {
    d = deps();
  } catch (e) {
    console.error(e);
    return reply(500, { error: "The external MCP isn't configured." });
  }

  let allowed = false;
  if (signature && cfg) {
    allowed = await verifyQStashSignature(cfg, signature, raw);
    // A signature stays valid for a few minutes: refuse one already used (a replay).
    if (allowed && !(await d.store.firstSeen("qstash-sig", signature, 330))) return reply(200, { skipped: "Already received." });
  } else {
    allowed = bearerOk(request.headers.get("authorization"), process.env.CRON_SECRET?.trim());
  }
  if (!allowed) return reply(401, { error: "Unauthorized" });

  const msg = parseJobMessage(raw);
  if (!msg) return reply(400, { error: "Unknown job." });
  try {
    const out = await runJob(msg, { ...d, queue: cfg ? new QStashQueue(cfg) : null });
    return reply(200, out);
  } catch (e) {
    console.error(`Job ${msg.job} failed:`, e);
    // 500 makes QStash retry; every job only does what is still due, so a retry is safe.
    return reply(500, { error: "The job failed; see the function logs." });
  }
}

function bearerOk(header: string | null, secret: string | undefined): boolean {
  if (!secret || secret.length < 16 || !header) return false;
  const got = Buffer.from(header);
  const want = Buffer.from(`Bearer ${secret}`);
  return got.length === want.length && timingSafeEqual(got, want);
}
