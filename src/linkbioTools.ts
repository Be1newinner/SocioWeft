import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { ExternalGate } from "./gate.js";
import type { BioStore } from "./linkbio/store.js";
import { guard } from "./result.js";

/**
 * Link-in-bio (bio_*) tools: read this account's own link-in-bio page and its
 * visit and click counts. Read only; the page is edited on the settings page
 * (/links). The data is the app's own, so no outside service is called, but
 * the gate still checks the account's switch and logs each read.
 */
export interface BioDeps {
  store: BioStore;
  accountId: string;
  /** The app's own origin, for the page's public address. */
  origin: string;
}

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const NOT_SET = "This account has no link-in-bio page yet. Create one on the settings page, under Link-in-bio.";

export function registerLinkBioTools(server: McpServer, gate: ExternalGate, bio?: BioDeps): void {
  async function read<T>(params: Record<string, unknown>, run: (b: BioDeps, handle: string) => Promise<T>): Promise<T> {
    if (!bio) throw new Error("Link-in-bio isn't available on this server.");
    const page = await bio.store.page(bio.accountId);
    if (!page) throw new Error(NOT_SET);
    await gate.allowExternal({ resource: "link-in-bio", target: `@${page.handle}`, params, outcome: "read" });
    return run(bio, page.handle);
  }

  server.registerTool(
    "bio_page",
    {
      title: "Link-in-bio page",
      description:
        "This account's link-in-bio page: its public address, handle, title, bio, whether it is published, and its links in order (id, text, address, shown or hidden). " +
        "Read only; the page and links are edited on the settings page.",
      inputSchema: {},
      annotations: READ,
    },
    guard(async () =>
      read({}, async (b) => {
        const [page, links] = await Promise.all([b.store.page(b.accountId), b.store.links(b.accountId)]);
        return {
          url: `${b.origin}/l/${page!.handle}`,
          handle: page!.handle,
          title: page!.title,
          bio: page!.bio,
          published: page!.published,
          theme: page!.theme,
          updated_at: page!.updatedAt,
          links: links.map((l) => ({ id: l.id, text: l.title, url: l.url, shown: l.enabled })),
        };
      }),
    ),
  );

  server.registerTool(
    "bio_stats",
    {
      title: "Link-in-bio visits and clicks",
      description:
        "Visits to this account's link-in-bio page and clicks on each of its links over the last `days` days (UTC, today included): totals, clicks per view, " +
        "clicks per link, views and clicks per day, and the top referring sites, device kinds and countries. Link previews and bots aren't counted; no visitor is identified.",
      inputSchema: {
        days: z.number().int().min(1).max(365).default(30).describe("How many days back, 1 to 365 (default 30)."),
        link_id: z.string().regex(/^[A-Za-z0-9_-]{8,32}$/).optional().describe("Only this link's clicks (an id from bio_page)."),
      },
      annotations: READ,
    },
    guard(async (a: { days: number; link_id?: string }) =>
      read({ days: a.days, ...(a.link_id ? { link_id: a.link_id } : {}) }, async (b, handle) => {
        const s = await b.store.stats(b.accountId, a.days);
        if (!a.link_id) return { handle, ...s, click_rate_percent: s.clickRate, clickRate: undefined };
        const link = s.links.find((l) => l.id === a.link_id);
        if (!link) throw new Error("No link with that id on this page. bio_page lists the ids.");
        return { handle, days: s.days, from: s.from, to: s.to, link, page_views: s.views };
      }),
    ),
  );
}
