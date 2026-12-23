/**
 * Instagram automation rules: what triggers a rule, what it sends, and how a
 * rule is read from the builder's form. A rule never holds secrets, so its
 * config is plain JSON.
 */

export type Trigger = "comment" | "live_comment" | "dm" | "story_reply" | "story_mention";
export const TRIGGERS: Trigger[] = ["comment", "live_comment", "dm", "story_reply", "story_mention"];

export const TRIGGER_LABEL: Record<Trigger, string> = {
  comment: "Comment on a post or reel",
  live_comment: "Comment on your Instagram Live",
  dm: "Keyword in a DM",
  story_reply: "Reply to your story",
  story_mention: "Mention of you in a story",
};

/** Triggers that start from a comment: their first message is a private reply, so the opening DM is compulsory. */
export const isCommentTrigger = (t: Trigger) => t === "comment" || t === "live_comment";

export type AskField = "none" | "email" | "phone";

export interface LinkButton {
  title: string;
  url: string;
}

export interface RuleConfig {
  /** Comment rules only: which posts. "next" binds to the first post published after the rule went live. */
  posts: { mode: "all" | "specific" | "next"; mediaIds: string[]; boundMediaId?: string };
  /** Which comments or messages: any, or one with a keyword (whole word or phrase, any case), never one with an excluded word. */
  match: { mode: "any" | "keywords"; keywords: string[]; exclude: string[] };
  /** Comment rules only: public replies under the comment, one picked at random each time. Empty: no public reply. */
  publicReplies: string[];
  /** Comment rules: the private reply. Its button opens the conversation, which lets the rest be sent (Instagram's 24-hour window). */
  opening: { text: string; button: string };
  /** Ask them to follow before the link; checked with Instagram's is_user_follow_business. */
  followGate: { enabled: boolean; text: string; button: string };
  /** Ask for an email or phone number before the link. */
  ask: { field: AskField; text: string };
  /** The main message, with up to three link buttons (each tracked). No buttons: text only. */
  link: { text: string; buttons: LinkButton[] };
  /** A nudge if no link was opened, sent only while Instagram's 24-hour window is open. */
  followUp: { enabled: boolean; delayMinutes: number; text: string };
  /** Each person gets this rule's DMs once, however often they comment. */
  oncePerUser: boolean;
  /** A tag added to the contact. */
  tag: string;
}

export interface Rule {
  id: string;
  accountId: string;
  igUserId: string;
  name: string;
  trigger: Trigger;
  enabled: boolean;
  config: RuleConfig;
  createdAt: string;
  updatedAt: string;
  activatedAt: string | null;
}

export const LIMITS = { text: 640, button: 20, publicReply: 300, keywords: 30, keyword: 50, name: 80, url: 1000, tag: 40, delayMin: 10, delayMax: 23 * 60 } as const;

export function defaultConfig(trigger: Trigger = "comment"): RuleConfig {
  return {
    posts: { mode: "all", mediaIds: [] },
    match: { mode: "keywords", keywords: ["link"], exclude: [] },
    publicReplies: isCommentTrigger(trigger) ? ["Sent you a DM 📩", "Check your DMs!", "Just sent it over, check your inbox"] : [],
    opening: { text: "Hey {username}! Thanks for your comment. Tap below and I'll send you the link 👇", button: "Send me the link" },
    followGate: { enabled: false, text: "Almost there! Follow us first, then tap the button below to get the link.", button: "I'm following" },
    ask: { field: "none", text: "What's your email? I'll send the link there too." },
    link: { text: "Here's the link you asked for 👇", buttons: [{ title: "Open the link", url: "" }] },
    followUp: { enabled: false, delayMinutes: 60, text: "Did you get a chance to look? Here's the link again 👇" },
    oncePerUser: true,
    tag: "",
  };
}

// ---------- Matching ----------

const fold = (s: string) => s.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
const escRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** True when the keyword is in the text as a whole word or phrase (any case). A keyword without letters or digits, like an emoji, matches anywhere. */
export function hasKeyword(text: string, keyword: string): boolean {
  const t = fold(text);
  const k = fold(keyword);
  if (!k) return false;
  if (!/[\p{L}\p{N}]/u.test(k)) return t.includes(k);
  return new RegExp(`(^|[^\\p{L}\\p{N}])${escRe(k)}($|[^\\p{L}\\p{N}])`, "u").test(t);
}

export function matchesText(match: RuleConfig["match"], text: string): boolean {
  if (match.exclude.some((w) => hasKeyword(text, w))) return false;
  if (match.mode === "any") return true;
  return match.keywords.some((k) => hasKeyword(text, k));
}

/** Fills {username} in a message: an Instagram @handle, or with `at` empty a Facebook name. */
export const fill = (text: string, username: string | null | undefined, at = "@") => text.replace(/\{username\}/g, () => (username ? `${at}${username}` : "there"));

// ---------- Reading the builder's form ----------

/**
 * A link a DM may carry: http(s), a public domain name, no credentials or
 * port. The DM points to /r/<token>, which redirects here.
 */
export function cleanLinkUrl(input: string): string | null {
  const raw = input.trim();
  if (!raw || raw.length > LIMITS.url) return null;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase();
  if (!["https:", "http:"].includes(u.protocol) || u.username || u.password || u.port) return null;
  if (!/^([a-z0-9-]+\.)+[a-z]{2,}$/.test(host) || /(^|\.)(localhost|local|internal)$/.test(host)) return null;
  return u.toString();
}

const list = (s: string, max: number, each: number) =>
  s
    .split(",")
    .map((x) => x.trim().slice(0, each))
    .filter(Boolean)
    .slice(0, max);

export type FormGet = (k: string) => string;
export type FormAll = (k: string) => string[];

