import type { FetchLike } from "../gate.js";
import { GraphClient, type MetaApp } from "../instagram/graph.js";

/**
 * The Instagram Messaging calls automation makes, through Meta's Graph API
 * with Facebook Login: messages go out as the Page linked to the Instagram
 * account (a Page access token), comments are answered with the account's
 * own sign-in.
 */

/** Page fields to subscribe; the Instagram fields themselves (comments, messages…) are picked in the Meta app's Webhooks settings. */
export const PAGE_SUBSCRIBED_FIELDS = ["feed"];
/** What Facebook Page automation listens to: comments (feed), Messenger messages and button taps. */
export const FACEBOOK_SUBSCRIBED_FIELDS = ["feed", "messages", "messaging_postbacks"];

export type Button = { type: "postback"; title: string; payload: string } | { type: "web_url"; title: string; url: string };

/** What a send puts in the message field. */
export type OutMessage = { text: string } | { text: string; quick_replies: { content_type: "text"; title: string; payload: string }[] } | { attachment: { type: "template"; payload: Record<string, unknown> } };

export const textMessage = (text: string): OutMessage => ({ text });

/** A message with up to three buttons (Instagram's button template; text up to 640 characters). */
export const buttonMessage = (text: string, buttons: Button[]): OutMessage => ({
  attachment: { type: "template", payload: { template_type: "button", text, buttons: buttons.slice(0, 3) } },
});

/** The same as quick replies, for when a button template is refused. */
export const quickReplyMessage = (text: string, replies: { title: string; payload: string }[]): OutMessage => ({
  text,
  quick_replies: replies.slice(0, 13).map((r) => ({ content_type: "text", title: r.title, payload: r.payload })),
});

export interface MediaItem {
  id: string;
  caption: string;
  type: string;
  product: string;
  permalink: string;
  thumb: string | null;
  timestamp: string | null;
}

export class Messenger {
  readonly page: GraphClient;
  readonly user: GraphClient;
  constructor(
    readonly pageId: string,
    pageToken: string,
    userToken: string | null,
    appSecret: string | null,
    fetchImpl: FetchLike = fetch,
    /** Facebook Page automation: comments and posts are the Page's own, not Instagram's. */
    readonly facebook = false,
  ) {
    const service = facebook ? "Facebook" : "Instagram";
    this.page = new GraphClient(pageToken, appSecret, fetchImpl, service);
    this.user = new GraphClient(userToken ?? pageToken, appSecret, fetchImpl, service);
  }

  /** The private reply to a comment: one per comment, within 7 days (during the broadcast for Live). */
  privateReply(commentId: string, message: OutMessage) {
    return this.page.post<{ recipient_id?: string; message_id?: string }>(`/${this.pageId}/messages`, { recipient: JSON.stringify({ comment_id: commentId }), message: JSON.stringify(message) });
  }

  /** A message to someone who messaged within the last 24 hours. */
  send(igsid: string, message: OutMessage) {
    return this.page.post<{ recipient_id?: string; message_id?: string }>(`/${this.pageId}/messages`, { recipient: JSON.stringify({ id: igsid }), message: JSON.stringify(message) });
  }

  /** Their username and whether they follow the account (allowed once they've messaged the account). */
  async profile(igsid: string): Promise<{ username: string | null; follows: boolean | null }> {
    const p = await this.page.get<{ username?: string; is_user_follow_business?: boolean }>(`/${igsid}`, { fields: "username,is_user_follow_business" });
    return { username: p.username ?? null, follows: typeof p.is_user_follow_business === "boolean" ? p.is_user_follow_business : null };
  }

  /** A public reply under the comment, as the account. */
  publicReply(commentId: string, text: string) {
    return this.user.post<{ id?: string }>(`/${commentId}/${this.facebook ? "comments" : "replies"}`, { message: text });
  }

  async mediaTimestamp(mediaId: string): Promise<string | null> {
    const field = this.facebook ? "created_time" : "timestamp";
    return (await this.user.get<Record<string, string | undefined>>(`/${mediaId}`, { fields: field }))[field] ?? null;
  }
}

