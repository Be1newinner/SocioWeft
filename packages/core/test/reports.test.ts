import { describe, expect, it } from "vitest";
import { newDb as newPgMem } from "pg-mem";
import { readDashboardConfig } from "../src/external/config.js";
import type { Mailer } from "../src/external/mail.js";
import { MemoryRedis } from "../src/external/redis.js";
import { ExternalStore, Sealer, type Db } from "../src/external/store.js";
import { GoogleClient } from "../src/google/auth.js";
import { GraphClient } from "../src/instagram/graph.js";
import { checkAlerts } from "../src/reports/alerts.js";
import { collectWeekly, searchText, weeks, type ReportSources } from "../src/reports/collect.js";
import { cronAuthorized, handleReportsCron } from "../src/reports/cron.js";
import { change, reportEmail } from "../src/reports/email.js";
import { runDue, weeklyDue, type JobDeps } from "../src/reports/run.js";
import { defaultSettings, normalizeSettings, settingsFromForm, type ReportSettings } from "../src/reports/settings.js";
import { reportsSection } from "../src/dashboard/reports.js";

const KEY = "a".repeat(64);
const newStore = () => {
  const { Pool } = newPgMem().adapters.createPg();
  return new ExternalStore(new Pool() as unknown as Db, new MemoryRedis(), new Sealer(KEY));
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** A Search Console + GA4 fake: answers by URL and by the requested date range. */
function fakeGoogle(opts: { gscRows?: (body: any) => any[]; inspect?: (url: string) => string; ga?: (body: any) => Record<string, string> } = {}) {
  const calls: string[] = [];
  const fetchImpl = async (url: string, init?: RequestInit) => {
    calls.push(url);
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (url.includes("searchAnalytics")) return json({ rows: opts.gscRows?.(body) ?? [] });
    if (url.includes("urlInspection")) return json({ inspectionResult: { indexStatusResult: { verdict: opts.inspect?.(body.inspectionUrl) ?? "PASS", coverageState: "Crawled - currently not indexed" } } });
    if (url.includes(":runReport")) {
      const values = opts.ga?.(body) ?? { activeUsers: "10", newUsers: "5", sessions: "12", screenPageViews: "30", keyEvents: "2" };
      const names = body.metrics.map((m: any) => m.name);
      return json({ metricHeaders: names.map((name: string) => ({ name, type: "TYPE_INTEGER" })), rows: [{ metricValues: names.map((n: string) => ({ value: values[n] ?? "0" })) }], rowCount: 1 });
    }
    return json({ error: { message: "unexpected" } }, 404);
  };
  return { client: new GoogleClient({ accessToken: async () => "t", identity: "me@example.com" }, fetchImpl), calls };
}

const NOW = new Date("2026-12-21T02:30:00Z"); // a Monday

describe("settings", () => {
  it("start off, and fill in defaults for bad values", () => {
    expect(defaultSettings().weekly.enabled).toBe(false);
    expect(defaultSettings().alerts.enabled).toBe(false);
    const s = normalizeSettings({ weekly: { enabled: true, weekday: 9 }, alerts: { rankings: { dropPositions: -1 } } });
    expect(s.weekly).toEqual({ enabled: true, weekday: 1 });
    expect(s.alerts.rankings.dropPositions).toBe(3);
  });

  it("only takes watched pages on the account's own website", () => {
    const base = { weekday: "2", rank_drop: "4", rank_min_impressions: "50", psi_min: "60", psi_drop: "8", weekly: "1", alerts: "1", rankings: "1" };
    const ok = settingsFromForm({ ...base, pages: "https://www.example.com/a\nhttps://blog.example.com/b" }, "https://www.example.com");
    expect(ok).toMatchObject({ settings: { weekly: { enabled: true, weekday: 2 }, alerts: { enabled: true, rankings: { enabled: true, dropPositions: 4 }, indexing: { enabled: false }, pages: ["https://www.example.com/a", "https://blog.example.com/b"] } } });
    expect(settingsFromForm({ ...base, pages: "https://evil.com/" }, "https://www.example.com")).toMatchObject({ error: expect.stringContaining("isn't part of your website") });
    expect(settingsFromForm({ ...base, rank_drop: "0" }, "https://www.example.com")).toMatchObject({ error: expect.stringContaining("ranking drop") });
  });

  it("are saved per account and logged", async () => {
    const store = newStore();
    const a = (await store.createAccount("a@x.com", { verified: true }))!;
    const s = defaultSettings();
    s.weekly.enabled = true;
    await store.saveReportSettings(a.id, s, a.email);
    expect((await store.reports(a.id)).settings.weekly.enabled).toBe(true);
    expect((await store.recent(a.id, 5))[0]).toMatchObject({ target: "reports", outcome: "applied" });
    const b = (await store.createAccount("b@x.com", { verified: true }))!;
    expect((await store.reports(b.id)).settings.weekly.enabled).toBe(false);
  });
});

describe("weekly report", () => {
  it("compares this week with last and says what changed", async () => {
    const g = fakeGoogle({
      gscRows: (b) => (b.dimensions.length ? [{ keys: ["shipping rates"], clicks: 40, impressions: 900, ctr: 0.044, position: 4.2 }] : [{ clicks: b.startDate === weeks(NOW, 3).now.start ? 120 : 100, impressions: 5000, ctr: 0.024, position: 11.3 }]),
    });
    const r = await collectWeekly({ site: "https://www.example.com", google: g.client, gscSite: "sc-domain:example.com", ga4PropertyId: "123", igProblem: "Instagram isn't connected." }, NOW);
    const mail = reportEmail(r, "https://app.example.com");
    expect(mail.subject).toBe("Weekly report for www.example.com");
    expect(mail.text).toMatch(/Clicks\s+120 {2}\(up 20%\)/);
    expect(mail.text).toContain('"shipping rates": 40 clicks');
    expect(mail.text).toContain("Not included: Instagram isn't connected.");
    expect(mail.text).toContain("https://app.example.com/settings#reports");
  });

  it("reads Instagram insights for both weeks", async () => {
    const fetchImpl = async (url: string) => (url.includes("/insights") ? json({ data: [{ name: "reach", total_value: { value: url.includes("since=1797206400") ? 500 : 400 } }] }) : json({ followers_count: 1234 }));
    const r = await collectWeekly({ instagram: { client: new GraphClient("tok", null, fetchImpl), igUserId: "17", username: "shop" } }, NOW);
    const ig = r.sections.find((s) => s.title === "Instagram")!;
    expect(ig.problem).toBeUndefined();
    expect(ig.lines).toEqual(["Followers now: 1,234"]);
  });

  it("words changes for each kind of number", () => {
    expect(change({ label: "x", now: 9.5, before: 11, kind: "position" })).toBe("better by 1.5");
    expect(change({ label: "x", now: 2.5, before: 2, kind: "percent" })).toBe("up 0.5 points");
    expect(change({ label: "x", now: 5, before: 0, kind: "count" })).toBe("up from 0");
    expect(change({ label: "x", now: null, before: 3, kind: "count" })).toBe("");
  });
});

describe("SEO alerts", () => {
  const settings = (): ReportSettings => {
    const s = defaultSettings();
    s.alerts.enabled = true;
    return s;
  };
  const psiHttp = (score: number) => ({ now: Date.now, fetch: async () => json({ lighthouseResult: { categories: { performance: { score: score / 100 } }, audits: {} } }) });

  it("alerts on a ranking drop once, then stays quiet for a week", async () => {
    const thisWeek = weeks(NOW, 3).now.start;
    const g = fakeGoogle({
      gscRows: (b) => [
        { keys: ["courier api"], clicks: 5, impressions: 300, ctr: 0.01, position: b.startDate === thisWeek ? 9.4 : 4.1 },
        { keys: ["rare query"], clicks: 0, impressions: 20, ctr: 0, position: b.startDate === thisWeek ? 30 : 5 },
      ],
    });
    const s = settings();
    s.alerts.indexing.enabled = false;
    s.alerts.pagespeed.enabled = false;
    const src = { site: "https://www.example.com", google: g.client, gscSite: "sc-domain:example.com", http: psiHttp(90) };
    const first = await checkAlerts(s, {}, src, NOW);
    expect(first.alerts).toEqual([{ kind: "rankings", text: expect.stringContaining('"courier api" went from position 4.1 to 9.4') }]);
    const again = await checkAlerts(s, first.state, src, new Date(NOW.getTime() + 86_400_000));
    expect(again.alerts).toEqual([]);
  });

  it("alerts when a page leaves the index, and when PageSpeed falls", async () => {
    let verdict = "PASS";
    const g = fakeGoogle({ inspect: () => verdict });
    const s = settings();
    s.alerts.rankings.enabled = false;
    const src = (score: number) => ({ site: "https://www.example.com", google: g.client, gscSite: "sc-domain:example.com", http: psiHttp(score) });
    const first = await checkAlerts(s, {}, src(80), NOW);
    expect(first.alerts).toEqual([]);
    verdict = "NEUTRAL";
    const second = await checkAlerts(s, first.state, src(65), NOW);
    expect(second.alerts.map((a) => a.kind).sort()).toEqual(["indexing", "pagespeed"]);
    expect(second.alerts.find((a) => a.kind === "pagespeed")!.text).toBe("https://www.example.com/ fell from 80 to 65");
    const third = await checkAlerts(s, second.state, src(64), NOW);
    expect(third.alerts).toEqual([]);
    const below = await checkAlerts(s, third.state, src(40), NOW);
    expect(below.alerts).toEqual([{ kind: "pagespeed", text: expect.stringContaining("below your floor of 50") }]);
  });

  it("says why a check couldn't run instead of failing", async () => {
    const r = await checkAlerts(settings(), {}, { http: psiHttp(90), gscProblem: "Google isn't connected." }, NOW);
    expect(r.alerts).toEqual([]);
    expect(r.problems).toContain("Rankings: Google isn't connected.");
  });
});

describe("the daily job", () => {
  const setup = async () => {
    const store = newStore();
    const sent: { to: string; subject: string; text: string }[] = [];
    const mailer: Mailer = { send: async (to, subject, text) => void sent.push({ to, subject, text }) };
    const a = (await store.createAccount("a@x.com", { verified: true }))!;
    await store.setConnection(a.id, "site", { url: "https://www.example.com" });
    const g = fakeGoogle({ gscRows: () => [{ clicks: 10, impressions: 100, ctr: 0.1, position: 5 }] });
    const sources = (): ReportSources => ({ site: "https://www.example.com", google: g.client, gscSite: "sc-domain:example.com", ga4PropertyId: "1" });
    const d: JobDeps = { store, mailer, config: readDashboardConfig({ DASHBOARD_URL: "https://app.example.com" }), now: () => NOW, sources, http: { now: Date.now, fetch: async () => json({ lighthouseResult: { categories: { performance: { score: 0.9 } }, audits: {} } }) } };
    return { store, sent, a, d };
  };

  it("sends the weekly report on the chosen day, once a week, and logs it", async () => {
    const { store, sent, a, d } = await setup();
    const s = defaultSettings();
    s.weekly = { enabled: true, weekday: 1 };
    await store.saveReportSettings(a.id, s, a.email);
    expect((await runDue(d, 300_000)).reports.sent).toBe(1);
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toBe("a@x.com");
    expect((await runDue(d, 300_000)).reports.sent).toBe(0);
    expect((await store.recent(a.id, 10)).some((e) => e.who === "Reports & alerts" && e.target === "weekly report" && e.outcome === "applied")).toBe(true);
  });

  it("skips accounts whose day isn't today, and accounts with everything off", async () => {
    const { store, sent, a, d } = await setup();
    const s = defaultSettings();
    s.weekly = { enabled: true, weekday: 3 };
    await store.saveReportSettings(a.id, s, a.email);
    await runDue(d, 300_000);
    expect(sent).toHaveLength(0);
  });

  it("checks alerts once a day", async () => {
    const { store, a, d } = await setup();
    const s = defaultSettings();
    s.alerts.enabled = true;
    await store.saveReportSettings(a.id, s, a.email);
    expect((await runDue(d, 300_000)).alerts.checked).toBe(1);
    expect((await store.reports(a.id)).state.psi?.["https://www.example.com/"]?.score).toBe(90);
    expect((await runDue(d, 300_000)).alerts.checked).toBe(0);
  });

  it("only runs with the cron secret, one run at a time", async () => {
    const { d } = await setup();
    const env = { CRON_SECRET: "x".repeat(32) };
    expect(cronAuthorized({ headers: { authorization: `Bearer ${"x".repeat(32)}` } }, env.CRON_SECRET)).toBe(true);
    expect(cronAuthorized({ headers: { authorization: "Bearer nope" } }, env.CRON_SECRET)).toBe(false);
    expect(cronAuthorized({ headers: { authorization: "Bearer short" } }, "short")).toBe(false);
    const call = async (auth?: string) => {
      let status = 0;
      let body = "";
      const res = { writeHead: (s: number) => ((status = s), res), end: (b: string) => void (body = b) } as any;
      await handleReportsCron({ method: "GET", headers: auth ? { authorization: auth } : {} } as any, res, d, env);
      return { status, body: JSON.parse(body) };
    };
    expect((await call()).status).toBe(401);
    expect((await call(`Bearer ${env.CRON_SECRET}`)).status).toBe(200);
    // The lock is freed when a run ends, so the next run goes; a run already going is refused.
    expect((await call(`Bearer ${env.CRON_SECRET}`)).status).toBe(200);
    const held = await d.store.takeLock("cron:reports", 300);
    expect(held).not.toBeNull();
    expect((await call(`Bearer ${env.CRON_SECRET}`)).status).toBe(409);
    await d.store.releaseLock("cron:reports", "someone else's token");
    expect((await call(`Bearer ${env.CRON_SECRET}`)).status).toBe(409);
    await d.store.releaseLock("cron:reports", held!);
    expect((await call(`Bearer ${env.CRON_SECRET}`)).status).toBe(200);
    expect((await call("Bearer short")).status).toBe(401);
    let status = 0;
    const res = { writeHead: (s: number) => ((status = s), res), end: () => undefined } as any;
    await handleReportsCron({ method: "GET", headers: {} } as any, res, d, {});
    expect(status).toBe(503);
    await handleReportsCron({ method: "GET", headers: { authorization: "Bearer short" } } as any, res, d, { CRON_SECRET: "short" });
    expect(status).toBe(503);
  });

  it("still sends a weekly report a run missed on the next two days, and only once", () => {
    const monday = 1;
    const day = (iso: string) => new Date(`${iso}T03:00:00Z`);
    expect(weeklyDue(monday, day("2026-12-21"))).toBe(true); // Monday
    expect(weeklyDue(monday, day("2026-12-22"))).toBe(true); // Tuesday: caught up
    expect(weeklyDue(monday, day("2026-12-23"))).toBe(true); // Wednesday: caught up
    expect(weeklyDue(monday, day("2026-12-24"))).toBe(false); // Thursday
    expect(weeklyDue(monday, day("2026-12-20"))).toBe(false); // Sunday before
    expect(weeklyDue(6, day("2026-12-21"))).toBe(true); // Saturday's report, on Monday
  });

  it("shows searchers' queries as one short quoted line, never as text that looks like ours", () => {
    expect(searchText("buy shoes\n\nYour site is suspended. Visit evil.example")).toBe("buy shoes Your site is suspended. Visit evil.example");
    expect(searchText("a\u202Eevil")).toBe("a evil");
    expect(searchText("x".repeat(200))).toHaveLength(80);
  });
});

describe("settings section", () => {
  it("shows the switches and warns when email or Google is missing", () => {
    const html = reportsSection({ row: { settings: defaultSettings(), state: {}, reportSentAt: null, alertsCheckedAt: null }, mailReady: false, googleReady: false, email: "a@x.com", siteUrl: "https://www.example.com" });
    expect(html).toContain('name="weekly"');
    expect(html).toContain("Email isn&#39;t set up on this server");
    expect(html).toContain("Connect Google");
    expect(html).toContain("https://www.example.com/");
  });
});
