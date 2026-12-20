import type { Db, ExternalStore } from "./store.js";

/**
 * Creates a feature's own tables once per process, after the main store has
 * created the tables they refer to (mcpx_accounts). Every statement is
 * idempotent, like SCHEMA. Feature stores (link-in-bio, workspaces, rank
 * tracker, client reports) call this before their first query, so a fresh
 * database works without `pnpm db:migrate`. The main tables are created only
 * by the main store, never twice.
 */
const ready = new WeakMap<Db, Map<string, Promise<void>>>();

export function ensureTables(store: ExternalStore, name: string, statements: readonly string[]): Promise<void> {
  const { db, query } = store.parts();
  let byName = ready.get(db);
  if (!byName) ready.set(db, (byName = new Map()));
  let p = byName.get(name);
  if (!p) {
    p = (async () => {
      await query("SELECT 1"); // waits for the main store's own tables
      for (const stmt of statements) await db.query(stmt);
    })();
    byName.set(name, p);
    p.catch(() => byName!.delete(name));
  }
  return p;
}
