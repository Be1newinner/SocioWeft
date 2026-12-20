import { createHash, createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { newDb as newPgMem } from "pg-mem";
import { readDashboardConfig } from "../../../packages/core/src/external/config.js";
import { CounterLimiter, UpstashLimiter } from "../../../packages/core/src/external/ratelimit.js";
import { MemoryRedis } from "../../../packages/core/src/external/redis.js";
import { ExternalStore, Sealer, type Db } from "../../../packages/core/src/external/store.js";
import { RankStore } from "../../../packages/core/src/ranks/store.js";
import { setDepsForTests } from "../../../packages/core/src/handler.js";
import { POST as jobsEndpoint } from "../api/jobs.js";
import { dueAccounts, MAX_PARTS, runJob } from "../../../packages/core/src/queue/jobs.js";
import { deferToQStash, parseJobMessage, readQueueConfig, verifyQStashSignature, type OutgoingMessage, type Queue } from "../../../packages/core/src/queue/qstash.js";

const KEY = "a".repeat(64);
const newStore = () => {
  const { Pool } = newPgMem().adapters.createPg();
  return new ExternalStore(new Pool() as unknown as Db, new MemoryRedis(), new Sealer(KEY));
};
const config = () => readDashboardConfig({ DASHBOARD_URL: "https://app.example.com" } as NodeJS.ProcessEnv);

class FakeQueue implements Queue {
  sent: OutgoingMessage[] = [];
  async send(m: OutgoingMessage[]) {
    this.sent.push(...m);
  }
}

const b64url = (b: Buffer | string) => Buffer.from(b).toString("base64url");
/** A QStash-style signature: an HS256 JWT over the URL and the body's SHA-256. */
function sign(key: string, url: string, body: string, opts: { exp?: number } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const head = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const claims = b64url(JSON.stringify({ iss: "Upstash", sub: url, exp: opts.exp ?? now + 300, nbf: now - 5, iat: now, jti: "m1", body: b64url(createHash("sha256").update(body).digest()) }));
  const sig = b64url(createHmac("sha256", key).update(`${head}.${claims}`).digest());
  return `${head}.${claims}.${sig}`;
}

const ENV = { QSTASH_TOKEN: "t", QSTASH_CURRENT_SIGNING_KEY: "sig_current", QSTASH_NEXT_SIGNING_KEY: "sig_next", DASHBOARD_URL: "https://app.example.com/" } as NodeJS.ProcessEnv;

describe("QStash messages", () => {
  it("reads only known jobs, and account pieces only for jobs that fan out", () => {
    expect(parseJobMessage('{"job":"tick"}')).toEqual({ job: "tick" });
    expect(parseJobMessage('{"job":"daily","accountId":"0b8e-11","part":2,"day":"2026-12-20"}')).toEqual({ job: "daily", accountId: "0b8e-11", part: 2, day: "2026-12-20" });
    expect(parseJobMessage('{"job":"rm -rf"}')).toBeNull();
    expect(parseJobMessage('{"job":"tick","accountId":"a1"}')).toBeNull();
    expect(parseJobMessage('{"job":"daily","accountId":"../x"}')).toBeNull();
    expect(parseJobMessage('{"job":"daily","part":0}')).toBeNull();
    expect(parseJobMessage("not json")).toBeNull();
  });

  it("needs every QStash setting before it counts as set up", () => {
    expect(readQueueConfig(ENV)).toMatchObject({ jobsUrl: "https://app.example.com/api/jobs" });
    expect(readQueueConfig({ ...ENV, QSTASH_NEXT_SIGNING_KEY: "" })).toBeNull();
    expect(deferToQStash("/api/cron/daily", ENV)).toBe(true);
    expect(deferToQStash("/api/cron/daily?force=1", ENV)).toBe(false);
    expect(deferToQStash("/api/cron/daily", {} as NodeJS.ProcessEnv)).toBe(false);
  });

  it("accepts a signature only for this URL and this body, with either signing key", async () => {
    const cfg = readQueueConfig(ENV)!;
    const body = '{"job":"tick"}';
    expect(await verifyQStashSignature(cfg, sign("sig_current", cfg.jobsUrl, body), body)).toBe(true);
    expect(await verifyQStashSignature(cfg, sign("sig_next", cfg.jobsUrl, body), body)).toBe(true);
    expect(await verifyQStashSignature(cfg, sign("sig_current", cfg.jobsUrl, body), '{"job":"daily"}')).toBe(false);
    expect(await verifyQStashSignature(cfg, sign("sig_current", "https://evil.example/api/jobs", body), body)).toBe(false);
    expect(await verifyQStashSignature(cfg, sign("wrong", cfg.jobsUrl, body), body)).toBe(false);
    expect(await verifyQStashSignature(cfg, sign("sig_current", cfg.jobsUrl, body, { exp: Math.floor(Date.now() / 1000) - 60 }), body)).toBe(false);
    expect(await verifyQStashSignature(cfg, null, body)).toBe(false);
  });

  it("remembers a signature once, so a replay is refused", async () => {
    const store = newStore();
    expect(await store.firstSeen("qstash-sig", "abc", 300)).toBe(true);
    expect(await store.firstSeen("qstash-sig", "abc", 300)).toBe(false);
  });
});

describe("queued jobs", () => {
  const market = { market: "india" as const, locationCode: null, locationName: null, device: "mobile" as const, depth: 30 as const };

  it("queue one de-duplicated piece per account with work due", async () => {
    const store = newStore();
    const a = (await store.createAccount("a@x.com", { verified: true }))!;
    const b = (await store.createAccount("b@x.com", { verified: true }))!;
    const ranks = new RankStore(store);
    await ranks.add(a.id, ["shoes"], market);
    await ranks.add(b.id, ["hats"], market);
    const queue = new FakeQueue();
    const now = new Date("2026-12-20T01:10:00Z");
    const out = await runJob({ job: "daily" }, { store, config: config(), mailer: null, queue, now: () => now });
    expect(out).toMatchObject({ job: "daily", mode: "queued", queued: 2 });
    expect(queue.sent.map((m) => m.body.accountId).sort()).toEqual([a.id, b.id].sort());
    expect(queue.sent[0]).toMatchObject({ body: { job: "daily", part: 1, day: "2026-12-20" }, dedupeId: expect.stringMatching(/^daily-2026-12-20-.+-1$/) });
    expect(await dueAccounts("daily", { store, config: config(), mailer: null, queue }, now)).toHaveLength(2);
  });

  it("run a piece for its own account only", async () => {
    const store = newStore();
    const a = (await store.createAccount("a@x.com", { verified: true }))!;
    const b = (await store.createAccount("b@x.com", { verified: true }))!;
    const ranks = new RankStore(store);
    await ranks.add(a.id, ["shoes"], market);
    await ranks.add(b.id, ["hats"], market);
    const queue = new FakeQueue();
    const out = await runJob({ job: "daily", accountId: a.id, part: 1 }, { store, config: config(), mailer: null, queue, http: { fetch: fetch, now: Date.now } });
    // a has no DataForSEO connected: its keyword is tried (and marked) once; b's is untouched.
    expect(out).toMatchObject({ job: "daily", accountId: a.id, part: 1, next_part: null });
    expect((await ranks.keywords(a.id))[0].lastError).toMatch(/DataForSEO/);
    expect((await ranks.keywords(b.id))[0].lastError).toBeNull();
    expect(queue.sent).toEqual([]);
    expect(MAX_PARTS).toBeGreaterThan(1);
  });

  it("run the whole job at once when QStash isn't set up", async () => {
    const store = newStore();
    const out = await runJob({ job: "competitors" }, { store, config: config(), mailer: null, queue: null });
    expect(out).toMatchObject({ job: "competitors", mode: "whole run", unfinished: false });
  });

  it("let one tick run at a time", async () => {
    const store = newStore();
    const d = { store, config: config(), mailer: null, queue: null };
    const [first, second] = await Promise.all([runJob({ job: "tick" }, d), runJob({ job: "tick" }, d)]);
    expect([first, second].filter((r) => r.skipped)).toHaveLength(1);
    expect([first, second].find((r) => !r.skipped)).toMatchObject({ job: "tick", publish: { published: 0 }, automation: { ran: 0 } });
    // The lock is freed afterwards, so the next tick runs.
    expect(await runJob({ job: "tick" }, d)).toMatchObject({ publish: { published: 0 } });
  });
});

describe("rate limits", () => {
  it("count a fixed window in Redis", async () => {
    const l = new CounterLimiter(new MemoryRedis());
    expect([await l.hit("k", 2, 60), await l.hit("k", 2, 60), await l.hit("k", 2, 60)]).toEqual([true, true, false]);
    expect(await l.hit("other", 2, 60)).toBe(true);
  });

  it("go through Upstash Ratelimit with the same limit and window", async () => {
    const counts = new Map<string, number>();
    const calls: { keys: string[]; args: unknown[] }[] = [];
    const fake = {
      eval: async (_script: string, keys: string[], args: unknown[]) => {
        calls.push({ keys, args });
        const n = (counts.get(keys[0]) ?? 0) + 1;
        counts.set(keys[0], n);
        return [n, Number(args[0])];
      },
    };
    const l = new UpstashLimiter("https://x.upstash.io", "t", fake as never);
    expect([await l.hit("login:ip:1.2.3.4", 2, 900), await l.hit("login:ip:1.2.3.4", 2, 900), await l.hit("login:ip:1.2.3.4", 2, 900)]).toEqual([true, true, false]);
    expect(calls[0].keys[0]).toMatch(/^mcpx:limit:2:900:login:ip:1\.2\.3\.4:\d+$/);
    expect(calls[0].args.slice(0, 2)).toEqual([2, 900_000]);
  });

  it("are what the store's underLimit uses", async () => {
    const store = newStore();
    expect(await store.underLimit("x", 1, 60)).toBe(true);
    expect(await store.underLimit("x", 1, 60)).toBe(false);
  });
});

describe("POST /api/jobs", () => {
  const url = "https://app.example.com/api/jobs";
  const call = (body: string, headers: Record<string, string>) => jobsEndpoint(new Request(url, { method: "POST", body, headers }));

  it("runs a signed job once, and refuses unsigned or replayed calls", async () => {
    const saved = { ...process.env };
    Object.assign(process.env, ENV, { CRON_SECRET: "c".repeat(32) });
    try {
      setDepsForTests({ store: newStore(), config: config(), mailer: null });
      const body = '{"job":"automation"}';
      const sig = sign("sig_current", url, body);
      const ok = await call(body, { "upstash-signature": sig });
      expect(ok.status).toBe(200);
      expect(await ok.json()).toMatchObject({ job: "automation", ran: 0 });
      expect(await (await call(body, { "upstash-signature": sig })).json()).toMatchObject({ skipped: expect.any(String) });
      expect((await call(body, { "upstash-signature": sign("wrong", url, body) })).status).toBe(401);
      expect((await call(body, {})).status).toBe(401);
      expect((await call(body, { authorization: `Bearer ${"c".repeat(32)}` })).status).toBe(200);
      expect((await call('{"job":"nope"}', { authorization: `Bearer ${"c".repeat(32)}` })).status).toBe(400);
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
      Object.assign(process.env, saved);
    }
  });
});
