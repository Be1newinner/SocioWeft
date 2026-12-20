import { utcToZoned } from "./publisher.js";
import type { PostStat, PostStats } from "./postStats.js";

/**
 * When the account's posts do best, by weekday and time of day on a chosen
 * zone's clock. Pure: it takes the posts recentPostStats() read.
 *
 * Each post is scored against the account's own typical post (median reach
 * and interactions = 1.0), so growth over time and one viral post weigh less.
 * Posts are grouped into 3-hour blocks per weekday; each group's average is
 * pulled toward the overall average by a few "imaginary average posts", so a
 * block with one lucky post doesn't come out on top.
 */

export const MIN_POSTS = 8;
export const BLOCK_HOURS = 3;
export const BLOCKS = 24 / BLOCK_HOURS;
/** Weekdays Monday first, as the calendar shows them. */
export const DAY_NAMES = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] as const;
const PRIOR_CELL = 2;
const PRIOR_ROW = 3;

export interface Cell {
  /** Score against the account's typical post: 1.0 is typical, 1.3 is 30% better. */
  score: number;
  posts: number;
}

export interface Slot extends Cell {
  /** 0 = Monday. */
  day: number;
  /** First hour of the 3-hour block, 0..21. */
  hour: number;
}

export interface BestTimes {
  tz: string;
  posts: number;
  basis: PostStats["basis"];
  /** False when there are too few posts to say anything. */
  enough: boolean;
  /** [day][block]; posts = 0 where nothing went up. */
  cells: Cell[][];
  days: Cell[];
  blocks: Cell[];
  /** The best blocks that had posts and beat the account's average, best first (at most 3). */
  top: Slot[];
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  if (!s.length) return 0;
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/** Weekday (0 = Monday) and hour of an ISO time on a zone's clock. */
export function localDayHour(isoTime: string, tz: string): { day: number; hour: number; date: string } {
  const local = utcToZoned(isoTime, tz); // YYYY-MM-DDTHH:MM
  const date = local.slice(0, 10);
  const dow = new Date(`${date}T00:00:00Z`).getUTCDay(); // 0 = Sunday
  return { day: (dow + 6) % 7, hour: Number(local.slice(11, 13)), date };
}

/** Each post's score against the account's typical post. */
export function postScores(posts: PostStat[], basis: PostStats["basis"]): number[] {
  const inter = posts.map((p) => p.interactions);
  const medInter = median(inter) || inter.reduce((a, b) => a + b, 0) / Math.max(1, inter.length) || 1;
  const reaches = posts.map((p) => p.reach).filter((r): r is number => r !== null);
  const useReach = basis === "insights" && reaches.length >= posts.length / 2;
  const medReach = median(reaches) || 1;
  return posts.map((p) => {
    const i = p.interactions / medInter;
    if (!useReach) return i;
    const r = (p.reach ?? medReach) / medReach;
    return (r + i) / 2;
  });
}

const round = (x: number) => Math.round(x * 100) / 100;

export function bestTimes(stats: PostStats, tz: string): BestTimes {
  const posts = stats.posts;
  const scores = postScores(posts, stats.basis);
  const mean = scores.length ? scores.reduce((a, b) => a + b, 0) / scores.length : 1;
  const sums = Array.from({ length: 7 }, () => Array.from({ length: BLOCKS }, () => ({ sum: 0, n: 0 })));
  posts.forEach((p, i) => {
    const { day, hour } = localDayHour(p.timestamp, tz);
    const c = sums[day][Math.floor(hour / BLOCK_HOURS)];
    c.sum += scores[i];
    c.n += 1;
  });
  const shrink = (sum: number, n: number, k: number): Cell => ({ score: round((sum + k * mean) / (n + k)), posts: n });
  const cells = sums.map((row) => row.map((c) => shrink(c.sum, c.n, PRIOR_CELL)));
  const days = sums.map((row) => {
    const sum = row.reduce((a, c) => a + c.sum, 0);
    const n = row.reduce((a, c) => a + c.n, 0);
    return shrink(sum, n, PRIOR_ROW);
  });
  const blocks = Array.from({ length: BLOCKS }, (_, b) => {
    const sum = sums.reduce((a, row) => a + row[b].sum, 0);
    const n = sums.reduce((a, row) => a + row[b].n, 0);
    return shrink(sum, n, PRIOR_ROW);
  });
  const enough = posts.length >= MIN_POSTS;
  const top: Slot[] = enough
    ? cells
        .flatMap((row, day) => row.map((c, b) => ({ ...c, day, hour: b * BLOCK_HOURS })))
        .filter((s) => s.posts > 0 && s.score > mean)
        .sort((a, b) => b.score - a.score || b.posts - a.posts)
        .slice(0, 3)
    : [];
  return { tz, posts: posts.length, basis: stats.basis, enough, cells, days, blocks, top };
}

/** The account's average block score, weighted by posts. */
export function average(t: BestTimes): number {
  const all = t.cells.flat().filter((c) => c.posts > 0);
  const n = all.reduce((a, c) => a + c.posts, 0);
  return (n ? all.reduce((a, c) => a + c.score * c.posts, 0) / n : 1) || 1;
}

/** How much better than the account's average a score is, in whole percent. */
export const lift = (score: number, t: BestTimes) => Math.round((score / average(t) - 1) * 100);

/**
 * The next time a slot comes round on the zone's clock, as the form's
 * YYYY-MM-DDTHH:MM, at least 30 minutes from now. The middle of the block
 * (e.g. 19:00 for 18:00 to 21:00) is used.
 */
export function nextSlotTime(slot: { day: number; hour: number }, tz: string, nowMs: number): string {
  const at = slot.hour + Math.floor(BLOCK_HOURS / 2);
  const hh = String(at).padStart(2, "0");
  const today = localDayHour(new Date(nowMs).toISOString(), tz);
  const nowLocal = utcToZoned(new Date(nowMs + 30 * 60_000).toISOString(), tz);
  for (let i = 0; i <= 7; i++) {
    const d = new Date(Date.parse(`${today.date}T00:00:00Z`) + i * 86_400_000);
    const date = d.toISOString().slice(0, 10);
    if ((d.getUTCDay() + 6) % 7 !== slot.day) continue;
    const when = `${date}T${hh}:00`;
    if (when > nowLocal) return when;
  }
  // Same weekday, a week on (only when today's slot has just passed).
  return `${new Date(Date.parse(`${today.date}T00:00:00Z`) + 7 * 86_400_000).toISOString().slice(0, 10)}T${hh}:00`;
}

/** "18:00 to 21:00" */
export const blockLabel = (hour: number) => `${String(hour).padStart(2, "0")}:00 to ${String((hour + BLOCK_HOURS) % 24).padStart(2, "0")}:00`;
