import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { deflateSync } from "node:zlib";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { newDb as newPgMem } from "pg-mem";
import { fetchLogo, privateAddress } from "../src/clientReports/logo.js";
import { parseRecipients, sendMonthlyReports } from "../src/clientReports/routes.js";
import { changeText, renderReport } from "../src/clientReports/render.js";
import { lastMonth, monthRange, type MonthlyReport } from "../src/clientReports/collect.js";
import { ReportStore } from "../src/clientReports/store.js";
import { hashPassword, makeSession, SESSION_COOKIE } from "../src/dashboard/auth.js";
import { handleDashboard, type Form } from "../src/dashboard/handler.js";
import type { DashboardConfig } from "../src/external/config.js";
import type { MailAttachment, Mailer } from "../src/external/mail.js";
import { MemoryRedis } from "../src/external/redis.js";
import { ExternalStore, Sealer, type Db } from "../src/external/store.js";
import { StoreGate } from "../src/gate.js";
import { GbpClient, postBody } from "../src/gbp/api.js";
import { readImage, readPng, textWidth, winAnsi, wrap } from "../src/pdf/writer.js";
import { checkAccount } from "../src/ranks/job.js";
import { movement, RankStore } from "../src/ranks/store.js";
import { buildServer } from "../src/tools.js";
import { mayPost, WorkspaceStore } from "../src/workspaces/store.js";
import { SiteStore } from "../src/site/store.js";

const KEY = "a".repeat(64);
const SECRET = "s".repeat(40);
const newDb = () => {
  const { Pool } = newPgMem().adapters.createPg();
  return new Pool() as unknown as Db;
};
const newStore = () => new ExternalStore(newDb(), new MemoryRedis(), new Sealer(KEY));

