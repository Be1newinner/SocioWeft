import { generateKeyPairSync, createVerify } from "node:crypto";
import { describe, expect, it, beforeEach } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { FetchLike } from "../src/gate.js";
import { FetchGate } from "./fetchGate.js";
import { GOOGLE_SCOPES, GoogleAccountAuth, GoogleAuth, GoogleClient, parseServiceAccount } from "../src/google/auth.js";
import { readGoogleConfig } from "../src/google/config.js";
import { searchConsoleRange } from "../src/google/dates.js";
import { urlBelongsTo } from "../src/google/searchConsole.js";
import { buildServer } from "../src/tools.js";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const KEY_JSON = JSON.stringify({ type: "service_account", client_email: "shipsar-mcp@shipsar-mcp.iam.gserviceaccount.com", private_key: PEM, token_uri: "https://evil.example.com/token" });
const ENV = { GOOGLE_SERVICE_ACCOUNT_JSON: KEY_JSON, GA4_PROPERTY_ID: "123456789" };

type Call = { method: string; url: URL; body?: unknown; headers: Record<string, string> };

/** Google's token endpoint, Search Console, GA4 Data API and the gate, faked. */
function fakeWorld(calls: Call[], { adminAllows = true, googleStatus = 200 } = {}): FetchLike {
  return async (input, init) => {
    const url = new URL(input);
    const method = init?.method ?? "GET";
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const raw = init?.body ? String(init.body) : undefined;
    const body = raw && headers["content-type"] === "application/json" ? JSON.parse(raw) : raw;
    calls.push({ method, url, body, headers });
    const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });

    if (url.hostname === "admin.example.com") {
      if (!adminAllows) return json({ success: false, message: "MCP access is switched off in the admin panel (Settings > MCP)." }, 403);
      return json({ success: true, data: { allowed: true } });
    }
    if (url.href === "https://oauth2.googleapis.com/token") {
      if (String(raw).includes("grant_type=refresh_token")) return json({ access_token: "ya29.test", expires_in: 3599, scope: GOOGLE_SCOPES.join(" "), token_type: "Bearer" });
      return json({ access_token: "ya29.test", expires_in: 3600 });
    }
    if (headers.authorization !== "Bearer ya29.test") return json({ error: { message: "no token" } }, 401);
    if (googleStatus !== 200) return json({ error: { code: googleStatus, message: "User does not have sufficient permission for site 'sc-domain:shipsar.com'." } }, googleStatus);
    if (url.pathname.endsWith("/searchAnalytics/query"))
      return json({ rows: [{ keys: ["web development company in delhi", "https://www.shipsar.com/"], clicks: 3, impressions: 120, ctr: 0.025, position: 8.4321 }], responseAggregationType: "byPage" });
    if (url.pathname === "/webmasters/v3/sites") return json({ siteEntry: [{ siteUrl: "sc-domain:shipsar.com", permissionLevel: "siteRestrictedUser" }] });
    if (url.pathname.endsWith("/sitemaps")) return json({ sitemap: [{ path: "https://www.shipsar.com/sitemap.xml", isPending: false }] });
    if (url.pathname === "/v1/urlInspection/index:inspect") return json({ inspectionResult: { indexStatusResult: { verdict: "PASS", coverageState: "Submitted and indexed" } } });
    if (url.pathname.endsWith(":runReport"))
      return json({
        dimensionHeaders: [{ name: "pagePath" }],
        metricHeaders: [{ name: "sessions", type: "TYPE_INTEGER" }, { name: "engagementRate", type: "TYPE_FLOAT" }],
        rows: [{ dimensionValues: [{ value: "/" }], metricValues: [{ value: "42" }, { value: "0.61234" }] }],
        totals: [{ metricValues: [{ value: "42" }, { value: "0.61234" }] }],
        rowCount: 3,
        metadata: { timeZone: "Asia/Calcutta", currencyCode: "INR" },
      });
    if (url.pathname.endsWith(":runRealtimeReport")) return json({ metricHeaders: [{ name: "activeUsers", type: "TYPE_INTEGER" }], rows: [{ metricValues: [{ value: "2" }] }], rowCount: 1 });
    if (url.pathname.endsWith("/metadata"))
      return json({ dimensions: [{ apiName: "pagePath", uiName: "Page path", category: "Page / screen" }, { apiName: "customEvent:form_name", uiName: "Form name", customDefinition: true }], metrics: [{ apiName: "sessions", uiName: "Sessions", type: "TYPE_INTEGER" }] });
    return json({ error: { message: "not found" } }, 404);
  };
}

