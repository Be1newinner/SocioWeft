import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { classify, conversionReport, metricsFor, summarize, type InstagramLookup } from "../src/attribution/report.js";
import { bioUtm, dmUtm, hasUtm, isInstagramSource, originOf, slug, tagUrl, utmFor } from "../src/attribution/utm.js";
import type { ExternalCallEntry, ExternalGate, GoogleReadEntry } from "../src/gate.js";
import type { GoogleClient } from "../src/google/auth.js";
import { readGoogleConfig } from "../src/google/config.js";
import { GraphClient } from "../src/instagram/graph.js";
import { buildServer } from "../src/tools.js";

const rule = (posts: { mode: string; mediaIds: string[]; boundMediaId?: string }) => ({ id: "rule_abc123", config: { posts } });

describe("UTM convention", () => {
  it("tags a link, keeping its own query", () => {
    expect(tagUrl("https://acme.io/shop?ref=x", utmFor("story", { mediaId: "1790001", content: "Diwali Story!" }))).toBe(
      "https://acme.io/shop?ref=x&utm_source=instagram&utm_medium=story&utm_campaign=post_1790001&utm_content=diwali-story",
    );
  });

  it("keeps the existing query byte for byte, so signed and affiliate links still work", () => {
    expect(tagUrl("https://pay.example.org/c?sig=a%2Fb&flag&q=a/b,c#top", utmFor("dm"))).toBe("https://pay.example.org/c?sig=a%2Fb&flag&q=a/b,c&utm_source=instagram&utm_medium=dm&utm_campaign=sw_dm#top");
    expect(tagUrl("https://acme.io", utmFor("bio"))).toBe("https://acme.io/?utm_source=instagram&utm_medium=bio&utm_campaign=sw_bio");
  });

  it("leaves links already tagged by hand, and anything that isn't http(s)", () => {
    expect(tagUrl("https://acme.io/?UTM_Source=newsletter", utmFor("dm"))).toBe("https://acme.io/?UTM_Source=newsletter");
    expect(hasUtm("https://acme.io/?utm_campaign=x")).toBe(true);
    expect(tagUrl("mailto:hi@acme.io", utmFor("dm"))).toBe("mailto:hi@acme.io");
    expect(tagUrl("not a url", utmFor("dm"))).toBe("not a url");
  });

  it("ties a DM automation to its post only when it has exactly one", () => {
    expect(dmUtm(rule({ mode: "specific", mediaIds: ["111"] }))).toEqual({ source: "instagram", medium: "dm", campaign: "post_111", content: "rule_abc123" });
    expect(dmUtm(rule({ mode: "specific", mediaIds: ["111", "222"] })).campaign).toBe("sw_dm");
    expect(dmUtm(rule({ mode: "next", mediaIds: [], boundMediaId: "333" })).campaign).toBe("post_333");
    expect(dmUtm(rule({ mode: "next", mediaIds: [] })).campaign).toBe("sw_dm");
    expect(dmUtm(rule({ mode: "all", mediaIds: [] })).campaign).toBe("sw_dm");
  });

  it("names bio links and ignores media ids that aren't numbers", () => {
    expect(bioUtm("k9")).toEqual({ source: "instagram", medium: "bio", campaign: "sw_bio", content: "link_k9" });
    expect(utmFor("social", { mediaId: "../x" }).campaign).toBe("sw_social");
    expect(slug("  Ünïcode — Sale 50% ")).toBe("unicode-sale-50");
  });

  it("reads campaign and content back", () => {
    expect(originOf({ medium: "dm", campaign: "post_111", content: "rule_abc123" })).toMatchObject({ kind: "tagged", medium: "dm", mediaId: "111", ruleId: "rule_abc123" });
    expect(originOf({ medium: "bio", campaign: "sw_bio", content: "link_k9" })).toMatchObject({ kind: "tagged", linkId: "k9", mediaId: null });
    expect(originOf({ medium: "story", campaign: "sw_story", content: "diwali" })).toMatchObject({ kind: "tagged", label: "diwali" });
    expect(originOf({ medium: "social", campaign: "summer_launch", content: "(not set)" })).toMatchObject({ kind: "tagged_other", label: "summer_launch" });
    expect(originOf({ medium: "referral", campaign: "(referral)", content: "(not set)" })).toMatchObject({ kind: "untagged", medium: "referral" });
    expect(["instagram", "l.instagram.com", "IG", "igshopping"].every(isInstagramSource)).toBe(true);
    expect(isInstagramSource("bigcommerce")).toBe(false);
  });
});

