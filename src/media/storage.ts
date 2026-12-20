import { randomUUID } from "node:crypto";
import { AwsClient } from "aws4fetch";

/**
 * Media uploads for the post scheduler, kept in S3-compatible object storage:
 * Neon Object Storage by default (any S3-compatible service works, e.g.
 * Cloudflare R2 or AWS S3, with its own endpoint and keys).
 *
 * The browser uploads straight to the bucket with a short-lived signed PUT
 * URL, so big reels never pass through a Vercel function. Each account's files
 * live under accounts/<accountId>/.
 *
 * How Instagram gets the file:
 * - MEDIA_PUBLIC_BASE_URL set (a public_read bucket's address or a CDN in front
 *   of it): the post keeps that public link and Instagram downloads it.
 * - Not set (a private bucket, the default): the post keeps the app's own link,
 *   <DASHBOARD_URL>/automation/instagram/scheduler/media/<key>, and the
 *   publisher swaps it for a signed download link, good for a few hours, at
 *   the moment it hands the post to Instagram.
 */

export interface MediaStorageConfig {
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** Public address of the bucket (no trailing slash), or null for a private bucket. */
  publicBaseUrl: string | null;
  /** The app's own address, for private-bucket links. */
  appUrl: string;
}

/** The storage settings, or null until all the required ones are set (uploads are then hidden). */
export function readMediaStorage(env: NodeJS.ProcessEnv = process.env): MediaStorageConfig | null {
  const endpoint = env.MEDIA_S3_ENDPOINT?.trim().replace(/\/+$/, "");
  const region = env.MEDIA_S3_REGION?.trim();
  const bucket = env.MEDIA_S3_BUCKET?.trim();
  const accessKeyId = env.MEDIA_S3_ACCESS_KEY_ID?.trim();
  const secretAccessKey = env.MEDIA_S3_SECRET_ACCESS_KEY?.trim();
  const appUrl = env.DASHBOARD_URL?.trim().replace(/\/+$/, "");
  if (!endpoint || !region || !bucket || !accessKeyId || !secretAccessKey || !appUrl) return null;
  if (!/^https:\/\//.test(endpoint) || !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)) return null;
  const publicBaseUrl = env.MEDIA_PUBLIC_BASE_URL?.trim().replace(/\/+$/, "") || null;
  return { endpoint, region, bucket, accessKeyId, secretAccessKey, publicBaseUrl, appUrl };
}

/** What Instagram's publishing API takes (JPEG photos; MP4 or MOV videos) and its size limits. */
export const MEDIA_TYPES: Record<string, { ext: string; kind: "image" | "video"; maxBytes: number }> = {
  "image/jpeg": { ext: "jpg", kind: "image", maxBytes: 8 * 1024 * 1024 },
  "video/mp4": { ext: "mp4", kind: "video", maxBytes: 300 * 1024 * 1024 },
  "video/quicktime": { ext: "mov", kind: "video", maxBytes: 300 * 1024 * 1024 },
};

/** Minutes a signed upload link works. */
const UPLOAD_SECONDS = 10 * 60;
/** A signed download link for Instagram: long enough for a reel to be fetched and processed. */
const DOWNLOAD_SECONDS = 6 * 3600;
/** A signed download link for the owner's own preview. */
const PREVIEW_SECONDS = 5 * 60;

const KEY = /^accounts\/[A-Za-z0-9_-]{1,80}\/\d{6}\/[0-9a-f-]{36}\.(jpg|mp4|mov)$/;
export const PRIVATE_MEDIA_PATH = "/automation/instagram/scheduler/media/";

/**
 * Images shown on public pages or fetched by other services (a link-in-bio
 * picture, a report logo, a Business Profile post photo, a blog share image).
 * They live under public/ and anyone with the link can see them: served by the
 * app at /media/<key> (or from MEDIA_PUBLIC_BASE_URL). Site-wide images (the
 * owner's admin panel) go under public/site/.
 */
export const IMAGE_KINDS = {
  "bio-avatar": { label: "picture", types: ["image/jpeg", "image/png", "image/webp"], maxBytes: 2 * 1024 * 1024, scope: "account" },
  "report-logo": { label: "logo", types: ["image/jpeg", "image/png"], maxBytes: 1024 * 1024, scope: "account" },
  "gbp-photo": { label: "photo", types: ["image/jpeg", "image/png"], maxBytes: 4 * 1024 * 1024, scope: "account" },
  "blog-cover": { label: "image", types: ["image/jpeg", "image/png", "image/webp"], maxBytes: 4 * 1024 * 1024, scope: "site" },
} as const satisfies Record<string, { label: string; types: readonly string[]; maxBytes: number; scope: "account" | "site" }>;
export type ImageKind = keyof typeof IMAGE_KINDS;
export const isImageKind = (k: string): k is ImageKind => Object.hasOwn(IMAGE_KINDS, k);

const IMAGE_EXT: Record<string, string> = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };
/** The type each public image is served with, from its key's extension (never from the stored object). */
export const IMAGE_TYPE_BY_EXT: Record<string, string> = { jpg: "image/jpeg", png: "image/png", webp: "image/webp" };
const KIND_PART = Object.keys(IMAGE_KINDS).join("|");
const PUBLIC_KEY = new RegExp(`^public\\/(accounts\\/[A-Za-z0-9_-]{1,80}|site)\\/(${KIND_PART})\\/\\d{6}\\/[0-9a-f-]{36}\\.(jpg|png|webp)$`);
export const PUBLIC_MEDIA_PATH = "/media/";
export const validPublicKey = (key: string): boolean => PUBLIC_KEY.test(key);
const mb = (n: number) => `${Math.round(n / 1024 / 1024)} MB`;

