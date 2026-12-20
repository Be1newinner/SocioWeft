import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { SERVICES } from "../dashboard/landing.js";
import { GateRefused, type ExternalGate } from "../gate.js";
import { buildServer } from "../tools.js";

/**
 * Every MCP tool, read from the tool registry itself (tools.ts, through the
 * MCP protocol's tools/list), so the docs page, llms.txt and llms-full.txt
 * can never drift from what the server really offers. Tools are grouped by
 * the service lists in landing.ts; a tool no group names lands in "More
 * tools", so a new tool shows up even before anyone files it.
 */

export interface ToolDoc {
  name: string;
  title: string;
  description: string;
  /** Changes nothing anywhere (annotations.readOnlyHint). */
  readOnly: boolean;
  /** Has a dry_run argument: shows what would happen first. */
  dryRun: boolean;
  /** Charges the account's own DataForSEO balance (or other paid API). */
  paid: boolean;
  /** Argument names, required ones first. */
  args: { name: string; required: boolean; description: string }[];
}

export interface ToolGroup {
  name: string;
  summary: string;
  tools: ToolDoc[];
}

const refuse = async () => {
  throw new GateRefused("Docs only.");
};
/** A gate that refuses everything: listing tools never calls one. */
const docsGate: ExternalGate = { allowGoogleRead: refuse, allowExternal: refuse, logGoogleFailure: async () => {}, logExternalFailure: async () => {} };

let cached: Promise<ToolDoc[]> | null = null;

/** All tools, in registry order. Cached per process. */
export function toolDocs(): Promise<ToolDoc[]> {
  cached ??= (async () => {
    const server = buildServer({ gate: docsGate });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "docs", version: "1" });
    await Promise.all([server.connect(a), client.connect(b)]);
    const { tools } = await client.listTools();
    await client.close();
    return tools.map((t) => {
      const props = (t.inputSchema?.properties ?? {}) as Record<string, { description?: string }>;
      const required = new Set((t.inputSchema?.required as string[] | undefined) ?? []);
      const description = (t.description ?? "").trim();
      return {
        name: t.name,
        title: t.title ?? t.annotations?.title ?? t.name,
        description,
        readOnly: t.annotations?.readOnlyHint === true,
        dryRun: "dry_run" in props,
        paid: /\bpaid\b|charges? (this|your|the) account|dataforseo (charges|balance)|cost_usd/i.test(description),
        args: Object.entries(props)
          .map(([name, p]) => ({ name, required: required.has(name), description: (p.description ?? "").trim() }))
          .sort((x, y) => Number(y.required) - Number(x.required)),
      };
    });
  })();
  cached.catch(() => (cached = null));
  return cached;
}

/** The tools grouped by service, in the landing page's order, then anything ungrouped. */
export async function toolGroups(): Promise<ToolGroup[]> {
  const docs = await toolDocs();
  const byName = new Map(docs.map((d) => [d.name, d]));
  const used = new Set<string>();
  const groups: ToolGroup[] = [];
  for (const s of SERVICES) {
    const tools = s.tools.map((n) => byName.get(n)).filter((t): t is ToolDoc => Boolean(t));
    tools.forEach((t) => used.add(t.name));
    if (tools.length) groups.push({ name: s.name, summary: s.what, tools });
  }
  const rest = docs.filter((d) => !used.has(d.name));
  if (rest.length) groups.push({ name: "More tools", summary: "Newer tools, grouped here until they get their own section.", tools: rest });
  return groups;
}

/** A one-line description: the first sentence, at most 220 characters. */
export function firstSentence(s: string): string {
  const m = /^(.+?[.!?])(\s|$)/.exec(s.replace(/\s+/g, " ").trim());
  const one = (m ? m[1] : s).trim();
  return one.length > 220 ? `${one.slice(0, 217).trimEnd()}...` : one;
}

/** For tests: forget the cached list. */
export function resetToolDocs(): void {
  cached = null;
}
