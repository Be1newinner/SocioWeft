import type { DashboardConfig } from "../external/config.js";
import type { Account } from "../external/store.js";

/**
 * The site's owners: confirmed accounts whose email is in OWNER_EMAILS. Only
 * they may use the admin app (apps/admin) and upload the site's own images.
 */
export function isOwner(config: Pick<DashboardConfig, "ownerEmails">, account: Pick<Account, "email" | "verified">): boolean {
  return account.verified && (config.ownerEmails ?? []).includes(account.email.toLowerCase());
}
