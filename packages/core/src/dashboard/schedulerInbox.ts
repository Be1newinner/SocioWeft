import type { DashboardConfig } from "../external/config.js";
import type { Account, Connections, ExternalStore } from "../external/store.js";
import type { FetchLike } from "../gate.js";
import { ScheduleInboxStore, LEAD_STATUSES, MAX_SAVED_REPLIES, type LeadStatus } from "../automation/scheduleInboxStore.js";
import { checkPost, publishPostNow, validTimeZone, type PublishDeps } from "../automation/publisher.js";
import { GraphClient } from "../instagram/graph.js";
import { DAILY_UPLOAD_BYTES, keyBelongsTo, openMediaStorage, PRIVATE_MEDIA_PATH, type MediaStorage } from "../media/storage.js";
import { qstashConfigured } from "../queue/qstash.js";
import {
  fillTemplate,
  getConversation,
  hideComment,
  listConversations,
  MESSAGE_MAX,
  pageFor,
  privateReply,
  recentComments,
  replyToComment,
  sendMessage,
  windowOpen,
  type PageAccess,
} from "../instagram/inbox.js";
import { inboxPage, notConnectedPage, schedulerPage, type InboxView } from "./schedulerInboxPages.js";
import { carriedAssist, runAssist, type AssistView } from "./schedulerAssist.js";
import { serverDrafter, type Drafter } from "../automation/captionAssist.js";

/**
 * Routes of the Automation section's Instagram post scheduler and inbox
 * (automation/instagram/scheduler…, automation/instagram/inbox…). The
 * dashboard handler calls this after the session and same-origin checks.
 */

export interface SchedulerInboxContext {
  route: string;
  method: string;
  query: URLSearchParams;
  form: Record<string, string>;
  account: Account;
  store: ExternalStore;
  config: DashboardConfig;
  /** headers replace the page's default ones (the scheduler loosens its Content-Security-Policy for uploads). */
  render: (status: number, body: string, headers?: Record<string, string>) => void;
  /** Any other response: the upload script, an upload ticket as JSON. */
  send?: (status: number, contentType: string, body: string) => void;
  go: (to: string) => void;
  fetch?: FetchLike;
  /** Tests pass their own; else one per database pool. */
  automation?: ScheduleInboxStore;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Caption drafting; tests pass their own. Default: Claude when ANTHROPIC_API_KEY is set, else off. */
  drafter?: Drafter | null;
  /** Media uploads (src/media/storage.ts); tests pass their own. Default: from the environment, null when not set up. */
  media?: MediaStorage | null;
}

/** Uploads per account per hour. */
const UPLOADS_PER_HOUR = 60;