/** GA4 rows as runReport flattens them. */
const ROWS = [
  { sessionSource: "instagram", sessionMedium: "dm", sessionCampaignName: "post_111", sessionManualAdContent: "rule_abc123", sessions: 40, totalUsers: 35, engagedSessions: 30, keyEvents: 4, transactions: 2, totalRevenue: 3000 },
  { sessionSource: "instagram", sessionMedium: "story", sessionCampaignName: "post_111", sessionManualAdContent: "(not set)", sessions: 10, totalUsers: 9, engagedSessions: 6, keyEvents: 1, transactions: 1, totalRevenue: 500 },
  { sessionSource: "instagram", sessionMedium: "bio", sessionCampaignName: "sw_bio", sessionManualAdContent: "link_k9", sessions: 25, totalUsers: 20, engagedSessions: 12, keyEvents: 2, transactions: 0, totalRevenue: 0 },
  { sessionSource: "l.instagram.com", sessionMedium: "referral", sessionCampaignName: "(referral)", sessionManualAdContent: "(not set)", sessions: 60, totalUsers: 55, engagedSessions: 20, keyEvents: 1, transactions: 1, totalRevenue: 999.5 },
  { sessionSource: "ig", sessionMedium: "social", sessionCampaignName: "summer", sessionManualAdContent: "(not set)", sessions: 5, totalUsers: 5, engagedSessions: 2, keyEvents: 0, transactions: 0, totalRevenue: 0 },
];

describe("summarize", () => {
  const s = summarize(classify(ROWS, "session"), 25);

  it("adds up tagged, hand-tagged and untagged visits", () => {
    expect(s.totals.instagram).toMatchObject({ sessions: 140, key_events: 8, revenue: 4499.5 });
    expect(s.totals.tagged).toMatchObject({ sessions: 75, key_events: 7, transactions: 3, revenue: 3500 });
    expect(s.totals.tagged_by_hand.sessions).toBe(5);
    expect(s.totals.untagged).toMatchObject({ sessions: 60, revenue: 999.5 });
    expect(s.untagged_by_medium).toEqual([expect.objectContaining({ medium: "referral", sessions: 60 })]);
  });

  it("credits each post across DM and story links, best first", () => {
    expect(s.by_post).toEqual([expect.objectContaining({ media_id: "111", mediums: ["dm", "story"], sessions: 50, key_events: 5, revenue: 3500, key_event_rate: 0.1, revenue_per_session: 70 })]);
  });

  it("lists each DM automation and bio link", () => {
    expect(s.by_source.map((x) => [x.rule_id ?? x.link_id ?? x.label ?? x.medium, x.sessions])).toEqual([
      ["rule_abc123", 40],
      ["story", 10],
      ["k9", 25],
      ["summer", 5],
    ]);
    expect(s.by_medium.map((m) => m.medium)).toEqual(["dm", "story", "bio", "hand-tagged"]);
  });

  it("reads one key event and first-user dimensions", () => {
    expect(metricsFor("purchase")).toContain("keyEvents:purchase");
    const rows = classify([{ firstUserSource: "instagram", firstUserMedium: "dm", firstUserCampaignName: "post_9", firstUserManualAdContent: "rule_x1", sessions: 3, "keyEvents:purchase": 2 }], "first_user", "purchase");
    expect(rows[0]).toMatchObject({ mediaId: "9", ruleId: "rule_x1", n: { sessions: 3, key_events: 2 } });
  });
});

/** A GA4 runReport answer for ROWS. */
function gaAnswer(rows = ROWS, keyMetric = "keyEvents") {
  const dims = ["sessionSource", "sessionMedium", "sessionCampaignName", "sessionManualAdContent"];
  const mets = ["sessions", "totalUsers", "engagedSessions", keyMetric, "transactions", "totalRevenue"];
  return {
    dimensionHeaders: dims.map((name) => ({ name })),
    metricHeaders: mets.map((name) => ({ name, type: name === "totalRevenue" ? "TYPE_CURRENCY" : "TYPE_INTEGER" })),
    rows: rows.map((r) => ({
      dimensionValues: dims.map((d) => ({ value: String((r as Record<string, unknown>)[d]) })),
      metricValues: mets.map((m) => ({ value: String((r as Record<string, unknown>)[m === keyMetric ? "keyEvents" : m] ?? 0) })),
    })),
    rowCount: rows.length,
    metadata: { currencyCode: "INR", timeZone: "Asia/Calcutta", thresholdsApplied: true },
  };
}

function fakeGoogle(bodies: unknown[], keyMetric?: string): GoogleClient {
  return {
    identity: "test",
    post: async (url: string, body: unknown) => {
      bodies.push({ url, body });
      return gaAnswer(ROWS, keyMetric);
    },
  } as unknown as GoogleClient;
}

