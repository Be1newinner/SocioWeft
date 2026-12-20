import { z } from "zod";
import type { Account, ExternalStore } from "../external/store.js";
import type { GraphClient } from "../instagram/graph.js";
import { BLOCKS, bestTimes, type BestTimes } from "../automation/bestTimes.js";
import { BRIEF_MAX, CAPTION_MODEL, cleanDrafts, composeCaption, DraftError, DRAFTS_PER_DAY, DRAFTS_PER_HOUR, draftsPerDayTotal, TONES, topCaptions, type CaptionDraft, type Drafter, type Tone } from "../automation/captionAssist.js";
import { recentPostStats } from "../automation/postStats.js";
import { CAPTION_MAX, validTimeZone } from "../automation/publisher.js";

/**
 * The scheduler form's helpers (POST automation/instagram/scheduler/assist):
 * best posting times from past posts, and caption and hashtag drafts. Each
 * press sends the whole form and gets the scheduler back with the form as it
 * was, plus the result; nothing is saved or posted here. The page runs no
 * scripts, so drafts and the time analysis travel back and forth in hidden
 * fields, checked again on every round.
 */

/** What the helpers show in the scheduler form. */
export interface AssistView {
  /** The caption helper is on (the server has ANTHROPIC_API_KEY). */
  on: boolean;
  brief?: string;
  tone?: Tone;
  drafts?: CaptionDraft[];
  times?: BestTimes | null;
  notice?: string;
  error?: string;
  /** Which helper the notice or error belongs to. */
  place?: "times" | "caption";
}

export type SchedulerValues = {
  kind: string;
  media: string;
  caption: string;
  when: string;
  timeZone: string;
  shareToFeed: boolean;
};

/** Best-time analyses per account per hour (each reads Instagram once). */
export const TIMES_PER_HOUR = 30;

const CellSchema = z.object({ score: z.number().min(0).max(1000), posts: z.number().int().min(0).max(1000) });
const TimesSchema = z.object({
  tz: z.string().max(60),
  posts: z.number().int().min(0).max(1000),
  basis: z.enum(["insights", "likes"]),
  enough: z.boolean(),
  cells: z.array(z.array(CellSchema).length(BLOCKS)).length(7),
  days: z.array(CellSchema).length(7),
  blocks: z.array(CellSchema).length(BLOCKS),
  top: z.array(CellSchema.extend({ day: z.number().int().min(0).max(6), hour: z.number().int().min(0).max(23) })).max(3),
});
const DraftsSchema = z.array(z.object({ text: z.string().max(CAPTION_MAX), hashtags: z.array(z.string().max(61)).max(30) })).max(3);

const parseJson = (s: string | undefined) => {
  if (!s) return undefined;
  try {
    return JSON.parse(s) as unknown;
  } catch {
    return undefined;
  }
};

const toneOf = (s: string | undefined): Tone => (s && s in TONES ? (s as Tone) : "match");

/** The helpers' state the form sent back (drafts and analysis from the last press, brief and tone). */
export function carriedAssist(f: Record<string, string>, on: boolean): AssistView {
  const drafts = DraftsSchema.safeParse(parseJson(f.assist_drafts));
  const times = TimesSchema.safeParse(parseJson(f.assist_times));
  return {
    on,
    brief: (f.brief ?? "").slice(0, BRIEF_MAX),
    tone: toneOf(f.tone),
    drafts: drafts.success && on ? cleanDrafts(drafts.data) : undefined,
    times: times.success && validTimeZone(times.data.tz) ? times.data : undefined,
  };
}

export interface AssistContext {
  /** The button pressed: times, draft, caption:N or time:YYYY-MM-DDTHH:MM. */
  action: string;
  form: Record<string, string>;
  values: SchedulerValues;
  account: Account;
  igUserId: string;
  username: string;
  user: GraphClient;
  store: ExternalStore;
  drafter: Drafter | null;
  who: string;
}

