import { roundCost } from "../dataforseo/client.js";
import { AI_PRICE, fetchQueued, PENDING, queuePrompts, send, type AiEngine } from "../dataforseo/llm.js";
import type { SeoHttp } from "../seo/http.js";

/**
 * The AI answers AI visibility tracking can check, all through the account's
 * own DataForSEO, always in the standard queue (the cheapest way, answers in
 * up to 45 minutes):
 *
 * - ChatGPT and Gemini: DataForSEO's LLM Scraper, the answer a person sees in
 *   the app, with the sources it cites ($0.0012 a prompt, read Dec 2026).
 * - Google AI Overview: Google's results page with load_async_ai_overview, so
 *   the AI Overview at the top comes back with its references ($0.0006 for
 *   the page plus $0.0006, which DataForSEO refunds when no AI Overview loads).
 *
 * The LLM Scraper takes only ChatGPT and Gemini today, and Perplexity is only
 * in the LLM Responses API (live, priced by tokens, not what a person sees),
 * so neither Perplexity nor Claude is offered.
 */
export const TRACK_ENGINES = {
  chatgpt: { label: "ChatGPT", price: AI_PRICE.queue },
  gemini: { label: "Gemini", price: AI_PRICE.queue },
  google_ai_overview: { label: "Google AI Overview", price: 0.0012 },
} as const;
export type TrackEngine = keyof typeof TRACK_ENGINES;
export const TRACK_ENGINE_NAMES = Object.keys(TRACK_ENGINES) as [TrackEngine, ...TrackEngine[]];
export const isTrackEngine = (v: unknown): v is TrackEngine => typeof v === "string" && v in TRACK_ENGINES;

export type Creds = { login: string; password: string };

export interface PromptTask {
  keyword: string;
  location_code: number;
  language_code: string;
  tag?: string;
}

export interface Queued {
  task_id: string | null;
  error?: string;
}

const AIO_POST = "/serp/google/organic/task_post";
const AIO_GET = "/serp/google/organic/task_get/advanced";

/** Queues one engine's prompts (at most 100 per call, DataForSEO's limit). The answer's cost is what DataForSEO charged. */
export async function queueEngine(http: SeoHttp, creds: Creds, engine: TrackEngine, tasks: PromptTask[]): Promise<{ tasks: Queued[]; cost: number }> {
  if (!tasks.length) return { tasks: [], cost: 0 };
  if (tasks.length > 100) throw new Error("DataForSEO takes at most 100 tasks per call.");
  if (engine === "google_ai_overview") {
    const body = tasks.map((t) => ({
      keyword: t.keyword,
      location_code: t.location_code,
      language_code: t.language_code,
      device: "desktop",
      depth: 10,
      load_async_ai_overview: true,
      ...(t.tag ? { tag: t.tag } : {}),
    }));
    const { body: answer, cost } = await send(http, creds, AIO_POST, body, 30_000);
    const out: Queued[] = tasks.map((_, i) => {
      const t = answer.tasks?.[i] ?? {};
      const okCode = Number(t.status_code) === 20100 || Number(t.status_code) === 20000;
      return okCode && t.id ? { task_id: String(t.id) } : { task_id: null, error: `${t.status_code ?? "no task"}: ${t.status_message ?? "no answer"}` };
    });
    return { tasks: out, cost };
  }
  const q = await queuePrompts(
    http,
    creds,
    engine as AiEngine,
    tasks.map((t) => ({ engine: engine as AiEngine, keyword: t.keyword, location_code: t.location_code, language_code: t.language_code, force_web_search: true, tag: t.tag })),
  );
  return { tasks: q.tasks.map((t) => (t.task_id ? { task_id: t.task_id } : { task_id: null, error: t.error })), cost: q.cost };
}

/**
 * An answer in the shape summarizeAnswer reads (markdown, sources, items),
 * or null when Google showed no AI Overview for the prompt.
 */
export type Answer = Record<string, any> | null;

export type Fetched = { status: "pending" } | { status: "error"; error: string } | { status: "done"; answer: Answer };

/** Google's AI Overview from an advanced results page, as an answer; null when the page has none. */
export function aiOverviewAnswer(result: Record<string, any>): Answer {
  const items: Record<string, any>[] = Array.isArray(result.items) ? result.items : [];
  const aio = items.find((i) => i?.type === "ai_overview");
  if (!aio) return null;
  const elements: Record<string, any>[] = Array.isArray(aio.items) ? aio.items : [];
  const markdown = String(aio.markdown ?? elements.map((e) => e.markdown ?? e.text ?? "").join("\n\n"));
  if (!markdown.trim() && !elements.length) return null;
  return {
    model: "Google AI Overview",
    markdown,
    sources: Array.isArray(aio.references) ? aio.references : [],
    items: elements.map((e) => ({ sources: Array.isArray(e.references) ? e.references : [] })),
  };
}

/** One queued answer, by task id. Free: DataForSEO charged when it was queued. */
export async function fetchEngine(http: SeoHttp, creds: Creds, engine: TrackEngine, id: string): Promise<Fetched> {
  if (engine === "google_ai_overview") {
    if (!/^[0-9a-f-]{20,60}$/i.test(id)) throw new Error(`"${id}" isn't a DataForSEO task id.`);
    const { body } = await send(http, creds, `${AIO_GET}/${id}`, undefined, 30_000);
    const task = body.tasks?.[0] ?? {};
    const code = Number(task.status_code);
    if (PENDING.has(code)) return { status: "pending" };
    if (code !== 20000) return { status: "error", error: `${code}: ${task.status_message ?? "no task"}` };
    return { status: "done", answer: aiOverviewAnswer(task.result?.[0] ?? {}) };
  }
  const r = await fetchQueued(http, creds, engine as AiEngine, id);
  if (r.status === "done") return { status: "done", answer: r.result };
  return r;
}

/** What tracking costs, at DataForSEO's list prices: one check of every prompt on every engine, and a 30-day month of them. */
export function estimate(prompts: number, engines: TrackEngine[], everyDays: number) {
  const perRun = prompts * engines.reduce((t, e) => t + TRACK_ENGINES[e].price, 0);
  const runsPerMonth = Math.ceil(30 / Math.max(1, everyDays));
  return { per_check_usd: roundCost(perRun), checks_per_month: runsPerMonth, per_month_usd: roundCost(perRun * runsPerMonth) };
}
