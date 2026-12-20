import { roundCost } from "../dataforseo/client.js";
import { TRACK_ENGINES, type TrackEngine } from "./engines.js";
import type { Check, Prompt, Settings } from "./store.js";

/**
 * Turns saved checks into what the page and Claude show: how often the brand
 * is named (mention rate), where among the brands named (average position),
 * how often its site is cited, the same for each competitor, per engine and
 * per check day, and which sites the answers cite most.
 */

const pct = (n: number, of: number) => (of ? Math.round((n / of) * 1000) / 10 : null);
const avg = (xs: number[]) => (xs.length ? Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 10) / 10 : null);

export interface Totals {
  answers: number;
  mentioned: number;
  mention_rate_pct: number | null;
  avg_position: number | null;
  cited: number;
  cited_rate_pct: number | null;
}

function totals(list: Check[]): Totals {
  const answered = list.filter((c) => c.status === "done" && c.answered);
  const mentioned = answered.filter((c) => c.brandMentioned);
  const cited = answered.filter((c) => c.siteCited);
  return {
    answers: answered.length,
    mentioned: mentioned.length,
    mention_rate_pct: pct(mentioned.length, answered.length),
    avg_position: avg(mentioned.map((c) => c.brandPosition).filter((p): p is number => p !== null)),
    cited: cited.length,
    cited_rate_pct: pct(cited.length, answered.length),
  };
}

export interface Report {
  since: string;
  totals: Totals;
  /** The same numbers for the period before, to compare. */
  previous: Totals | null;
  by_engine: ({ engine: TrackEngine; label: string } & Totals & { no_answer: number })[];
  by_day: { day: string; answers: number; mentioned: number; mention_rate_pct: number | null }[];
  share_of_voice: { name: string; you: boolean; mentioned: number; mention_rate_pct: number | null; avg_position: number | null; cited: number }[];
  top_domains: { domain: string; answers: number }[];
  prompts: {
    id: string;
    text: string;
    answers: number;
    mention_rate_pct: number | null;
    latest: { engine: TrackEngine; day: string; status: Check["status"]; answered: boolean | null; mentioned: boolean | null; position: number | null; cited: boolean | null }[];
  }[];
  waiting: number;
  failed: number;
  spent_usd: number;
}

export function buildReport(checks: Check[], prompts: Prompt[], settings: Settings, since: string, previousChecks: Check[] | null = null): Report {
  const inPeriod = checks.filter((c) => c.day >= since);
  const answered = inPeriod.filter((c) => c.status === "done" && c.answered);

  const engines = [...new Set([...settings.engines, ...inPeriod.map((c) => c.engine)])].filter((e) => e in TRACK_ENGINES);
  const by_engine = engines.map((engine) => {
    const list = inPeriod.filter((c) => c.engine === engine);
    return { engine, label: TRACK_ENGINES[engine].label, ...totals(list), no_answer: list.filter((c) => c.status === "done" && c.answered === false).length };
  });

  const days = [...new Set(inPeriod.map((c) => c.day))].sort();
  const by_day = days.map((day) => {
    const list = answered.filter((c) => c.day === day);
    const m = list.filter((c) => c.brandMentioned).length;
    return { day, answers: list.length, mentioned: m, mention_rate_pct: pct(m, list.length) };
  });

  const you = totals(inPeriod);
  const names = new Map<string, { mentioned: number; positions: number[]; cited: number }>();
  for (const comp of settings.competitors) names.set(comp.name, { mentioned: 0, positions: [], cited: 0 });
  for (const c of answered) {
    for (const e of c.detail?.competitors ?? []) {
      const row = names.get(e.name);
      if (!row) continue;
      if (e.mentioned) row.mentioned++;
      if (e.position !== null) row.positions.push(e.position);
      if (e.cited) row.cited++;
    }
  }
  const share_of_voice = [
    { name: settings.brandNames[0] ?? "You", you: true, mentioned: you.mentioned, mention_rate_pct: you.mention_rate_pct, avg_position: you.avg_position, cited: you.cited },
    ...[...names.entries()].map(([name, r]) => ({ name, you: false, mentioned: r.mentioned, mention_rate_pct: pct(r.mentioned, answered.length), avg_position: avg(r.positions), cited: r.cited })),
  ].sort((a, b) => b.mentioned - a.mentioned || (a.you ? -1 : 1));

  const domains = new Map<string, number>();
  for (const c of answered) for (const d of new Set(c.detail?.citedDomains ?? [])) domains.set(d, (domains.get(d) ?? 0) + 1);
  const top_domains = [...domains.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 15)
    .map(([domain, n]) => ({ domain, answers: n }));

  const promptRows = prompts.map((p) => {
    const mine = checks.filter((c) => c.promptId === p.id);
    const inP = mine.filter((c) => c.day >= since && c.status === "done" && c.answered);
    const latest = settings.engines
      .map((engine) => mine.filter((c) => c.engine === engine).sort((a, b) => b.day.localeCompare(a.day))[0])
      .filter((c): c is Check => !!c)
      .map((c) => ({ engine: c.engine, day: c.day, status: c.status, answered: c.answered, mentioned: c.brandMentioned, position: c.brandPosition, cited: c.siteCited }));
    return { id: p.id, text: p.text, answers: inP.length, mention_rate_pct: pct(inP.filter((c) => c.brandMentioned).length, inP.length), latest };
  });

  return {
    since,
    totals: you,
    previous: previousChecks ? totals(previousChecks) : null,
    by_engine,
    by_day,
    share_of_voice,
    top_domains,
    prompts: promptRows,
    waiting: inPeriod.filter((c) => c.status === "queued").length,
    failed: inPeriod.filter((c) => c.status === "error").length,
    spent_usd: roundCost(inPeriod.reduce((t, c) => t + c.costUsd, 0)),
  };
}
