import type { FetchLike } from "../gate.js";
import { GraphClient } from "../instagram/graph.js";

/**
 * The Instagram Messaging calls automation makes, through Meta's Graph API
 * with Facebook Login: messages go out as the Page linked to the Instagram
 * account (a Page access token), comments are answered with the account's
 * own sign-in.
 */

/** Page fields to subscribe; the Instagram fields themselves (comments, messages…) are picked in the Meta app's Webhooks settings. */
export const PAGE_SUBSCRIBED_FIELDS = "feed";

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
  ) {
    this.page = new GraphClient(pageToken, appSecret, fetchImpl);
    this.user = new GraphClient(userToken ?? pageToken, appSecret, fetchImpl);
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
    return this.user.post<{ id?: string }>(`/${commentId}/replies`, { message: text });
  }

  async mediaTimestamp(mediaId: string): Promise<string | null> {
    return (await this.user.get<{ timestamp?: string }>(`/${mediaId}`, { fields: "timestamp" })).timestamp ?? null;
  }
}

/** The Page an Instagram account is linked to, with its Page access token, from the account's sign-in. */
export async function findPage(user: GraphClient, igUserId: string): Promise<{ pageId: string; pageToken: string; pageName: string } | null> {
  const res = await user.get<{ data?: { id: string; name?: string; access_token?: string; instagram_business_account?: { id: string } }[] }>("/me/accounts", {
    fields: "id,name,access_token,instagram_business_account{id}",
    limit: "100",
  });
  const p = (res.data ?? []).find((x) => x.instagram_business_account?.id === igUserId && x.access_token);
  return p ? { pageId: p.id, pageToken: p.access_token!, pageName: p.name ?? "" } : null;
}

/** Turns on webhooks for the Page (needs pages_manage_metadata). */
export async function subscribePage(page: GraphClient, pageId: string): Promise<void> {
  const r = await page.post<{ success?: boolean }>(`/${pageId}/subscribed_apps`, { subscribed_fields: PAGE_SUBSCRIBED_FIELDS });
  if (r.success === false) throw new Error("Meta didn't turn on webhooks for the Page.");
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
