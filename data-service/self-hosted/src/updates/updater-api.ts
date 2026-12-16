// The firm's updater and this data service (docs/data-service.md, Updates). Each poll
// tells us the newest release, the oldest one still supported, and the release
// to run now; the updater, a separate container that may replace this one,
// asks for that here and reports what it did, which the next poll passes on.
// Below the oldest supported version nothing is served: members see why.
import { timingSafeEqual } from "node:crypto";
import { sql } from "drizzle-orm";
import {
  DataUpdateAnswerSchema,
  DataUpdaterStatusSchema,
  compareDataServiceVersions,
  type DataUpdateAnswer,
  type DataUpdaterStatus,
} from "@teameigenweltlabs/data-service-core/contract";
import { db } from "@teameigenweltlabs/data-service-core/db/client";
import { withServiceDatabase } from "@teameigenweltlabs/data-service-core/db/context";
import { VERSION, config } from "../config";

let answer: DataUpdateAnswer | null = null;
let reported: DataUpdaterStatus | null = null;
/** This version; a test runs as a released one. */
let running = VERSION;

/** The replica that polls keeps what the latest poll said about updates, here and for the others. */
let stored: string | null = null;
export async function rememberUpdate(next: DataUpdateAnswer | undefined): Promise<void> {
  answer = next ?? null;
  const json = answer ? JSON.stringify(answer) : null;
  if (json === stored) return;
  await withServiceDatabase("data-service/updates", async () => await db.execute(sql`UPDATE data_service_state SET update_answer = ${json}::jsonb WHERE id = 1`));
  stored = json;
}

/** What the latest poll said about updates, as the replica that polls stored it. */
export async function loadUpdate(): Promise<void> {
  const result = await withServiceDatabase("data-service/updates", async () => await db.execute<{ update_answer: unknown }>(sql`SELECT update_answer FROM data_service_state WHERE id = 1`));
  const parsed = DataUpdateAnswerSchema.safeParse(result.rows[0]?.update_answer);
  answer = parsed.success ? parsed.data : null;
}

/** What the updater last reported to any replica, for the next poll. */
export async function updaterStatus(): Promise<DataUpdaterStatus | null> {
  const result = await withServiceDatabase("data-service/updates", async () => await db.execute<{ updater_status: unknown }>(sql`SELECT updater_status FROM data_service_state WHERE id = 1`));
  const parsed = DataUpdaterStatusSchema.safeParse(result.rows[0]?.updater_status);
  return parsed.success ? parsed.data : reported;
}

/** This version and the oldest supported one, when this one is older; null when it is supported (or a local build). */
export function unsupportedBelow(): { running: string; minimum: string } | null {
  const minimum = answer?.minimum;
  if (!minimum) return null;
  const order = compareDataServiceVersions(running, minimum);
  return order !== null && order < 0 ? { running, minimum } : null;
}

/**
 * Answers /updater/target and /updater/status; null for every other path. Until this
 * version has migrated and serves (`ready`), the updater hears it is still starting:
 * only then does an update count as done.
 */
export async function handleUpdater(request: Request, url: URL, ready: boolean): Promise<Response | null> {
  if (!url.pathname.startsWith("/updater/")) return null;
  const token = config.updaterToken();
  const sent = /^Bearer (.+)$/.exec(request.headers.get("authorization") ?? "")?.[1] ?? "";
  const headers = { "Cache-Control": "no-store" };
  if (!token) return new Response("Not found", { status: 404, headers });
  if (sent.length !== token.length || !timingSafeEqual(Buffer.from(sent), Buffer.from(token))) {
    return Response.json({ code: "unauthorized" }, { status: 401, headers });
  }
  if (!ready) return Response.json({ code: "starting", running }, { status: 503, headers: { ...headers, "Retry-After": "5" } });
  if (url.pathname === "/updater/target" && request.method === "GET") {
    await loadUpdate();
    return Response.json({
      running,
      target: answer?.target ?? null,
      latest: answer?.latest ?? null,
      minimum: answer?.minimum ?? null,
      // What the updater last said it holds to, from this database: never from Eigenwelt.
      floor: (await updaterStatus())?.floor ?? null,
    }, { headers });
  }
  if (url.pathname === "/updater/status" && request.method === "POST") {
    const parsed = DataUpdaterStatusSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return Response.json({ code: "invalid_request" }, { status: 400, headers });
    reported = parsed.data;
    await withServiceDatabase("data-service/updates", async () => await db.execute(sql`UPDATE data_service_state SET updater_status = ${JSON.stringify(parsed.data)}::jsonb WHERE id = 1`));
    console.log(JSON.stringify({ event: "data_service_updater_status", ...parsed.data }));
    return new Response(null, { status: 204, headers });
  }
  return new Response("Not found", { status: 404, headers });
}

/** Test seam. */
export function resetUpdatesForTest(version = VERSION): void {
  answer = null;
  reported = null;
  stored = null;
  running = version;
}
