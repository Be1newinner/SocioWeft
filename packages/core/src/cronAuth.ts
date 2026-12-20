import { createHash, timingSafeEqual } from "node:crypto";

/**
 * One check for every scheduled job (/api/cron/*, /api/automation-cron): the
 * caller must send `Authorization: Bearer <CRON_SECRET>`, and CRON_SECRET
 * must be set and at least 16 characters. Without it every call is refused,
 * so nobody else can make the server spend its API quotas or send messages.
 */

export const MIN_CRON_SECRET = 16;

/** Constant time, whatever the lengths (both sides are hashed first). */
function same(a: string, b: string): boolean {
  return timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());
}

/** True when the header carries the secret, and the secret is long enough to mean something. */
export function cronAuthorized(secret: string | null | undefined, header: string | string[] | null | undefined): boolean {
  if (!secret || secret.length < MIN_CRON_SECRET || typeof header !== "string") return false;
  return same(header, `Bearer ${secret}`);
}

/** null when the call may run; otherwise the status and message to answer with. */
export function cronRefusal(secret: string | null | undefined, header: string | string[] | null | undefined, job: string): { status: number; error: string } | null {
  if (!secret) return { status: 503, error: `CRON_SECRET isn't set, so the ${job} can't run.` };
  if (secret.length < MIN_CRON_SECRET) return { status: 503, error: `CRON_SECRET is shorter than ${MIN_CRON_SECRET} characters, so the ${job} can't run. Set a longer one (openssl rand -hex 32).` };
  return cronAuthorized(secret, header) ? null : { status: 401, error: "Unauthorized" };
}
