import { pageForIg, type GraphClient } from "./graph.js";

/**
 * The unified inbox's calls to Meta. Instagram direct messages go through the
 * Facebook Page linked to the Instagram account, with that Page's own access
 * token (instagram_manage_messages); comments go through the Instagram account
 * with the user token (instagram_manage_comments).
 *
 * Instagram lets a business answer a direct message only within 24 hours of
 * the person's last message; a private reply to a comment can be sent once,
 * within 7 days of the comment.
 */

export const REPLY_WINDOW_MS = 24 * 3600 * 1000;
export const PRIVATE_REPLY_WINDOW_MS = 7 * 24 * 3600 * 1000;
export const MESSAGE_MAX = 1000;

export interface Participant {
  id: string;
  username: string;
}

export interface Message {
  id: string;
  text: string;
  fromId: string;
  fromUsername: string;
  at: string;
  /** True when the business sent it. */
  mine: boolean;
}

export interface Conversation {
  id: string;
  updatedAt: string;
  /** The other person in the conversation. */
  person: Participant;
  last: Message | null;
  /** When the person last wrote, which opens the 24-hour reply window. */
  lastFromPersonAt: string | null;
}

export interface CommentItem {
  id: string;
  text: string;
  username: string;
  fromId: string | null;
  at: string;
  hidden: boolean;
  replies: { id: string; text: string; username: string; at: string }[];
}

export interface PostWithComments {
  id: string;
  caption: string;
  permalink: string | null;
  at: string;
  mediaType: string;
  commentsCount: number;
  comments: CommentItem[];
}

export interface PageAccess {
  pageId: string;
  client: GraphClient;
}

type RawMessage = { id: string; message?: string; created_time: string; from?: { id?: string; username?: string } };
type RawConversation = {
  id: string;
  updated_time: string;
  participants?: { data?: { id: string; username?: string }[] };
  messages?: { data?: RawMessage[] };
};

/** The Facebook Page linked to an Instagram account, with a client on that Page's own token. */
export async function pageFor(user: GraphClient, igUserId: string): Promise<PageAccess> {
  const p = await pageForIg(user, igUserId);
  return { pageId: p.pageId, client: user.withToken(p.pageToken) };
}

const toMessage = (m: RawMessage, me: { igUserId: string; username: string }): Message => ({
  id: m.id,
  text: m.message ?? "",
  fromId: m.from?.id ?? "",
  fromUsername: m.from?.username ?? "",
  at: new Date(m.created_time).toISOString(),
  mine: m.from?.id === me.igUserId || (!!m.from?.username && m.from.username.toLowerCase() === me.username.toLowerCase()),
});

function toConversation(c: RawConversation, me: { igUserId: string; username: string }): Conversation {
  const people = c.participants?.data ?? [];
  const other = people.find((p) => p.id !== me.igUserId && (p.username ?? "").toLowerCase() !== me.username.toLowerCase()) ?? people[0] ?? { id: "", username: "" };
  const msgs = (c.messages?.data ?? []).map((m) => toMessage(m, me));
  const fromPerson = msgs.find((m) => !m.mine);
  return {
    id: c.id,
    updatedAt: new Date(c.updated_time).toISOString(),
    person: { id: other.id, username: other.username ?? other.id },
    last: msgs[0] ?? null,
    lastFromPersonAt: fromPerson?.at ?? null,
  };
}

/** Instagram conversations, most recent first, each with its last message only (Meta takes seconds longer for more). */
export async function listConversations(page: PageAccess, me: { igUserId: string; username: string }, after?: string): Promise<{ conversations: Conversation[]; next: string | null }> {
  const res = await page.client.get<{ data?: RawConversation[]; paging?: { cursors?: { after?: string }; next?: string } }>(`/${page.pageId}/conversations`, {
    platform: "instagram",
    fields: "id,updated_time,participants,messages.limit(1){id,message,created_time,from}",
    limit: "25",
    after,
  });
  return { conversations: (res.data ?? []).map((c) => toConversation(c, me)), next: res.paging?.next ? (res.paging.cursors?.after ?? null) : null };
}