export const validKey = (key: string): boolean => KEY.test(key);

/** True when the bytes start like the image type says (JPEG, PNG or WebP magic numbers). */
export function looksLike(type: string, b: Uint8Array): boolean {
  const at = (i: number, ...bytes: number[]) => bytes.every((x, j) => b[i + j] === x);
  if (type === "image/jpeg") return at(0, 0xff, 0xd8, 0xff);
  if (type === "image/png") return at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);
  if (type === "image/webp") return at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50);
  return false;
}

/** Bytes one account may have signed for upload in a day: scheduler media (reels are big) and public images. */
export const DAILY_UPLOAD_BYTES = { media: 3 * 1024 * 1024 * 1024, image: 200 * 1024 * 1024 } as const;
export const keyBelongsTo = (key: string, accountId: string): boolean => validKey(key) && key.startsWith(`accounts/${accountId}/`);

export interface UploadTicket {
  /** PUT the file here with exactly these headers. */
  uploadUrl: string;
  headers: Record<string, string>;
  key: string;
  /** The line to put in the scheduler's media box once the upload succeeds. */
  mediaLine: string;
}

export class MediaStorage {
  private readonly aws: AwsClient;

  constructor(
    readonly cfg: MediaStorageConfig,
    private readonly newId: () => string = randomUUID,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.aws = new AwsClient({ accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey, service: "s3", region: cfg.region });
  }

  /** The bucket's own address for a key (path-style, as Neon requires). */
  objectUrl(key: string): string {
    return `${this.cfg.endpoint}/${this.cfg.bucket}/${key.split("/").map(encodeURIComponent).join("/")}`;
  }

  /** The link the post keeps: public, or the app's own for a private bucket. */
  storedUrl(key: string): string {
    return this.cfg.publicBaseUrl ? `${this.cfg.publicBaseUrl}/${key}` : `${this.cfg.appUrl}${PRIVATE_MEDIA_PATH}${key}`;
  }