/** The dashboard's policy plus the app's own scripts and the bucket, for the scheduler's upload button. */
const uploadCsp = (bucketOrigin: string) => ({
  "content-security-policy": `default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; script-src 'self'; connect-src 'self' ${bucketOrigin}; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
});

const NOTICES: Record<string, string> = {
  scheduled: "Post scheduled.",
  changed: "Scheduled post changed.",
  cancelled: "Post cancelled.",
  published: "Published on Instagram.",
  queued: "Instagram is still processing it; it goes out on the next run, in a few minutes.",
  sent: "Message sent.",
  replied: "Reply posted.",
  dm: "Sent as a direct message.",
  hidden: "Comment hidden.",
  unhidden: "Comment shown again.",
  contact: "Saved.",
  reply: "Saved reply saved.",
  replygone: "Saved reply deleted.",
  unread: "Marked unread.",
};

const stores = new WeakMap<ExternalStore, ScheduleInboxStore>();
const automationFor = (store: ExternalStore) => {
  let a = stores.get(store);
  if (!a) stores.set(store, (a = new ScheduleInboxStore(store)));
  return a;
};

/**
 * What the inbox keeps in memory between clicks, per account and sign-in: the
 * Page's access and the conversation list, which Meta takes seconds to give.
 * Opening the inbox or pressing Refresh reads the list again. Never stored.
 */
const PAGE_KEEP_MS = 10 * 60_000;
const LIST_KEEP_MS = 5 * 60_000;
const KEEP_MAX = 200;
interface InboxMemory {
  page?: { at: number; access: PageAccess };
  list?: { at: number; after: string; got: Awaited<ReturnType<typeof listConversations>> };
}
const memories = new WeakMap<ExternalStore, Map<string, InboxMemory>>();
function memoryFor(store: ExternalStore, key: string): InboxMemory {
  let all = memories.get(store);
  if (!all) memories.set(store, (all = new Map()));
  const m = all.get(key) ?? {};
  // Last used goes to the end, so the first one is the one to drop.
  all.delete(key);
  all.set(key, m);
  if (all.size > KEEP_MAX) all.delete(all.keys().next().value!);
  return m;
}

const CONV_ID = /^[A-Za-z0-9_:=-]{1,300}$/;
/** The read mark for the Comments tab as a whole. */
const COMMENTS_READ = "comments";
const GRAPH_ID = /^\d{1,40}$/;

type Ig = NonNullable<Connections["instagram"]>;

export async function handleSchedulerInbox(ctx: SchedulerInboxContext): Promise<boolean> {
  const { route, method, query, form: f, account, store, config } = ctx;
  // Only the scheduler's and inbox's own paths; the rest of Automation belongs to other pages.
  if (!/^automation\/instagram\/(scheduler|inbox)(\/|$)/.test(route)) return false;
  const automation = ctx.automation ?? automationFor(store);
  const now = ctx.now ?? Date.now;
  const who = account.email;
  const val = (k: string, max = 500) => (f[k] ?? "").trim().slice(0, max);

  const section: "scheduler" | "inbox" = route.startsWith("automation/instagram/inbox") ? "inbox" : "scheduler";
  const ig = (await store.connections(account.id)).instagram;
  const problem = !config.meta
    ? "Instagram isn't available on this server yet (its Meta app isn't set up)."
    : !ig
      ? "Connect Instagram first: on the dashboard, Connections > Instagram, press Connect Instagram."
      : ig.expiresAt && Date.parse(ig.expiresAt) <= now()
        ? "The Instagram sign-in has expired (Meta allows about 60 days). On the dashboard, Connections > Instagram, press Reconnect Instagram."
        : null;
  if (problem || !ig) {
    if (method === "GET") ctx.render(200, notConnectedPage(account, section, problem!));
    else ctx.go(`/automation/instagram/${section}`);
    return true;
  }
  const user = new GraphClient(ig.token, config.meta?.appSecret ?? null, ctx.fetch);

  if (section === "scheduler") return scheduler(ctx, ig, user, automation, now, who, val);
  return inbox(ctx, ig, user, automation, now, who, val);
}

// ---------- Scheduler ----------

async function scheduler(ctx: SchedulerInboxContext, ig: Ig, user: GraphClient, automation: ScheduleInboxStore, now: () => number, who: string, val: (k: string, max?: number) => string): Promise<boolean> {
  const { route, method, query, form: f, account, store, config } = ctx;
  const base = "/automation/instagram/scheduler";
  const storage = ctx.media !== undefined ? ctx.media : openMediaStorage();
  const publishDeps: PublishDeps = { automation, store, meta: config.meta, client: () => user, now, media: storage };
  const sendJson = (status: number, body: unknown) => (ctx.send ? ctx.send(status, "application/json", JSON.stringify(body)) : ctx.render(status, JSON.stringify(body)));

  // Media uploads: a signed upload link, and the owner's preview of a private file.
  if (route === "automation/instagram/scheduler/upload" && method === "POST") {
    if (!storage) {
      sendJson(503, { error: "File uploads aren't set up on this server. Paste a public link instead." });
      return true;
    }
    if (!(await store.underLimit(`media:upload:${account.id}`, UPLOADS_PER_HOUR, 3600))) {
      sendJson(429, { error: "Too many uploads in an hour. Wait a bit and try again." });
      return true;
    }
    const t = await storage.ticket(account.id, { name: val("name", 200), type: val("type", 100), size: Number(val("size", 20)) });
    if ("error" in t) {
      sendJson(400, t);
      return true;
    }
    // Storage costs money: a daily byte budget per workspace, on top of the hourly count.
    if (!(await store.underBudget(`media:upload:bytes:${account.id}`, Number(val("size", 20)), DAILY_UPLOAD_BYTES.media, 86_400))) {
      sendJson(429, { error: "This workspace has uploaded a lot of media today. Try again tomorrow." });
      return true;
    }
    await store.log(account.id, { who, tool: null, resource: "instagram", target: "media upload", outcome: "applied", params: { key: t.key, bytes: Number(val("size", 20)) } });
    {
      sendJson(200, t);
      return true;
    }
  }
  const mediaPrefix = PRIVATE_MEDIA_PATH.slice(1);
  if (route.startsWith(mediaPrefix) && method === "GET") {
    const key = route.slice(mediaPrefix.length);
    if (!storage || !keyBelongsTo(key, account.id)) {
      ctx.render(404, "Not found");
      return true;
    }
    ctx.go(await storage.preview(key));
    return true;
  }

  const drafter = ctx.drafter !== undefined ? ctx.drafter : serverDrafter();
  const view = async (extra: { error?: string; values?: Record<string, unknown>; editingId?: string; assist?: AssistView }, status = 200) => {
    const tzParam = query.get("tz") ?? (typeof extra.values?.timeZone === "string" ? extra.values.timeZone : null);
    const tz = tzParam && validTimeZone(tzParam) ? tzParam : "Asia/Kolkata";
    const monthParam = query.get("m") ?? f.m ?? "";
    const month = /^\d{4}-(0[1-9]|1[0-2])$/.test(monthParam) ? monthParam : new Date(now()).toISOString().slice(0, 7);
    const [y, m] = month.split("-").map(Number);
    // A week either side covers the leading and trailing days of the grid in any zone.
    const from = new Date(Date.UTC(y, m - 1, 1) - 8 * 86_400_000).toISOString();
    const to = new Date(Date.UTC(y, m, 1) + 8 * 86_400_000).toISOString();
    const editId = extra.editingId ?? query.get("edit") ?? "";
    const [posts, pending, published, editing] = await Promise.all([
      automation.postsBetween(account.id, from, to),
      automation.pending(account.id),
      automation.recentPublished(account.id),
      editId ? automation.post(account.id, editId.slice(0, 40)) : Promise.resolve(null),
    ]);
    const day = query.get("day");
    ctx.render(
      status,
      schedulerPage({
        account,
        username: ig.username,
        month,
        tz,
        posts,
        pending,
        published,
        editing: editing && editing.status !== "published" && editing.status !== "cancelled" ? editing : null,
        values: extra.values as never,
        day: day && /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : null,
        cronReady: Boolean(process.env.CRON_SECRET?.trim()) || qstashConfigured(),
        uploads: Boolean(storage),
        // Helper results ride along in the form, so a failed save keeps them.
        assist: extra.assist ?? (method === "POST" ? carriedAssist(f, Boolean(drafter)) : { on: Boolean(drafter) }),
        notice: NOTICES[query.get("n") ?? ""],
        error: extra.error ?? (query.get("e") === "failed" ? "Instagram didn't publish the post. The reason is under Waiting and failed; fix it and press Retry now." : undefined),
        now: now(),
      }),
      storage ? uploadCsp(storage.origin()) : undefined,
    );
    return true;
  };

  if (route === "automation/instagram/scheduler" && method === "GET") return view({});

  if (route === "automation/instagram/scheduler/save" && method === "POST") {
    const values = { kind: val("kind", 20), media: val("media", 25_000), caption: (f.caption ?? "").slice(0, 2400), when: val("when", 20), timeZone: val("tz", 60), shareToFeed: f.share_to_feed === "1" };
    const id = val("id", 40);
    const checked = checkPost({ ...values, now: f.now === "1" }, { igUserId: ig.igUserId, username: ig.username }, now());
    if ("error" in checked) return view({ error: checked.error, values, editingId: id || undefined }, 400);
    let postId: string;
    try {
      if (id) {
        const updated = await automation.updatePost(account.id, id, checked.post);
        if (!updated) return view({ error: "That post can't be changed any more: it was published, cancelled or is being published right now." }, 409);
        postId = updated.id;
      } else postId = (await automation.addPost(account.id, checked.post)).id;
    } catch (e) {
      return view({ error: (e as Error).message, values }, 400);
    }
    await store.log(account.id, { who, tool: null, resource: "instagram", target: `scheduled ${checked.post.kind} @${ig.username}`, outcome: "applied", params: { post: postId, publish_at: checked.post.publishAt, changed: Boolean(id) } });
    if (f.now === "1") {
      const r = await publishPostNow(account.id, postId, publishDeps, ctx.sleep);
      ctx.go(r === "failed" ? `${base}?e=failed` : `${base}?n=${r === "published" ? "published" : "queued"}`);
      return true;
    }
    ctx.go(`${base}?n=${id ? "changed" : "scheduled"}&m=${checked.post.publishAt.slice(0, 7)}`);
    return true;
  }

  // Best times and caption drafts: the form comes back as it was, with the result. Nothing is saved.
  if (route === "automation/instagram/scheduler/assist" && method === "POST") {
    const values = { kind: val("kind", 20), media: val("media", 25_000), caption: (f.caption ?? "").slice(0, 2400), when: val("when", 20), timeZone: val("tz", 60), shareToFeed: f.share_to_feed === "1" };
    const r = await runAssist({ action: val("assist", 40), form: f, values, account, igUserId: ig.igUserId, username: ig.username, user, store, drafter, who });
    return view({ values: r.values, assist: r.assist, editingId: val("id", 40) || undefined }, r.status);
  }

  if (route === "automation/instagram/scheduler/cancel" && method === "POST") {
    if (!(await automation.cancelPost(account.id, val("id", 40)))) return view({ error: "That post can't be cancelled: it was published already or is being published right now." }, 409);
    await store.log(account.id, { who, tool: null, resource: "instagram", target: `scheduled post @${ig.username}`, outcome: "applied", params: { cancelled: val("id", 40) } });
    ctx.go(`${base}?n=cancelled`);
    return true;
  }

  if (route === "automation/instagram/scheduler/now" && method === "POST") {
    const id = val("id", 40);
    if (!(await automation.publishNow(account.id, id))) return view({ error: "That post can't be published now: it was published already, cancelled, or is being published right now." }, 409);
    const r = await publishPostNow(account.id, id, publishDeps, ctx.sleep);
    ctx.go(r === "failed" ? `${base}?e=failed` : `${base}?n=${r === "published" ? "published" : "queued"}`);
    return true;
  }
  return false;
}

// ---------- Inbox ----------

async function inbox(ctx: SchedulerInboxContext, ig: Ig, user: GraphClient, automation: ScheduleInboxStore, now: () => number, who: string, val: (k: string, max?: number) => string): Promise<boolean> {
  const { route, method, query, form: f, account, store } = ctx;
  const me = { igUserId: ig.igUserId, username: ig.username };
  const base = "/automation/instagram/inbox";
  // Reconnecting changes connectedAt, which starts afresh.
  const memory = memoryFor(store, `${account.id}:${ig.igUserId}:${ig.connectedAt}`);
  const page = async (): Promise<PageAccess> => {
    if (!memory.page || now() - memory.page.at > PAGE_KEEP_MS) memory.page = { at: now(), access: await pageFor(user, ig.igUserId) };
    return memory.page.access;
  };
  /** The conversation list: the kept one while moving between messages, else read again. */
  const conversations = async (p: PageAccess, after: string, keep: boolean) => {
    const kept = memory.list;
    if (keep && kept && kept.after === after && now() - kept.at < LIST_KEEP_MS) return kept.got;
    const got = await listConversations(p, me, after || undefined);
    memory.list = { at: now(), after, got };
    return got;
  };

  /** The text to send: what was typed, else the saved reply picked, with {username} filled in. */
  const textFor = async (username: string): Promise<string | { error: string }> => {
    let text = (f.text ?? "").trim();
    if (!text && f.reply_id) {
      const saved = await automation.savedReply(account.id, val("reply_id", 40));
      if (saved) text = fillTemplate(saved.body, username).trim();
    }
    if (!text) return { error: "Write a message or pick a saved reply." };
    if (text.length > MESSAGE_MAX) return { error: `Messages can be at most ${MESSAGE_MAX} characters.` };
    return text;
  };

  const view = async (extra: Partial<InboxView> = {}, status = 200) => {
    const tabParam = query.get("tab");
    const tab: InboxView["tab"] = tabParam === "comments" ? "comments" : tabParam === "replies" ? "replies" : "messages";
    const v: InboxView = { account, username: ig.username, tab, savedReplies: await automation.savedReplies(account.id), notice: NOTICES[query.get("n") ?? ""], now: now(), ...extra };
    try {
      if (tab === "messages") {
        const p = await page();
        const afterParam = query.get("after") ?? "";
        const after = CONV_ID.test(afterParam) ? afterParam : "";
        const openId = query.get("c");
        const opening = openId && CONV_ID.test(openId) ? openId : null;
        const [got, open] = await Promise.all([
          conversations(p, after, Boolean(opening || query.get("n") || query.has("status") || query.has("tag"))),
          opening ? getConversation(p, me, opening) : null,
        ]);
        if (opening && open) {
          v.open = open;
          // The opened conversation is fresher than a kept list.
          const i = got.conversations.findIndex((c) => c.id === opening);
          if (i >= 0) got.conversations[i] = open.conversation;
          // Mark it read as of its latest message.
          await automation.markRead(account.id, opening, new Date(Math.max(now(), Date.parse(open.conversation.updatedAt))).toISOString());
        }
        v.conversations = got.conversations;
        v.nextCursor = got.next;
        const keys = [...got.conversations.map((c) => c.person.username.toLowerCase()), ...(v.open ? [v.open.conversation.person.username.toLowerCase()] : [])];
        const [reads, contacts, allTags] = await Promise.all([
          automation.reads(account.id, got.conversations.map((c) => c.id)),
          automation.contacts(account.id, keys),
          automation.allTags(account.id),
        ]);
        v.unread = new Set(
          got.conversations.filter((c) => c.last && !c.last.mine && (!reads.has(c.id) || Date.parse(reads.get(c.id)!) < Date.parse(c.last.at))).map((c) => c.id),
        );
        v.contacts = contacts;
        v.allTags = allTags;
        const st = query.get("status");
        v.filter = { status: st && (LEAD_STATUSES as readonly string[]).includes(st) ? st : undefined, tag: query.get("tag")?.slice(0, 30) || undefined };
      } else if (tab === "comments") {
        v.posts = await recentComments(user, ig.igUserId);
        // Comments newer than the last visit to this tab are marked new, then the visit is recorded.
        const seen = (await automation.reads(account.id, [COMMENTS_READ])).get(COMMENTS_READ) ?? null;
        v.commentsSeenAt = seen;
        if (method === "GET") await automation.markRead(account.id, COMMENTS_READ);
        v.contacts = await automation.contacts(account.id, [...new Set(v.posts.flatMap((p) => p.comments.map((c) => c.username.toLowerCase())))]);
      } else {
        const edit = query.get("edit");
        v.editingReply = edit ? await automation.savedReply(account.id, edit.slice(0, 40)) : null;
      }
    } catch (e) {
      console.error("Inbox read failed:", e);
      // Whatever was kept may be what failed (a Page token that stopped working).
      memory.page = memory.list = undefined;
      v.problem = `Instagram didn't answer: ${(e as Error).message}`;
    }
    ctx.render(status, inboxPage(v));
    return true;
  };

  if (route === "automation/instagram/inbox" && method === "GET") return view();

  if (route === "automation/instagram/inbox/send" && method === "POST") {
    const convId = val("c", 300);
    if (!CONV_ID.test(convId)) return view({ error: "Pick a conversation first." }, 400);
    const back = `${base}?c=${encodeURIComponent(convId)}`;
    try {
      const p = await page();
      // The recipient and the 24-hour window come from Instagram, not from the form.
      const { conversation } = await getConversation(p, me, convId);
      if (!windowOpen(conversation.lastFromPersonAt, now())) {
        query.set("c", convId);
        return view({ error: `Instagram allows answers only within 24 hours of @${conversation.person.username}'s last message, so this can't be sent until they write again.` }, 409);
      }
      const text = await textFor(conversation.person.username);
      if (typeof text !== "string") {
        query.set("c", convId);
        return view({ error: text.error }, 400);
      }
      await sendMessage(p, conversation.person.id, text);
      await store.log(account.id, { who, tool: null, resource: "instagram", target: `DM @${conversation.person.username}`, outcome: "applied", params: { conversation: convId } });
    } catch (e) {
      query.set("c", convId);
      return view({ error: `The message wasn't sent: ${(e as Error).message}` }, 502);
    }
    ctx.go(`${back}&n=sent`);
    return true;
  }

  if (route === "automation/instagram/inbox/unread" && method === "POST") {
    const convId = val("c", 300);
    if (CONV_ID.test(convId)) await automation.markUnread(account.id, convId);
    ctx.go(`${base}?n=unread`);
    return true;
  }

  if (route === "automation/instagram/inbox/comment" && method === "POST") {
    const comment = val("comment", 40);
    const username = val("username", 60);
    if (!GRAPH_ID.test(comment)) return view({ error: "That comment can't be answered." }, 400);
    query.set("tab", "comments");
    const text = await textFor(username);
    if (typeof text !== "string") return view({ error: text.error }, 400);
    const how = f.how === "private" ? "private" : "public";
    try {
      if (how === "private") await privateReply(await page(), comment, text);
      else await replyToComment(user, comment, text);
    } catch (e) {
      return view({ error: `${how === "private" ? "The DM" : "The reply"} wasn't sent: ${(e as Error).message}` }, 502);
    }
    await store.log(account.id, { who, tool: null, resource: "instagram", target: `comment ${comment}`, outcome: "applied", params: { answer: how } });
    ctx.go(`${base}?tab=comments&n=${how === "private" ? "dm" : "replied"}`);
    return true;
  }

  if (route === "automation/instagram/inbox/hide" && method === "POST") {
    const comment = val("comment", 40);
    if (!GRAPH_ID.test(comment)) return view({ error: "That comment can't be changed." }, 400);
    const hide = f.hide === "1";
    try {
      await hideComment(user, comment, hide);
    } catch (e) {
      query.set("tab", "comments");
      return view({ error: `Instagram refused: ${(e as Error).message}` }, 502);
    }
    await store.log(account.id, { who, tool: null, resource: "instagram", target: `comment ${comment}`, outcome: "applied", params: { hidden: hide } });
    ctx.go(`${base}?tab=comments&n=${hide ? "hidden" : "unhidden"}`);
    return true;
  }

  if (route === "automation/instagram/inbox/contact" && method === "POST") {
    const key = val("key", 60).toLowerCase();
    if (!/^[a-z0-9._]{1,60}$/.test(key)) return view({ error: "That person can't be tagged." }, 400);
    const status = (LEAD_STATUSES as readonly string[]).includes(val("status", 20)) ? (val("status", 20) as LeadStatus) : null;
    const tags = [
      ...new Set(
        val("tags", 400)
          .split(",")
          .map((t) => t.trim().toLowerCase().slice(0, 30))
          .filter(Boolean),
      ),
    ].slice(0, 10);
    await automation.saveContact(account.id, { key, status, tags, note: val("note", 1000) || null });
    const back = val("back", 400);
    const safeBack = back.startsWith(`${base}`) && !back.includes("//", 1) ? back : base;
    ctx.go(`${safeBack}${safeBack.includes("?") ? "&" : "?"}n=contact`);
    return true;
  }

  if (route === "automation/instagram/inbox/replies/save" && method === "POST") {
    const title = val("title", 60);
    const body = (f.body ?? "").trim().slice(0, MESSAGE_MAX);
    query.set("tab", "replies");
    if (!title || !body) return view({ error: "Give the saved reply a name and a message." }, 400);
    const id = val("id", 40);
    try {
      if (id) {
        if (!(await automation.updateSavedReply(account.id, id, title, body))) return view({ error: "No such saved reply." }, 404);
      } else await automation.addSavedReply(account.id, title, body);
    } catch (e) {
      return view({ error: (e as Error).message || `At most ${MAX_SAVED_REPLIES} saved replies.` }, 400);
    }
    ctx.go(`${base}?tab=replies&n=reply`);
    return true;
  }

  if (route === "automation/instagram/inbox/replies/delete" && method === "POST") {
    await automation.deleteSavedReply(account.id, val("id", 40));
    ctx.go(`${base}?tab=replies&n=replygone`);
    return true;
  }
  return false;
}