/** One conversation with its latest messages (Instagram gives details of the 20 most recent), oldest first. */
export async function getConversation(page: PageAccess, me: { igUserId: string; username: string }, id: string): Promise<{ conversation: Conversation; messages: Message[] }> {
  const c = await page.client.get<RawConversation>(`/${id}`, { fields: "id,updated_time,participants,messages.limit(20){id,message,created_time,from}" });
  const conversation = toConversation(c, me);
  const messages = (c.messages?.data ?? []).map((m) => toMessage(m, me)).reverse();
  return { conversation, messages };
}

/** True while the business may still answer (24 hours from the person's last message). */
export const windowOpen = (lastFromPersonAt: string | null, now = Date.now()) => Boolean(lastFromPersonAt && now - Date.parse(lastFromPersonAt) < REPLY_WINDOW_MS);

/** Sends a direct message to someone in an open conversation. */
export async function sendMessage(page: PageAccess, recipientId: string, text: string): Promise<string | null> {
  const res = await page.client.post<{ message_id?: string }>(`/${page.pageId}/messages`, {
    recipient: JSON.stringify({ id: recipientId }),
    message: JSON.stringify({ text }),
  });
  return res.message_id ?? null;
}

/** Sends a private reply (a direct message) to the writer of a comment. */
export async function privateReply(page: PageAccess, commentId: string, text: string): Promise<string | null> {
  const res = await page.client.post<{ message_id?: string }>(`/${page.pageId}/messages`, {
    recipient: JSON.stringify({ comment_id: commentId }),
    message: JSON.stringify({ text }),
  });
  return res.message_id ?? null;
}

/** The account's latest posts with their latest comments, newest first. */
export async function recentComments(user: GraphClient, igUserId: string, posts = 8): Promise<PostWithComments[]> {
  type RawComment = { id: string; text?: string; username?: string; timestamp: string; hidden?: boolean; from?: { id?: string }; replies?: { data?: { id: string; text?: string; username?: string; timestamp: string }[] } };
  const res = await user.get<{ data?: { id: string; caption?: string; permalink?: string; timestamp: string; media_type?: string; comments_count?: number; comments?: { data?: RawComment[] } }[] }>(`/${igUserId}/media`, {
    fields: "id,caption,permalink,timestamp,media_type,comments_count,comments.limit(25){id,text,username,timestamp,hidden,from,replies{id,text,username,timestamp}}",
    limit: String(posts),
  });
  return (res.data ?? []).map((m) => ({
    id: m.id,
    caption: m.caption ?? "",
    permalink: m.permalink ?? null,
    at: new Date(m.timestamp).toISOString(),
    mediaType: m.media_type ?? "",
    commentsCount: m.comments_count ?? 0,
    comments: (m.comments?.data ?? []).map((c) => ({
      id: c.id,
      text: c.text ?? "",
      username: c.username ?? "",
      fromId: c.from?.id ?? null,
      at: new Date(c.timestamp).toISOString(),
      hidden: c.hidden === true,
      replies: (c.replies?.data ?? []).map((r) => ({ id: r.id, text: r.text ?? "", username: r.username ?? "", at: new Date(r.timestamp).toISOString() })),
    })),
  }));
}

/** A public reply under a comment, as the account. */
export async function replyToComment(user: GraphClient, commentId: string, text: string): Promise<string> {
  return (await user.post<{ id: string }>(`/${commentId}/replies`, { message: text })).id;
}

export async function hideComment(user: GraphClient, commentId: string, hide: boolean): Promise<void> {
  await user.post(`/${commentId}`, { hide: String(hide) });
}

/** Fills a saved reply's {username} with the person's Instagram username. */
export const fillTemplate = (body: string, username: string) => body.replace(/\{username\}/g, username);
