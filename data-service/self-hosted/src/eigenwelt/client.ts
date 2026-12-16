// The calls this data service makes to Eigenwelt (the platform's data-plane
// API). Always outbound: Eigenwelt never
// connects to the firm's network. Every call is signed with this data
// service's own key, for exactly that call (./identity.ts).

import {
  DATA_MOVE_KEY_HEADER,
  dataRequestBodyHash,
  DataEnrollResponseSchema,
  DataEnrollStatusSchema,
  DataExportPageSchema,
  DataStateResponseSchema,
  type DataEnrollRequest,
  type DataEnrollResponse,
  type DataEnrollStatus,
  type DataExportPage,
  type DataStateResponse,
  type DataStatusReport,
  type DataCalendarFeedReport,
  type DataWorkflowReport,
} from "@teameigenweltlabs/data-service-core/contract";
import { z } from "zod";
import { moveKeyDigest } from "@teameigenweltlabs/data-service-core/secrets/moving";
import { VERSION } from "../config";
import { requireIdentity } from "./identity";
import { serviceState } from "./state";

const ErrorBodySchema = z.object({ code: z.string() });

export class PlatformError extends Error {
  constructor(public readonly status: number, public readonly code: string) {
    super(`Eigenwelt answered ${status} ${code}`);
  }
}

async function call(platformUrl: string, path: string, init: RequestInit & { claims?: Record<string, string> } = {}): Promise<Response> {
  const url = new URL(`${platformUrl}${path}`);
  const method = (init.method ?? "GET").toUpperCase();
  const headers = new Headers(init.headers);
  // The approval it is connected under: Eigenwelt serves only that one, not another copy of this database.
  const connectionId = serviceState()?.connectionId;
  const claims = {
    ...(connectionId ? { cid: connectionId } : {}),
    // The body too: Eigenwelt refuses one that is not the body signed.
    ...(typeof init.body === "string" ? { bh: await dataRequestBodyHash(init.body) } : {}),
    ...init.claims,
  };
  headers.set("Authorization", `DataService ${await requireIdentity().sign(method, `${url.pathname}${url.search}`, claims)}`);
  headers.set("User-Agent", `LegalWork-DataService/${VERSION}`);
  // A redirect would carry the signed request somewhere else: refused, never followed.
  const response = await fetch(url, { ...init, method, headers, redirect: "error", signal: init.signal ?? AbortSignal.timeout(60_000) });
  if (!response.ok) {
    const body = ErrorBodySchema.safeParse(await response.json().catch(() => null));
    throw new PlatformError(response.status, body.success ? body.data.code : "unknown");
  }
  return response;
}

const json = (body: unknown, method = "POST") => ({ method, body: JSON.stringify(body), headers: { "Content-Type": "application/json" } });

/** Asks to be connected: Eigenwelt answers the code a firm admin enters to approve this data service. */
export async function enroll(platformUrl: string, request: DataEnrollRequest): Promise<DataEnrollResponse> {
  const response = await call(platformUrl, "/api/data-plane/enroll", json(request));
  return DataEnrollResponseSchema.parse(await response.json());
}

/** Whether a firm admin approved this data service yet, and if so, what it needs to serve the firm. */
export async function enrollmentStatus(platformUrl: string, id: string): Promise<DataEnrollStatus> {
  const response = await call(platformUrl, `/api/data-plane/enroll/${id}`, { method: "POST" });
  return DataEnrollStatusSchema.parse(await response.json());
}

export async function pollState(platformUrl: string, report: DataStatusReport, directoryHash: string | null): Promise<DataStateResponse> {
  const query = directoryHash ? `?directory=${directoryHash}` : "";
  const response = await call(platformUrl, `/api/data-plane/state${query}`, json(report));
  return DataStateResponseSchema.parse(await response.json());
}

export async function handoverFile(platformUrl: string, id: string, idx: number): Promise<Buffer> {
  const response = await call(platformUrl, `/api/data-plane/handover/${id}/files/${idx}`);
  return Buffer.from(await response.arrayBuffer());
}

export async function acknowledgeHandover(platformUrl: string, id: string): Promise<void> {
  await call(platformUrl, `/api/data-plane/handover/${id}/ack`, { method: "POST" });
}

export async function reportWorkflows(platformUrl: string, report: DataWorkflowReport): Promise<void> {
  await call(platformUrl, "/api/data-plane/workflows", json(report, "PUT"));
}

export async function reportCalendarFeeds(platformUrl: string, report: DataCalendarFeedReport): Promise<void> {
  await call(platformUrl, "/api/data-plane/calendar-feeds", json(report, "PUT"));
}

/** `moveKey` is the public half of this run's move key: Eigenwelt seals the page's secrets to it. */
export async function exportPage(platformUrl: string, table: string, offset: number, moveKey: string): Promise<DataExportPage> {
  const response = await call(platformUrl, `/api/data-plane/export?${new URLSearchParams({ table, offset: String(offset) })}`, {
    // Signed too, so no proxy on the way can put its own key in the header.
    headers: { [DATA_MOVE_KEY_HEADER]: moveKey }, claims: { mk: moveKeyDigest(moveKey) },
  });
  return DataExportPageSchema.parse(await response.json());
}

export async function exportObject(platformUrl: string, key: string): Promise<Buffer> {
  const response = await call(platformUrl, `/api/data-plane/export/object?${new URLSearchParams({ key })}`);
  return Buffer.from(await response.arrayBuffer());
}

export async function activate(platformUrl: string): Promise<void> {
  await call(platformUrl, "/api/data-plane/activate", { method: "POST" });
}