/**
 * Turns on webhooks for the Page (needs pages_manage_metadata). Meta replaces
 * the whole list, and Instagram and Facebook automation can share a Page, so
 * the fields already on for this app are kept.
 */
export async function subscribePage(page: GraphClient, pageId: string, appId: string, want: string[] = PAGE_SUBSCRIBED_FIELDS): Promise<void> {
  const now = await page.get<{ data?: { id?: string; subscribed_fields?: string[] }[] }>(`/${pageId}/subscribed_apps`);
  const have = (now.data ?? []).find((a) => a.id === appId)?.subscribed_fields ?? [];
  const r = await page.post<{ success?: boolean }>(`/${pageId}/subscribed_apps`, { subscribed_fields: [...new Set([...have, ...want])].join(",") });
  if (r.success === false) throw new Error("Meta didn't turn on webhooks for the Page.");
}

/**
 * Makes sure the Meta app itself sends Page webhooks to this server, with the
 * app's own token. An app has one address for Pages: another one already set
 * is left alone and reported.
 */
export async function ensurePageWebhook(app: MetaApp, callbackUrl: string, verifyToken: string, fetchImpl: FetchLike = fetch): Promise<void> {
  const client = new GraphClient(`${app.appId}|${app.appSecret}`, app.appSecret, fetchImpl, "Facebook");
  const res = await client.get<{ data?: { object?: string; callback_url?: string; active?: boolean; fields?: { name?: string }[] }[] }>(`/${app.appId}/subscriptions`);
  const page = (res.data ?? []).find((s) => s.object === "page");
  if (page?.callback_url && page.callback_url !== callbackUrl) throw new Error(`The Meta app already sends Page webhooks to another address (${new URL(page.callback_url).host}). Change it under the app's Webhooks > Page first.`);
  const have = (page?.fields ?? []).flatMap((f) => (f.name ? [f.name] : []));
  if (page?.active && FACEBOOK_SUBSCRIBED_FIELDS.every((f) => have.includes(f))) return;
  await client.post(`/${app.appId}/subscriptions`, { object: "page", callback_url: callbackUrl, verify_token: verifyToken, include_values: "true", fields: [...new Set([...have, ...FACEBOOK_SUBSCRIBED_FIELDS])].join(",") });
}

/** The Page's latest posts, for picking which ones a rule watches. */
export async function recentPagePosts(page: GraphClient, pageId: string, limit = 24): Promise<MediaItem[]> {
  const res = await page.get<{ data?: { id: string; message?: string; created_time?: string; full_picture?: string; permalink_url?: string }[] }>(`/${pageId}/published_posts`, {
    fields: "id,message,created_time,full_picture,permalink_url",
    limit: String(limit),
  });
  return (res.data ?? []).map((p) => ({ id: p.id, caption: (p.message ?? "").slice(0, 140), type: "POST", product: "", permalink: p.permalink_url ?? "", thumb: p.full_picture ?? null, timestamp: p.created_time ?? null }));
}

/** The account's latest posts and reels, for picking which ones a rule watches. */
export async function recentMedia(user: GraphClient, igUserId: string, limit = 24): Promise<MediaItem[]> {
  const res = await user.get<{ data?: { id: string; caption?: string; media_type?: string; media_product_type?: string; permalink?: string; thumbnail_url?: string; media_url?: string; timestamp?: string }[] }>(
    `/${igUserId}/media`,
    { fields: "id,caption,media_type,media_product_type,permalink,thumbnail_url,media_url,timestamp", limit: String(limit) },
  );
  return (res.data ?? []).map((m) => ({
    id: m.id,
    caption: (m.caption ?? "").slice(0, 140),
    type: m.media_type ?? "",
    product: m.media_product_type ?? "",
    permalink: m.permalink ?? "",
    thumb: m.thumbnail_url ?? (m.media_type === "VIDEO" ? null : (m.media_url ?? null)),
    timestamp: m.timestamp ?? null,
  }));
}
