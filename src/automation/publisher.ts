import type { ExternalStore } from "../external/store.js";
import { GraphClient, GraphError, type MetaApp } from "../instagram/graph.js";
import type { ScheduleInboxStore, MediaItem, NewPost, PostKind, ScheduledPost } from "./scheduleInboxStore.js";
import { openMediaStorage, type MediaStorage } from "../media/storage.js";

/**
 * The post scheduler: checks a post before it is queued, and publishes queued
 * posts through Instagram's content publishing API when their time comes.
 *
 * Publishing is a small state machine run by a cron (api/cron/publish.ts)
 * every few minutes, so no run has to wait for Instagram:
 *   queued      → make the media container(s), starting up to PREPARE_SECONDS
 *                 early so a reel is processed by its time;
 *   processing  → wait until Instagram says the container is FINISHED, then,
 *                 once the post is due and under the 24-hour publishing
 *                 limit, publish it;
 *   published / failed.
 * Media must be at public https URLs: Instagram downloads them itself.
 */

/** How early a container is made, so videos are processed by the post's time. */
export const PREPARE_SECONDS = 20 * 60;
/** Failed calls before a post is marked failed. */
export const MAX_ATTEMPTS = 3;

export const CAPTION_MAX = 2200;
export const HASHTAG_MAX = 30;
export const MENTION_MAX = 20;

/** Time zones offered on the form; any IANA name is accepted. */
export const TIME_ZONES = [
  "Asia/Kolkata",
  "UTC",
  "Asia/Dubai",
  "Asia/Singapore",
  "Asia/Tokyo",
  "Australia/Sydney",
  "Europe/London",
  "Europe/Berlin",
  "America/New_York",
  "America/Chicago",
  "America/Denver",
  "America/Los_Angeles",
];

export function validTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return /^[A-Za-z_]+(\/[A-Za-z_+-]+){0,2}$/.test(tz) || tz === "UTC";
  } catch {
    return false;
  }
}

/** The zone's offset from UTC, in minutes, at a moment. */
function offsetMinutes(tz: string, at: number): number {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" })
      .formatToParts(new Date(at))
      .map((p) => [p.type, p.value]),
  );
  const asUtc = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour) % 24, Number(parts.minute), Number(parts.second));
  return Math.round((asUtc - Math.floor(at / 1000) * 1000) / 60000);
}

/** "2026-12-24T18:30" on the wall clock of `tz`, as a UTC ISO time; null if it isn't a date and time. */
export function zonedToUtc(local: string, tz: string): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(local.trim());
  if (!m) return null;
  const [y, mo, d, h, mi] = m.slice(1).map(Number);
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59) return null;
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  // Two passes settle the offset around a daylight-saving change.
  let t = guess - offsetMinutes(tz, guess) * 60000;
  t = guess - offsetMinutes(tz, t) * 60000;
  const back = new Date(t);
  if (Number.isNaN(back.getTime())) return null;
  return back.toISOString();
}

/** A UTC time as "YYYY-MM-DDTHH:MM" on the wall clock of `tz` (for datetime-local inputs). */
export function utcToZoned(isoTime: string, tz: string): string {
  const t = Date.parse(isoTime);
  const local = new Date(t + offsetMinutes(tz, t) * 60000);
  return local.toISOString().slice(0, 16);
}

/** True for an https URL on a public host name, which Instagram can download. */
export function publicMediaUrl(input: string): boolean {
  let u: URL;
  try {
    u = new URL(input.trim());
  } catch {
    return false;
  }
  const host = u.hostname.toLowerCase();
  if (u.protocol !== "https:" || u.username || u.password) return false;
  if (!/^([a-z0-9-]+\.)+[a-z]{2,}$/.test(host)) return false;
  if (/(^|\.)(localhost|local|internal|intranet|lan|home|corp|test|invalid|example)$/.test(host)) return false;
  return input.length <= 2000;
}

