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

export const validKey = (key: string): boolean => KEY.test(key);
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
