import { daysBefore, type Competitor, type Snapshot } from "./store.js";

/** One competitor's latest numbers and how they moved. */
export interface CompetitorSummary {
  id: string;
  username: string;
  name: string | null;
  /** The day of the newest snapshot, or null before the first one. */
  day: string | null;
  followers: number | null;
  follows: number | null;
  mediaCount: number | null;
  /** Follower change against the newest snapshot at least 7 and 30 days older, when there is one. */
  followers7d: number | null;
  followers30d: number | null;
  /** The 30-day change as a percentage of the follower count then. */
  followers30dPct: number | null;
  /** Posts added in the last 30 days (media count change), when known. */
  posts30d: number | null;
  engagementRate: number | null;
  avgLikes: number | null;
  avgComments: number | null;
  likesHidden: boolean;
  lastSnapshotAt: string | null;
  lastError: string | null;
}

/** The newest snapshot on or before `day`. */
function onOrBefore(snaps: Snapshot[], day: string): Snapshot | undefined {
  let found: Snapshot | undefined;
  for (const s of snaps) if (s.day <= day) found = s;
  return found;
}

const diff = (a: number | null | undefined, b: number | null | undefined) => (a === null || a === undefined || b === null || b === undefined ? null : a - b);

/** `snaps` are this competitor's snapshots, oldest first. */
export function summarize(c: Competitor, snaps: Snapshot[]): CompetitorSummary {
  const latest = snaps.at(-1);
  const base = { id: c.id, username: c.username, name: c.name, lastSnapshotAt: c.lastSnapshotAt, lastError: c.lastError };
  if (!latest) {
    return { ...base, day: null, followers: null, follows: null, mediaCount: null, followers7d: null, followers30d: null, followers30dPct: null, posts30d: null, engagementRate: null, avgLikes: null, avgComments: null, likesHidden: false };
  }
  const today = new Date(`${latest.day}T00:00:00Z`);
  const week = onOrBefore(snaps, daysBefore(today, 7));
  const month = onOrBefore(snaps, daysBefore(today, 30));
  const f30 = diff(latest.followers, month?.followers);
  return {
    ...base,
    day: latest.day,
    followers: latest.followers,
    follows: latest.follows,
    mediaCount: latest.mediaCount,
    followers7d: diff(latest.followers, week?.followers),
    followers30d: f30,
    followers30dPct: f30 !== null && month?.followers ? Math.round((f30 / month.followers) * 10_000) / 100 : null,
    posts30d: diff(latest.mediaCount, month?.mediaCount),
    engagementRate: latest.engagementRate,
    avgLikes: latest.avgLikes,
    avgComments: latest.avgComments,
    likesHidden: latest.likesHidden,
  };
}

/** Summaries for every competitor, from one account-wide history read. */
export function summarizeAll(list: Competitor[], history: Snapshot[]): CompetitorSummary[] {
  const by = new Map<string, Snapshot[]>();
  for (const s of history) by.set(s.competitorId, [...(by.get(s.competitorId) ?? []), s]);
  return list.map((c) => summarize(c, by.get(c.id) ?? []));
}

/** How far back the summaries look: 30 days, plus a little slack for missed days. */
export const summarySince = (now: Date) => daysBefore(now, 40);

