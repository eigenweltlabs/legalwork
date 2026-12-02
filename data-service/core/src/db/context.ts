import { AsyncLocalStorage } from "node:async_hooks";
import type { Tx } from "./client.ts";

type DatabaseContext =
  | { kind: "tenant"; orgId: string | null; userId: string | null; transaction?: Tx }
  | { kind: "service"; reason: string; transaction?: Tx };

export const databaseContext = new AsyncLocalStorage<DatabaseContext>();

/** The organization comes from a verified session/token, never a request body. */
export function withTenantDatabase<T>(identity: { orgId: string | null; userId?: string | null }, run: () => T): T {
  const current = databaseContext.getStore();
  if (current?.kind === "tenant" && (current.orgId !== identity.orgId || current.userId !== (identity.userId ?? null))) {
    throw new Error("Cannot switch database identities inside a tenant operation");
  }
  return databaseContext.run({ kind: "tenant", orgId: identity.orgId, userId: identity.userId ?? null,
    ...(current?.kind === "tenant" ? { transaction: current.transaction } : {}) }, run);
}

/** Explicit privilege boundary for verified webhooks, jobs and identity provisioning. */
export function withServiceDatabase<T>(reason: string, run: () => T): T {
  if (!reason) throw new Error("Service database access requires a purpose");
  const current = databaseContext.getStore();
  return databaseContext.run({ kind: "service", reason,
    ...(current?.kind === "service" ? { transaction: current.transaction } : {}) }, run);
}

export function assertDatabaseOrganization(orgId: string): void {
  const current = databaseContext.getStore();
  if (current?.kind === "tenant" && current.orgId !== orgId) throw new Error("Database organization mismatch");
}
