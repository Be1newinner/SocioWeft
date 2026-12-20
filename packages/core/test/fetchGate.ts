import { currentTool, GateRefused, type ExternalCallEntry, type ExternalGate, type FetchLike, type GoogleReadEntry } from "../src/gate.js";

/**
 * A test gate that sends each check to a faked endpoint the tests already
 * watch (https://admin.example.com/api/mcp/google or /external), so the tool
 * tests can assert what was allowed and logged. A non-2xx answer refuses the
 * call. The real gate is StoreGate (test/external.test.ts).
 */
export class FetchGate implements ExternalGate {
  constructor(private readonly fetchImpl: FetchLike) {}

  private async send(path: string, body: Record<string, unknown>, quiet = false) {
    const res = await this.fetchImpl(`https://admin.example.com${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(currentTool.getStore() ? { "x-mcp-tool": currentTool.getStore()! } : {}) },
      body: JSON.stringify(body),
    });
    if (!res.ok && !quiet) {
      const json = (await res.json().catch(() => ({}))) as { message?: string };
      throw new GateRefused(json.message ?? `refused (${res.status})`);
    }
  }
  allowGoogleRead(e: GoogleReadEntry) {
    return this.send("/api/mcp/google", { ...e, outcome: "read" });
  }
  logGoogleFailure(e: GoogleReadEntry & { error: string }) {
    return this.send("/api/mcp/google", { ...e, outcome: "failed", error: e.error.slice(0, 1000) }, true).catch(() => {});
  }
  allowExternal(e: ExternalCallEntry) {
    return this.send("/api/mcp/external", { ...e });
  }
  logExternalFailure(e: Omit<ExternalCallEntry, "outcome"> & { error: string }) {
    return this.send("/api/mcp/external", { ...e, outcome: "failed", error: e.error.slice(0, 1000) }, true).catch(() => {});
  }
}