describe("conversionReport", () => {
  it("asks GA4 for Instagram sessions only and joins the posts", async () => {
    const bodies: { url: string; body: Record<string, unknown> }[] = [];
    const lookup: InstagramLookup = {
      media: async () => new Map([["111", { caption: "Diwali sale", permalink: "https://www.instagram.com/p/abc/", type: "REEL" }]]),
      reach: async () => 2000,
    };
    const r = await conversionReport(fakeGoogle(bodies, "keyEvents:purchase"), "123", { startDate: "28daysAgo", endDate: "yesterday", keyEvent: "purchase", scope: "session", reachFor: 5, limit: 10 }, lookup);
    const body = bodies[0].body as { dimensionFilter: unknown; metrics: { name: string }[]; dimensions: { name: string }[] };
    expect(bodies[0].url).toContain("/123:runReport");
    expect(body.dimensionFilter).toEqual({ filter: { fieldName: "sessionSource", stringFilter: { matchType: "PARTIAL_REGEXP", value: "instagram|^ig$|^igshopping$", caseSensitive: false } } });
    expect(body.metrics.map((m) => m.name)).toContain("keyEvents:purchase");
    expect(r.by_post[0]).toMatchObject({ media_id: "111", caption: "Diwali sale", reach: 2000, revenue: 3500, revenue_per_1k_reach: 1750 });
    expect(r).toMatchObject({ currency: "INR", key_event: "purchase", thresholds: expect.any(String) });
    expect(r.limits.length).toBeGreaterThan(2);
    expect(r).not.toHaveProperty("rows");
  });

  it("still answers when Instagram isn't connected or fails", async () => {
    const plain = await conversionReport(fakeGoogle([]), "123", { startDate: "7daysAgo", endDate: "yesterday", scope: "session", reachFor: 5, limit: 10 });
    expect(plain.instagram).toMatch(/isn't connected/);
    const broken = await conversionReport(fakeGoogle([]), "123", { startDate: "7daysAgo", endDate: "yesterday", scope: "session", reachFor: 5, limit: 10 }, {
      media: async () => {
        throw new Error("token expired");
      },
      reach: async () => null,
    });
    expect(broken.instagram).toMatch(/token expired/);
    expect(broken.by_post[0].media_id).toBe("111");
  });
});

describe("ig_conversions and utm_link tools", () => {
  async function connect() {
    const log: { kind: string; entry: GoogleReadEntry | ExternalCallEntry }[] = [];
    const gate: ExternalGate = {
      allowGoogleRead: async (entry) => void log.push({ kind: "google", entry }),
      logGoogleFailure: async () => {},
      allowExternal: async (entry) => void log.push({ kind: "external", entry }),
      logExternalFailure: async () => {},
    };
    const graphFetch = async (input: string) => {
      const u = new URL(input);
      const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200 });
      if (u.pathname.endsWith("/insights")) return json({ data: [{ name: "reach", values: [{ value: 800 }] }] });
      if (u.pathname.endsWith("/media")) return json({ data: [{ id: "111", caption: "Diwali sale", media_type: "IMAGE", permalink: "https://www.instagram.com/p/abc/" }] });
      return json({ error: { message: "nope" } });
    };
    const config = { ...readGoogleConfig({ GA4_PROPERTY_ID: "123456789" }), problems: {} };
    const server = buildServer({
      gate,
      google: { config, oauthClient: fakeGoogle([]) },
      instagram: { client: new GraphClient("tok", null, graphFetch), igUserId: "178", username: "acme" },
    });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "1" });
    await Promise.all([server.connect(a), client.connect(b)]);
    return { client, log };
  }
  const out = (r: unknown) => JSON.parse((r as { content: { text: string }[] }).content[0].text);

  it("reads GA4 and Instagram through the gate", async () => {
    const { client, log } = await connect();
    const r = out(await client.callTool({ name: "ig_conversions", arguments: { days: 7 } }));
    expect(r.by_post[0]).toMatchObject({ media_id: "111", caption: "Diwali sale", reach: 800 });
    expect(log.map((l) => [l.kind, l.entry.resource])).toEqual([
      ["google", "analytics"],
      ["external", "instagram"],
    ]);
    expect((log[0].entry as GoogleReadEntry).params).toMatchObject({ start_date: "7daysAgo" });
  });

  it("makes tracked links without calling anything", async () => {
    const { client, log } = await connect();
    const r = out(await client.callTool({ name: "utm_link", arguments: { url: "https://acme.io/offer", medium: "story", media_id: "111" } }));
    expect(r.url).toBe("https://acme.io/offer?utm_source=instagram&utm_medium=story&utm_campaign=post_111");
    const same = out(await client.callTool({ name: "utm_link", arguments: { url: "https://acme.io/?utm_source=x" } }));
    expect(same.unchanged).toBeTruthy();
    expect(log).toEqual([]);
  });
});