  /** Checks a file before upload; a signed PUT for it, or what's wrong. */
  async ticket(accountId: string, file: { name: string; type: string; size: number }): Promise<UploadTicket | { error: string }> {
    const t = MEDIA_TYPES[file.type];
    if (!t) return { error: "Instagram takes JPEG photos and MP4 or MOV videos. Convert the file and try again." };
    if (!Number.isInteger(file.size) || file.size <= 0) return { error: "That file is empty." };
    if (file.size > t.maxBytes) return { error: `That ${t.kind} is too big: Instagram takes ${t.kind === "image" ? "photos up to 8 MB" : "videos up to 300 MB"}.` };
    const month = this.now().toISOString().slice(0, 7).replace("-", "");
    const key = `accounts/${accountId}/${month}/${this.newId()}.${t.ext}`;
    if (!validKey(key)) return { error: "This account can't upload files." };
    const headers = { "content-type": file.type, "content-length": String(file.size) };
    const url = new URL(this.objectUrl(key));
    url.searchParams.set("X-Amz-Expires", String(UPLOAD_SECONDS));
    // Content type and length are signed, so the bucket refuses any other file.
    const signed = await this.aws.sign(url.toString(), { method: "PUT", headers, aws: { signQuery: true, allHeaders: true } });
    const stored = this.storedUrl(key);
    return { uploadUrl: signed.url, headers: { "content-type": file.type }, key, mediaLine: t.kind === "video" ? `video: ${stored}` : stored };
  }

  /** Checks an image before upload; a signed PUT for it, or what's wrong. `owner` is the account, or "site" for the admin panel. */
  async imageTicket(kind: ImageKind, owner: { accountId: string } | "site", file: { name: string; type: string; size: number }): Promise<{ uploadUrl: string; headers: Record<string, string>; key: string; url: string } | { error: string }> {
    const k = IMAGE_KINDS[kind];
    if (!(k.types as readonly string[]).includes(file.type)) return { error: `Pick a ${k.types.map((t) => IMAGE_EXT[t].toUpperCase().replace("JPG", "JPEG")).join(" or ")} ${k.label}.` };
    if (!Number.isInteger(file.size) || file.size <= 0) return { error: "That file is empty." };
    if (file.size > k.maxBytes) return { error: `That ${k.label} is too big: up to ${mb(k.maxBytes)}.` };
    if ((k.scope === "site") !== (owner === "site")) return { error: "This image can't be uploaded here." };
    const month = this.now().toISOString().slice(0, 7).replace("-", "");
    const where = owner === "site" ? "site" : `accounts/${owner.accountId}`;
    const key = `public/${where}/${kind}/${month}/${this.newId()}.${IMAGE_EXT[file.type]}`;
    if (!validPublicKey(key)) return { error: "This account can't upload files." };
    const url = new URL(this.objectUrl(key));
    url.searchParams.set("X-Amz-Expires", String(UPLOAD_SECONDS));
    const signed = await this.aws.sign(url.toString(), { method: "PUT", headers: { "content-type": file.type, "content-length": String(file.size) }, aws: { signQuery: true, allHeaders: true } });
    return { uploadUrl: signed.url, headers: { "content-type": file.type }, key, url: this.publicImageUrl(key) };
  }

  /** Where anyone sees a public image: MEDIA_PUBLIC_BASE_URL, or the app's own /media/ route. */
  publicImageUrl(key: string): string {
    return this.cfg.publicBaseUrl ? `${this.cfg.publicBaseUrl}/${key}` : `${this.cfg.appUrl}${PUBLIC_MEDIA_PATH}${key}`;
  }

  /** Reads a public image from the bucket, for the /media/ route; null when it isn't there. */
  async readPublic(key: string, fetchImpl: typeof fetch = fetch): Promise<{ body: ArrayBuffer; type: string } | null> {
    if (!validPublicKey(key)) return null;
    const res = await fetchImpl(await this.signedGet(key, 60));
    if (!res.ok) return null;
    const type = IMAGE_TYPE_BY_EXT[key.slice(key.lastIndexOf(".") + 1)];
    const body = await res.arrayBuffer();
    // The upload's declared type was signed, but not its bytes: serve only what really is that image.
    if (!looksLike(type, new Uint8Array(body))) return null;
    return { body, type };
  }

  /** A signed GET for a key. */
  async signedGet(key: string, seconds: number): Promise<string> {
    const url = new URL(this.objectUrl(key));
    url.searchParams.set("X-Amz-Expires", String(seconds));
    return (await this.aws.sign(url.toString(), { method: "GET", aws: { signQuery: true } })).url;
  }

