import { describe, expect, it } from "vitest";
import { newDb as newPgMem } from "pg-mem";
import { handleSchedulerInbox, type SchedulerInboxContext } from "../src/dashboard/schedulerInbox.js";
import { readDashboardConfig } from "../src/external/config.js";
import { MemoryRedis } from "../src/external/redis.js";
import { ExternalStore, Sealer, type Db } from "../src/external/store.js";
import { MediaStorage, readMediaStorage } from "../src/media/storage.js";
import { parseMediaLine, publishPostNow } from "../src/automation/publisher.js";
import { ScheduleInboxStore } from "../src/automation/scheduleInboxStore.js";
import { GraphClient } from "../src/instagram/graph.js";

const ENV = {
  MEDIA_S3_ENDPOINT: "https://br-snowy-hill.storage.c-10.us-east-2.aws.neon.tech/",
  MEDIA_S3_REGION: "us-east-2",
  MEDIA_S3_BUCKET: "socioweft-media",
  MEDIA_S3_ACCESS_KEY_ID: "nak_test",
  MEDIA_S3_SECRET_ACCESS_KEY: "nsk_test",
  DASHBOARD_URL: "https://app.example.com",
} as NodeJS.ProcessEnv;
const ID = "0f8fad5b-d9cb-469f-a165-70867728950e";
const storage = (env: NodeJS.ProcessEnv = ENV) => new MediaStorage(readMediaStorage(env)!, () => ID, () => new Date("2026-12-20T10:00:00Z"));

describe("media storage", () => {
  it("is off until every setting is there", () => {
    expect(readMediaStorage(ENV)).toMatchObject({ endpoint: "https://br-snowy-hill.storage.c-10.us-east-2.aws.neon.tech", publicBaseUrl: null });
    expect(readMediaStorage({ ...ENV, MEDIA_S3_SECRET_ACCESS_KEY: "" })).toBeNull();
    expect(readMediaStorage({ ...ENV, MEDIA_S3_ENDPOINT: "http://insecure.example" })).toBeNull();
  });

  it("refuses files Instagram can't take, and signs the type and size of the rest", async () => {
    const s = storage();
    expect(await s.ticket("acct1", { name: "a.png", type: "image/png", size: 10 })).toMatchObject({ error: expect.stringContaining("JPEG") });
    expect(await s.ticket("acct1", { name: "a.jpg", type: "image/jpeg", size: 9 * 1024 * 1024 })).toMatchObject({ error: expect.stringContaining("8 MB") });
    expect(await s.ticket("acct1", { name: "a.jpg", type: "image/jpeg", size: 0 })).toMatchObject({ error: expect.any(String) });
    const t = await s.ticket("acct1", { name: "launch.jpg", type: "image/jpeg", size: 1234 });
    if ("error" in t) throw new Error(t.error);
    expect(t.key).toBe(`accounts/acct1/202612/${ID}.jpg`);
    const u = new URL(t.uploadUrl);
    expect(u.origin + u.pathname).toBe(`https://br-snowy-hill.storage.c-10.us-east-2.aws.neon.tech/socioweft-media/accounts/acct1/202612/${ID}.jpg`);
    expect(u.searchParams.get("X-Amz-Expires")).toBe("600");
    expect(u.searchParams.get("X-Amz-SignedHeaders")).toBe("content-length;content-type;host");
    expect(u.searchParams.get("X-Amz-Credential")).toMatch(/^nak_test\/\d{8}\/us-east-2\/s3\/aws4_request$/);
    expect(t.headers).toEqual({ "content-type": "image/jpeg" });
    expect(t.mediaLine).toBe(`https://app.example.com/automation/instagram/scheduler/media/accounts/acct1/202612/${ID}.jpg`);
    // The scheduler's own check takes the line it adds.
    expect(parseMediaLine(t.mediaLine)).toEqual({ type: "image", url: t.mediaLine });
    const v = await s.ticket("acct1", { name: "reel.mp4", type: "video/mp4", size: 50_000_000 });
    expect(v).toMatchObject({ mediaLine: expect.stringMatching(/^video: https:\/\/app\.example\.com\/.+\.mp4$/) });
  });

  it("hands Instagram a signed download link for a private file, and only the owner's", async () => {
    const s = storage();
    const own = `https://app.example.com/automation/instagram/scheduler/media/accounts/acct1/202612/${ID}.mp4`;
    const signed = new URL(await s.forInstagram(own, "acct1"));
    expect(signed.hostname).toBe("br-snowy-hill.storage.c-10.us-east-2.aws.neon.tech");
    expect(signed.searchParams.get("X-Amz-Signature")).toMatch(/^[0-9a-f]{64}$/);
    expect(signed.searchParams.get("X-Amz-Expires")).toBe("21600");
    await expect(s.forInstagram(own, "acct2")).rejects.toThrow(/another account/);
    expect(await s.forInstagram("https://cdn.example.org/a.jpg", "acct1")).toBe("https://cdn.example.org/a.jpg");
  });

  it("keeps the public link when the bucket is public", async () => {
    const s = storage({ ...ENV, MEDIA_PUBLIC_BASE_URL: "https://media.example.com/" });
    const t = await s.ticket("acct1", { name: "a.jpg", type: "image/jpeg", size: 10 });
    expect(t).toMatchObject({ mediaLine: `https://media.example.com/accounts/acct1/202612/${ID}.jpg` });
  });
});

