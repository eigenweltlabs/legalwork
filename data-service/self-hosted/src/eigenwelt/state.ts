// This data service's connection with Eigenwelt (table data_service_state):
// the firm it serves, where the platform is, and whom to trust for the firm's
// data tokens. It calls Eigenwelt signed with its own key (./identity.ts).

import { sql } from "drizzle-orm";
import type { DataPlan } from "@teameigenweltlabs/data-service-core/host";
import { db } from "@teameigenweltlabs/data-service-core/db/client";
import { withServiceDatabase } from "@teameigenweltlabs/data-service-core/db/context";

export type ServiceStatus = "moving" | "active" | "disabled";

export type ServiceState = {
  orgId: string;
  orgName: string;
  platformUrl: string;
  issuer: string;
  jwksUrl: string;
  platformOrigin: string;
  /** The approval it is connected under; it names it in every call it signs. */
  connectionId: string | null;
  status: ServiceStatus;
  plan: DataPlan;
  directoryHash: string | null;
  moveProgress: { table: string; offset: number } | null;
  /** Made with the database, never changed: LegalWork tells another database by it. */
  datasetId?: string;
};

let current: ServiceState | null = null;

/** The connection, once loaded or made; null before. */
export function serviceState(): ServiceState | null {
  return current;
}

export function requireServiceState(): ServiceState {
  if (!current) throw new Error("This data service is not connected with Eigenwelt yet");
  return current;
}

export async function loadServiceState(): Promise<ServiceState | null> {
  const result = await withServiceDatabase("data-service/state", async () => await db.execute<{
    org_id: string; name: string; platform_url: string; issuer: string; jwks_url: string; platform_origin: string;
    connection_id: string | null; status: ServiceStatus; plan: DataPlan; directory_hash: string | null;
    move_progress: { table: string; offset: number } | null; dataset_id: string;
  }>(sql`SELECT s.*, f.name FROM data_service_state s JOIN data_dir_firms f ON f.org_id = s.org_id WHERE s.id = 1`));
  const row = result.rows[0];
  current = row ? {
    orgId: row.org_id,
    orgName: row.name,
    platformUrl: row.platform_url,
    issuer: row.issuer,
    jwksUrl: row.jwks_url,
    platformOrigin: row.platform_origin,
    connectionId: row.connection_id,
    status: row.status,
    plan: row.plan,
    directoryHash: row.directory_hash,
    moveProgress: row.move_progress,
    datasetId: row.dataset_id,
  } : null;
  return current;
}

/** Records a fresh connection: the firm's directory row and this service's state. */
export async function saveServiceState(state: ServiceState): Promise<void> {
  const saved = await withServiceDatabase("data-service/state", async () => await db.transaction(async (tx) => {
    await tx.execute(sql`INSERT INTO data_dir_firms (org_id, name) VALUES (${state.orgId}, ${state.orgName})
      ON CONFLICT (org_id) DO UPDATE SET name = excluded.name`);
    const result = await tx.execute<{ dataset_id: string }>(sql`INSERT INTO data_service_state
        (id, org_id, platform_url, issuer, jwks_url, platform_origin, connection_id, status, plan, directory_hash, move_progress)
      VALUES (1, ${state.orgId}, ${state.platformUrl}, ${state.issuer}, ${state.jwksUrl}, ${state.platformOrigin},
        ${state.connectionId}, ${state.status}, ${JSON.stringify(state.plan)}::jsonb, ${state.directoryHash},
        ${state.moveProgress ? JSON.stringify(state.moveProgress) : null}::jsonb)
      ON CONFLICT (id) DO UPDATE SET org_id = excluded.org_id, platform_url = excluded.platform_url, issuer = excluded.issuer,
        jwks_url = excluded.jwks_url, platform_origin = excluded.platform_origin, connection_id = excluded.connection_id,
        status = excluded.status, plan = excluded.plan, directory_hash = excluded.directory_hash,
        move_progress = excluded.move_progress, updated_at = now()
      RETURNING dataset_id`);
    return result.rows[0].dataset_id;
  }));
  current = { ...state, datasetId: saved };
}

/** Updates what the poll learned, without touching the connection. */
export async function updateServiceState(change: Partial<Pick<ServiceState, "status" | "plan" | "directoryHash" | "moveProgress">>): Promise<void> {
  const state = requireServiceState();
  const next = { ...state, ...change };
  await withServiceDatabase("data-service/state", async () => await db.execute(sql`UPDATE data_service_state SET
      status = ${next.status}, plan = ${JSON.stringify(next.plan)}::jsonb, directory_hash = ${next.directoryHash},
      move_progress = ${next.moveProgress ? JSON.stringify(next.moveProgress) : null}::jsonb, updated_at = now()
    WHERE id = 1`));
  current = next;
}

/** Test seam. */
export function setServiceStateForTest(state: ServiceState | null): void {
  current = state;
}
