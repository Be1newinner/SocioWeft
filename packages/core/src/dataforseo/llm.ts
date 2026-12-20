import { cleanDomain, DATAFORSEO_API, DataForSeoError, roundCost, sameSite } from "./client.js";
import { readJson, redact, type SeoHttp } from "../seo/http.js";

/**
 * DataForSEO's LLM Scraper (AI Optimization API): asks ChatGPT or Gemini a
 * prompt the way a person would in their app, and returns the answer with the
 * sources it cited. Not the LLM Mentions API, which needs a monthly minimum.
 */
export const AI_ENGINES = {
  chatgpt: { label: "ChatGPT", path: "/ai_optimization/chat_gpt/llm_scraper" },
  gemini: { label: "Gemini", path: "/ai_optimization/gemini/llm_scraper" },
} as const;
export type AiEngine = keyof typeof AI_ENGINES;
export const AI_ENGINE_NAMES = Object.keys(AI_ENGINES) as [AiEngine, ...AiEngine[]];

/**
 * DataForSEO's list price per prompt, in US dollars (dataforseo.com/pricing/ai-optimization/llm-scraper,
 * read Dec 2026): live answers at once; the standard queue is a third of the price and takes a few minutes
 * (up to 45). The answer's cost_usd is what was really charged.
 */
export const AI_PRICE = { live: 0.004, queue: 0.0012 } as const;
export type AiMode = keyof typeof AI_PRICE;

/** Most prompt × engine pairs one live call runs, so it ends inside Vercel's 60 seconds. */
export const LIVE_MAX_PAIRS = 4;

export interface AiTask {
  engine: AiEngine;
  keyword: string;
  location_code: number;
  language_code: string;
  force_web_search?: boolean;
  tag?: string;
}

/** The request DataForSEO gets for one prompt. force_web_search is a ChatGPT setting only. */
export function aiTaskBody(t: AiTask): Record<string, unknown> {
  const body: Record<string, unknown> = { keyword: t.keyword, location_code: t.location_code, language_code: t.language_code };
  if (t.engine === "chatgpt" && t.force_web_search) body.force_web_search = true;
  if (t.tag) body.tag = t.tag;
  return body;
}

export const estimateCost = (pairs: number, mode: AiMode) => roundCost(pairs * AI_PRICE[mode]);

type Json = Record<string, any>;

function authHeader(creds: { login: string; password: string }) {
  return `Basic ${Buffer.from(`${creds.login}:${creds.password}`).toString("base64")}`;
}

/** Statuses DataForSEO gives a queued task that isn't finished yet. */
export const PENDING = new Set([40601, 40602]);

