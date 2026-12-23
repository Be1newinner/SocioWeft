import { AsyncLocalStorage } from "node:async_hooks";
import type { ExternalStore } from "./external/store.js";

/**
 * Before every call to an outside service, a tool asks the gate. The gate
 * checks the account's on/off switch (settings page) and writes the call to
 * the account's activity log, with the tool's arguments but never an API
 * key or the service's answer. Nothing here talks to the admin panel.
 */

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/** The tool being run, so the log can name it. */
export const currentTool = new AsyncLocalStorage<string>();

/** One Google read (Search Console or GA4). */
export interface GoogleReadEntry {
  resource: "search-console" | "analytics";
  /** The Search Console property or GA4 property read. */
  target: string;
  /** The tool's arguments (never the data Google sends back). */
  params: Record<string, unknown>;
}

/** One call to an outside service (PageSpeed, Bing, IndexNow, DataForSEO, Clarity, Instagram) or the site audit. */
export interface ExternalCallEntry {
  resource: "pagespeed" | "bing" | "indexnow" | "site-audit" | "dataforseo" | "clarity" | "instagram" | "facebook" | "linkedin" | "meta-ads" | "link-in-bio" | "business-profile" | "rank-tracker" | "client-report";
  /** The page, site or service the call is about. */
  target: string;
  /** The tool's arguments (never the API key, never the answer). */
  params: Record<string, unknown>;
  /** read and dry_run change nothing (a DataForSEO dry run spends nothing); applied is a real IndexNow submission or Instagram post, reply or hide. */
  outcome: "read" | "dry_run" | "applied";
}

export interface ExternalGate {
  /** Throws GateRefused when the call may not run. */
  allowGoogleRead(entry: GoogleReadEntry): Promise<void>;
  /** Best effort: never throws. */
  logGoogleFailure(entry: GoogleReadEntry & { error: string }): Promise<void>;
  /** Throws GateRefused when the call may not run. */
  allowExternal(entry: ExternalCallEntry): Promise<void>;
  /** Best effort: never throws. */
  logExternalFailure(entry: Omit<ExternalCallEntry, "outcome"> & { error: string }): Promise<void>;
}

export class GateRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GateRefused";
  }
}

/** The gate for one account and connector token, backed by the external store. */
export class StoreGate implements ExternalGate {
  constructor(
    private readonly store: ExternalStore,
    private readonly accountId: string,
    private readonly who: string,
    /** Why no tool may run yet (no website set), or null. */
    private readonly notReady: string | null = null,
  ) {}

  private async allow(resource: string, target: string, params: Record<string, unknown>, outcome: "read" | "dry_run" | "applied") {
    const tool = currentTool.getStore() ?? null;
    const refuse = async (why: string, message: string) => {
      await this.store.log(this.accountId, { who: this.who, tool, resource, target, outcome: "blocked", params, error: why });
      throw new GateRefused(message);
    };
    if (!(await this.store.enabled(this.accountId))) await refuse("The external MCP is switched off", "This account's external MCP is switched off on its settings page. Turn it on there to use this tool.");
    // Instagram, Facebook Pages and Meta Ads work on the connected Meta sign-in, LinkedIn on its own, and link-in-bio on the app's own data, so they don't need the website.
    if (this.notReady && resource !== "instagram" && resource !== "facebook" && resource !== "linkedin" && resource !== "meta-ads" && resource !== "link-in-bio" && resource !== "business-profile") await refuse("No website set", this.notReady);
    await this.store.log(this.accountId, { who: this.who, tool, resource, target, outcome, params });
  }

  private async failed(resource: string, target: string, params: Record<string, unknown>, error: string) {
    try {
      await this.store.log(this.accountId, { who: this.who, tool: currentTool.getStore() ?? null, resource, target, outcome: "failed", params, error });
    } catch (e) {
      console.error("Could not log a failed call:", e);
    }
  }

  allowGoogleRead(e: GoogleReadEntry) {
    return this.allow(e.resource, e.target, e.params, "read");
  }
  logGoogleFailure(e: GoogleReadEntry & { error: string }) {
    return this.failed(e.resource, e.target, e.params, e.error);
  }
  allowExternal(e: ExternalCallEntry) {
    return this.allow(e.resource, e.target, e.params, e.outcome);
  }
  logExternalFailure(e: Omit<ExternalCallEntry, "outcome"> & { error: string }) {
    return this.failed(e.resource, e.target, e.params, e.error);
  }
}