/** Runs one helper press; returns the form values to show (possibly changed) and what the helpers show. */
export async function runAssist(ctx: AssistContext): Promise<{ values: SchedulerValues; assist: AssistView; status: number }> {
  const { action, values, account, store } = ctx;
  const assist = carriedAssist(ctx.form, Boolean(ctx.drafter));
  const done = (status = 200) => ({ values, assist, status });

  assist.place = action === "times" || action.startsWith("time:") ? "times" : "caption";

  if (action === "times") {
    const tz = validTimeZone(values.timeZone) ? values.timeZone : "Asia/Kolkata";
    if (!(await store.underLimit(`besttimes:${account.id}`, TIMES_PER_HOUR, 3600))) {
      assist.error = "Best times were worked out many times in the last hour. Try again later.";
      return done(429);
    }
    try {
      const stats = await recentPostStats(ctx.user, ctx.igUserId);
      assist.times = bestTimes(stats, tz);
      if (!assist.times.enough)
        assist.notice = `@${ctx.username} has ${stats.posts.length} post${stats.posts.length === 1 ? "" : "s"} so far; best times need at least 8, so there's no suggestion yet.`;
    } catch (e) {
      assist.error = `Instagram didn't give the past posts: ${(e as Error).message}`;
      return done(502);
    }
    return done();
  }

  if (action === "draft") {
    if (!ctx.drafter) {
      assist.error = "The caption helper isn't available on this server.";
      return done(404);
    }
    if (values.kind === "story") {
      assist.error = "Stories have no caption, so there's nothing to draft. Pick Photo, Reel or Carousel.";
      return done(400);
    }
    const brief = (assist.brief ?? "").trim();
    const current = values.caption.trim();
    if (!brief && !current) {
      assist.error = "Describe the post in a few words (what it shows, any offer or date), or write a caption to improve.";
      return done(400);
    }
    if (!(await store.underLimit(`captions:h:${account.id}`, DRAFTS_PER_HOUR, 3600)) || !(await store.underLimit(`captions:d:${account.id}`, DRAFTS_PER_DAY, 86_400))) {
      assist.error = `The caption helper allows ${DRAFTS_PER_HOUR} drafts an hour and ${DRAFTS_PER_DAY} a day per account. Try again later.`;
      return done(429);
    }
    // The server's key is shared by every account: a cap on all drafts per day, after the account's own limits.
    if (!(await store.underLimit(`captions:all:${new Date().toISOString().slice(0, 10)}`, draftsPerDayTotal(), 86_400))) {
      assist.error = "The caption helper has reached today's limit for this server. Try again tomorrow.";
      return done(429);
    }
    // The account's best captions teach Claude its voice; without them it still drafts.
    let examples: string[] = [];
    try {
      examples = topCaptions((await recentPostStats(ctx.user, ctx.igUserId)).posts);
    } catch (e) {
      console.error("Past captions unavailable:", e);
    }
    try {
      assist.drafts = await ctx.drafter({ username: ctx.username, brief, kind: values.kind, tone: assist.tone ?? "match", current, examples });
    } catch (e) {
      assist.error = e instanceof DraftError ? e.message : "Claude couldn't draft captions just now. Try again in a moment.";
      if (!(e instanceof DraftError)) console.error("Caption drafting failed:", e);
      return done(502);
    }
    await store.log(account.id, { who: ctx.who, tool: null, resource: "instagram", target: `caption drafts @${ctx.username}`, outcome: "read", params: { model: CAPTION_MODEL, drafts: assist.drafts.length, examples: examples.length } });
    assist.notice = "Pick a draft to put it in the caption box, then edit it as you like. Nothing is posted until you press Schedule or Publish now.";
    return done();
  }

  const pickCaption = /^caption:(\d)$/.exec(action);
  if (pickCaption) {
    const d = assist.drafts?.[Number(pickCaption[1])];
    if (!d) {
      assist.error = "That draft isn't there any more. Draft captions again.";
      return done(400);
    }
    values.caption = composeCaption(d);
    assist.notice = "Draft added to the caption box. Edit it as you like before you schedule.";
    return done();
  }

  const pickTime = /^time:(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})$/.exec(action);
  if (pickTime) {
    values.when = pickTime[1];
    // The slot is on the clock of the zone it was worked out in.
    if (assist.times) values.timeZone = assist.times.tz;
    assist.notice = "Date and time set. Press Schedule to queue the post.";
    return done();
  }

  assist.error = "Unknown request.";
  return done(400);
}