  /** The key behind one of the app's private media links, or null if `url` isn't one. */
  privateKey(url: string): string | null {
    const prefix = `${this.cfg.appUrl}${PRIVATE_MEDIA_PATH}`;
    if (!url.startsWith(prefix)) return null;
    const key = url.slice(prefix.length).split(/[?#]/)[0];
    return validKey(key) ? key : null;
  }

  /** The link to hand Instagram: a private media link becomes a signed download link; others stay as they are. */
  async forInstagram(url: string, accountId: string): Promise<string> {
    const key = this.privateKey(url);
    if (!key) return url;
    if (!keyBelongsTo(key, accountId)) throw new Error("This post uses a media file from another account.");
    return this.signedGet(key, DOWNLOAD_SECONDS);
  }

  /** A short-lived link for the owner to look at their own upload. */
  preview(key: string): Promise<string> {
    return this.signedGet(key, PREVIEW_SECONDS);
  }

  /**
   * Deletes every file an account uploaded (its scheduler media and its public
   * images), when the account or client is deleted. Returns how many went.
   * Bounded, so a huge account can't hold the request: whatever is left is
   * reported by `left`.
   */
  async deleteAccountFiles(accountId: string, fetchImpl: typeof fetch = fetch, max = 2000): Promise<{ deleted: number; left: boolean }> {
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(accountId)) return { deleted: 0, left: false };
    let deleted = 0;
    for (const prefix of [`accounts/${accountId}/`, `public/accounts/${accountId}/`]) {
      let token: string | null = null;
      do {
        const list = new URL(`${this.cfg.endpoint}/${this.cfg.bucket}`);
        list.searchParams.set("list-type", "2");
        list.searchParams.set("prefix", prefix);
        list.searchParams.set("max-keys", "1000");
        if (token) list.searchParams.set("continuation-token", token);
        const res = await fetchImpl((await this.aws.sign(list.toString(), { method: "GET", aws: { signQuery: true } })).url, { signal: AbortSignal.timeout(15_000) });
        if (!res.ok) throw new Error(`Listing ${prefix} failed (${res.status}).`);
        const xml = await res.text();
        const keys = [...xml.matchAll(/<Key>([^<]+)<\/Key>/g)].map((m) => m[1].replace(/&amp;/g, "&")).filter((k) => k.startsWith(prefix));
        for (const key of keys) {
          if (deleted >= max) return { deleted, left: true };
          const del = await fetchImpl((await this.aws.sign(this.objectUrl(key), { method: "DELETE", aws: { signQuery: true } })).url, { method: "DELETE", signal: AbortSignal.timeout(15_000) });
          if (!del.ok && del.status !== 404) throw new Error(`Deleting ${key} failed (${del.status}).`);
          deleted++;
        }
        token = /<IsTruncated>true<\/IsTruncated>/.test(xml) ? (/<NextContinuationToken>([^<]+)<\/NextContinuationToken>/.exec(xml)?.[1] ?? null) : null;
      } while (token);
    }
    return { deleted, left: false };
  }

  /** The bucket's origin, for the scheduler page's Content-Security-Policy (connect-src). */
  origin(): string {
    return new URL(this.cfg.endpoint).origin;
  }
}

/** The storage for this server, or null when it isn't set up. */
export function openMediaStorage(env: NodeJS.ProcessEnv = process.env): MediaStorage | null {
  const cfg = readMediaStorage(env);
  return cfg ? new MediaStorage(cfg) : null;
}

/** True when uploads are set up, so forms show their upload buttons. */
export const uploadsOn = (env: NodeJS.ProcessEnv = process.env): boolean => readMediaStorage(env) !== null;

/**
 * Best effort, after an account or client is deleted: its uploaded files go too.
 * A failure is logged, never thrown, so the deletion itself still completes.
 */
export async function purgeAccountMedia(accountIds: string[], m: MediaStorage | null = openMediaStorage(), fetchImpl: typeof fetch = fetch): Promise<number> {
  if (!m) return 0;
  let n = 0;
  for (const id of accountIds) {
    try {
      const r = await m.deleteAccountFiles(id, fetchImpl);
      n += r.deleted;
      if (r.left) console.error(`Uploaded files of ${id}: more than one run's worth; the rest stay until the next purge.`);
    } catch (e) {
      console.error(`Couldn't delete the uploaded files of ${id}:`, e);
    }
  }
  return n;
}