/** A tiny RGBA PNG (2x1: one opaque red pixel, one see-through), built by hand. */
function tinyPng(): Buffer {
  const crc = (b: Buffer) => {
    let c = ~0;
    for (const x of b) {
      c ^= x;
      for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
    return ~c >>> 0;
  };
  const chunk = (name: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(name, "latin1"), data]);
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc(body));
    return Buffer.concat([len, body, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(2, 0);
  ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const raw = Buffer.from([0, 255, 0, 0, 255, 0, 0, 255, 0]);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

describe("agency accounts: clients, team and assignments", () => {
  let store: ExternalStore;
  let ws: WorkspaceStore;
  beforeEach(() => {
    store = newStore();
    ws = new WorkspaceStore(store);
  });

  it("keeps existing and individual accounts as they are, and only lets agencies add clients", async () => {
    const solo = (await store.createAccount("solo@x.com", { verified: true }))!;
    expect(await ws.profile(solo.id)).toEqual({ kind: "individual", agencyName: null });
    expect(await ws.createClient(solo, "Acme")).toHaveProperty("error");
    const { account, role } = await ws.resolve(solo, "someone-else");
    expect(account.id).toBe(solo.id);
    expect(role).toBe("owner");
    expect(account.workspace.all).toHaveLength(1);
  });

  it("mails a client's news to the agency admin and keeps clients out of the owner's user list", async () => {
    const admin = (await store.createAccount("boss@agency.com", { verified: true }))!;
    await ws.setProfile(admin.id, { kind: "agency", agencyName: "Bright Agency" });
    const acme = (await ws.createClient(admin, "Acme")) as { id: string };
    expect(await ws.contactEmails(acme.id)).toEqual(["boss@agency.com"]);
    expect(await ws.contactEmails(admin.id)).toEqual(["boss@agency.com"]);
    const site = new SiteStore(store);
    const { rows, total } = await site.accounts();
    expect(total).toBe(1);
    expect(rows.map((r) => r.email)).toEqual(["boss@agency.com"]);
    expect((await site.stats()).accounts).toBe(1);
  });

  it("lets the admin add clients, invite the team, and assign clients that members alone see", async () => {
    const admin = (await store.createAccount("boss@agency.com", { verified: true }))!;
    await ws.setProfile(admin.id, { kind: "agency", agencyName: "Bright Agency" });
    const acme = (await ws.createClient(admin, "Acme")) as { id: string };
    const beta = (await ws.createClient(admin, "Beta")) as { id: string };
    expect((await ws.list(admin)).map((w) => w.name)).toEqual(["Bright Agency", "Acme", "Beta"]);

    const sam = (await store.createAccount("sam@agency.com", { verified: true }))!;
    const eve = (await store.createAccount("eve@else.com", { verified: true }))!;
    // Not on the team yet: can't be assigned, can't see anything.
    expect(await ws.assign(admin, acme.id, sam.id, "editor")).toHaveProperty("error");
    const { token } = (await ws.invite(admin, "SAM@agency.com")) as { token: string };
    expect(await ws.acceptInvite(eve, token)).toHaveProperty("error"); // someone else's invite
    expect(await ws.acceptInvite(sam, token)).toEqual({ agencyId: admin.id });
    expect(await ws.acceptInvite(sam, token)).toHaveProperty("error"); // used once
    expect(await ws.assign(admin, acme.id, sam.id, "viewer")).toBe(true);

    const seen = await ws.resolve(sam, acme.id);
    expect(seen.account.id).toBe(acme.id);
    expect(seen.account.email).toBe("sam@agency.com"); // the person, over the client's data
    expect(seen.role).toBe("viewer");
    expect(seen.account.workspace.all.map((w) => w.name)).toEqual(["Your account", "Acme"]);
    expect((await ws.resolve(sam, beta.id)).account.id).toBe(sam.id); // not assigned: back to their own
    expect(mayPost("viewer", "switch")).toBe(false);
    expect(mayPost("viewer", "workspaces/switch")).toBe(true);

    // The admin can't be unassigned or removed; removing a member takes all their clients.
    expect(await ws.unassign(admin, acme.id, admin.id)).toBe(false);
    expect(await ws.removeFromTeam(admin.id, admin.id, admin.email)).toBe(false);
    expect(await ws.removeFromTeam(admin.id, sam.id, admin.email)).toBe(true);
    expect((await ws.list(sam)).map((w) => w.name)).toEqual(["Your account"]);

    // A client's data is its own: a connection saved there isn't the admin's.
    await store.setConnection(acme.id, "site", { url: "https://acme.io" });
    expect((await store.connections(admin.id)).site).toBeUndefined();
    expect(await ws.contactEmails(acme.id)).toEqual(["boss@agency.com"]);
    // The clients go with the admin's account.
    expect(await ws.deleteOwnedClients(admin)).toBe(2);
    expect(await store.account(acme.id)).toBeNull();
  });
});

describe("dashboard: sign-up types, clients and viewers", () => {
  let server: Server;
  let origin: string;
  let store: ExternalStore;
  let mail: { to: string; subject: string; text: string; attachments?: MailAttachment[] }[];
  const mailer: Mailer = { send: async (to, subject, text, opts) => void mail.push({ to, subject, text, attachments: opts?.attachments }) };

  beforeAll(async () => {
    server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      let form: Form | undefined;
      if (req.method === "POST") {
        form = {};
        for (const [k, v] of new URLSearchParams(Buffer.concat(chunks).toString())) form[k] = v;
      }
      const config: DashboardConfig = { publicUrl: origin, sessionSecret: SECRET, google: { clientId: "cid", clientSecret: "cs" }, meta: null, secureCookies: false };
      await handleDashboard(req, res, form, { store, config, mailer, fetch: async () => new Response("{}", { status: 500 }) });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  beforeEach(() => {
    store = newStore();
    mail = [];
  });
  afterAll(() => server.close());

  const get = (path: string, cookie = "") => fetch(origin + path, { redirect: "manual", headers: cookie ? { cookie } : {} });
  const post = (path: string, form: Record<string, string>, cookie = "") =>
    fetch(origin + path, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", origin, ...(cookie ? { cookie } : {}) }, body: new URLSearchParams(form).toString() });
  const signIn = async (email: string, kind?: "agency") => {
    const a = (await store.createAccount(email, { verified: true, passwordHash: await hashPassword("a long enough password") }))!;
    if (kind) await new WorkspaceStore(store).setProfile(a.id, { kind, agencyName: "Bright Agency" });
    return { a, cookie: `${SESSION_COOKIE}=${makeSession(SECRET, a.id, a.sessionVersion)}` };
  };
  const wsCookie = (res: Response) => (res.headers.get("set-cookie") ?? "").match(/mcpx_ws=[^;]*/)?.[0] ?? "";

  it("offers Individual and Agency at sign-up, by email and by Google, and stores the choice", async () => {
    const page = await (await get("/signup")).text();
    expect(page).toContain('value="agency"');
    expect(page).toContain("/login/google?kind=agency");
    const g = await get("/login/google?kind=agency");
    expect(g.headers.get("set-cookie")).toContain("mcpx_kind=agency");
    await post("/signup", { email: "new@agency.com", password: "a long enough password", kind: "agency", agency: "New Co" });
    const id = await store.accountIdByEmail("new@agency.com");
    expect(await new WorkspaceStore(store).profile(id!)).toEqual({ kind: "agency", agencyName: "New Co" });
  });

  it("hides agency pages from individuals, and lets an agency add a client and work in it", async () => {
    const solo = await signIn("solo@x.com");
    expect(await (await get("/", solo.cookie)).text()).not.toContain('href="/agency"');
    expect((await post("/agency/clients/add", { name: "Acme" }, solo.cookie)).status).toBe(403);

    const boss = await signIn("boss@agency.com", "agency");
    expect(await (await get("/", boss.cookie)).text()).toContain("Clients &amp; team");
    const added = await post("/agency/clients/add", { name: "Acme" }, boss.cookie);
    expect(added.headers.get("location")).toBe("/settings?n=client");
    const inClient = `${boss.cookie}; ${wsCookie(added)}`;
    const home = await (await get("/settings", inClient)).text();
    expect(home).toContain("Acme"); // the switcher shows the client in use
    await post("/site", { url: "https://www.acme.io" }, inClient);
    const acmeId = wsCookie(added).split("=")[1];
    expect((await store.connections(acmeId)).site?.url).toBe("https://www.acme.io");
    expect((await store.connections(boss.a.id)).site).toBeUndefined();

    // Team invite by email, accept, assign as viewer: the member can look but not change.
    expect((await post("/agency/team/invite", { email: "sam@agency.com" }, boss.cookie)).status).toBe(303);
    const link = mail[0].text.match(/https?:\/\/\S+/)![0];
    const sam = await signIn("sam@agency.com");
    expect((await get(new URL(link).pathname + new URL(link).search, sam.cookie)).status).toBe(200);
    expect((await post("/invite/accept", { t: new URL(link).searchParams.get("t")! }, sam.cookie)).headers.get("location")).toBe("/agency?n=joined");
    await post("/agency/assign", { client: acmeId, account: sam.a.id, role: "viewer" }, boss.cookie);
    const samIn = `${sam.cookie}; mcpx_ws=${acmeId}`;
    expect(await (await get("/agency", sam.cookie)).text()).toContain("Acme");
    expect((await post("/site", { url: "https://evil.io" }, samIn)).status).toBe(403);
    expect((await store.connections(acmeId)).site?.url).toBe("https://www.acme.io");
    // A client they aren't assigned to falls back to their own account.
    expect((await post("/site", { url: "https://sam.io" }, `${sam.cookie}; mcpx_ws=${boss.a.id}`)).status).toBe(303);
    expect((await store.connections(sam.a.id)).site?.url).toBe("https://sam.io");
  });

  it("emails a branded PDF report to the addresses given", async () => {
    const boss = await signIn("boss@agency.com", "agency");
    expect((await get("/reports/client", boss.cookie)).status).toBe(200);
    expect((await post("/reports/client/email", { to: "client@acme.io", month: "2026-11" }, boss.cookie)).headers.get("location")).toBe("/reports/client?n=sent");
    expect(mail[0].to).toBe("client@acme.io");
    expect(mail[0].attachments?.[0].contentType).toBe("application/pdf");
    expect(mail[0].attachments![0].content.subarray(0, 5).toString()).toBe("%PDF-");
    const dl = await get("/reports/client/pdf?month=2026-11", boss.cookie);
    expect(dl.headers.get("content-type")).toBe("application/pdf");
    expect(dl.headers.get("content-disposition")).toMatch(/attachment; filename=".+-2026-11\.pdf"/);
  });
});

describe("dashboard: what team members may do in a client", () => {
  let server: Server;
  let origin: string;
  let store: ExternalStore;
  let mail: { to: string; text: string }[];
  const mailer: Mailer = { send: async (to, _subject, text) => void mail.push({ to, text }) };

  beforeAll(async () => {
    server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      let form: Form | undefined;
      if (req.method === "POST") {
        form = {};
        for (const [k, v] of new URLSearchParams(Buffer.concat(chunks).toString())) form[k] = v;
      }
      const config: DashboardConfig = { publicUrl: origin, sessionSecret: SECRET, google: { clientId: "cid", clientSecret: "cs" }, meta: null, secureCookies: false };
      await handleDashboard(req, res, form, { store, config, mailer, fetch: async () => new Response("{}", { status: 500 }) });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  beforeEach(() => {
    store = newStore();
    mail = [];
  });
  afterAll(() => server.close());

  const get = (path: string, cookie = "") => fetch(origin + path, { redirect: "manual", headers: cookie ? { cookie } : {} });
  const post = (path: string, form: Record<string, string>, cookie = "") =>
    fetch(origin + path, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", origin, ...(cookie ? { cookie } : {}) }, body: new URLSearchParams(form).toString() });
  const signIn = async (email: string, kind?: "agency") => {
    const a = (await store.createAccount(email, { verified: true, passwordHash: await hashPassword("a long enough password") }))!;
    if (kind) await new WorkspaceStore(store).setProfile(a.id, { kind, agencyName: "Bright Agency" });
    return { a, cookie: `${SESSION_COOKIE}=${makeSession(SECRET, a.id, a.sessionVersion)}` };
  };
  /** An agency with one client, and a team member assigned to it with the given role. */
  const agencyWithMember = async (role: "editor" | "viewer") => {
    const boss = await signIn("boss@agency.com", "agency");
    const added = await post("/agency/clients/add", { name: "Acme" }, boss.cookie);
    const acmeId = (added.headers.get("set-cookie") ?? "").match(/mcpx_ws=([^;]*)/)![1];
    await post("/agency/team/invite", { email: "sam@agency.com" }, boss.cookie);
    const t = new URL(mail[0].text.match(/https?:\/\/\S+/)![0]).searchParams.get("t")!;
    const sam = await signIn("sam@agency.com");
    await post("/invite/accept", { t }, sam.cookie);
    await post("/agency/assign", { client: acmeId, account: sam.a.id, role }, boss.cookie);
    return { boss, sam, acmeId, samIn: `${sam.cookie}; mcpx_ws=${acmeId}`, bossIn: `${boss.cookie}; mcpx_ws=${acmeId}` };
  };

  it("lets only the client's admin make tokens or approve apps, since those outlive an assignment", async () => {
    const { samIn, bossIn, acmeId } = await agencyWithMember("editor");
    expect((await post("/tokens", { name: "Mine forever" }, samIn)).status).toBe(403);
    expect(await store.listTokens(acmeId)).toHaveLength(0);
    expect((await get("/authorize?client_id=x", samIn)).status).toBe(403);
    expect((await post("/authorize", { client_id: "x", decision: "allow" }, samIn)).status).toBe(403);
    expect((await post("/tokens", { name: "Agency token" }, bossIn)).status).toBe(200);
    expect(await store.listTokens(acmeId)).toHaveLength(1);
  });

  it("stops a viewer from replacing the client's Google or Instagram connection through the connect links", async () => {
    const { samIn } = await agencyWithMember("viewer");
    for (const path of ["/connect/google", "/connect/google/callback?code=x&state=y", "/connect/instagram", "/connect/instagram/callback?code=x&state=y"]) {
      const res = await get(path, samIn);
      expect(res.status, path).toBe(403);
      expect(res.headers.get("location"), path).toBeNull();
    }
  });

  it("saves a Google connection only into the workspace the sign-in started from", async () => {
    const { boss, bossIn, acmeId } = await agencyWithMember("viewer");
    const start = await get("/connect/google", bossIn);
    const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
    expect(state.startsWith(`${acmeId}~`)).toBe(true);
    const stateCookie = start.headers.get("set-cookie")!.split(";")[0];
    // The callback lands while the agency's own account is selected: refused, nothing saved.
    const cb = await get(`/connect/google/callback?code=x&state=${encodeURIComponent(state)}`, `${boss.cookie}; ${stateCookie}`);
    expect(cb.status).toBe(400);
    expect(await cb.text()).toContain("came from somewhere else");
    expect((await store.connections(boss.a.id)).google).toBeUndefined();
  });

  it("names the client on the app approval page", async () => {
    const { bossIn } = await agencyWithMember("viewer");
    const reg = await fetch(origin + "/register", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ redirect_uris: "https://claude.ai/cb", token_endpoint_auth_method: "none", client_name: "Claude" }).toString() });
    const { client_id } = (await reg.json()) as { client_id: string };
    const q = new URLSearchParams({ client_id, redirect_uri: "https://claude.ai/cb", response_type: "code", code_challenge: "a".repeat(43), code_challenge_method: "S256" });
    const page = await (await get(`/authorize?${q}`, bossIn)).text();
    expect(page).toContain("of the client <strong>Acme</strong>");
  });

  it("disables an agency's clients along with it, and brings them back with it", async () => {
    const { boss, acmeId } = await agencyWithMember("viewer");
    await store.setEnabled(acmeId, true, "x");
    const site = new SiteStore(store);
    await site.disableAccount(boss.a.id, "owner@shipsar.com", "abuse");
    expect(await store.disabled(acmeId)).toBe(true);
    expect(await store.enabled(acmeId)).toBe(false);
    await site.enableAccount(boss.a.id);
    expect(await store.disabled(acmeId)).toBe(false);
    expect(await store.disabled(boss.a.id)).toBe(false);
  });
});

describe("PDF writer", () => {
  it("measures, wraps and encodes text for the standard fonts", () => {
    expect(textWidth("Hello", 10)).toBeCloseTo(22.78, 1);
    expect(wrap("one two three four five six", 10, 50).length).toBeGreaterThan(1);
    expect(winAnsi("Caf\u00e9 \u2013 \u0928")).toEqual(Buffer.from([0x43, 0x61, 0x66, 0xe9, 0x20, 0x96, 0x20, 0x3f]));
  });

  it("decodes PNGs with transparency and refuses other files", () => {
    const img = readPng(tinyPng());
    expect(img).toMatchObject({ kind: "raw", width: 2, height: 1, components: 3 });
    expect(img.kind === "raw" && img.alpha).toBeTruthy();
    expect(() => readImage(Buffer.from("GIF89a"))).toThrow(/PNG or JPEG/);
  });

  it("renders a report as a well-formed PDF, with the logo and every section", () => {
    const report: MonthlyReport = {
      month: "2026-11",
      monthName: "November 2026",
      range: { start: "2026-11-01", end: "2026-11-30" },
      previous: { start: "2026-10-01", end: "2026-10-31" },
      site: "acme.io",
      sections: [
        {
          title: "Google Search",
          metrics: [
            { label: "Clicks", now: 120, before: 100, kind: "count" },
            { label: "Average position", now: 8.2, before: 9.5, kind: "position" },
          ],
          daily: { label: "Clicks per day", values: Array.from({ length: 30 }, (_, i) => ({ day: `2026-11-${String(i + 1).padStart(2, "0")}`, value: i })) },
          tables: [{ title: "Top searches", columns: ["Search", "Clicks"], rows: Array.from({ length: 60 }, (_, i) => [`keyword ${i}`, String(60 - i)]) }],
        },
        { title: "Instagram", metrics: [], problem: "Instagram isn't connected for this account." },
      ],
    };
    const pdf = renderReport({ report, branding: { brandName: "Bright Agency", logo: readPng(tinyPng()), logoSource: null, primary: "#14213d", accent: "#ef6a4c", footer: null }, clientName: "Acme" });
    const text = pdf.toString("latin1");
    expect(text.startsWith("%PDF-1.4")).toBe(true);
    expect(text).toContain("/SMask");
    expect(text.match(/\/Type \/Page /g)!.length).toBeGreaterThan(1); // the long table runs onto a second page
    // The xref offsets point at the objects.
    const start = Number(text.match(/startxref\n(\d+)/)![1]);
    expect(text.slice(start, start + 4)).toBe("xref");
    const first = Number(text.slice(start).split("\n")[3].slice(0, 10));
    expect(text.slice(first, first + 7)).toBe("1 0 obj");
    expect(changeText({ label: "x", now: 120, before: 100, kind: "count" }, "October")).toEqual(["+20% vs October", true]);
    expect(changeText({ label: "x", now: 8, before: 9, kind: "position" }, "October")).toEqual(["better by 1.0 vs October", true]);
  });
});

describe("client report helpers", () => {
  it("picks months and recipients", () => {
    expect(lastMonth(new Date("2026-01-03T00:00:00Z"))).toBe("2025-12");
    expect(monthRange("2026-02")).toMatchObject({ start: "2026-02-01", end: "2026-02-28", previous: { start: "2026-01-01", end: "2026-01-31" } });
    expect(parseRecipients("A@x.com, b@y.com\nA@x.com")).toEqual({ list: ["a@x.com", "b@y.com"] });
    expect(parseRecipients("a@x.com,b@x.com,c@x.com,d@x.com,e@x.com,f@x.com")).toHaveProperty("error");
    expect(parseRecipients("ws-1@workspaces.socioweft.invalid")).toHaveProperty("error");
  });

  it("fetches a logo only from the public internet, without following redirects", async () => {
    expect(privateAddress("10.1.2.3")).toBe(true);
    expect(privateAddress("169.254.169.254")).toBe(true);
    expect(privateAddress("::ffff:127.0.0.1")).toBe(true);
    expect(privateAddress("93.184.216.34")).toBe(false);
    expect(await fetchLogo("http://acme.io/logo.png")).toHaveProperty("error");
    expect(await fetchLogo("https://internal.acme.io/logo.png", { lookup: async () => ["10.0.0.5"] })).toHaveProperty("error");
    const png = tinyPng();
    let asked: RequestInit | undefined;
    const ok = await fetchLogo("https://cdn.acme.io/logo.png", { lookup: async () => ["93.184.216.34"], fetch: async (_u, init) => ((asked = init), new Response(new Uint8Array(png))) });
    expect(ok).toHaveProperty("json");
    expect(asked?.redirect).toBe("manual");
    expect(await fetchLogo("https://cdn.acme.io/logo.png", { lookup: async () => ["93.184.216.34"], fetch: async () => new Response(null, { status: 302, headers: { location: "http://10.0.0.1/" } }) })).toHaveProperty("error");
  });

  it("sends each monthly report once, in the first week", async () => {
    const store = newStore();
    const a = (await store.createAccount("boss@agency.com", { verified: true }))!;
    await new ReportStore(store).saveSchedule(a.id, ["client@acme.io"], true);
    const mail: string[] = [];
    const mailer: Mailer = { send: async (to) => void mail.push(to) };
    const run = (day: string) => sendMonthlyReports({ store, workspaces: new WorkspaceStore(store), config: { google: null, meta: null }, mailer, now: new Date(day), deadline: Date.now() + 30_000 });
    expect(await run("2026-12-15T02:00:00Z")).toEqual({ sent: 0, failed: 0 });
    expect(await run("2026-12-01T02:00:00Z")).toEqual({ sent: 1, failed: 0 });
    expect(await run("2026-12-02T02:00:00Z")).toEqual({ sent: 0, failed: 0 });
    expect(mail).toEqual(["client@acme.io"]);
  });
});

describe("monthly report emails: once only, one per address, with unsubscribe", () => {
  const setup = async () => {
    const store = newStore();
    const a = (await store.createAccount("boss@agency.com", { verified: true }))!;
    await new ReportStore(store).saveSchedule(a.id, ["client@acme.io", "ceo@acme.io"], true);
    const mail: { to: string; text: string; headers?: Record<string, string> }[] = [];
    const mailer: Mailer = { send: async (to, _s, text, opts) => void mail.push({ to, text, headers: opts?.headers }) };
    const run = () =>
      sendMonthlyReports({ store, workspaces: new WorkspaceStore(store), config: { google: null, meta: null, publicUrl: "https://app.example.org", sessionSecret: SECRET }, mailer, now: new Date("2026-12-01T02:00:00Z"), deadline: Date.now() + 30_000 });
    return { store, a, mail, run };
  };

  it("sends each address its own email, with a one-click unsubscribe header and link", async () => {
    const { mail, run } = await setup();
    expect(await run()).toEqual({ sent: 1, failed: 0 });
    expect(mail.map((m) => m.to)).toEqual(["client@acme.io", "ceo@acme.io"]);
    for (const m of mail) {
      expect(m.headers?.["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");
      const url = m.headers!["List-Unsubscribe"].slice(1, -1);
      expect(url).toMatch(/^https:\/\/app\.example\.org\/unsubscribe\?t=/);
      expect(m.text).toContain(url);
    }
    expect(mail[0].headers!["List-Unsubscribe"]).not.toBe(mail[1].headers!["List-Unsubscribe"]);
  });

  it("doesn't send twice when two runs overlap, or after a run was cut off once it had started", async () => {
    const { store, a, mail, run } = await setup();
    const [x, y] = await Promise.all([run(), run()]);
    expect(x.sent + y.sent).toBe(1);
    expect(mail).toHaveLength(2);
    // A run that died after taking the month (and maybe sending): the next one sends nothing.
    await new ReportStore(store).saveSchedule(a.id, ["client@acme.io"], true);
    const fresh = await setup();
    expect(await new ReportStore(fresh.store).claimMonth(fresh.a.id, "2026-11")).toBe(true);
    expect(await fresh.run()).toEqual({ sent: 0, failed: 0 });
    expect(fresh.mail).toHaveLength(0);
  });
});

describe("rank tracker", () => {
  it("checks keywords with the account's DataForSEO, once a day, and adds up movement", async () => {
    const store = newStore();
    const a = (await store.createAccount("a@x.com", { verified: true }))!;
    const ranks = new RankStore(store);
    const added = (await ranks.add(a.id, ["Best Shoes", "best shoes", "running shoes"], { market: "india", locationCode: null, locationName: null, device: "mobile", depth: 30 })) as { added: { id: string }[] };
    expect(added.added).toHaveLength(2);
    // No DataForSEO yet: tried once today, with the reason.
    await checkAccount({ store, ranks, http: { fetch: fetch, now: Date.now }, accountId: a.id, keywords: await ranks.keywords(a.id), deadline: Date.now() + 10_000 });
    expect((await ranks.keywords(a.id))[0].lastError).toMatch(/DataForSEO isn't connected/);
    expect(await ranks.due()).toEqual([]);

    await store.setConnection(a.id, "site", { url: "https://www.acme.io" });
    await store.setConnection(a.id, "dataforseo", { login: "l", password: "p" });
    const bodies: unknown[] = [];
    const http = {
      now: Date.now,
      fetch: async (_u: string, init?: RequestInit) => {
        const task = JSON.parse(String(init?.body))[0];
        bodies.push(task);
        const items = task.keyword === "best shoes" ? [{ type: "organic", rank_group: 1, domain: "rival.com", url: "https://rival.com" }, { type: "organic", rank_group: 4, domain: "www.acme.io", url: "https://www.acme.io/shoes" }] : [];
        return new Response(JSON.stringify({ status_code: 20000, cost: 0.006, tasks: [{ status_code: 20000, result: [{ keyword: task.keyword, items }] }] }));
      },
    };
    const r = await checkAccount({ store, ranks, http, accountId: a.id, keywords: await ranks.keywords(a.id), deadline: Date.now() + 10_000 });
    expect(r).toMatchObject({ checked: 2, failed: 0 });
    expect(bodies[0]).toMatchObject({ location_code: 2356, device: "mobile", depth: 30 });
    const sum = await ranks.summary(a.id);
    expect(sum.find((k) => k.keyword === "best shoes")?.latest).toMatchObject({ position: 4, url: "https://www.acme.io/shoes" });
    expect(sum.find((k) => k.keyword === "running shoes")?.latest?.position).toBeNull();
    expect(await ranks.spent(a.id, 30)).toBeCloseTo(0.012, 3);
    expect(movement({ day: "a", position: 9, url: null }, { day: "b", position: 4, url: null }, 30)).toBe(5);
    expect(movement({ day: "a", position: null, url: null }, { day: "b", position: 20, url: null }, 30)).toBe(11);
  });

  it("gives Claude the history, and asks before adding paid daily checks", async () => {
    const store = newStore();
    const a = (await store.createAccount("a@x.com", { verified: true }))!;
    await store.setEnabled(a.id, true, a.email);
    await store.setConnection(a.id, "site", { url: "https://acme.io" });
    const server = buildServer({ gate: new StoreGate(store, a.id, "Claude"), ranks: { store: new RankStore(store), accountId: a.id } });
    const [x, y] = InMemoryTransport.createLinkedPair();
    await server.connect(x);
    const client = new Client({ name: "t", version: "1" });
    await client.connect(y);
    const out = (r: unknown) => JSON.parse((r as { content: { text: string }[] }).content[0].text);
    const dry = out(await client.callTool({ name: "rank_track", arguments: { keywords: ["shoes", "boots"] } }));
    expect(dry).toMatchObject({ dry_run: true, estimated_cost_usd_per_month: 0.36 });
    expect(out(await client.callTool({ name: "rank_tracked", arguments: {} })).count).toBe(0);
    await client.callTool({ name: "rank_track", arguments: { keywords: ["shoes"], dry_run: false } });
    const listed = out(await client.callTool({ name: "rank_tracked", arguments: {} }));
    expect(listed.keywords[0]).toMatchObject({ keyword: "shoes", position: null });
  });
});

describe("Business Profile", () => {
  it("builds updates and calls Google with the Business Profile token", async () => {
    expect(postBody({ summary: "Hi", cta: { type: "LEARN_MORE", url: "https://acme.io" } })).toMatchObject({ topicType: "STANDARD", callToAction: { actionType: "LEARN_MORE", url: "https://acme.io" } });
    expect(postBody({ summary: "Call us", cta: { type: "CALL" } }).callToAction).toEqual({ actionType: "CALL" });
    const calls: { url: string; method?: string; body?: string }[] = [];
    const c = new GbpClient({ identity: "x", accessToken: async () => "tok" }, async (url, init) => {
      calls.push({ url, method: init?.method, body: init?.body as string | undefined });
      return new Response("{}");
    });
    const store = newStore();
    const a = (await store.createAccount("a@x.com", { verified: true }))!;
    await store.setEnabled(a.id, true, a.email);
    const server = buildServer({ gate: new StoreGate(store, a.id, "Claude", "Set the website first."), gbp: { client: c, location: "accounts/1/locations/2", locationTitle: "Acme Store" } });
    const [x, y] = InMemoryTransport.createLinkedPair();
    await server.connect(x);
    const client = new Client({ name: "t", version: "1" });
    await client.connect(y);
    const out = (r: unknown) => JSON.parse((r as { content: { text: string }[] }).content[0].text);
    expect(out(await client.callTool({ name: "gbp_review_reply", arguments: { review_id: "abcd1234", comment: "Thank you!" } }))).toMatchObject({ dry_run: true });
    expect(calls).toHaveLength(0);
    await client.callTool({ name: "gbp_review_reply", arguments: { review_id: "abcd1234", comment: "Thank you!", dry_run: false } });
    expect(calls[0]).toMatchObject({ url: "https://mybusiness.googleapis.com/v4/accounts/1/locations/2/reviews/abcd1234/reply", method: "PUT", body: JSON.stringify({ comment: "Thank you!" }) });
    const log = await store.recent(a.id, 10);
    expect(log.some((e) => e.resource === "business-profile" && e.outcome === "dry_run")).toBe(true);
  });

  it("tells Claude why there are no locations", async () => {
    const store = newStore();
    const a = (await store.createAccount("a@x.com", { verified: true }))!;
    const c = new GbpClient({ identity: "x", accessToken: async () => "tok" }, async () => new Response("{}"));
    const server = buildServer({ gate: new StoreGate(store, a.id, "Claude"), gbp: { client: c, locations: [], locationsProblem: "Quota exceeded" } });
    const [x, y] = InMemoryTransport.createLinkedPair();
    await server.connect(x);
    const client = new Client({ name: "t", version: "1" });
    await client.connect(y);
    const r = (await client.callTool({ name: "gbp_locations", arguments: {} })) as { content: { text: string }[] };
    expect(JSON.parse(r.content[0].text)).toEqual({ in_use: null, locations: [], problem: "Quota exceeded" });
  });
});