describe("scheduler uploads", () => {
  const IG = { token: "user-tok", expiresAt: null, igUserId: "17841", username: "acme", accounts: [{ id: "17841", username: "acme", page: "Acme" }], connectedAt: "2026-12-01T00:00:00Z" };
  const setup = async () => {
    const { Pool } = newPgMem().adapters.createPg();
    const store = new ExternalStore(new Pool() as unknown as Db, new MemoryRedis(), new Sealer("a".repeat(64)));
    const account = (await store.createAccount("ana@acme.io", { verified: true }))!;
    await store.setConnection(account.id, "instagram", IG);
    const config = { ...readDashboardConfig({ DASHBOARD_URL: "https://app.example.com" } as NodeJS.ProcessEnv), meta: { appId: "a", appSecret: "s", configId: "c" } };
    const out: { status?: number; type?: string; body?: string; headers?: Record<string, string>; to?: string } = {};
    const ctx = (route: string, method: string, form: Record<string, string> = {}, media: MediaStorage | null = storage()): SchedulerInboxContext => ({
      route, method, query: new URLSearchParams(), form, account, store, config, media, drafter: null,
      render: (status, body, headers) => Object.assign(out, { status, body, headers }),
      send: (status, type, body) => Object.assign(out, { status, type, body }),
      go: (to) => Object.assign(out, { to }),
    });
    return { account, out, ctx };
  };

  it("gives a signed upload link as JSON", async () => {
    const { account, out, ctx } = await setup();
    await handleSchedulerInbox(ctx("automation/instagram/scheduler/upload", "POST", { name: "a.jpg", type: "image/jpeg", size: "100" }));
    expect(out).toMatchObject({ status: 200, type: "application/json" });
    expect(JSON.parse(out.body!)).toMatchObject({ key: `accounts/${account.id}/202612/${ID}.jpg`, uploadUrl: expect.stringContaining("X-Amz-Signature=") });
  });

  it("says so when uploads aren't set up", async () => {
    const { out, ctx } = await setup();
    await handleSchedulerInbox(ctx("automation/instagram/scheduler/upload", "POST", { name: "a.jpg", type: "image/jpeg", size: "100" }, null));
    expect(out.status).toBe(503);
  });

  it("serves the upload script and loosens the page's policy only for the bucket", async () => {
    const { out, ctx } = await setup();
    await handleSchedulerInbox(ctx("automation/instagram/scheduler/upload.js", "GET"));
    expect(out).toMatchObject({ status: 200, type: "text/javascript; charset=utf-8", body: expect.stringContaining("upload-btn") });
    await handleSchedulerInbox(ctx("automation/instagram/scheduler", "GET"));
    expect(out.body).toContain('id="upload"');
    expect(out.headers?.["content-security-policy"]).toContain("connect-src 'self' https://br-snowy-hill.storage.c-10.us-east-2.aws.neon.tech;");
    expect(out.headers?.["content-security-policy"]).toContain("script-src 'self';");
    await handleSchedulerInbox(ctx("automation/instagram/scheduler", "GET", {}, null));
    expect(out.body).not.toContain('id="upload"');
    expect(out.headers).toBeUndefined();
  });

  it("previews the account's own files only", async () => {
    const { account, out, ctx } = await setup();
    await handleSchedulerInbox(ctx(`automation/instagram/scheduler/media/accounts/${account.id}/202612/${ID}.jpg`, "GET"));
    expect(out.to).toMatch(/^https:\/\/br-snowy-hill\.storage\..+X-Amz-Signature=/);
    out.to = undefined;
    await handleSchedulerInbox(ctx(`automation/instagram/scheduler/media/accounts/someone-else/202612/${ID}.jpg`, "GET"));
    expect(out.status).toBe(404);
    expect(out.to).toBeUndefined();
  });
});

