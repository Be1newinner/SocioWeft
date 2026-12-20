import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { newDb as newPgMem } from "pg-mem";
import { makeSession, SESSION_COOKIE } from "../src/dashboard/auth.js";
import { handleDashboard, setMediaForTests, type Form } from "../src/dashboard/handler.js";
import type { DashboardConfig } from "../src/external/config.js";
import { MemoryRedis } from "../src/external/redis.js";
import { ExternalStore, Sealer, type Db } from "../src/external/store.js";
import { looksLike, MediaStorage, purgeAccountMedia, readMediaStorage, validPublicKey } from "../src/media/storage.js";

const KEY = "a".repeat(64);
const SECRET = "s".repeat(40);
const ID = "0f8fad5b-d9cb-469f-a165-70867728950e";
const ENV = {
  MEDIA_S3_ENDPOINT: "https://br-snowy-hill.storage.c-10.us-east-2.aws.neon.tech",
  MEDIA_S3_REGION: "us-east-2",
  MEDIA_S3_BUCKET: "socioweft-media",
  MEDIA_S3_ACCESS_KEY_ID: "nak_test",
  MEDIA_S3_SECRET_ACCESS_KEY: "nsk_test",
  DASHBOARD_URL: "https://app.example.com",
};
const storage = (env: Record<string, string> = ENV) => new MediaStorage(readMediaStorage(env as NodeJS.ProcessEnv)!, () => ID, () => new Date("2026-12-20T10:00:00Z"));

describe("image tickets", () => {
  it("check type and size per kind, and keep each account's images apart", async () => {
    const s = storage();
    expect(await s.imageTicket("report-logo", { accountId: "acct1" }, { name: "a.webp", type: "image/webp", size: 10 })).toMatchObject({ error: "Pick a JPEG or PNG logo." });
    expect(await s.imageTicket("report-logo", { accountId: "acct1" }, { name: "a.png", type: "image/png", size: 2 * 1024 * 1024 })).toMatchObject({ error: expect.stringContaining("1 MB") });
    expect(await s.imageTicket("blog-cover", { accountId: "acct1" }, { name: "a.png", type: "image/png", size: 10 })).toMatchObject({ error: expect.any(String) });
    expect(await s.imageTicket("bio-avatar", "site", { name: "a.png", type: "image/png", size: 10 })).toMatchObject({ error: expect.any(String) });
    const t = await s.imageTicket("bio-avatar", { accountId: "acct1" }, { name: "me.png", type: "image/png", size: 5000 });
    expect(t).toMatchObject({ key: `public/accounts/acct1/bio-avatar/202612/${ID}.png`, url: `https://app.example.com/media/public/accounts/acct1/bio-avatar/202612/${ID}.png` });
    expect(new URL((t as { uploadUrl: string }).uploadUrl).searchParams.get("X-Amz-SignedHeaders")).toBe("content-length;content-type;host");
    expect(await s.imageTicket("blog-cover", "site", { name: "c.jpg", type: "image/jpeg", size: 10 })).toMatchObject({ key: `public/site/blog-cover/202612/${ID}.jpg` });
    expect(storage({ ...ENV, MEDIA_PUBLIC_BASE_URL: "https://media.example.com" }).publicImageUrl(`public/site/blog-cover/202612/${ID}.jpg`)).toBe(`https://media.example.com/public/site/blog-cover/202612/${ID}.jpg`);
    expect(validPublicKey(`accounts/acct1/202612/${ID}.jpg`)).toBe(false);
    expect(validPublicKey(`public/accounts/acct1/bio-avatar/202612/${ID}.svg`)).toBe(false);
  });
});