/** The rule a builder form describes, or what's wrong with it. */
export function ruleFromForm(get: FormGet, all: FormAll): { name: string; trigger: Trigger; config: RuleConfig } | { error: string } {
  const trigger = (TRIGGERS as string[]).includes(get("trigger")) ? (get("trigger") as Trigger) : null;
  if (!trigger) return { error: "Pick what starts the automation." };
  const name = get("name").trim().slice(0, LIMITS.name) || TRIGGER_LABEL[trigger];
  const text = (k: string, what: string, max: number = LIMITS.text): string | { error: string } => {
    const v = get(k).trim();
    if (!v) return { error: `Write the ${what}.` };
    return v.length > max ? { error: `The ${what} can be at most ${max} characters.` } : v;
  };
  const btn = (k: string, what: string) => {
    const v = get(k).trim();
    if (!v) return { error: `Write the ${what} button's label.` };
    return v.length > LIMITS.button ? { error: `The ${what} button's label can be at most ${LIMITS.button} characters (Meta's limit).` } : v;
  };
  const isErr = (v: unknown): v is { error: string } => typeof v === "object" && v !== null && "error" in v;

  const c = defaultConfig(trigger);
  if (trigger === "comment") {
    const mode = get("posts_mode");
    c.posts.mode = mode === "specific" || mode === "next" ? mode : "all";
    c.posts.mediaIds = all("media")
      .map((m) => m.trim())
      .filter((m) => /^\d{1,30}(_\d{1,30})?$/.test(m))
      .slice(0, 50);
    if (c.posts.mode === "specific" && !c.posts.mediaIds.length) return { error: "Tick at least one post, or pick \"Any post or reel\"." };
    if (c.posts.mode !== "specific") c.posts.mediaIds = [];
  }
  if (trigger === "story_mention") c.match = { mode: "any", keywords: [], exclude: [] };
  else {
    c.match = { mode: get("match_mode") === "any" ? "any" : "keywords", keywords: list(get("keywords"), LIMITS.keywords, LIMITS.keyword), exclude: list(get("exclude"), LIMITS.keywords, LIMITS.keyword) };
    if (c.match.mode === "keywords" && !c.match.keywords.length) return { error: "Add at least one keyword, separated by commas, or pick \"Any comment\"." };
  }

  if (isCommentTrigger(trigger)) {
    c.publicReplies = get("public_reply") === "1" ? ["reply1", "reply2", "reply3"].map((k) => get(k).trim().slice(0, LIMITS.publicReply)).filter(Boolean) : [];
    if (get("public_reply") === "1" && !c.publicReplies.length) return { error: "Write at least one public reply, or untick public replies." };
    const ot = text("opening_text", "opening DM");
    if (isErr(ot)) return ot;
    const ob = btn("opening_button", "opening DM");
    if (isErr(ob)) return ob;
    c.opening = { text: ot, button: ob };
  } else c.publicReplies = [];

  c.followGate.enabled = get("gate") === "1";
  if (c.followGate.enabled) {
    const gt = text("gate_text", "follow request");
    if (isErr(gt)) return gt;
    const gb = btn("gate_button", "follow request");
    if (isErr(gb)) return gb;
    c.followGate = { enabled: true, text: gt, button: gb };
  }

  const ask = get("ask_field");
  c.ask.field = ask === "email" || ask === "phone" ? ask : "none";
  if (c.ask.field !== "none") {
    const at = text("ask_text", "question");
    if (isErr(at)) return at;
    c.ask.text = at;
  }

  const lt = text("link_text", "link message");
  if (isErr(lt)) return lt;
  const buttons: LinkButton[] = [];
  for (const i of [1, 2, 3]) {
    const title = get(`btn${i}_title`).trim();
    const rawUrl = get(`btn${i}_url`).trim();
    if (!title && !rawUrl) continue;
    if (!title) return { error: `Give link button ${i} a label.` };
    if (title.length > LIMITS.button) return { error: `Link button ${i}'s label can be at most ${LIMITS.button} characters (Meta's limit).` };
    const url = cleanLinkUrl(rawUrl);
    if (!url) return { error: `Link button ${i} needs a full public address, like https://www.example.com/offer.` };
    buttons.push({ title, url });
  }
  c.link = { text: lt, buttons };

  c.followUp.enabled = get("followup") === "1";
  if (c.followUp.enabled) {
    if (!buttons.length) return { error: "A follow-up checks whether a link was opened, so add a link button or untick the follow-up." };
    const ft = text("followup_text", "follow-up");
    if (isErr(ft)) return ft;
    const d = Math.round(Number(get("followup_delay")));
    if (!Number.isFinite(d) || d < LIMITS.delayMin || d > LIMITS.delayMax) return { error: `The follow-up waits ${LIMITS.delayMin} minutes to 23 hours (Instagram's 24-hour window).` };
    c.followUp = { enabled: true, delayMinutes: d, text: ft };
  }
  c.oncePerUser = get("once") === "1";
  c.tag = get("tag").trim().slice(0, LIMITS.tag);
  return { name, trigger, config: c };
}

// ---------- Contact details ----------

export const cleanEmail = (s: string): string | null => {
  const e = s.trim().toLowerCase();
  return /^[^@\s]{1,64}@[^@\s.]+(\.[^@\s.]+)+$/.test(e) && e.length <= 200 ? e : null;
};

export const cleanPhone = (s: string): string | null => {
  const t = s.trim();
  if (!/^\+?[\d\s().-]{7,25}$/.test(t)) return null;
  const digits = t.replace(/\D/g, "");
  return digits.length >= 7 && digits.length <= 15 ? `${t.startsWith("+") ? "+" : ""}${digits}` : null;
};