const VIDEO_EXT = /\.(mp4|mov|m4v)(\?|#|$)/i;
/** A media line from the form: "video: <url>" or "image: <url>", else guessed from the file name. */
export function parseMediaLine(line: string): MediaItem | null {
  const m = /^\s*(?:(image|photo|video|reel)\s*:\s*)?(\S+)\s*$/i.exec(line);
  if (!m) return null;
  const url = m[2];
  if (!publicMediaUrl(url)) return null;
  const said = m[1]?.toLowerCase();
  const type = said ? (said === "video" || said === "reel" ? "video" : "image") : VIDEO_EXT.test(url) ? "video" : "image";
  return { type, url };
}

export interface PostForm {
  kind: string;
  media: string;
  caption: string;
  when: string;
  timeZone: string;
  shareToFeed: boolean;
  /** Publish as soon as possible instead of at `when`. */
  now: boolean;
}

/** Checks a post from the form against Instagram's rules; the post to save, or what's wrong. */
export function checkPost(form: PostForm, ig: { igUserId: string; username: string }, nowMs = Date.now()): { post: NewPost } | { error: string } {
  const kinds: PostKind[] = ["image", "reel", "carousel", "story"];
  const kind = form.kind as PostKind;
  if (!kinds.includes(kind)) return { error: "Pick what to post: a photo, a reel, a carousel or a story." };
  const lines = form.media
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const media: MediaItem[] = [];
  for (const l of lines) {
    const item = parseMediaLine(l);
    if (!item) return { error: `This media address can't be used: ${l.slice(0, 120)}. Each line must be one public https:// link that Instagram can download (no IP addresses or internal names).` };
    media.push(item);
  }
  if (kind === "image") {
    if (media.length !== 1) return { error: "A photo post takes exactly one image link." };
    if (media[0].type !== "image") return { error: "A photo post needs an image (JPEG). For a video, pick Reel." };
  }
  if (kind === "reel") {
    if (media.length !== 1) return { error: "A reel takes exactly one video link." };
    media[0] = { type: "video", url: media[0].url };
  }
  if (kind === "story" && media.length !== 1) return { error: "A story takes exactly one image or video link." };
  if (kind === "carousel" && (media.length < 2 || media.length > 10)) return { error: "A carousel takes 2 to 10 links, one per line." };

  const caption = form.caption.replace(/\r\n/g, "\n").trim();
  if (caption.length > CAPTION_MAX) return { error: `The caption is ${caption.length} characters; Instagram allows ${CAPTION_MAX}.` };
  if ((caption.match(/(^|\s)#[\p{L}\p{N}_]+/gu) ?? []).length > HASHTAG_MAX) return { error: `Instagram allows at most ${HASHTAG_MAX} hashtags in a caption.` };
  if ((caption.match(/(^|\s)@[A-Za-z0-9._]+/g) ?? []).length > MENTION_MAX) return { error: `Instagram allows at most ${MENTION_MAX} @mentions in a caption.` };
  if (kind === "story" && caption) return { error: "Instagram doesn't show captions on stories. Leave the caption empty for a story." };

  const tz = form.timeZone.trim() || "Asia/Kolkata";
  if (!validTimeZone(tz)) return { error: "Pick a time zone from the list." };
  let publishAt: string;
  if (form.now) publishAt = new Date(nowMs).toISOString();
  else {
    const at = zonedToUtc(form.when, tz);
    if (!at) return { error: "Pick the date and time to publish." };
    if (Date.parse(at) < nowMs - 60_000) return { error: "That time has passed. Pick a time in the future, or choose Publish now." };
    if (Date.parse(at) > nowMs + 366 * 86_400_000) return { error: "Posts can be scheduled up to a year ahead." };
    publishAt = at;
  }
  return { post: { igUserId: ig.igUserId, igUsername: ig.username, kind, media, caption, shareToFeed: form.shareToFeed, publishAt, timeZone: tz } };
}

// ---------- Publishing ----------

export interface PublishDeps {
  automation: ScheduleInboxStore;
  store: ExternalStore;
  meta: MetaApp | null;
  /** Builds the Graph client for a token (tests replace it). */
  client?: (token: string) => GraphClient;
  now?: () => number;
  /** Uploaded media (src/media/storage.ts); undefined reads it from the environment, null means none. */
  media?: MediaStorage | null;
}

export type StepResult = "published" | "waiting" | "failed" | "skipped";

const statusOf = async (c: GraphClient, id: string) => {
  const s = await c.get<{ status_code?: string; status?: string }>(`/${id}`, { fields: "status_code,status" });
  return { code: s.status_code ?? "FINISHED", detail: s.status ?? "" };
};

/** Makes the container(s) for a post. Returns the container id, or null while carousel items are still processing. */
async function makeContainer(
  c: GraphClient,
  p: ScheduledPost,
  save: (patch: { children?: string[] | null; containerId?: string | null }) => Promise<void>,
  /** An uploaded file's link becomes one Instagram can download (a signed link for a private bucket). */
  resolve: (url: string) => Promise<string>,
): Promise<string | null> {
  const ig = `/${p.igUserId}`;
  const caption = p.caption || undefined;
  const media = async () => Promise.all(p.media.map(async (m) => ({ ...m, url: await resolve(m.url) })));
  if (p.kind === "image") return (await c.post<{ id: string }>(`${ig}/media`, { image_url: (await media())[0].url, caption })).id;
  if (p.kind === "reel")
    return (await c.post<{ id: string }>(`${ig}/media`, { media_type: "REELS", video_url: (await media())[0].url, caption, share_to_feed: String(p.shareToFeed) })).id;
  if (p.kind === "story") {
    const m = (await media())[0];
    return (await c.post<{ id: string }>(`${ig}/media`, m.type === "video" ? { media_type: "STORIES", video_url: m.url } : { media_type: "STORIES", image_url: m.url })).id;
  }
  // Carousel: one container per item first, then the carousel once every item is ready.
  let children = p.children;
  if (!children?.length) {
    children = [];
    for (const m of await media()) {
      const params = m.type === "video" ? { media_type: "VIDEO", video_url: m.url, is_carousel_item: "true" } : { image_url: m.url, is_carousel_item: "true" };
      children.push((await c.post<{ id: string }>(`${ig}/media`, params)).id);
    }
    await save({ children });
  }
  for (const child of children) {
    const s = await statusOf(c, child);
    if (s.code === "ERROR" || s.code === "EXPIRED") throw new MediaRefused(s.code, s.detail);
    if (s.code !== "FINISHED") return null;
  }
  return (await c.post<{ id: string }>(`${ig}/media`, { media_type: "CAROUSEL", children: children.join(","), caption })).id;
}

class MediaRefused extends Error {
  constructor(
    readonly code: string,
    detail: string,
  ) {
    super(`Instagram couldn't use the media (${code})${detail ? `: ${detail}` : ""}. Check that each link is public, a JPEG photo or an MP4 video, and within Instagram's size and length limits.`);
  }
}

/**
 * Moves one claimed post one step on. Never throws: failures are saved on the
 * post. `force` publishes a processing post as soon as it is ready, whatever
 * its time (Publish now).
 */
export async function stepPost(p: ScheduledPost, deps: PublishDeps): Promise<StepResult> {
  const { automation, store, meta } = deps;
  const now = deps.now ?? Date.now;
  const fail = async (error: string) => {
    await automation.savePost(p.id, { status: "failed", error, note: null });
    await store.log(p.accountId, { who: "scheduler", tool: null, resource: "instagram", target: `scheduled ${p.kind} @${p.igUsername}`, outcome: "failed", params: { post: p.id }, error });
    return "failed" as const;
  };

  const ig = (await store.connections(p.accountId)).instagram;
  if (!ig) return fail("Instagram isn't connected any more. Connect it on the settings page, then press Retry.");
  if (ig.expiresAt && Date.parse(ig.expiresAt) <= now()) return fail("The Instagram sign-in expired (Meta allows about 60 days). Reconnect Instagram on the settings page, then press Retry.");
  if (!ig.accounts.some((a) => a.id === p.igUserId)) return fail(`The connected Instagram sign-in can't reach @${p.igUsername} any more. Reconnect Instagram with that account ticked, then press Retry.`);
  const c = deps.client ? deps.client(ig.token) : new GraphClient(ig.token, meta?.appSecret ?? null);

  try {
    let container = p.containerId;
    if (!container) {
      const storage = deps.media === undefined ? openMediaStorage() : deps.media;
      const owner = p.accountId;
      container = await makeContainer(
        c,
        p,
        (patch) => automation.savePost(p.id, { ...patch, status: "processing", attempts: p.attempts }),
        (url) => (storage ? storage.forInstagram(url, owner) : Promise.resolve(url)),
      );
      if (!container) {
        await automation.savePost(p.id, { status: "processing", note: "Instagram is processing the carousel's videos.", attempts: 0 });
        return "waiting";
      }
      await automation.savePost(p.id, { status: "processing", containerId: container, note: null, attempts: 0 });
      p = { ...p, containerId: container, status: "processing" };
    }

    const s = await statusOf(c, container);
    if (s.code === "PUBLISHED") {
      // Published by an earlier run that stopped before saving.
      await automation.savePost(p.id, { status: "published", publishedAt: new Date(now()).toISOString(), note: null, error: null });
      return "published";
    }
    if (s.code === "EXPIRED") {
      // Containers last 24 hours; make a new one next run.
      await automation.savePost(p.id, { status: "queued", containerId: null, children: null, note: "Instagram's copy of the media expired; it will be fetched again." });
      return "waiting";
    }
    if (s.code === "ERROR") throw new MediaRefused(s.code, s.detail);
    if (s.code !== "FINISHED") {
      await automation.savePost(p.id, { status: "processing", note: "Instagram is processing the media." });
      return "waiting";
    }
    if (Date.parse(p.publishAt) > now()) {
      await automation.savePost(p.id, { status: "processing", note: "Ready. It goes out at its time." });
      return "waiting";
    }

    // Instagram's 24-hour publishing limit (100 posts for most accounts; stories count too).
    const limit = await c
      .get<{ data?: { quota_usage?: number; config?: { quota_total?: number } }[] }>(`/${p.igUserId}/content_publishing_limit`, { fields: "quota_usage,config" })
      .catch(() => ({ data: [] as { quota_usage?: number; config?: { quota_total?: number } }[] }));
    const q = limit.data?.[0];
    if (q && (q.quota_usage ?? 0) >= (q.config?.quota_total ?? 100)) {
      await automation.savePost(p.id, { status: "processing", note: `Waiting: @${p.igUsername} reached Instagram's limit of ${q.config?.quota_total ?? 100} posts in 24 hours.` });
      return "waiting";
    }

    const published = await c.post<{ id: string }>(`/${p.igUserId}/media_publish`, { creation_id: container });
    const link = await c.get<{ permalink?: string }>(`/${published.id}`, { fields: "permalink" }).catch(() => ({ permalink: undefined }));
    await automation.savePost(p.id, { status: "published", mediaId: published.id, permalink: link.permalink ?? null, publishedAt: new Date(now()).toISOString(), note: null, error: null });
    await store.log(p.accountId, { who: "scheduler", tool: null, resource: "instagram", target: `scheduled ${p.kind} @${p.igUsername}`, outcome: "applied", params: { post: p.id, media_id: published.id } });
    return "published";
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (e instanceof MediaRefused) return fail(msg);
    // Rate limits, "media not ready yet" and Meta's own hiccups pass; other refusals
    // (bad media, missing permission, expired sign-in) won't fix themselves.
    const passing = e instanceof GraphError && (e.status >= 500 || [1, 2, 4, 17, 32, 341, 613, 9007].includes(e.code ?? -1));
    if (e instanceof GraphError && !passing && (e.code === 190 || e.status === 400 || e.status === 403)) return fail(msg);
    const attempts = p.attempts + 1;
    if (attempts >= MAX_ATTEMPTS) return fail(msg);
    await automation.savePost(p.id, { attempts, note: `Trying again: ${msg}`.slice(0, 300) });
    return "waiting";
  }
}

/** One cron run: steps every due post, within a time budget. */
export async function runPublisher(deps: PublishDeps, budgetMs = 45_000): Promise<Record<StepResult, number>> {
  const started = Date.now();
  const counts: Record<StepResult, number> = { published: 0, waiting: 0, failed: 0, skipped: 0 };
  const due = await deps.automation.duePosts(PREPARE_SECONDS, 25);
  for (const p of due) {
    if (Date.now() - started > budgetMs) break;
    if (!(await deps.automation.claim(p.id))) {
      counts.skipped++;
      continue;
    }
    counts[await stepPost(p, deps)]++;
  }
  return counts;
}

/** Runs a post right away from the dashboard (Publish now), waiting briefly for Instagram. */
export async function publishPostNow(accountId: string, id: string, deps: PublishDeps, sleep = (ms: number) => new Promise((r) => setTimeout(r, ms)), tries = 3): Promise<StepResult> {
  let result: StepResult = "skipped";
  for (let i = 0; i < tries; i++) {
    const p = await deps.automation.post(accountId, id);
    if (!p || !(p.status === "queued" || p.status === "processing")) return result;
    if (!(await deps.automation.claim(p.id))) return "skipped";
    result = await stepPost(p, deps);
    if (result !== "waiting") return result;
    if (i < tries - 1) await sleep(2000);
  }
  return result;
}