export async function send(http: SeoHttp, creds: { login: string; password: string }, path: string, tasks: Json[] | undefined, timeoutMs: number) {
  const auth = authHeader(creds);
  const res = await http.fetch(`${DATAFORSEO_API}${path}`, {
    method: tasks ? "POST" : "GET",
    headers: { authorization: auth, accept: "application/json", ...(tasks ? { "content-type": "application/json" } : {}) },
    body: tasks ? JSON.stringify(tasks) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const { json, text } = await readJson(res);
  const body = json as Json | undefined;
  const code = Number(body?.status_code) || res.status;
  if (!res.ok || !body || code !== 20000) {
    const why =
      code === 40200 || code === 40210 || code === 402
        ? " The DataForSEO balance has run out: add funds at app.dataforseo.com."
        : code === 401 || (code >= 40100 && code <= 40102)
          ? " Check DATAFORSEO_LOGIN and DATAFORSEO_PASSWORD (the API login and API password from app.dataforseo.com > API Access)."
          : "";
    throw new DataForSeoError(redact(`DataForSEO answered ${code} for ${path}: ${body?.status_message ?? text}.${why}`, creds.password, auth), code);
  }
  return { body, cost: roundCost(Number(body.cost) || 0) };
}

/** One live prompt: the answer at once (about 10–60 seconds), at the live price. */
export async function askLive(http: SeoHttp, creds: { login: string; password: string }, t: AiTask, timeoutMs = 55_000) {
  const { body, cost } = await send(http, creds, `${AI_ENGINES[t.engine].path}/live/advanced`, [aiTaskBody(t)], timeoutMs);
  const task = body.tasks?.[0] ?? {};
  if (Number(task.status_code) !== 20000) throw new DataForSeoError(`DataForSEO refused the ${AI_ENGINES[t.engine].label} prompt (${task.status_code}): ${task.status_message ?? "no task"}.`, Number(task.status_code) || 0);
  return { result: (task.result?.[0] ?? {}) as Json, cost };
}

/** Queues prompts for one engine (up to 100 at once) at the standard queue price; the answers are fetched later by task id. */
export async function queuePrompts(http: SeoHttp, creds: { login: string; password: string }, engine: AiEngine, tasks: AiTask[]) {
  const { body, cost } = await send(http, creds, `${AI_ENGINES[engine].path}/task_post`, tasks.map(aiTaskBody), 30_000);
  const out = (body.tasks ?? []).map((t: Json, i: number) => ({
    engine,
    prompt: tasks[i]?.keyword ?? String(t.data?.keyword ?? ""),
    task_id: Number(t.status_code) === 20100 || Number(t.status_code) === 20000 ? String(t.id) : null,
    error: Number(t.status_code) === 20100 || Number(t.status_code) === 20000 ? undefined : `${t.status_code}: ${t.status_message}`,
  }));
  return { tasks: out as { engine: AiEngine; prompt: string; task_id: string | null; error?: string }[], cost };
}

/** One queued answer. Fetching it is free; pending means DataForSEO hasn't finished it yet. */
export async function fetchQueued(http: SeoHttp, creds: { login: string; password: string }, engine: AiEngine, id: string) {
  if (!/^[0-9a-f-]{20,60}$/i.test(id)) throw new Error(`"${id}" isn't a DataForSEO task id.`);
  const { body } = await send(http, creds, `${AI_ENGINES[engine].path}/task_get/advanced/${id}`, undefined, 30_000);
  const task = body.tasks?.[0] ?? {};
  const code = Number(task.status_code);
  if (PENDING.has(code)) return { status: "pending" as const };
  if (code !== 20000) return { status: "error" as const, error: `${code}: ${task.status_message ?? "no task"}` };
  return { status: "done" as const, result: (task.result?.[0] ?? {}) as Json };
}

export interface BrandCheck {
  domain: string;
  /** Words that count as a mention, e.g. SocioWeft. */
  names: string[];
}

export function brandCheck(domain: string, names: string[] | undefined): BrandCheck {
  const d = cleanDomain(domain);
  const fallback = d.split(".")[0];
  return { domain: d, names: [...new Set((names?.length ? names : [fallback]).map((n) => n.trim()).filter(Boolean))] };
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Every source object anywhere in an answer (top level and inside items), de-duplicated by URL. */
function allSources(result: Json): Json[] {
  const seen = new Map<string, Json>();
  const add = (list: unknown) => {
    if (!Array.isArray(list)) return;
    for (const s of list) if (s && typeof s === "object" && s.url && !seen.has(String(s.url))) seen.set(String(s.url), s);
  };
  add(result.sources);
  for (const item of Array.isArray(result.items) ? result.items : []) add(item?.sources);
  return [...seen.values()];
}

/**
 * What an AI answer says about the brand: whether its name appears, whether
 * its site is cited (and where in the list), which brands and domains the
 * answer names instead, and the start of the answer.
 */
export function summarizeAnswer(result: Json, brand: BrandCheck, excerptChars = 700) {
  const markdown = String(result.markdown ?? "");
  const nameRe = brand.names.length ? new RegExp(`\\b(${brand.names.map(escapeRe).join("|")})\\b`, "i") : null;
  const mentioned = !!(nameRe && nameRe.test(markdown));
  const sources = allSources(result);
  const citedAt = sources.findIndex((s) => sameSite(s.domain ?? safeHost(s.url), brand.domain));
  const searched: Json[] = Array.isArray(result.search_results) ? result.search_results : [];
  const inSearch = searched.some((s) => sameSite(s.domain ?? safeHost(s.url), brand.domain));
  const domains = new Map<string, number>();
  for (const s of sources) {
    const d = String(s.domain ?? safeHost(s.url) ?? "").replace(/^www\./, "");
    if (d) domains.set(d, (domains.get(d) ?? 0) + 1);
  }
  const brands: string[] = (Array.isArray(result.brand_entities) ? result.brand_entities : []).map((b: Json) => String(b.title ?? "")).filter(Boolean);
  let firstMention: string | null = null;
  if (mentioned && nameRe) {
    const at = markdown.search(nameRe);
    firstMention = markdown.slice(Math.max(0, at - 120), at + 200).replace(/\s+/g, " ").trim();
  }
  return {
    model: result.model ?? null,
    brand_mentioned: mentioned,
    site_cited: citedAt >= 0,
    cited_position: citedAt >= 0 ? citedAt + 1 : null,
    in_search_results: inSearch,
    mention_excerpt: firstMention,
    brands_named: brands.slice(0, 15),
    cited_domains: [...domains.entries()].sort((a, b) => b[1] - a[1]).slice(0, 15).map(([domain, n]) => ({ domain, sources: n })),
    sources: sources.slice(0, 10).map((s) => ({ title: s.title ?? null, domain: s.domain ?? safeHost(s.url), url: s.url })),
    answer_excerpt: markdown.length > excerptChars ? `${markdown.slice(0, excerptChars)}…` : markdown,
  };
}

function safeHost(url: unknown): string | null {
  try {
    return new URL(String(url)).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/** Totals across answers: in how many the brand is named and the site cited, and the domains cited most. */
export function rollUp(answers: { engine: AiEngine; summary?: ReturnType<typeof summarizeAnswer> }[]) {
  const done = answers.filter((a) => a.summary);
  const byEngine: Record<string, { answers: number; brand_mentioned: number; site_cited: number }> = {};
  const rivals = new Map<string, number>();
  for (const a of done) {
    const e = (byEngine[a.engine] ??= { answers: 0, brand_mentioned: 0, site_cited: 0 });
    e.answers++;
    if (a.summary!.brand_mentioned) e.brand_mentioned++;
    if (a.summary!.site_cited) e.site_cited++;
    for (const c of a.summary!.cited_domains) rivals.set(c.domain, (rivals.get(c.domain) ?? 0) + 1);
  }
  return {
    answers: done.length,
    brand_mentioned: done.filter((a) => a.summary!.brand_mentioned).length,
    site_cited: done.filter((a) => a.summary!.site_cited).length,
    by_engine: byEngine,
    most_cited_domains: [...rivals.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 15)
      .map(([domain, answers]) => ({ domain, cited_in_answers: answers })),
  };
}