describe("publishing an uploaded file", () => {
  it("gives Instagram a signed link, never the app's own", async () => {
    const { Pool } = newPgMem().adapters.createPg();
    const store = new ExternalStore(new Pool() as unknown as Db, new MemoryRedis(), new Sealer("a".repeat(64)));
    const account = (await store.createAccount("ana@acme.io", { verified: true }))!;
    await store.setConnection(account.id, "instagram", { token: "tok", expiresAt: null, igUserId: "17841", username: "acme", accounts: [{ id: "17841", username: "acme", page: "Acme" }], connectedAt: "2026-12-01T00:00:00Z" });
    const automation = new ScheduleInboxStore(store);
    const url = `https://app.example.com/automation/instagram/scheduler/media/accounts/${account.id}/202612/${ID}.jpg`;
    const post = await automation.addPost(account.id, { igUserId: "17841", igUsername: "acme", kind: "image", media: [{ type: "image", url }], caption: "Hi", shareToFeed: true, publishAt: new Date(Date.now() - 60_000).toISOString(), timeZone: "UTC" });
    const sent: string[] = [];
    const fetchImpl = async (input: string, init?: RequestInit) => {
      const u = new URL(input);
      const body = new URLSearchParams(String(init?.body ?? ""));
      const json = (v: unknown) => new Response(JSON.stringify(v));
      if (u.pathname.endsWith("/17841/media") && init?.method === "POST") {
        sent.push(body.get("image_url") ?? "");
        return json({ id: "c1" });
      }
      if (u.pathname.endsWith("/c1")) return json({ status_code: "FINISHED" });
      if (u.pathname.endsWith("/content_publishing_limit")) return json({ data: [{ quota_usage: 0, config: { quota_total: 100 } }] });
      if (u.pathname.endsWith("/media_publish")) return json({ id: "p1" });
      return json({ permalink: "https://www.instagram.com/p/x/" });
    };
    const r = await publishPostNow(account.id, post.id, { automation, store, meta: { appId: "a", appSecret: "s", configId: "c" }, client: (t) => new GraphClient(t, "s", fetchImpl), media: storage() }, async () => undefined);
    expect(r).toBe("published");
    expect(sent).toHaveLength(1);
    expect(new URL(sent[0]).hostname).toBe("br-snowy-hill.storage.c-10.us-east-2.aws.neon.tech");
    expect(sent[0]).toContain("X-Amz-Signature=");
  });
});
