import { SCHEMA } from "./schema.js";
import type { Db } from "./store.js";

/**
 * Creates a feature's own tables once per process, after the main tables they
 * refer to (mcpx_accounts). Every statement is idempotent, like SCHEMA.
 * Feature stores (link-in-bio, workspaces, rank tracker, client reports) call
 * this before their first query, so a fresh database works without
 * `pnpm db:migrate`.
 */
const ready = new WeakMap<Db, Map<string, Promise<void>>>();

export function ensureTables(db: Db, name: string, statements: readonly string[]): Promise<void> {
  let byName = ready.get(db);
  if (!byName) ready.set(db, (byName = new Map()));
  let p = byName.get(name);
  if (!p) {
    p = (async () => {
      for (const stmt of [...SCHEMA, ...statements]) await db.query(stmt);
    })();
    byName.set(name, p);
    p.catch(() => byName!.delete(name));
  }
  return p;
}