describe("image uploads in the dashboard", () => {
  let server: Server;
  let origin: string;
  let store: ExternalStore;
  let owners: string[] = [];
  const bucket: string[] = [];

  beforeAll(async () => {
    server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      let form: Form | undefined;
      if (req.method === "POST") {
        form = {};
        for (const [k, v] of new URLSearchParams(Buffer.concat(chunks).toString())) form[k] = v;
      }
      const config: DashboardConfig = { publicUrl: origin, sessionSecret: SECRET, google: null, meta: null, secureCookies: false, ownerEmails: owners };
      // The bucket, faked: answers signed GETs for public images.
      const fetchImpl = async (url: string, init?: RequestInit) => {
        bucket.push(`${init?.method ?? "GET"} ${url}`);
        if (init?.method === "DELETE") return new Response(null, { status: 204 });
        if (url.includes("list-type=2")) {
          const prefix = new URL(url).searchParams.get("prefix")!;
          return new Response(`<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>${prefix}202612/${ID}.jpg</Key></Contents></ListBucketResult>`);
        }
        // An "image" whose bytes are really markup.
        if (url.includes("000000000bad")) return new Response('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>', { status: 200 });
        return url.includes("/public/") ? new Response(new Uint8Array([0xff, 0xd8, 0xff]), { status: 200, headers: { "content-type": "text/html" } }) : new Response("no", { status: 404 });
      };
      await handleDashboard(req, res, form, { store, config, mailer: null, fetch: fetchImpl as never });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  beforeEach(() => {
    const { Pool } = newPgMem().adapters.createPg();
    store = new ExternalStore(new Pool() as unknown as Db, new MemoryRedis(), new Sealer(KEY));
    setMediaForTests(storage());
    owners = [];
  });
  afterEach(() => setMediaForTests(undefined));
  afterAll(() => server.close());

  const signedIn = async (email = "ana@acme.io") => {
    const a = (await store.createAccount(email, { verified: true }))!;
    return { a, cookie: `${SESSION_COOKIE}=${makeSession(SECRET, a.id, a.sessionVersion)}` };
  };
  const post = (path: string, form: Record<string, string>, cookie: string) =>
    fetch(origin + path, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", origin, cookie }, body: new URLSearchParams(form).toString() });

  it("gives a signed upload link to a signed-in account, for its own folder", async () => {
    const { a, cookie } = await signedIn();
    const r = await post("/uploads/image", { kind: "bio-avatar", name: "me.jpg", type: "image/jpeg", size: "1000" }, cookie);
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ key: `public/accounts/${a.id}/bio-avatar/202612/${ID}.jpg`, url: expect.stringContaining("/media/public/") });
    expect((await post("/uploads/image", { kind: "nope", name: "x", type: "image/jpeg", size: "1" }, cookie)).status).toBe(400);
    expect((await fetch(origin + "/uploads/image", { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", origin }, body: "kind=bio-avatar" })).status).toBe(303);
  });

  it("lets only the site's owners upload site images", async () => {
    const { cookie } = await signedIn();
    expect((await post("/uploads/image", { kind: "blog-cover", name: "c.jpg", type: "image/jpeg", size: "10" }, cookie)).status).toBe(403);
    owners = ["ana@acme.io"];
    expect((await post("/uploads/image", { kind: "blog-cover", name: "c.jpg", type: "image/jpeg", size: "10" }, cookie)).status).toBe(200);
  });

  it("serves public images with their own type, to anyone, and nothing else", async () => {
    const r = await fetch(`${origin}/media/public/accounts/acct1/bio-avatar/202612/${ID}.jpg`);
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("image/jpeg");
    expect(r.headers.get("cache-control")).toContain("immutable");
    expect(r.headers.get("content-security-policy")).toContain("sandbox");
    expect(bucket.at(-1)).toMatch(/^GET https:\/\/br-snowy-hill\.storage\..+X-Amz-Signature=/);
    expect((await fetch(`${origin}/media/accounts/acct1/202612/${ID}.jpg`)).status).toBe(404);
    expect((await fetch(`${origin}/media/public/accounts/acct1/bio-avatar/202612/${ID}.html`)).status).toBe(404);
  });

  it("won't serve an upload whose bytes aren't the image its name says (markup labelled as a JPEG)", async () => {
    expect((await fetch(`${origin}/media/public/accounts/acct1/bio-avatar/202612/00000000-0000-0000-0000-000000000bad.jpg`)).status).toBe(404);
  });

  it("caps the bytes a workspace may upload in a day", async () => {
    const { cookie } = await signedIn();
    const four = String(4 * 1024 * 1024);
    const two = String(2 * 1024 * 1024);
    for (let i = 0; i < 49; i++) expect((await post("/uploads/image", { kind: "gbp-photo", name: "p.jpg", type: "image/jpeg", size: four }, cookie)).status, `upload ${i}`).toBe(200);
    expect((await post("/uploads/image", { kind: "bio-avatar", name: "a.jpg", type: "image/jpeg", size: two }, cookie)).status).toBe(200); // 198 MB
    const over = await post("/uploads/image", { kind: "gbp-photo", name: "p.jpg", type: "image/jpeg", size: four }, cookie); // would be 202 MB
    expect(over.status).toBe(429);
    // The refused one didn't count: 2 MB more still fits, exactly at 200 MB.
    expect((await post("/uploads/image", { kind: "bio-avatar", name: "a.jpg", type: "image/jpeg", size: two }, cookie)).status).toBe(200);
  });

  it("deletes an account's uploaded files when the account is deleted", async () => {
    const { a, cookie } = await signedIn();
    bucket.length = 0;
    const r = await post("/account/delete", { confirm: "ana@acme.io" }, cookie);
    expect(r.headers.get("location")).toBe("/login?n=deleted");
    const deletes = bucket.filter((x) => x.startsWith("DELETE "));
    expect(deletes).toHaveLength(2);
    expect(deletes.every((x) => x.includes(`/accounts/${a.id}/`))).toBe(true);
    expect(deletes.some((x) => x.includes(`/public/accounts/${a.id}/`))).toBe(true);
  });

  it("serves the upload script, and pages with a button allow it and the bucket", async () => {
    const js = await fetch(`${origin}/uploads/upload.js`);
    expect(js.headers.get("content-type")).toContain("javascript");
    const saved = { ...process.env };
    Object.assign(process.env, ENV);
    try {
      const { cookie } = await signedIn();
      const page = await fetch(`${origin}/links`, { headers: { cookie } });
      const body = await page.text();
      expect(body).toContain('data-kind="bio-avatar"');
      expect(page.headers.get("content-security-policy")).toContain("connect-src 'self' https://br-snowy-hill.storage.c-10.us-east-2.aws.neon.tech;");
      const home = await fetch(`${origin}/`, { headers: { cookie } });
      expect(home.headers.get("content-security-policy")).not.toContain("script-src");
    } finally {
      for (const k of Object.keys(ENV)) if (!(k in saved)) delete process.env[k];
      Object.assign(process.env, saved);
    }
  });
});

describe("deleting an account's files", () => {
  it("lists page by page and deletes only that account's keys", async () => {
    const calls: string[] = [];
    let page = 0;
    const fake = (async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? "GET"} ${decodeURIComponent(url.split("?")[0])}`);
      if (init?.method === "DELETE") return new Response(null, { status: 204 });
      const u = new URL(url);
      const prefix = u.searchParams.get("prefix")!;
      if (prefix.startsWith("public/")) return new Response("<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>");
      page++;
      // A key outside the prefix (as a broken listing might return) is never deleted.
      return page === 1
        ? new Response(`<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>t2</NextContinuationToken><Contents><Key>${prefix}202612/a.jpg</Key></Contents><Contents><Key>accounts/someone-else/202612/b.jpg</Key></Contents></ListBucketResult>`)
        : new Response(`<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>${prefix}202612/c.mp4</Key></Contents></ListBucketResult>`);
    }) as typeof fetch;
    expect(await storage().deleteAccountFiles("acct1", fake)).toEqual({ deleted: 2, left: false });
    const deleted = calls.filter((c) => c.startsWith("DELETE"));
    expect(deleted).toEqual([
      "DELETE https://br-snowy-hill.storage.c-10.us-east-2.aws.neon.tech/socioweft-media/accounts/acct1/202612/a.jpg",
      "DELETE https://br-snowy-hill.storage.c-10.us-east-2.aws.neon.tech/socioweft-media/accounts/acct1/202612/c.mp4",
    ]);
    expect(await storage().deleteAccountFiles("../other", fake)).toEqual({ deleted: 0, left: false });
  });

  it("never stops an account deletion when storage fails", async () => {
    const broken = (async () => new Response("down", { status: 500 })) as typeof fetch;
    expect(await purgeAccountMedia(["acct1"], storage(), broken)).toBe(0);
    expect(await purgeAccountMedia(["acct1"], null)).toBe(0);
  });

  it("recognises real image bytes", () => {
    expect(looksLike("image/jpeg", new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe(true);
    expect(looksLike("image/png", new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe(true);
    expect(looksLike("image/webp", new TextEncoder().encode("RIFF\u0000\u0000\u0000\u0000WEBPVP8 "))).toBe(true);
    expect(looksLike("image/jpeg", new TextEncoder().encode("<html><script>"))).toBe(false);
    expect(looksLike("image/svg+xml", new TextEncoder().encode("<svg/>"))).toBe(false);
  });
});