async function connect(fetchImpl: FetchLike, env: NodeJS.ProcessEnv = ENV) {
  const gate = new FetchGate(fetchImpl);
  const config = readGoogleConfig(env);
  const google = {
    config,
    client: config.account ? new GoogleClient(new GoogleAuth(config.account, fetchImpl), fetchImpl) : undefined,
    oauthClient: config.oauthAccount ? new GoogleClient(new GoogleAccountAuth(config.oauthAccount, fetchImpl), fetchImpl) : undefined,
  };
  const server = buildServer({ gate, google });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

const text = (r: unknown) => (r as { content: { text: string }[] }).content[0].text;
const out = (r: unknown) => JSON.parse(text(r));
const google = (calls: Call[]) => calls.filter((c) => c.url.hostname.endsWith("googleapis.com") && !c.url.href.startsWith("https://oauth2."));
const admin = (calls: Call[]) => calls.filter((c) => c.url.hostname === "admin.example.com");

describe("Google service account sign-in", () => {
  it("signs a read-only JWT with the key and always sends it to Google's own token URL", async () => {
    const calls: Call[] = [];
    const auth = new GoogleAuth(parseServiceAccount(KEY_JSON), fakeWorld(calls), () => 1_800_000_000_000);
    expect(await auth.accessToken()).toBe("ya29.test");
    expect(await auth.accessToken()).toBe("ya29.test");
    expect(calls).toHaveLength(1); // reused, not fetched again
    expect(calls[0].url.href).toBe("https://oauth2.googleapis.com/token");

    const assertion = new URLSearchParams(String(calls[0].body)).get("assertion")!;
    const [h, c, sig] = assertion.split(".");
    const claims = JSON.parse(Buffer.from(c, "base64url").toString());
    expect(claims).toMatchObject({ iss: "shipsar-mcp@shipsar-mcp.iam.gserviceaccount.com", aud: "https://oauth2.googleapis.com/token", iat: 1_800_000_000, exp: 1_800_003_600 });
    expect(claims.scope.split(" ")).toEqual([...GOOGLE_SCOPES]);
    expect(claims.scope).not.toMatch(/auth\/(webmasters|analytics)(\s|$)|edit|manage/);
    const v = createVerify("RSA-SHA256");
    v.update(`${h}.${c}`);
    expect(v.verify(publicKey, Buffer.from(sig, "base64url"))).toBe(true);
  });

  it("reads the key as JSON or base64, and explains a bad one", () => {
    expect(parseServiceAccount(Buffer.from(KEY_JSON).toString("base64")).client_email).toContain("@");
    const escaped = JSON.stringify({ client_email: "a@b.iam.gserviceaccount.com", private_key: PEM.replace(/\n/g, "\\n") });
    expect(parseServiceAccount(escaped).private_key).toContain("\n");
    expect(() => parseServiceAccount("{not json")).toThrow(/not valid JSON/);
    expect(() => parseServiceAccount(JSON.stringify({ type: "authorized_user" }))).toThrow(/service account/);
  });

  it("says which env var is missing or wrong", () => {
    expect(readGoogleConfig({}).problems.searchConsole).toMatch(/GOOGLE_SERVICE_ACCOUNT_JSON/);
    expect(readGoogleConfig({ GOOGLE_SERVICE_ACCOUNT_JSON: KEY_JSON }).problems).toEqual({ analytics: expect.stringMatching(/GA4_PROPERTY_ID/) });
    expect(readGoogleConfig({ ...ENV, GA4_PROPERTY_ID: "G-555Y0FNTVZ" }).problems.analytics).toMatch(/numeric/);
    expect(readGoogleConfig({ ...ENV, GA4_PROPERTY_ID: "properties/987" }).ga4PropertyId).toBe("987");
    expect(readGoogleConfig(ENV).gscSites).toEqual(["sc-domain:shipsar.com", "sc-domain:shipsar.in"]);
  });
});

describe("Search Console tools", () => {
  let calls: Call[];
  beforeEach(() => {
    calls = [];
  });

  it("asks the gate first, then queries Search Console with the filters", async () => {
    const client = await connect(fakeWorld(calls));
    const r = out(
      await client.callTool({
        name: "gsc_search_analytics",
        arguments: { start_date: "2025-09-01", end_date: "2026-12-14", dimensions: ["query", "page"], filters: [{ dimension: "country", expression: "ind" }], row_limit: 500 },
      }),
    );
    expect(r.rows).toEqual([{ query: "web development company in delhi", page: "https://www.shipsar.com/", clicks: 3, impressions: 120, ctr_percent: 2.5, position: 8.4 }]);

    const gate = admin(calls)[0];
    expect(calls.indexOf(gate)).toBeLessThan(calls.indexOf(google(calls)[0]));
    expect(gate.url.pathname).toBe("/api/mcp/google");
    expect(gate.headers["x-mcp-tool"]).toBe("gsc_search_analytics");
    expect(gate.body).toMatchObject({ resource: "search-console", target: "sc-domain:shipsar.com", outcome: "read", params: { start_date: "2025-09-01" } });

    const q = google(calls)[0];
    expect(q.url.href).toBe("https://www.googleapis.com/webmasters/v3/sites/sc-domain%3Ashipsar.com/searchAnalytics/query");
    expect(q.body).toEqual({
      startDate: "2025-09-01",
      endDate: "2026-12-14",
      dimensions: ["query", "page"],
      type: "web",
      rowLimit: 500,
      startRow: 0,
      dataState: "all",
      dimensionFilterGroups: [{ groupType: "and", filters: [{ dimension: "country", operator: "equals", expression: "ind" }] }],
    });
  });

  it("sends nothing to Google when the gate refuses (switch off)", async () => {
    const client = await connect(fakeWorld(calls, { adminAllows: false }));
    const r = await client.callTool({ name: "gsc_list_sitemaps", arguments: {} });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("switched off");
    expect(google(calls)).toHaveLength(0);
  });

  it("logs a refused Google call as failed and says how to fix access", async () => {
    const client = await connect(fakeWorld(calls, { googleStatus: 403 }));
    const r = await client.callTool({ name: "gsc_list_sitemaps", arguments: { site: "sc-domain:shipsar.in" } });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("shipsar-mcp@shipsar-mcp.iam.gserviceaccount.com is added as a user");
    expect(admin(calls).map((c) => (c.body as { outcome: string }).outcome)).toEqual(["read", "failed"]);
  });

  it("reads only the allowed properties", async () => {
    const client = await connect(fakeWorld(calls));
    const r = await client.callTool({ name: "gsc_search_analytics", arguments: { site: "sc-domain:example.com" } });
    expect(r.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it("inspects a URL against the property it belongs to, and refuses other sites", async () => {
    const client = await connect(fakeWorld(calls));
    const r = out(await client.callTool({ name: "gsc_inspect_url", arguments: { url: "https://www.shipsar.com/services/saas-development" } }));
    expect(r.indexStatusResult.verdict).toBe("PASS");
    expect(google(calls)[0].body).toEqual({ inspectionUrl: "https://www.shipsar.com/services/saas-development", siteUrl: "sc-domain:shipsar.com", languageCode: "en-US" });

    const other = await client.callTool({ name: "gsc_inspect_url", arguments: { url: "https://notshipsar.com/" } });
    expect(other.isError).toBe(true);
  });

  it("lists sites and names properties still to share with the service account", async () => {
    const client = await connect(fakeWorld(calls));
    const r = out(await client.callTool({ name: "gsc_list_sites", arguments: {} }));
    expect(r.signed_in_as).toBe("shipsar-mcp@shipsar-mcp.iam.gserviceaccount.com");
    expect(r.not_shared_yet).toEqual(["sc-domain:shipsar.in"]);
  });

  it("says what to set up when the key isn't there, without calling anyone", async () => {
    const client = await connect(fakeWorld(calls), {});
    const r = await client.callTool({ name: "gsc_list_sites", arguments: {} });
    expect(r.isError).toBe(true);
    expect(text(r)).toMatch(/GOOGLE_SERVICE_ACCOUNT_JSON/);
    expect(calls).toHaveLength(0);
  });
});

const OAUTH_ENV = { GOOGLE_OAUTH_CLIENT_ID: "123.apps.googleusercontent.com", GOOGLE_OAUTH_CLIENT_SECRET: "secret", GOOGLE_OAUTH_REFRESH_TOKEN: "1//refresh", GOOGLE_OAUTH_EMAIL: "shipsar.seo@gmail.com" };
const grants = (calls: Call[]) => calls.filter((c) => c.url.href === "https://oauth2.googleapis.com/token").map((c) => new URLSearchParams(String(c.body)).get("grant_type"));

describe("Google account (Gmail) sign-in", () => {
  let calls: Call[];
  beforeEach(() => {
    calls = [];
  });

  it("is used for Search Console and GA4 in place of the service account", async () => {
    const client = await connect(fakeWorld(calls), { ...ENV, ...OAUTH_ENV });
    const r = out(await client.callTool({ name: "gsc_list_sites", arguments: {} }));
    expect(r.signed_in_as).toBe("shipsar.seo@gmail.com");
    expect(r.fix).toMatch(/Add shipsar\.seo@gmail\.com as a Restricted user/);
    expect((await client.callTool({ name: "ga_run_report", arguments: {} })).isError).toBeFalsy();
    expect(grants(calls)).toEqual(["refresh_token"]); // one token, reused; the service account isn't used
    const refresh = new URLSearchParams(String(calls.find((c) => String(c.body).includes("refresh_token"))!.body));
    expect(Object.fromEntries(refresh)).toEqual({ grant_type: "refresh_token", client_id: "123.apps.googleusercontent.com", client_secret: "secret", refresh_token: "1//refresh" });
  });

  it("works with no service account key at all", async () => {
    const client = await connect(fakeWorld(calls), { ...OAUTH_ENV, GA4_PROPERTY_ID: "123456789" });
    expect((await client.callTool({ name: "gsc_list_sites", arguments: {} })).isError).toBeFalsy();
    expect((await client.callTool({ name: "ga_realtime", arguments: {} })).isError).toBeFalsy();
  });

  it("names the GOOGLE_OAUTH_* vars that are missing when only some are set", () => {
    const { problems } = readGoogleConfig({ ...ENV, GOOGLE_OAUTH_CLIENT_ID: "x" });
    expect(problems.searchConsole).toMatch(/GOOGLE_OAUTH_CLIENT_SECRET, GOOGLE_OAUTH_REFRESH_TOKEN missing/);
    expect(problems.analytics).toBe(problems.searchConsole);
    expect(readGoogleConfig({ ...ENV, ...OAUTH_ENV }).problems).toEqual({});
    expect(readGoogleConfig({}).problems.searchConsole).toMatch(/Neither GOOGLE_SERVICE_ACCOUNT_JSON nor/);
  });

  it("refuses a token that holds more than the read-only scopes", async () => {
    const wide: FetchLike = async () => new Response(JSON.stringify({ access_token: "ya29.x", expires_in: 3600, scope: `${GOOGLE_SCOPES[0]} https://www.googleapis.com/auth/webmasters` }));
    await expect(new GoogleAccountAuth(readGoogleConfig(OAUTH_ENV).oauthAccount!, wide).accessToken()).rejects.toThrow(/must hold only the read-only scopes/);
  });

  it("says to sign in again when Google has revoked the refresh token", async () => {
    const revoked: FetchLike = async () => new Response(JSON.stringify({ error: "invalid_grant", error_description: "Token has been expired or revoked." }), { status: 400 });
    await expect(new GoogleAccountAuth(readGoogleConfig(OAUTH_ENV).oauthAccount!, revoked).accessToken()).rejects.toThrow(/google-sign-in\.mjs again/);
  });

  it("reuses the access token until it's about to run out", async () => {
    let now = 1_800_000_000_000;
    const auth = new GoogleAccountAuth(readGoogleConfig(OAUTH_ENV).oauthAccount!, fakeWorld(calls), () => now);
    await auth.accessToken();
    await auth.accessToken();
    now += 3_600_000;
    await auth.accessToken();
    expect(calls).toHaveLength(2);
  });
});

describe("Google Analytics tools", () => {
  let calls: Call[];
  beforeEach(() => {
    calls = [];
  });

  it("runs a report with filters, ordering and a comparison period", async () => {
    const client = await connect(fakeWorld(calls));
    const r = out(
      await client.callTool({
        name: "ga_run_report",
        arguments: {
          start_date: "28daysAgo",
          end_date: "yesterday",
          compare_start_date: "56daysAgo",
          compare_end_date: "29daysAgo",
          dimensions: ["pagePath"],
          metrics: ["sessions", "engagementRate"],
          filters: [{ dimension: "pagePath", match: "BEGINS_WITH", value: "/insights/" }, { dimension: "country", value: "India", exclude: true }],
          order_by: { field: "sessions" },
          limit: 2,
        },
      }),
    );
    expect(r.rows).toEqual([{ pagePath: "/", sessions: 42, engagementRate: 0.612 }]);
    expect(r.more).toContain("offset: 1");
    expect(r.time_zone).toBe("Asia/Calcutta");

    expect(admin(calls)[0].body).toMatchObject({ resource: "analytics", target: "properties/123456789" });
    const q = google(calls)[0];
    expect(q.url.href).toBe("https://analyticsdata.googleapis.com/v1beta/properties/123456789:runReport");
    expect(q.body).toMatchObject({
      dateRanges: [
        { startDate: "28daysAgo", endDate: "yesterday", name: "current" },
        { startDate: "56daysAgo", endDate: "29daysAgo", name: "previous" },
      ],
      dimensions: [{ name: "pagePath" }],
      metrics: [{ name: "sessions" }, { name: "engagementRate" }],
      orderBys: [{ metric: { metricName: "sessions" }, desc: true }],
      dimensionFilter: {
        andGroup: {
          expressions: [
            { filter: { fieldName: "pagePath", stringFilter: { matchType: "BEGINS_WITH", value: "/insights/", caseSensitive: false } } },
            { notExpression: { filter: { fieldName: "country", stringFilter: { matchType: "EXACT", value: "India", caseSensitive: false } } } },
          ],
        },
      },
    });
  });

  it("lists key events, only those above zero", async () => {
    const client = await connect(fakeWorld(calls));
    await client.callTool({ name: "ga_key_events", arguments: { by: "sessionSource" } });
    expect(google(calls)[0].body).toMatchObject({
      dimensions: [{ name: "eventName" }, { name: "sessionSource" }],
      metrics: [{ name: "keyEvents" }, { name: "eventCount" }],
      metricFilter: { filter: { fieldName: "keyEvents", numericFilter: { operation: "GREATER_THAN" } } },
    });
  });

  it("reads realtime users and the property's field names", async () => {
    const client = await connect(fakeWorld(calls));
    expect(out(await client.callTool({ name: "ga_realtime", arguments: {} })).rows).toEqual([{ activeUsers: 2 }]);
    const fields = out(await client.callTool({ name: "ga_list_fields", arguments: { q: "form" } }));
    expect(fields.dimensions).toEqual([{ name: "customEvent:form_name", label: "Form name", custom: true }]);
    expect(fields.metrics).toEqual([]);
  });

  it("refuses bad dates and field names before calling anyone", async () => {
    const client = await connect(fakeWorld(calls));
    expect((await client.callTool({ name: "ga_run_report", arguments: { start_date: "last month" } })).isError).toBe(true);
    expect((await client.callTool({ name: "ga_run_report", arguments: { dimensions: ["page path; drop"] } })).isError).toBe(true);
    expect((await client.callTool({ name: "ga_run_report", arguments: { compare_start_date: "56daysAgo" } })).isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it("explains a missing GA4 property id while Search Console still works", async () => {
    const client = await connect(fakeWorld(calls), { GOOGLE_SERVICE_ACCOUNT_JSON: KEY_JSON });
    const r = await client.callTool({ name: "ga_run_report", arguments: {} });
    expect(text(r)).toMatch(/GA4_PROPERTY_ID/);
    expect((await client.callTool({ name: "gsc_list_sites", arguments: {} })).isError).toBeFalsy();
  });
});

describe("dates and URLs", () => {
  it("defaults to the last N days ending yesterday", () => {
    expect(searchConsoleRange(undefined, undefined, 28, new Date("2026-12-16T10:00:00Z"))).toEqual({ start: "2026-11-18", end: "2026-12-15" });
    expect(() => searchConsoleRange("2026-02-30", "2026-03-01", 28)).toThrow(/start_date/);
    expect(() => searchConsoleRange("2026-03-02", "2026-03-01", 28)).toThrow(/after/);
  });

  it("matches a page to its domain property", () => {
    expect(urlBelongsTo("https://www.shipsar.com/x", "sc-domain:shipsar.com")).toBe(true);
    expect(urlBelongsTo("https://shipsar.com.evil.com/x", "sc-domain:shipsar.com")).toBe(false);
    expect(urlBelongsTo("https://www.shipsar.com/x", "https://www.shipsar.com/")).toBe(true);
    expect(urlBelongsTo("ftp://shipsar.com/x", "sc-domain:shipsar.com")).toBe(false);
  });
});
