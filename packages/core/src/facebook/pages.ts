import type { FetchLike } from "../gate.js";
import { exchangeCode, GraphClient, type MetaApp } from "../instagram/graph.js";
import type { Connections } from "../external/store.js";

/**
 * Facebook Pages through Meta's Graph API, signed in with Facebook Login for
 * Business and its own login configuration (META_FB_CONFIG_ID), apart from the
 * Instagram one. Only the Pages' own tokens are kept, not the person's: made
 * from a long-lived sign-in they carry no expiry date, and stop working when
 * the person removes the app, changes their password or loses the Page.
 */
export interface FbPage {
  id: string;
  name: string;
  token: string;
}

/** The Pages the signed-in person ticked, each with its own token. */
export async function listFbPages(client: GraphClient): Promise<FbPage[]> {
  const pages: FbPage[] = [];
  let after: string | undefined;
  for (let i = 0; i < 5; i++) {
    const res = await client.get<{ data?: { id: string; name?: string; access_token?: string }[]; paging?: { cursors?: { after?: string }; next?: string } }>("/me/accounts", {
      fields: "id,name,access_token",
      limit: "100",
      after,
    });
    for (const p of res.data ?? []) if (p.access_token) pages.push({ id: p.id, name: p.name ?? p.id, token: p.access_token });
    after = res.paging?.next ? res.paging.cursors?.after : undefined;
    if (!after) break;
  }
  return pages;
}

export async function facebookConnect(app: MetaApp, redirectUri: string, code: string, fetchImpl: FetchLike = fetch): Promise<FbPage[]> {
  const { token } = await exchangeCode(app, redirectUri, code, fetchImpl, "Facebook");
  const pages = await listFbPages(new GraphClient(token, app.appSecret, fetchImpl, "Facebook"));
  if (!pages.length) throw new Error("No Facebook Page came with that sign-in. You need a role on the Page, and must tick it when Meta asks.");
  return pages;
}

export interface FacebookDeps {
  /** Every connected Page, with a client on that Page's own token. */
  pages?: { id: string; name: string; client: GraphClient }[];
  /** The Page used when a call names none. */
  pageId?: string;
  /** Why the tools can't run, or undefined. */
  problem?: string;
}

/** The fb_* tools' settings for one account: its own Pages, or why they can't run. */
export function facebookDeps(c: Connections, app: MetaApp | null, fetchImpl?: FetchLike): FacebookDeps {
  const fb = c.facebook;
  if (!fb) {
    return {
      problem: app
        ? "Facebook isn't connected for this account. On the settings page, Connections > Facebook Pages, press Connect Facebook."
        : "Facebook connections aren't available on this server yet (its Facebook login configuration isn't set up).",
    };
  }
  return { pages: fb.pages.map((p) => ({ id: p.id, name: p.name, client: new GraphClient(p.token, app?.appSecret ?? null, fetchImpl, "Facebook") })), pageId: fb.pageId };
}
