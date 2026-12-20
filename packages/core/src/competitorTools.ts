import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { cleanUsername, interactions, postsPerWeek } from "./competitors/discovery.js";
import { snapshotOne } from "./competitors/job.js";
import { daysBefore, MAX_COMPETITORS, type CompetitorStore } from "./competitors/store.js";
import { summarize, summarizeAll, summarySince } from "./competitors/summary.js";
import type { ExternalGate } from "./gate.js";
import type { InstagramDeps } from "./instagramTools.js";
import { guard } from "./result.js";

/**
 * Competitor tracking in Claude: the rival Instagram accounts this account
 * follows on the dashboard (Insights > Competitors), their daily snapshots
 * and latest posts. Reading answers from saved data; tracking a new account
 * reads it once from Instagram.
 */
export interface CompetitorDeps {
  store: CompetitorStore;
  accountId: string;
}

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const CHANGE = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const;

const username = z.string().min(1).max(200).describe("Instagram username (with or without @) or profile link");

export function registerCompetitorTools(server: McpServer, gate: ExternalGate, deps: CompetitorDeps | undefined, ig: InstagramDeps): void {
  const need = () => {
    if (!deps) throw new Error("Competitor tracking isn't available on this server.");
    return deps;
  };
  const allow = (target: string, params: Record<string, unknown>, outcome: "read" | "applied" = "read") => gate.allowExternal({ resource: "instagram", target, params, outcome });

  server.registerTool(
    "ig_competitors",
    {
      title: "Tracked Instagram competitors",
      description:
        `The rival Instagram Business or Creator accounts this account tracks (up to ${MAX_COMPETITORS}, set on the dashboard's Competitors page or with ig_competitor_track), ` +
        "with their latest followers, follower change over 7 and 30 days, posts in 30 days, engagement rate (average likes plus comments per post over the latest 12 posts, as a percentage of followers) and when they were last read. " +
        "Snapshots are saved once a day; this reads the saved data and doesn't call Instagram.",
      inputSchema: {},
      annotations: READ,
    },
    guard(async () => {
      const d = need();
      await allow("competitors", {});
      const list = await d.store.list(d.accountId);
      const history = await d.store.accountHistory(d.accountId, summarySince(d.store.now()));
      return { tracked: list.length, max: MAX_COMPETITORS, competitors: summarizeAll(list, history) };
    }),
  );

  server.registerTool(
    "ig_competitor_history",
    {
      title: "Instagram competitor history",
      description:
        "One tracked competitor's daily snapshots (followers, following, post count, engagement rate, average likes and comments) for the last `days` days, " +
        "plus its latest saved posts and best posts by likes plus comments. Likes are null where the account hides them. Reads saved data only.",
      inputSchema: {
        username,
        days: z.number().int().min(7).max(365).default(90),
        posts: z.number().int().min(0).max(50).default(12),
      },
      annotations: READ,
    },
    guard(async (a: { username: string; days: number; posts: number }) => {
      const d = need();
      const user = cleanUsername(a.username);
      if (!user) throw new Error(`"${a.username}" isn't an Instagram username.`);
      await allow(`competitor @${user}`, { username: user, days: a.days, posts: a.posts });
      const c = await d.store.get(d.accountId, user);
      if (!c) throw new Error(`@${user} isn't tracked. Track it first with ig_competitor_track, or on the dashboard's Competitors page.`);
      const history = await d.store.history(c.id, daysBefore(d.store.now(), a.days));
      const posts = await d.store.posts(c.id, Math.max(a.posts, 12));
      return {
        summary: summarize(c, history),
        posts_per_week: postsPerWeek(posts.slice(0, 12)),
        snapshots: history.map(({ competitorId: _, ...s }) => s),
        latest_posts: posts.slice(0, a.posts),
        best_posts: [...posts].sort((x, y) => interactions(y) - interactions(x)).slice(0, Math.min(5, a.posts)),
      };
    }),
  );

  server.registerTool(
    "ig_competitor_track",
    {
      title: "Track or stop tracking an Instagram competitor",
      description:
        `Adds a rival Instagram Business or Creator account to this account's tracked list (up to ${MAX_COMPETITORS}) and reads its first snapshot now, or removes one with its saved history. ` +
        "This changes only this app's own list; nothing is posted or sent on Instagram. Personal and private accounts can't be tracked.",
      inputSchema: { username, action: z.enum(["add", "remove"]).default("add") },
      annotations: CHANGE,
    },
    guard(async (a: { username: string; action: "add" | "remove" }) => {
      const d = need();
      const user = cleanUsername(a.username);
      if (!user) throw new Error(`"${a.username}" isn't an Instagram username.`);
      if (a.action === "remove") {
        const c = await d.store.get(d.accountId, user);
        if (!c) return { removed: false, reason: `@${user} wasn't tracked.` };
        await allow(`competitor @${user}`, { username: user, action: "remove" }, "applied");
        await d.store.remove(d.accountId, c.id);
        return { removed: true, username: user };
      }
      if (ig.problem || !ig.client || !ig.igUserId) throw new Error(ig.problem ?? "Instagram isn't connected for this account. On the settings page, Connections > Instagram, press Connect Instagram.");
      await allow(`competitor @${user}`, { username: user, action: "add" }, "applied");
      const added = await d.store.add(d.accountId, user);
      if (!added.created) return { added: false, already_tracked: true, username: user };
      const r = await snapshotOne(d.store, ig, added.competitor);
      if (!r.ok && r.kind === "missing") {
        await d.store.remove(d.accountId, added.competitor.id);
        throw new Error(r.error);
      }
      const history = await d.store.history(added.competitor.id, daysBefore(d.store.now(), 1));
      const fresh = (await d.store.get(d.accountId, user)) ?? added.competitor;
      return { added: true, first_snapshot: r.ok ? summarize(fresh, history) : null, error: r.ok ? undefined : r.error };
    }),
  );
}
