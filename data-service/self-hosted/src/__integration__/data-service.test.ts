/** The data service on its own database, against a stand-in for Eigenwelt's
 * data plane: connecting with its own key, signed calls, the poll (directory, revocations, handed-over tasks,
 * workflows), the firm-data routes with data tokens, CORS, several replicas,
 * and the move of a hosted firm's data. */
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import pg from "pg";
import { fileURLToPath } from "node:url";
import { calculateJwkThumbprint, decodeJwt, decodeProtectedHeader, exportJWK, importJWK, jwtVerify, SignJWT, type JWTPayload } from "jose";
import { afterAll, beforeAll, beforeEach, describe, expect, it, TestRunner, vi } from "vitest";
import { sql } from "drizzle-orm";
import { z, BackOfficeContainerPageSchema, BackOfficeModelSchema, BackOfficeFileSchema, BackOfficeHistoryPageSchema, BackOfficeVersionedHistoryPageSchema, BackOfficeObjectSchema, BackOfficeRecordSchema, BackOfficeSnapshotSchema, DATA_EXPORT_TABLES, defaultBackOfficeModel, DATA_PLANE_AUDIENCE, DATA_REQUEST_TOKEN_TYPE, dataRequestBodyHash, dataServiceFingerprint, projectItemRecordId, type BackOfficeExternal, type BackOfficeModel, type BackOfficeRecord, type DataDirectory, type DataTokenClaims, type DataUpdateAnswer, type HandoverItem } from "@teameigenweltlabs/data-service-core/contract";
import { createMoveKey, isMoveKey, MOVED_SECRET, moveKeyDigest, sealForMove } from "@teameigenweltlabs/data-service-core/secrets/moving";
import { db } from "@teameigenweltlabs/data-service-core/db/client";
import { withServiceDatabase } from "@teameigenweltlabs/data-service-core/db/context";
import { backOfficeAuditEntityKey, newBackOfficeAuditKey } from "@teameigenweltlabs/data-service-core/back-office/audit-integrity";
import { matterProjectId } from "@teameigenweltlabs/data-service-core/back-office/matter-projects";
import { externalRecordId } from "@teameigenweltlabs/data-service-core/back-office/external-ids";
import { invoiceSequenceObject, memberContactId, memberSource } from "@teameigenweltlabs/data-service-core/back-office/timesheet-storage";
import { BACKFILL } from "@teameigenweltlabs/data-service-core/back-office/task-records";
import { EXTERNAL as EXTERNAL_SOURCE, EXTERNAL_LIMITS } from "@teameigenweltlabs/data-service-core/back-office/external-source";
import { PublicFetchError } from "@teameigenweltlabs/data-service-core/http/public-fetch";
import { installDataHost, type DataHost } from "@teameigenweltlabs/data-service-core/host";
import { dataServiceHost } from "../host/host";
import { SEQUENCE_ID } from "@teameigenweltlabs/data-service-core/back-office/time-states";
import { readBackOfficeRevisions, withBackOfficeRevisions } from "@teameigenweltlabs/data-service-core/back-office/revision-history";
import { backOfficeModels, backOfficeRecords } from "@teameigenweltlabs/data-service-core/db/schema";
import { trackAccess } from "@teameigenweltlabs/data-service-core/back-office/access-changes";
import { visibleCalendarRecords } from "@teameigenweltlabs/data-service-core/back-office/calendar-records";
import { dueTaskRecords } from "@teameigenweltlabs/data-service-core/back-office/task-records";
import { authorizeFile } from "@teameigenweltlabs/data-service-core/back-office/files";
import { ConnectTokenMissingError, ensureConnected, followState, resetConnectingForTest } from "../eigenwelt/connect";
import { resetHeldBackForTest } from "../eigenwelt/directory";
import { pollOnce, resetPollingForTest, startPolling } from "../eigenwelt/poll";
import { loadIdentity, requireIdentity } from "../eigenwelt/identity";
import { tryLead } from "../database/leader";
import { moveFirmData } from "../eigenwelt/move";
import { ownerTransaction } from "../database/owner";
import { handle, requestUrl, setStarted } from "../http/server";
import { loadServiceState, requireServiceState, setServiceStateForTest, updateServiceState } from "../eigenwelt/state";
import { resetTokens } from "../auth/data-tokens";
import { resetUpdatesForTest } from "../updates/updater-api";
import type { DmsAuditEntry, DmsFile, DmsFolder, DmsListing, DmsRecordFolders, DmsTrashItem } from "@teameigenweltlabs/data-service-core/dms/wire";
import { resetIntakeRateLimits } from "@teameigenweltlabs/data-service-core/http/errors";
import { applyTriage, collectCloudCalendarReminders, deleteAttachmentsOfEndpoint, eraseHostedCopy, exportFirmRows, processObjectDeletions, removeMemberFromFirmData, taskForRetriage, taskOfSubmission } from "@teameigenweltlabs/data-service-core/api";
import { putAttachment } from "@teameigenweltlabs/data-service-core/tasks/attachment-storage";

// No object storage, as a data service without one runs; a test that needs one turns this on.
// Its links go to a fixture's server (runFixture), at `base`.
const storage = vi.hoisted(() => ({ on: false, hangs: false, objects: new Map<string, Buffer>(), base: "" }));
vi.mock("@teameigenweltlabs/data-service-core/storage/object-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@teameigenweltlabs/data-service-core/storage/object-store")>();
  const memory = {
    put: async (key: string, bytes: Buffer) => { storage.objects.set(key, Buffer.from(bytes)); },
    get: async (key: string) => storage.objects.get(key) ?? null,
    size: (key: string) => storage.hangs ? new Promise<never>(() => {}) : Promise.resolve(storage.objects.get(key)?.byteLength ?? null),
    remove: async (keys: string[]) => { for (const key of keys) storage.objects.delete(key); },
    uploadLink: async (key: string) => `${storage.base}/__fixture/objects/${encodeURIComponent(key)}`,
    downloadLink: async (key: string) => `${storage.base}/__fixture/objects/${encodeURIComponent(key)}`,
  };
  return { ...actual, objectStore: () => (storage.on ? memory : actual.objectStore()) };
});

// Counts the records the firm parses from their JSON (the record query's undecided rows), for the time states' test.
const parsed = vi.hoisted(() => ({ count: 0 }));
vi.mock("@teameigenweltlabs/data-service-core/back-office/permissions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@teameigenweltlabs/data-service-core/back-office/permissions")>();
  return { ...actual, parseDirectoryRecord: (data: unknown) => { parsed.count++; return actual.parseDirectoryRecord(data); } };
});

const orgId = `org_${randomUUID()}`;
const otherOrg = `org_${randomUUID()}`;
const admin = "user_admin";
const member = "user_member";
const inbox = randomUUID();
/** The connect token a firm admin created, as the data service names it. */
const CONNECT_TOKEN = "lwdc_test_connect_token";
const { privateKey, publicKey } = generateKeyPairSync("ed25519");

type Plane = {
  url: string;
  moveRequired: boolean;
  status: "moving" | "active" | "disabled";
  /** The key Eigenwelt knows this data service by, once a firm admin approved it, and the approval it names in its calls. */
  knownKey: string | null;
  connectionId: string | null;
  /** The enrollment waiting for approval: its id and key. */
  enrolled: { id: string; publicKey: string } | null;
  /** A fingerprint the enrollment answer names instead of the key's own, as one changed on the way would. */
  answerFingerprint?: string;
  /** Whether a firm admin approves when the data service asks; false keeps it pending, "expired" lets the code run out. */
  approve: boolean | "expired";
  enrollCalls: number;
  /** What each enrollment said this data service holds. */
  holds: (string | null)[];
  revocations: { userId: string; revokedBefore: string }[];
  handover: HandoverItem[];
  files: Map<string, Buffer>;
  acknowledged: string[];
  workflows: unknown;
  exports: Record<string, Record<string, unknown>[]>;
  /** Tables an older Eigenwelt does not have yet: it refuses them. */
  olderTables?: string[];
  /** The move keys the export requests carried; secrets are sealed to them, or to `sealTo`. */
  moveKeys: string[];
  sealTo?: string;
  objects: Map<string, Buffer>;
  /** What the poll sends instead of the usual directory, and the issuer an approval names instead of the plane's own. */
  directory?: DataDirectory;
  issuer?: string;
  /** The calendar links reported, one entry per report. */
  calendarFeeds: unknown[];
  /** What the poll answers about updates, and the status reports it got. */
  update?: DataUpdateAnswer;
  reports: Record<string, unknown>[];
};
let plane: Plane;
let server: Server;

/**
 * As Eigenwelt checks it: a token signed with `publicKey` for exactly this request, with its
 * key's thumbprint as `kid`. Answers its claims, or null.
 */
async function signedBy(publicKey: string, method: string, url: URL, authorization: string | undefined): Promise<JWTPayload | null> {
  const token = authorization?.match(/^DataService (\S+)$/)?.[1];
  if (!token) return null;
  try {
    const jwk = { kty: "OKP", crv: "Ed25519", x: publicKey };
    if (decodeProtectedHeader(token).kid !== await calculateJwkThumbprint(jwk, "sha256")) return null;
    const { payload } = await jwtVerify(token, await importJWK(jwk, "EdDSA"), { typ: DATA_REQUEST_TOKEN_TYPE, audience: DATA_PLANE_AUDIENCE, maxTokenAge: 120 });
    return payload.htm === method && payload.htu === `${url.pathname}${url.search}` ? payload : null;
  } catch {
    return null;
  }
}

const directory = (): DataDirectory => ({
  firm: { orgId, name: "Kanzlei Elf", plan: { entitled: true, features: ["admin_hub", "org_policies", "settings_presets"], adminDashboard: true }, desktopVisibility: "everyone" },
  users: [{ userId: admin, name: "Ada Admin", email: "ada@firm.test" }, { userId: member, name: "Max Member", email: "max@firm.test" }],
  members: [{ userId: admin, role: "org:admin" }, { userId: member, role: "org:member" }],
  taskSources: [{ endpointId: inbox, name: "Mandate inbox", visibility: "everyone", initialStatus: "open", maxAttachmentBytes: 25_000_000, maxSubmissionBytes: 30_000_000 }],
});

async function token(sub: string, overrides: Partial<DataTokenClaims> = {}) {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ org: orgId, orgName: "Kanzlei Elf", role: sub === admin ? "org:admin" : "org:member", via: "desktop",
    plan: directory().firm.plan, ...overrides })
    .setProtectedHeader({ alg: "EdDSA", kid: "test" })
    .setIssuer(plane.url).setAudience("eigenwelt-data").setSubject(sub)
    .setIssuedAt(overrides.iat ?? now).setExpirationTime(now + 900).setJti(randomUUID())
    .sign(privateKey);
}

const call = async (method: string, path: string, bearer?: string, body?: unknown, headers: Record<string, string> = {}) =>
  handle(new Request(`http://data.firm.test${path}`, {
    method,
    headers: { ...(bearer ? { authorization: `Bearer ${bearer}` } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));

function startPlane(): Promise<void> {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", async () => {
      const url = new URL(req.url ?? "/", plane.url);
      const send = (status: number, body?: unknown, raw?: Buffer) => {
        res.statusCode = status;
        if (raw) { res.end(raw); return; }
        if (body === undefined) { res.end(); return; }
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(body));
      };
      if (url.pathname === "/api/data-plane/jwks") return send(200, { keys: [{ ...(await exportJWK(publicKey)), kid: "test", alg: "EdDSA" }] });
      const method = req.method ?? "GET";
      if (url.pathname === "/api/data-plane/enroll") {
        const text = Buffer.concat(chunks).toString();
        const body = JSON.parse(text);
        if (!(await signedBy(body.publicKey, method, url, req.headers.authorization))) return send(401, { code: "unauthorized" });
        // Signed for this very body, as Eigenwelt requires.
        if (decodeJwt(String(req.headers.authorization).replace(/^DataService /, "")).bh !== await dataRequestBodyHash(text)) return send(401, { code: "unauthorized" });
        // Only with the connect token a firm admin created.
        if (body.connectToken !== CONNECT_TOKEN) return send(403, { code: "connect_token_invalid" });
        plane.enrollCalls += 1;
        plane.holds.push(body.holdsOrgId);
        plane.enrolled = { id: randomUUID(), publicKey: body.publicKey };
        const keyId = await calculateJwkThumbprint({ kty: "OKP", crv: "Ed25519", x: body.publicKey }, "sha256");
        return send(201, { id: plane.enrolled.id, userCode: "BDKM-QTWZ", fingerprint: plane.answerFingerprint ?? dataServiceFingerprint(keyId), expiresAt: new Date(Date.now() + 900_000).toISOString(), interval: 5 });
      }
      const asked = url.pathname.match(/^\/api\/data-plane\/enroll\/([^/]+)$/);
      if (asked) {
        if (!plane.enrolled || asked[1] !== plane.enrolled.id || !(await signedBy(plane.enrolled.publicKey, method, url, req.headers.authorization))) return send(401, { code: "unauthorized" });
        if (plane.approve === "expired") return send(410, { code: "enrollment_expired" });
        if (!plane.approve) return send(200, { status: "pending" });
        plane.knownKey = plane.enrolled.publicKey;
        plane.connectionId = plane.enrolled.id;
        if (plane.status === "disabled") plane.status = "active";
        return send(200, { status: "approved", connection: { orgId, orgName: "Kanzlei Elf", issuer: plane.issuer ?? plane.url, jwksURL: `${plane.url}/api/data-plane/jwks`, platformOrigin: "http://platform.test", moveRequired: plane.moveRequired, connectionId: plane.enrolled.id } });
      }
      if (!plane.knownKey) return send(401, { code: "data_service_unknown" });
      const claims = await signedBy(plane.knownKey, method, url, req.headers.authorization);
      if (!claims) return send(401, { code: "unauthorized" });
      if (plane.status === "disabled") return send(403, { code: "data_service_disabled" });
      // Only the approval it is connected under is served.
      if (claims.cid !== plane.connectionId) return send(403, { code: "data_service_replaced" });
      if (url.pathname === "/api/data-plane/state") {
        const sent = plane.directory ?? directory();
        const directoryHash = createHash("sha256").update(JSON.stringify(sent)).digest("hex");
        plane.reports.push(JSON.parse(Buffer.concat(chunks).toString()));
        return send(200, { status: plane.status, directory: sent, directoryHash, revocations: plane.revocations, handover: plane.handover, ...(plane.update ? { update: plane.update } : {}) });
      }
      const file = url.pathname.match(/^\/api\/data-plane\/handover\/([^/]+)\/files\/(\d+)$/);
      if (file) return send(200, undefined, plane.files.get(`${file[1]}:${file[2]}`));
      const ack = url.pathname.match(/^\/api\/data-plane\/handover\/([^/]+)\/ack$/);
      if (ack) { plane.acknowledged.push(ack[1]); plane.handover = plane.handover.filter((item) => item.id !== ack[1]); return send(204); }
      if (url.pathname === "/api/data-plane/workflows") { plane.workflows = JSON.parse(Buffer.concat(chunks).toString()); return send(204); }
      if (url.pathname === "/api/data-plane/calendar-feeds") { plane.calendarFeeds.push(JSON.parse(Buffer.concat(chunks).toString())); return send(204); }
      if (url.pathname === "/api/data-plane/export") {
        const table = url.searchParams.get("table") ?? "";
        if (plane.olderTables?.includes(table)) return send(400, { code: "invalid_request" });
        const moveKey = String(req.headers["x-data-move-key"] ?? "");
        // The key in the header is the one the signed token names.
        if (claims.mk !== moveKeyDigest(moveKey)) return send(400, { code: "move_key_mismatch" });
        plane.moveKeys.push(moveKey);
        // As Eigenwelt does: a secret leaves only sealed to the data service's move key.
        const rows = (plane.exports[table] ?? []).map((row) => {
          const { [MOVED_SECRET]: secret, ...rest } = row;
          return typeof secret === "string" ? sealForMove(table, rest, secret, plane.sealTo ?? moveKey) : row;
        });
        return send(200, { table: url.searchParams.get("table"), rows, objectKeys: rows.flatMap((row) => (typeof row.object_key === "string" ? [row.object_key] : [])), nextOffset: null });
      }
      if (url.pathname === "/api/data-plane/export/object") {
        const object = plane.objects.get(url.searchParams.get("key") ?? "");
        return object ? send(200, undefined, object) : send(404, { code: "not_found" });
      }
      if (url.pathname === "/api/data-plane/activate") { plane.status = "active"; return send(204); }
      send(404, { code: "not_found" });
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => {
    const address = server.address();
    plane.url = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
    vi.stubEnv("DATA_SERVICE_PLATFORM_URL", plane.url);
    resolve();
  }));
}

/** A data service that was never connected: empty firm data, directory, state and key. */
async function reset() {
  await ownerTransaction(async (client) => {
    const tables = (await client.query<{ tablename: string }>("SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> 'data_service_migrations'")).rows;
    await client.query(`TRUNCATE ${tables.map((t) => `public."${t.tablename}"`).join(", ")} CASCADE`);
  });
  setServiceStateForTest(null);
  resetTokens();
  resetConnectingForTest();
  resetPollingForTest();
  resetHeldBackForTest();
  await loadIdentity();
}

beforeAll(async () => {
  plane = { url: "", moveRequired: false, status: "active", knownKey: null, connectionId: null, enrolled: null, approve: true, enrollCalls: 0, holds: [], revocations: [], handover: [], files: new Map(), acknowledged: [], workflows: null, exports: {}, moveKeys: [], sealTo: undefined, objects: new Map(), calendarFeeds: [], reports: [] };
  vi.stubEnv("BACK_OFFICE_AUDIT_PRIVATE_KEY", newBackOfficeAuditKey().privateKey);
  vi.stubEnv("DATA_SERVICE_CONNECT_TOKEN", CONNECT_TOKEN);
  setStarted();
  await startPlane();
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));
beforeEach(async () => {
  await reset();
  Object.assign(plane, { olderTables: undefined, moveRequired: false, status: "active", knownKey: null, connectionId: null, enrolled: null, approve: true, enrollCalls: 0, holds: [], revocations: [], handover: [], acknowledged: [], workflows: null, exports: {}, moveKeys: [], sealTo: undefined, directory: undefined, issuer: undefined, calendarFeeds: [], update: undefined, reports: [] });
  resetUpdatesForTest();
  plane.objects.clear();
  Object.assign(storage, { on: false, hangs: false, objects: new Map() });
});

describe("a firm's own data service", () => {
  it("asks to be connected only with the connect token a firm admin created", async () => {
    vi.stubEnv("DATA_SERVICE_CONNECT_TOKEN", "");
    await expect(ensureConnected()).rejects.toBeInstanceOf(ConnectTokenMissingError);
    vi.stubEnv("DATA_SERVICE_CONNECT_TOKEN", "lwdc_someone_else");
    await expect(ensureConnected()).rejects.toMatchObject({ code: "connect_token_invalid" });
    expect(plane.enrollCalls).toBe(0);
    vi.stubEnv("DATA_SERVICE_CONNECT_TOKEN", CONNECT_TOKEN);
  });

  it("asks to be connected, logs its code, and serves nothing until a firm admin approves", async () => {
    plane.approve = false;
    const logged = vi.spyOn(console, "log");
    expect(await ensureConnected()).toBeNull();
    expect((await call("GET", "/api/intake/tasks", await token(admin))).status).toBe(503);
    expect(await (await call("GET", "/health")).json()).toMatchObject({ ok: true, connected: false, status: "waiting_for_approval" });
    // Its code and fingerprint go to the log, for the operators to give the firm's admin.
    expect(logged.mock.calls.map(([line]) => JSON.parse(String(line))).find((line) => line.event === "data_service_connect_code"))
      .toMatchObject({ code: "BDKM-QTWZ", fingerprint: requireIdentity().fingerprint });
    logged.mockRestore();
    // An answer naming another key (one enrolled in its place on the way) connects nothing.
    plane.answerFingerprint = "0000 0000 0000 0000 0000 0000";
    resetConnectingForTest();
    await expect(ensureConnected()).rejects.toThrow(/another key/);
    plane.answerFingerprint = undefined;
    resetConnectingForTest();
    expect(await ensureConnected()).toBeNull();
    plane.enrollCalls -= 2;
    plane.holds.splice(-2);
    // While the code is valid it asks whether it was approved, without a new code.
    expect(await ensureConnected()).toBeNull();
    expect(plane.enrollCalls).toBe(1);
    // A code nobody approved in time: the next call asks for a new one.
    plane.approve = "expired";
    await expect(ensureConnected()).rejects.toMatchObject({ status: 410, code: "enrollment_expired" });
    plane.approve = true;
    expect((await ensureConnected())?.orgId).toBe(orgId);
    expect(plane.enrollCalls).toBe(2);
    // Empty until then, so Eigenwelt can tell it from a data service that holds a firm's data.
    expect(plane.holds).toEqual([null, null]);
    expect(await (await call("GET", "/health")).json()).toMatchObject({ connected: true, status: "active" });
  });

  it("follows the directory, files handed-over tasks and serves the firm's data to its members only", async () => {
    await ensureConnected();
    const taskId = randomUUID();
    plane.handover = [{
      id: taskId,
      payload: {
        task: { id: taskId, orgId, endpointId: inbox, submissionId: null, title: "Rückruf Mandant", description: "Bitte zurückrufen", dueDate: null,
          status: "open", priority: 2, assigneeUserId: member, assignmentNote: null, workflowHubItemId: null, workflowVersion: null },
        submission: null,
      },
      files: [{ idx: 0, filename: "brief.pdf", contentType: "application/pdf", size: 6 }],
    }];
    plane.files.set(`${taskId}:0`, Buffer.from("%PDF-1"));
    await pollOnce();
    expect(plane.acknowledged).toEqual([taskId]);
    expect(plane.workflows).toEqual({ workflows: [] });
    // A second poll with the same task (a lost acknowledgement) files nothing twice.
    plane.handover = [];

    const memberToken = await token(member);
    const tasks = await call("GET", "/api/intake/tasks", memberToken);
    expect(tasks.status).toBe(200);
    const listed = (await tasks.json()).tasks;
    expect(listed).toEqual([expect.objectContaining({ id: taskId, title: "Rückruf Mandant", assigneeName: "Max Member", endpointName: "Mandate inbox",
      attachments: [expect.objectContaining({ filename: "brief.pdf", size: 6 })] })]);

    const created = await call("POST", "/api/intake/tasks", memberToken, { title: "Akte anlegen" });
    expect(created.status, await created.clone().text()).toBe(201);

    // Back Office starts its own signed history here.
    const backOffice = await call("GET", "/api/back-office", memberToken);
    expect(backOffice.status, await backOffice.clone().text()).toBe(200);

    // Browser-only and desktop-only routes keep their rules.
    expect((await call("GET", "/api/org-policy", await token(admin))).status).toBe(401);
    const policy = await call("GET", "/api/org-policy", await token(admin, { via: "browser" }));
    expect(policy.status, await policy.clone().text()).toBe(200);
    expect((await call("GET", "/api/org-policy", await token(member, { via: "browser" }))).status).toBe(403);
    expect((await call("GET", "/api/desktop/policy", await token(admin, { via: "browser" }))).status).toBe(401);
    expect((await call("GET", "/api/desktop/policy", memberToken)).status).toBe(200);
    expect((await call("GET", "/api/hub/listing?kind=skill", await token(admin, { via: "browser" }))).status).toBe(200);

    // Tokens for another firm, unsigned ones, and none at all.
    expect((await call("GET", "/api/intake/tasks", await token(admin, { org: otherOrg }))).status).toBe(401);
    expect((await call("GET", "/api/intake/tasks", `${memberToken.slice(0, -4)}AAAA`)).status).toBe(401);
    expect((await call("GET", "/api/intake/tasks")).status).toBe(401);

    // A removed member's tokens stop working with the next poll.
    plane.revocations = [{ userId: member, revokedBefore: new Date(Date.now() + 1000).toISOString() }];
    await pollOnce();
    expect((await call("GET", "/api/intake/tasks", memberToken)).status).toBe(401);
    expect((await call("GET", "/api/intake/members", await token(admin))).status).toBe(200);
  });

  it("stops serving once disconnected, and connects again with its key and its data once approved", async () => {
    await ensureConnected();
    await pollOnce();
    const memberToken = await token(member);
    expect((await call("POST", "/api/intake/tasks", memberToken, { title: "Bleibt hier" })).status).toBe(201);
    // LegalWork tells this copy of the firm's data by the ID made with its database.
    const dataset = (await (await call("GET", "/api/sync/dataset", memberToken)).json()).datasetId;
    expect(dataset).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

    plane.status = "disabled";
    const statuses: string[] = [];
    const stop = startPolling((status) => { statuses.push(status); });
    await vi.waitFor(() => expect(statuses).toContain("disabled"));
    stop();
    expect(requireServiceState().status).toBe("disabled");
    // Nothing is served from then on, though tokens issued before have not run out.
    const refused = await call("GET", "/api/intake/tasks", memberToken);
    expect([refused.status, (await refused.json()).code]).toEqual([503, "data_service_disconnected"]);
    // It asks to be connected again, with the same key, and waits for a firm admin.
    plane.approve = false;
    const key = requireIdentity().keyId;
    expect(await ensureConnected()).toBeNull();
    expect(requireServiceState().status).toBe("disabled");
    // An admin approves it again: it names the firm whose data it holds.
    plane.approve = true;
    expect(await ensureConnected()).toMatchObject({ orgId, status: "active" });
    expect(plane.holds.at(-1)).toBe(orgId);
    expect(requireIdentity().keyId).toBe(key);

    // Disconnected once more, it asks again, and an admin approves before it asks whether. The approval is a
    // new connection: a poll under the old one is refused, and it collects the approval without a new code.
    plane.status = "disabled";
    await updateServiceState({ status: "disabled" });
    plane.approve = false;
    expect(await ensureConnected()).toBeNull();
    const before = requireServiceState().connectionId;
    const asks = plane.enrollCalls;
    Object.assign(plane, { status: "active", approve: true, connectionId: plane.enrolled?.id });
    await expect(pollOnce()).rejects.toMatchObject({ code: "data_service_replaced" });
    expect(await ensureConnected()).toMatchObject({ orgId, status: "active" });
    expect(plane.enrollCalls).toBe(asks);
    expect(requireServiceState().connectionId).toBe(plane.connectionId);
    expect(plane.connectionId).not.toBe(before);
    await pollOnce();
    const tasks = await call("GET", "/api/intake/tasks", memberToken);
    expect((await tasks.json()).tasks).toEqual([expect.objectContaining({ title: "Bleibt hier" })]);
    // Approved again, the same database is the same copy: nothing for LegalWork to put back.
    expect((await (await call("GET", "/api/sync/dataset", memberToken)).json()).datasetId).toBe(dataset);
    expect((await loadServiceState())?.datasetId).toBe(dataset);

    // Another copy of its database is approved under the same key (an old host after a move, the other way round): this one stops serving.
    plane.connectionId = randomUUID();
    const replaced: string[] = [];
    const stopReplaced = startPolling((status) => { replaced.push(status); });
    await vi.waitFor(() => expect(replaced).toContain("disabled"));
    stopReplaced();
    const gone = await call("GET", "/api/intake/tasks", memberToken);
    expect([gone.status, (await gone.json()).code]).toEqual([503, "data_service_disconnected"]);
    plane.connectionId = requireServiceState().connectionId;
    await updateServiceState({ status: "active" });

    // An operator's reset makes Eigenwelt forget its key before it heard it was disconnected: it stops and asks to be connected.
    plane.knownKey = null;
    plane.approve = false;
    expect(requireServiceState().status).toBe("active");
    const asking: string[] = [];
    const stopAsking = startPolling((status) => { asking.push(status); });
    await vi.waitFor(() => expect(asking).toContain("disabled"));
    stopAsking();
  });

  it("checks its storage by reading .health, which it writes only when it is missing", async () => {
    storage.on = true;
    await ensureConnected();
    await pollOnce();
    const written = storage.objects.get(".health");
    expect(written).toBeDefined();
    expect(plane.reports.at(-1)).toMatchObject({ storage: true });
    await pollOnce();
    expect(storage.objects.get(".health")).toBe(written);
    expect(plane.reports.at(-1)).toMatchObject({ storage: true });
  });

  it("polls all the same when its storage does not answer, and reports it down", async () => {
    storage.on = true;
    await ensureConnected();
    storage.hangs = true;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let polled: Promise<unknown>;
    try {
      polled = pollOnce();
      await vi.advanceTimersByTimeAsync(5_000);
    } finally {
      vi.useRealTimers();
    }
    await polled;
    expect(plane.reports.at(-1)).toMatchObject({ database: true, storage: false });
  });

  it("trusts data tokens only from the platform it was configured with", async () => {
    // An answer on the way that names another issuer (a proxy, a wrong platform): it does not connect.
    plane.issuer = "https://elsewhere.test";
    await expect(ensureConnected()).rejects.toThrow("check DATA_SERVICE_PLATFORM_URL");
    expect(await followState()).toBeNull();
  });

  it("tells Eigenwelt which calendar links it has, so calendar apps asking there are sent on", async () => {
    await ensureConnected();
    await pollOnce();
    expect(plane.calendarFeeds).toEqual([{ feeds: [] }]);
    const hash = createHash("sha256").update(randomUUID()).digest("hex");
    await withServiceDatabase("test", async () => await db.execute(sql`INSERT INTO calendar_feeds (hash, org_id, user_id) VALUES (${hash}, ${orgId}, ${member})`));
    await pollOnce();
    await pollOnce();
    // Only when they changed, and only the hash and the member.
    expect(plane.calendarFeeds).toEqual([{ feeds: [] }, { feeds: [{ hash, userId: member }] }]);
  });

  it("tells its updater which release to run, passes on what it did, and pauses below the oldest supported version", async () => {
    const updaterToken = "u".repeat(40);
    // No token configured: there is no updater route.
    expect((await call("GET", "/updater/target", updaterToken)).status).toBe(404);
    vi.stubEnv("DATA_SERVICE_UPDATER_TOKEN", updaterToken);
    resetUpdatesForTest("1.0.0");
    const release = { manifest: JSON.stringify({ version: "1.1.0" }), signature: "s".repeat(86) };
    plane.update = { latest: release, target: release, minimum: "1.0.0" };
    await ensureConnected();
    await pollOnce();

    // Only with its token.
    expect((await call("GET", "/updater/target")).status).toBe(401);
    expect((await call("GET", "/updater/target", "x".repeat(40))).status).toBe(401);
    expect(await (await call("GET", "/updater/target", updaterToken)).json()).toEqual({ running: "1.0.0", target: release, latest: release, minimum: "1.0.0", floor: null });

    // What it reports goes to Eigenwelt with the next poll; nothing malformed does.
    expect((await call("POST", "/updater/status", updaterToken, { state: "nonsense" })).status).toBe(400);
    const status = { state: "pulling", version: "1.1.0", message: null, at: new Date().toISOString(), floor: "1.0.0" };
    expect((await call("POST", "/updater/status", updaterToken, status)).status).toBe(204);
    await pollOnce();
    expect(plane.reports.at(-1)).toMatchObject({ updater: status });

    // Another replica, which does not poll, answers the updater alike, and what the updater tells it is passed on.
    resetUpdatesForTest("1.0.0");
    // With the floor the updater reported, which this database keeps for its next start.
    expect(await (await call("GET", "/updater/target", updaterToken)).json()).toEqual({ running: "1.0.0", target: release, latest: release, minimum: "1.0.0", floor: "1.0.0" });
    const told = { state: "checking", version: "1.1.0", message: null, at: new Date().toISOString() };
    expect((await call("POST", "/updater/status", updaterToken, told)).status).toBe(204);
    resetUpdatesForTest("1.0.0");
    await pollOnce();
    expect(plane.reports.at(-1)).toMatchObject({ updater: told });

    // A path that names another host is a path here, as the proxy in front read it.
    expect(requestUrl("//elsewhere/updater/target", "http://data.firm.test").href).toBe("http://data.firm.test/elsewhere/updater/target");
    expect(requestUrl("http://elsewhere/updater/target", "http://data.firm.test").href).toBe("http://data.firm.test/");

    // Below the oldest supported version, members are told to update; health and the updater still answer.
    const memberToken = await token(member);
    expect((await call("GET", "/api/intake/tasks", memberToken)).status).toBe(200);
    plane.update = { latest: release, target: null, minimum: "1.1.0" };
    await pollOnce();
    const paused = await call("GET", "/api/intake/tasks", memberToken);
    expect(paused.status).toBe(503);
    expect(paused.headers.get("Retry-After")).toBe("300");
    expect(await paused.json()).toEqual({ code: "data_service_outdated", message: "This data service runs version 1.0.0; Eigenwelt supports 1.1.0 or newer. A firm admin updates it on the Data service page." });
    expect((await call("GET", "/health")).status).toBe(200);
    expect((await call("GET", "/updater/target", updaterToken)).status).toBe(200);

    // A platform from before updates says nothing about them: nothing is paused.
    plane.update = undefined;
    await pollOnce();
    expect((await call("GET", "/api/intake/tasks", memberToken)).status).toBe(200);
  });

  it("completes a handed-over task whose files were not all stored", async () => {
    await ensureConnected();
    await pollOnce();
    const taskId = randomUUID();
    const item: HandoverItem = {
      id: taskId,
      payload: {
        task: { id: taskId, orgId, endpointId: inbox, submissionId: null, title: "Vollmacht prüfen", description: "", dueDate: null,
          status: "open", priority: 2, assigneeUserId: member, assignmentNote: null, workflowHubItemId: null, workflowVersion: null },
        submission: null,
      },
      files: [{ idx: 0, filename: "vollmacht.pdf", contentType: "application/pdf", size: 6 }, { idx: 1, filename: "anlage.pdf", contentType: "application/pdf", size: 5 }],
    };
    plane.files.set(`${taskId}:0`, Buffer.from("%PDF-1"));
    plane.files.set(`${taskId}:1`, Buffer.from("%PDF2"));
    plane.handover = [item];
    await pollOnce();
    // Storage failed after the task and its first file were filed, before the acknowledgement.
    await ownerTransaction((client) => client.query("DELETE FROM intake_attachments WHERE task_id = $1 AND filename = 'anlage.pdf'", [taskId]));
    plane.handover = [item];
    await pollOnce();
    expect(plane.acknowledged).toEqual([taskId, taskId]);
    const tasks = await call("GET", "/api/intake/tasks", await token(member));
    const filed = (await tasks.json()).tasks.find((task: { id: string }) => task.id === taskId);
    expect(filed.attachments.map((attachment: { filename: string }) => attachment.filename).sort()).toEqual(["anlage.pdf", "vollmacht.pdf"]);
  });

  it("holds back a directory that drops most of the firm at once, until Eigenwelt keeps sending it", async () => {
    await ensureConnected();
    const full = directory();
    for (const name of ["Bea", "Carl", "Dora"]) {
      full.users.push({ userId: `user_${name.toLowerCase()}`, name, email: `${name.toLowerCase()}@firm.test` });
      full.members.push({ userId: `user_${name.toLowerCase()}`, role: "org:member" });
    }
    plane.directory = full;
    await pollOnce();
    const members = async () => (await withServiceDatabase("test", async () => await db.execute<{ user_id: string }>(
      sql`SELECT user_id FROM data_dir_members WHERE org_id = ${orgId} ORDER BY user_id`))).rows.map((row) => row.user_id);
    expect(await members()).toHaveLength(5);
    const appliedHash = requireServiceState().directoryHash;

    // Four of five gone at once: a glitch upstream rather than a decision. Nobody loses access yet,
    // and it keeps the old hash, so Eigenwelt sends the directory again.
    plane.directory = { ...full, members: [full.members[0]] };
    await pollOnce();
    expect(await members()).toHaveLength(5);
    expect(requireServiceState().directoryHash).toBe(appliedHash);
    await pollOnce();
    expect(await members()).toHaveLength(5);

    // Still the same half an hour later: a real change.
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + 31 * 60 * 1000);
    try {
      await pollOnce();
    } finally {
      clock.mockRestore();
    }
    expect(await members()).toEqual([admin]);
    expect(requireServiceState().directoryHash).not.toBe(appliedHash);
  });

  it("ends LegalWork's open sync stream once disconnected, so it connects again and catches up", async () => {
    await ensureConnected();
    await pollOnce();
    const memberToken = await token(member);
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const stream = await call("GET", "/api/sync/events", memberToken);
      expect(stream.status).toBe(200);
      if (!stream.body) throw new Error("expected a stream");
      const reader = stream.body.getReader();
      const decoder = new TextDecoder();
      let text = "";
      while (!text.includes("resync")) text += decoder.decode((await reader.read()).value);

      await updateServiceState({ status: "disabled" });
      await vi.advanceTimersByTimeAsync(10_000);
      let ended = false;
      for (let chunk = await reader.read(); ; chunk = await reader.read()) {
        if (chunk.done) { ended = true; break; }
      }
      expect(ended).toBe(true);
      // Connecting again is refused until the firm connects this service again.
      const again = await call("GET", "/api/sync/events", memberToken);
      expect([again.status, (await again.json()).code]).toEqual([503, "data_service_disconnected"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("answers the platform's pages across origins and nobody else's", async () => {
    await ensureConnected();
    const preflight = await call("OPTIONS", "/api/hub/listing", undefined, undefined, { origin: "http://platform.test" });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe("http://platform.test");
    const foreign = await call("GET", "/api/hub/listing?kind=skill", await token(admin, { via: "browser" }), undefined, { origin: "https://evil.test" });
    expect(foreign.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("names, in the signed Back Office history, the member and the app or agent a change came through", async () => {
    await ensureConnected();
    await pollOnce();
    const memberToken = await token(member);
    const directory = await call("GET", "/api/back-office", memberToken);
    expect(directory.status, await directory.clone().text()).toBe(200);
    const { model, cursor } = await directory.json();
    const now = new Date().toISOString();
    const record = (name: string) => ({ id: randomUUID(), objectId: "clients", values: { name }, revision: 0, schemaRevision: model.revision,
      access: "org", members: [], ownerId: member, createdAt: now, updatedAt: now, archivedAt: null });
    const change = (data: ReturnType<typeof record>, agentId?: string) => ({ id: randomUUID(), kind: "record", baseRevision: 0, schemaRevision: model.revision, data, ...(agentId ? { agentId } : {}) });
    const viaApp = record("Mandant über die App"), viaAgent = record("Mandant über den Agenten"), own = record("Mandant selbst");
    const synced = await call("POST", "/api/back-office", memberToken, { protocol: 1, cursor,
      changes: [change(viaApp, "app:fristen-rechner"), change(viaAgent, "back-office"), change(own)] });
    expect(synced.status, await synced.clone().text()).toBe(200);
    expect((await synced.json()).conflicts).toEqual([]);

    const author = async (id: string) => {
      const history = await call("GET", `/api/back-office/history?type=record&id=${id}`, memberToken);
      expect(history.status, await history.clone().text()).toBe(200);
      return (await history.json()).items.map((item: { actor: { id: string; kind: string; agentId: string | null } }) => item.actor);
    };
    expect(await author(viaApp.id)).toEqual([expect.objectContaining({ id: member, kind: "agent", agentId: "app:fristen-rechner" })]);
    expect(await author(viaAgent.id)).toEqual([expect.objectContaining({ id: member, kind: "agent", agentId: "back-office" })]);
    expect(await author(own.id)).toEqual([expect.objectContaining({ id: member, kind: "user", agentId: null })]);

    // Only LegalWork's own agents and apps are named: anything else is refused, and nothing is written.
    const refused = await call("POST", "/api/back-office", memberToken, { protocol: 1, cursor, changes: [change(record("Unbekannt"), "Robert'); DROP")] });
    expect(refused.status).toBe(400);
  });

  it("indexes Back Office records in the signed transaction, and a firm's records from before the index at its next one", async () => {
    await ensureConnected();
    await pollOnce();
    const memberToken = await token(member);
    const { model, cursor } = await (await call("GET", "/api/back-office", memberToken)).json();
    const now = new Date().toISOString();
    const record = (objectId: string, values: Record<string, unknown>) => ({ id: randomUUID(), objectId, values, revision: 0, schemaRevision: model.revision,
      access: "org", members: [], ownerId: member, createdAt: now, updatedAt: now, archivedAt: null });
    const client = record("clients", { name: "Mandantin Index" }), matter = record("matters", { name: "Akte Index", clients: [client.id] });
    const synced = await call("POST", "/api/back-office", memberToken, { protocol: 1, cursor,
      changes: [client, matter].map((data) => ({ id: randomUUID(), kind: "record", baseRevision: 0, schemaRevision: model.revision, data })) });
    expect(synced.status, await synced.clone().text()).toBe(200);
    expect((await synced.json()).conflicts).toEqual([]);
    const index = async () => await withServiceDatabase("test", async () => ({
      relations: (await db.execute(sql`SELECT field_id, target_id FROM back_office_record_relations WHERE org_id = ${orgId} AND record_id = ${matter.id}`)).rows,
      records: (await db.execute(sql`SELECT count(*)::int AS n FROM back_office_record_index WHERE org_id = ${orgId}`)).rows[0],
      state: (await db.execute(sql`SELECT version FROM back_office_index_state WHERE org_id = ${orgId}`)).rows,
    }));
    const expected = await index();
    expect(expected.relations).toEqual([{ field_id: "clients", target_id: client.id }]);
    expect(expected.state).toEqual([{ version: 3 }]);

    // A firm as before the index: its next Back Office transaction indexes it again.
    await withServiceDatabase("test", async () => {
      for (const table of ["back_office_record_relations", "back_office_record_access", "back_office_record_index", "back_office_index_state"])
        await db.execute(sql`DELETE FROM ${sql.identifier(table)} WHERE org_id = ${orgId}`);
    });
    expect((await call("GET", "/api/back-office", memberToken)).status).toBe(200);
    expect(await index()).toEqual(expected);
  });

  it("keeps the apps LegalWork shares, lists them only to who asks for apps, and refuses what is none", async () => {
    await ensureConnected();
    await pollOnce();
    const memberToken = await token(member);
    const file = (path: string, content: string) => ({ path, contentBase64: Buffer.from(content).toString("base64") });
    const app = { files: [
      file("app.json", JSON.stringify({ id: "fristen-rechner", name: "Fristenrechner", version: "1.0.0", runtime: 1 })),
      file("icon.svg", "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 24 24\"/>"),
      file("src/App.tsx", "export default function App() { return null; }\n"),
      file("src/skeleton-loader.tsx", "export const SkeletonLoader = () => null;\n"),
    ] };
    const share = (name: string, payload: unknown) => call("POST", "/api/hub", memberToken, { kind: "app", name, description: "Fristen berechnen", payload });

    const shared = await share("fristen-rechner", app);
    expect(shared.status, await shared.clone().text()).toBe(200);
    const { id } = await shared.json();
    // Shared again by its author: the same item, a version on.
    expect(await (await share("fristen-rechner", app)).json()).toEqual({ id, version: 2 });
    const skill = await call("POST", "/api/hub", memberToken, { kind: "skill", name: "nda-review", payload: { files: [file("SKILL.md", "# NDA")] } });
    expect(skill.status, await skill.clone().text()).toBe(200);

    // Listed to who asks for apps; never among what `?all=1` hands a LegalWork from before apps.
    expect((await (await call("GET", "/api/hub?kind=app", memberToken)).json()).items).toEqual([expect.objectContaining({
      id, kind: "app", name: "fristen-rechner", description: "Fristen berechnen", version: 2, installation: "optional", pinned: false,
      createdByUserId: member, createdByName: "Max Member", hasSecret: false,
    })]);
    expect((await (await call("GET", "/api/hub?all=1", memberToken)).json()).items).toEqual([expect.objectContaining({ kind: "skill", name: "nda-review" })]);
    // A kind this version does not know, as `app` is to one from before apps: LegalWork tells by this answer.
    const unknown = await call("GET", "/api/hub?kind=widget", memberToken);
    expect([unknown.status, await unknown.text()]).toEqual([400, "invalid kind"]);
    // A colleague's LegalWork installs it from its files.
    expect(await (await call("GET", `/api/hub/${id}`, await token(admin))).json()).toMatchObject({ id, kind: "app", name: "fristen-rechner", version: 2, payload: app });

    // What is not an app's files, has no manifest, or goes by another name than its manifest's id.
    const refused = async (name: string, payload: unknown) => {
      const answer = await share(name, payload);
      return [answer.status, (await answer.json()).error];
    };
    expect(await refused("fristen-rechner", { files: [...app.files, file("../outside.ts", "")] })).toEqual([400, "invalid_payload"]);
    expect(await refused("fristen-rechner", { files: app.files.slice(1) })).toEqual([400, "invalid_app_manifest"]);
    expect(await refused("anderer-name", app)).toEqual([400, "app_id_mismatch"]);
    // A secret-shaped field is refused as in every share.
    const leaking = await share("fristen-rechner", { ...app, apiKey: "0123456789" });
    expect([leaking.status, await leaking.text()]).toEqual([400, "payload contains a secret-shaped field ($.apiKey); strip secrets before sharing"]);

    // On the platform an admin sees and pins it, but neither adds an app nor decides who gets one.
    const adminToken = await token(admin, { via: "browser" });
    expect((await (await call("GET", "/api/hub/listing?kind=app", adminToken)).json()).items).toEqual([expect.objectContaining({ id, name: "fristen-rechner", sharerName: "Max Member" })]);
    expect(await (await call("PATCH", `/api/hub/${id}`, adminToken, { pinned: true })).json()).toEqual({ ok: true, pinned: true });
    const decided = await call("PATCH", `/api/hub/${id}`, adminToken, { installation: "automatic" });
    expect([decided.status, await decided.json()]).toEqual([400, { error: "invalid_kind" }]);
    const added = await call("POST", "/api/hub", adminToken, { kind: "app", name: "fristen-rechner", payload: app, installation: "automatic" });
    expect([added.status, await added.json()]).toEqual([400, { error: "invalid_kind" }]);

    // The keys its author shares with it ride apart from its files, sealed, and colleagues' LegalWork reads them.
    const keys = JSON.stringify({ v: 1, secrets: { PEP_API_KEY: { value: "pk_live_4f9a1c7e2b8d", hosts: ["api.pep-check.example"] } } });
    const keyed = await call("POST", "/api/hub", memberToken, { kind: "app", name: "fristen-rechner", description: "Fristen berechnen", payload: app, secret: { value: keys, allow: "all" } });
    expect(keyed.status, await keyed.clone().text()).toBe(200);
    expect((await (await call("GET", "/api/hub?kind=app", await token(admin))).json()).items).toEqual([expect.objectContaining({ id, hasSecret: true, canAccessSecret: true })]);
    expect(await (await call("GET", `/api/hub/${id}/secret`, await token(admin))).json()).toEqual({ secret: keys });
    const sealed = await withServiceDatabase("test", async () => await db.execute<{ ciphertext: string }>(sql`SELECT ciphertext FROM hub_secrets WHERE hub_item_id = ${id}`));
    expect(sealed.rows[0]?.ciphertext).not.toContain("pk_live_4f9a1c7e2b8d");
    expect(JSON.stringify(await (await call("GET", `/api/hub/${id}`, await token(admin))).json())).not.toContain("pk_live_4f9a1c7e2b8d");
    // Only its author changes or takes back the keys.
    expect((await call("DELETE", `/api/hub/${id}/secret`, await token(admin))).status).toBe(403);
    expect((await call("POST", `/api/hub/${id}/secret`, memberToken, { secret: keys.replace("pk_live_4f9a1c7e2b8d", "pk_live_rotated_0001"), allow: "all" })).status).toBe(200);
    expect(await (await call("GET", `/api/hub/${id}/secret`, await token(admin))).json()).toEqual({ secret: keys.replace("pk_live_4f9a1c7e2b8d", "pk_live_rotated_0001") });
    expect((await call("DELETE", `/api/hub/${id}/secret`, memberToken)).status).toBe(200);
    expect((await (await call("GET", "/api/hub?kind=app", memberToken)).json()).items).toEqual([expect.objectContaining({ id, hasSecret: false })]);
    // Published again with none ticked: a key shared before is taken off.
    await call("POST", `/api/hub/${id}/secret`, memberToken, { secret: keys, allow: "all" });
    expect((await share("fristen-rechner", app)).status).toBe(200);
    expect((await (await call("GET", "/api/hub?kind=app", memberToken)).json()).items).toEqual([expect.objectContaining({ id, hasSecret: true })]);
    expect((await call("POST", "/api/hub", memberToken, { kind: "app", name: "fristen-rechner", payload: app, secret: null })).status).toBe(200);
    expect((await (await call("GET", "/api/hub?kind=app", memberToken)).json()).items).toEqual([expect.objectContaining({ id, hasSecret: false })]);

    // Its author takes it back.
    expect((await call("DELETE", `/api/hub/${id}`, memberToken)).status).toBe(200);
    expect((await (await call("GET", "/api/hub?kind=app", memberToken)).json()).items).toEqual([]);
  });

  it("lets one replica at a time talk to Eigenwelt, and the others serve what it stored", async () => {
    const first = await tryLead(() => {});
    expect(first).not.toBeNull();
    expect(await tryLead(() => {})).toBeNull();
    await first?.release();
    let lost: (error: Error) => void = () => {};
    const lostLock = new Promise<Error>((resolve) => { lost = resolve; });
    const second = await tryLead((error) => lost(error));
    expect(second).not.toBeNull();

    // The leading replica connects and polls; a replica that only follows takes up the connection and the revocations.
    await ensureConnected();
    const issuedEarlier = Math.floor(Date.now() / 1000) - 60;
    plane.revocations = [{ userId: member, revokedBefore: new Date().toISOString() }];
    await pollOnce();
    setServiceStateForTest(null);
    resetTokens();
    expect((await call("GET", "/api/intake/tasks", await token(admin))).status).toBe(503);
    expect((await followState())?.status).toBe("active");
    expect((await call("GET", "/api/intake/tasks", await token(admin))).status).toBe(200);
    expect((await call("GET", "/api/intake/tasks", await token(member, { iat: issuedEarlier }))).status).toBe(401);

    // A leader whose lock went is told so, and the lock is free for another replica.
    // Only this test database's lock holders: other databases on the server are not ours.
    await ownerTransaction((client) => client.query(`SELECT pg_terminate_backend(pid) FROM pg_locks WHERE locktype = 'advisory'
      AND database = (SELECT oid FROM pg_database WHERE datname = current_database()) AND pid <> pg_backend_pid()`));
    expect(await lostLock).toBeInstanceOf(Error);
    const third = await tryLead(() => {});
    expect(third).not.toBeNull();
    await third?.release();
  });

  it("copies a hosted firm's data before it serves, then activates", async () => {
    Object.assign(plane, { moveRequired: true, status: "moving" });
    const itemId = randomUUID();
    plane.exports.hub_items = [{
      id: itemId, org_id: orgId, kind: "skill", name: "nda-review", description: "NDA prüfen", created_by_user_id: admin, payload: "{}",
      version: 3, pinned: false, installation: "optional", created_at: "2026-11-01T09:00:00", updated_at: "2026-11-02T10:00:00",
    }];
    // The platform sends the item's key sealed to this run's move key; this service seals it with its own key ring.
    plane.exports.hub_secrets = [{
      id: randomUUID(), org_id: orgId, hub_item_id: itemId, [MOVED_SECRET]: "sk-firm-key", allow: '"all"',
      created_by_user_id: admin, created_at: "2026-11-01T09:00:00", updated_at: "2026-11-02T10:00:00",
    }];
    const state = await ensureConnected();
    expect(state?.status).toBe("moving");
    expect((await call("GET", "/api/hub/listing?kind=skill", await token(admin, { via: "browser" }))).status).toBe(503);
    await pollOnce();
    await moveFirmData({ settleMs: 0 });
    expect(plane.status).toBe("active");
    expect(requireServiceState().status).toBe("active");
    const listing = await call("GET", "/api/hub/listing?kind=skill", await token(admin, { via: "browser" }));
    expect(listing.status).toBe(200);
    expect((await listing.json()).items).toEqual([expect.objectContaining({ id: itemId, name: "nda-review", version: 3, sharerName: "Ada Admin" })]);
    const secret = await call("GET", `/api/hub/${itemId}/secret`, await token(admin, { via: "browser" }));
    expect(secret.status).toBe(200);
    expect(await secret.json()).toEqual({ secret: "sk-firm-key" });
    const stored = await withServiceDatabase("test", async () => await db.execute<{ ciphertext: string }>(sql`SELECT ciphertext FROM hub_secrets WHERE hub_item_id = ${itemId}`));
    expect(stored.rows[0]?.ciphertext).not.toContain("sk-firm-key");
    // One key for the whole run, sent with every page.
    expect(new Set(plane.moveKeys).size).toBe(1);
    expect(isMoveKey(plane.moveKeys[0])).toBe(true);
  });

  it("copies from an older Eigenwelt: columns and tables it does not have yet stay at their defaults", async () => {
    Object.assign(plane, { moveRequired: true, status: "moving", olderTables: ["dms_folders", "project_folders", "project_items"] });
    const projectId = randomUUID();
    // Eigenwelt's version before folders and LegalStorage: no org_role, item_seq or layout.
    plane.exports.projects = [{
      id: projectId, org_id: orgId, owner_user_id: admin, name: "Akte Elf", fields: [], scope: {}, access: "members", field_times: {},
      deleted_at: null, created_at: "2026-11-01T09:00:00", updated_at: "2026-11-02T10:00:00", file_seq: 0, listing_reset_seq: 0,
      remote_config: null, personalization_prompt: null, kind: "project",
    }];
    await ensureConnected();
    await pollOnce();
    await moveFirmData({ settleMs: 0 });
    expect(plane.status).toBe("active");
    const stored = await withServiceDatabase("test", async () => await db.execute<{ name: string; org_role: string; item_seq: string }>(sql`SELECT name, org_role, item_seq FROM projects WHERE id = ${projectId}`));
    expect(stored.rows).toEqual([{ name: "Akte Elf", org_role: "editor", item_seq: "0" }]);
  });

  it("does not copy a secret sealed to another key, and keeps moving", async () => {
    Object.assign(plane, { moveRequired: true, status: "moving", sealTo: createMoveKey().publicKey });
    plane.exports.hub_secrets = [{
      id: randomUUID(), org_id: orgId, hub_item_id: randomUUID(), [MOVED_SECRET]: "sk-firm-key", allow: '"all"',
      created_by_user_id: admin, created_at: "2026-11-01T09:00:00", updated_at: "2026-11-02T10:00:00",
    }];
    await ensureConnected();
    await expect(moveFirmData({ settleMs: 0 })).rejects.toThrow("sealed to another key or for another row");
    expect(requireServiceState().status).toBe("moving");
  });

  it("does not copy a secret the platform sent sealed", async () => {
    Object.assign(plane, { moveRequired: true, status: "moving" });
    plane.exports.hub_secrets = [{
      id: randomUUID(), org_id: orgId, hub_item_id: randomUUID(), ciphertext: "c2VhbGVk", iv: "aXY=", auth_tag: "dGFn", key_version: 1,
      allow: '"all"', created_by_user_id: admin, created_at: "2026-11-01T09:00:00", updated_at: "2026-11-02T10:00:00",
    }];
    await ensureConnected();
    await expect(moveFirmData({ settleMs: 0 })).rejects.toThrow("without its secret");
    expect(requireServiceState().status).toBe("moving");
  });

  it("copies the Back Office history and the files Eigenwelt still has", async () => {
    Object.assign(plane, { moveRequired: true, status: "moving" });
    storage.on = true;
    const operationId = randomUUID();
    plane.exports.back_office_audit = [{
      id: 7, org_id: orgId, user_id: admin, operation_id: operationId, data: { action: "record.update" }, created_at: "2026-11-02T10:00:00Z",
    }];
    const kept = `back-office/${orgId}/${randomUUID()}`;
    const gone = `back-office/${orgId}/${randomUUID()}`;
    const file = (key: string) => ({
      org_id: orgId, id: randomUUID(), record_id: randomUUID(), object_id: "mandate", field_id: "documents", data: {}, object_key: key,
      created_by: admin, uploaded_at: "2026-11-02T10:00:00", created_at: "2026-11-02T10:00:00",
    });
    plane.exports.back_office_files = [file(kept), file(gone)];
    plane.objects.set(kept, Buffer.from("%PDF-1"));
    await ensureConnected();
    await pollOnce();
    // A file gone at Eigenwelt too does not stop the copy.
    await moveFirmData({ settleMs: 0 });
    expect(requireServiceState().status).toBe("active");
    expect(storage.objects.get(kept)?.toString()).toBe("%PDF-1");
    expect(storage.objects.has(gone)).toBe(false);
    const audit = await withServiceDatabase("test", async () => await db.execute<{ id: string; operation_id: string }>(
      sql`SELECT id, operation_id FROM back_office_audit WHERE org_id = ${orgId}`));
    expect(audit.rows).toEqual([{ id: "7", operation_id: operationId }]);
    // Only the copy could write the history, for its page: the service still cannot.
    await expect(withServiceDatabase("test", async () => await db.execute(sql`INSERT INTO back_office_audit (org_id, user_id, operation_id, data)
      VALUES (${orgId}, ${admin}, ${randomUUID()}, '{}'::jsonb)`))).rejects.toThrow();
  });
});

describe("Legal storage and projects at the firm", () => {
  const scope = { documents: true, notes: true, tasks: false, recordings: false, metadata: true };
  const read = async <T = Record<string, unknown>>(response: Response): Promise<T> => response.json();
  const ok = async <T = Record<string, unknown>>(response: Response, status = 200): Promise<T> => {
    expect(response.status, await response.clone().text()).toBe(status);
    return response.json();
  };
  const sha = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
  const names = (list: { name: string }[]) => list.map((item) => item.name);
  const folder = async (bearer: string, name: string, parentId: string | null = null) =>
    (await ok<{ folder: DmsFolder }>(await call("POST", "/api/dms/folders", bearer, { name, parentId }), 201)).folder.id;
  const listing = async (bearer: string, parent?: string) => ok<DmsListing>(await call("GET", `/api/dms/folders${parent ? `?parent=${parent}` : ""}`, bearer));
  const putFile = (bearer: string, folderId: string, name: string, bytes: Buffer, extra: Record<string, string> = {}) =>
    call("POST", "/api/dms/files", bearer, { folderId, name, sha256: sha(bytes), size: bytes.length, ...extra });

  /** Uploads one chunk's worth of bytes as the caller, over the links the firm hands out. */
  async function upload(bearer: string, bytes: Buffer, hash = sha(bytes)): Promise<void> {
    for (let round = 0; round < 3; round++) {
      const { uploads } = await ok<{ uploads: { index: number; url: string }[] }>(await call("POST", `/api/dms/blobs/${hash}`, bearer, { size: bytes.length }));
      if (uploads.length === 0) return;
      for (const { index, url } of uploads) {
        expect((await fetch(url, { method: "PUT", body: new Blob([new Uint8Array(bytes)]) })).ok).toBe(true);
        expect((await call("POST", `/api/dms/blobs/${hash}/${index}`, bearer, { size: bytes.length })).status).toBe(204);
      }
    }
  }
  async function addFile(bearer: string, folderId: string, name: string, bytes: Buffer, extra: Record<string, string> = {}): Promise<DmsFile> {
    await upload(bearer, bytes);
    return (await ok<{ file: DmsFile }>(await putFile(bearer, folderId, name, bytes, extra), 201)).file;
  }
  async function download(bearer: string, fileId: string, revision?: number): Promise<string> {
    const { links } = await ok<{ links: string[] }>(await call("GET", `/api/dms/files/${fileId}/content${revision ? `?revision=${revision}` : ""}`, bearer));
    return Buffer.concat(await Promise.all(links.map(async (url) => Buffer.from(await (await fetch(url)).arrayBuffer())))).toString();
  }

  beforeEach(async () => {
    await ensureConnected();
    await pollOnce();
    resetIntakeRateLimits();
  });

  it("names: one live name per folder across folders and files, at the top per owner; moves never into themselves", async () => {
    const owner = await token(admin), colleague = await token(member);
    const clients = randomUUID();
    expect((await call("POST", "/api/dms/folders", owner, { id: clients, name: "Clients", parentId: null })).status).toBe(201);
    // The same id again is the same folder.
    expect((await call("POST", "/api/dms/folders", owner, { id: clients, name: "Clients", parentId: null })).status).toBe(200);
    const acme = await folder(owner, "Acme", clients), claims = await folder(owner, "Claims", acme);
    expect(await listing(owner)).toEqual({ path: [], files: [], folders: [expect.objectContaining({ id: clients, parentId: null, permission: "manager", shared: false, members: [] })] });
    expect(await listing(owner, acme)).toMatchObject({ folder: { id: acme }, path: [{ id: clients, limited: false }, { id: acme, name: "Acme", limited: false }], folders: [{ id: claims }], files: [] });

    // Case and Unicode form aside, a name is taken by a folder or a file alike.
    expect((await call("POST", "/api/dms/folders", owner, { name: "ACME", parentId: clients })).status).toBe(409);
    const menu = await addFile(owner, clients, "Café.txt", Buffer.from("menu"));
    expect(await read(await call("POST", "/api/dms/folders", owner, { name: "Café.TXT", parentId: clients }))).toMatchObject({ code: "conflict", file: { id: menu.id } });
    expect((await putFile(owner, clients, "acme", Buffer.from("menu"))).status).toBe(409);
    expect((await call("PATCH", `/api/dms/folders/${claims}`, owner, { name: "café.txt", parentId: clients })).status).toBe(409);
    expect((await call("POST", "/api/dms/folders", owner, { name: "a/b", parentId: clients })).status).toBe(400);
    // At the top, per owner: nobody's private names collide with another's.
    expect((await call("POST", "/api/dms/folders", owner, { name: "clients", parentId: null })).status).toBe(409);
    expect((await call("POST", "/api/dms/folders", colleague, { name: "Clients", parentId: null })).status).toBe(201);

    expect(await ok(await call("PATCH", `/api/dms/folders/${acme}`, owner, { name: "Acme Ltd" }))).toMatchObject({ folder: { id: acme, name: "Acme Ltd" } });
    expect(await ok(await call("PATCH", `/api/dms/folders/${claims}`, owner, { parentId: clients }))).toMatchObject({ folder: { parentId: clients } });
    expect((await call("PATCH", `/api/dms/folders/${clients}`, owner, { parentId: clients })).status).toBe(400);
    await ok(await call("PATCH", `/api/dms/folders/${claims}`, owner, { parentId: acme }));
    expect((await call("PATCH", `/api/dms/folders/${clients}`, owner, { parentId: claims })).status).toBe(400);
    expect(await listing(owner, clients)).toMatchObject({ folders: [{ name: "Acme Ltd" }], files: [{ name: "Café.txt" }] });
  });

  it("shares a folder with what is in it; above what is shared, folders are name only", async () => {
    const owner = await token(admin), colleague = await token(member);
    const clients = await folder(owner, "Clients"), acme = await folder(owner, "Acme", clients);
    const claims = await folder(owner, "Claims", acme), other = await folder(owner, "Other", clients);
    await addFile(owner, acme, "secret.txt", Buffer.from("secret"));
    expect((await listing(colleague)).folders).toEqual([]);

    // Shared deep in: the folders above come by name and place only, and lead only there.
    expect(await ok(await call("PUT", `/api/dms/folders/${claims}/sharing`, owner, { access: "members", orgRole: "editor", members: [{ userId: member, role: "editor" }] })))
      .toMatchObject({ folder: { shared: true, members: [{ userId: member, role: "editor" }] } });
    expect((await listing(colleague)).folders).toEqual([{ id: clients, parentId: null, name: "Clients", permission: "limited" }]);
    expect(await listing(colleague, clients)).toEqual({
      folder: { id: clients, parentId: null, name: "Clients", permission: "limited" }, path: [{ id: clients, name: "Clients", limited: true }],
      folders: [{ id: acme, parentId: clients, name: "Acme", permission: "limited" }], files: [],
    });
    expect(await listing(colleague, acme)).toMatchObject({ folders: [{ id: claims, permission: "editor", shared: true }], files: [] });
    expect((await listing(colleague, claims)).path).toEqual([{ id: clients, name: "Clients", limited: true }, { id: acme, name: "Acme", limited: true }, { id: claims, name: "Claims", limited: false }]);
    expect((await call("GET", `/api/dms/folders/${acme}`, colleague)).status).toBe(404);
    expect((await call("GET", `/api/dms/folders?parent=${other}`, colleague)).status).toBe(404);
    expect((await call("POST", "/api/dms/folders", colleague, { name: "Mine", parentId: acme })).status).toBe(404);
    // Inside, the colleague edits, and what they make there grants them no more: only a folder at the top is its owner's to manage.
    const drafts = await folder(colleague, "Drafts", claims);
    expect(await ok(await call("GET", `/api/dms/folders/${drafts}`, owner)))
      .toMatchObject({ folder: { ownerUserId: member, permission: "manager", shared: true }, inherited: [{ id: claims, members: [{ userId: member }] }, { id: acme, ownerUserId: admin }, { id: clients }] });
    expect(await ok(await call("GET", `/api/dms/folders/${drafts}`, colleague))).toMatchObject({ folder: { permission: "editor" } });
    expect((await call("PUT", `/api/dms/folders/${drafts}/sharing`, colleague, { access: "org", orgRole: "manager", members: [] })).status).toBe(403);
    expect((await call("GET", `/api/dms/folders/${drafts}/audit`, colleague)).status).toBe(403);
    // Of the folders above that the colleague may not open, their names only.
    expect((await ok<{ inherited: unknown[] }>(await call("GET", `/api/dms/folders/${claims}`, colleague))).inherited)
      .toEqual([{ id: acme, name: "Acme" }, { id: clients, name: "Clients" }]);
    expect(await ok(await call("POST", `/api/dms/folders/${claims}/access`, colleague, { userIds: [admin, member, "user_stranger"] })))
      .toEqual({ access: [{ userId: admin, role: "manager" }, { userId: member, role: "editor" }, { userId: "user_stranger", role: null }] });

    // Shared from the top to read: everything in it opens; a better role deeper in stays.
    await ok(await call("PUT", `/api/dms/folders/${clients}/sharing`, owner, { access: "members", orgRole: "editor", members: [{ userId: member, role: "viewer" }] }));
    expect(await listing(colleague, clients)).toMatchObject({ folder: { permission: "viewer" }, folders: [{ id: acme, permission: "viewer" }, { id: other, permission: "viewer" }] });
    expect(await listing(colleague, acme)).toMatchObject({ folders: [{ id: claims, permission: "editor" }], files: [{ name: "secret.txt" }] });
    // Viewers write nothing.
    expect((await call("POST", "/api/dms/folders", colleague, { name: "Mine", parentId: other })).status).toBe(403);
    expect((await call("PATCH", `/api/dms/folders/${other}`, colleague, { name: "Mine" })).status).toBe(403);
    expect((await putFile(colleague, other, "x.txt", Buffer.from("x"))).status).toBe(403);
    expect((await call("DELETE", `/api/dms/folders/${other}`, colleague)).status).toBe(403);
    expect((await call("PUT", `/api/dms/folders/${clients}/sharing`, colleague, { access: "org", orgRole: "editor", members: [] })).status).toBe(403);
    expect((await call("PATCH", `/api/dms/folders/${claims}`, colleague, { record: { kind: "matter", id: "m-1" } })).status).toBe(403);
    // Only its owner moves a folder to the top, theirs.
    expect((await call("PATCH", `/api/dms/folders/${claims}`, colleague, { parentId: null })).status).toBe(403);

    // A manager by membership still does not rename a folder at the top: its name sits among its owner's own.
    await ok(await call("PUT", `/api/dms/folders/${clients}/sharing`, owner, { access: "members", orgRole: "editor", members: [{ userId: member, role: "manager" }] }));
    await folder(owner, "Private");
    expect((await call("PATCH", `/api/dms/folders/${clients}`, colleague, { name: "Private" })).status).toBe(403);
    expect((await call("PATCH", `/api/dms/folders/${clients}`, colleague, { name: "Clients 2" })).status).toBe(403);

    // Open to the whole firm, and taken away again: back to name only.
    await ok(await call("PUT", `/api/dms/folders/${clients}/sharing`, owner, { access: "members", orgRole: "editor", members: [] }));
    await ok(await call("PUT", `/api/dms/folders/${other}/sharing`, owner, { access: "org", orgRole: "viewer", members: [] }));
    expect(await listing(colleague, clients)).toMatchObject({ folder: { permission: "limited" }, folders: [{ id: acme, permission: "limited" }, { id: other, permission: "viewer", shared: true }] });
    expect(await ok(await call("PATCH", `/api/dms/folders/${clients}`, owner, { record: { kind: "client", id: "c-1" } }))).toMatchObject({ folder: { record: { kind: "client", id: "c-1" } } });

    // Someone who leaves the firm is taken off its folders.
    await withServiceDatabase("test", () => removeMemberFromFirmData(orgId, member));
    expect(await ok(await call("GET", `/api/dms/folders/${claims}`, owner))).toMatchObject({ folder: { members: [] } });
  });

  it("finds a matter's folders: only live ones the caller may open, each with its path", async () => {
    const owner = await token(admin), colleague = await token(member);
    const matter = randomUUID(), names = (body: { folders: { folder: DmsFolder }[] }) => body.folders.map((item) => item.folder.name);
    const name = (record: string) => call("GET", `/api/dms/folders?recordKind=matter&recordId=${record}`, owner);
    const top = await folder(owner, `Matters ${matter.slice(0, 8)}`);
    const [open, shared, above, inside, gone, other] = await Promise.all(["Open", "Shared", "Above", "Inside", "Gone", "Other"].map((item) => folder(owner, item, top)));
    await ok(await call("PATCH", `/api/dms/folders/${inside}`, owner, { parentId: above }));
    for (const id of [open, shared, above, inside, gone]) await ok(await call("PATCH", `/api/dms/folders/${id}`, owner, { record: { kind: "matter", id: matter } }));
    await ok(await call("PATCH", `/api/dms/folders/${other}`, owner, { record: { kind: "matter", id: randomUUID() } }));
    await ok(await call("DELETE", `/api/dms/folders/${gone}`, owner));
    await ok(await call("PUT", `/api/dms/folders/${shared}/sharing`, owner, { access: "members", orgRole: "editor", members: [{ userId: member, role: "viewer" }] }));
    await ok(await call("PUT", `/api/dms/folders/${inside}/sharing`, owner, { access: "members", orgRole: "editor", members: [{ userId: member, role: "editor" }] }));

    const mine = await ok<DmsRecordFolders>(await name(matter));
    expect(mine.record).toEqual({ kind: "matter", id: matter });
    expect(names(mine)).toEqual(["Above", "Inside", "Open", "Shared"]);
    // The colleague: what is shared with them, not the folder above it that they see by name only.
    const theirs = await ok<DmsRecordFolders>(await call("GET", `/api/dms/folders?recordKind=matter&recordId=${matter}`, colleague));
    expect(theirs.folders).toEqual([
      { folder: expect.objectContaining({ id: inside, permission: "editor", record: { kind: "matter", id: matter } }), path: [expect.objectContaining({ id: top, limited: true }), expect.objectContaining({ id: above, limited: true }), { id: inside, name: "Inside", limited: false }] },
      { folder: expect.objectContaining({ id: shared, permission: "viewer" }), path: [expect.objectContaining({ id: top, limited: true }), { id: shared, name: "Shared", limited: false }] },
    ]);
    expect((await ok<DmsRecordFolders>(await call("GET", `/api/dms/folders?recordKind=client&recordId=${matter}`, owner))).folders).toEqual([]);
    expect((await call("GET", `/api/dms/folders?recordKind=project&recordId=${matter}`, owner)).status).toBe(400);
    expect((await call("GET", "/api/dms/folders?recordKind=matter", owner)).status).toBe(400);
  });

  it("keeps every revision of a file, restores one as a new revision, and writes only over what the writer saw", async () => {
    const owner = await token(admin);
    const matter = await folder(owner, "Matter");
    const v1 = Buffer.from("first draft"), v2 = Buffer.from("second draft");
    const file = await addFile(owner, matter, "Brief.txt", v1, { contentType: "text/plain" });
    expect(file).toMatchObject({ folderId: matter, name: "Brief.txt", revision: 1, sha256: sha(v1), size: v1.length, contentType: "text/plain", updatedByUserId: admin });
    // Without the content it replaces, only new files; a stale one is refused with the file as it stands.
    await upload(owner, v2);
    expect(await read(await putFile(owner, matter, "brief.txt", v2))).toMatchObject({ code: "conflict", file: { id: file.id, revision: 1 } });
    expect((await putFile(owner, matter, "Brief.txt", v2, { ifSha256: sha(v2) })).status).toBe(409);
    expect(await ok(await putFile(owner, matter, "Brief.txt", v2, { ifSha256: sha(v1) }))).toMatchObject({ file: { id: file.id, revision: 2, sha256: sha(v2), contentType: "text/plain" } });
    expect(await ok(await putFile(owner, matter, "Brief.txt", v2, { ifSha256: sha(v2) }))).toMatchObject({ file: { revision: 2 } });

    expect(await ok(await call("POST", `/api/dms/files/${file.id}/revisions/1/restore`, owner)))
      .toMatchObject({ file: { revision: 3, sha256: sha(v1) }, revision: { number: 3, restoredFrom: 1, createdByUserId: admin } });
    expect(await ok(await call("GET", `/api/dms/files/${file.id}`, owner))).toMatchObject({
      file: { revision: 3 }, path: [{ id: matter, name: "Matter", limited: false }],
      revisions: [{ number: 3, restoredFrom: 1 }, { number: 2, sha256: sha(v2) }, { number: 1, sha256: sha(v1) }],
    });
    expect(await download(owner, file.id)).toBe("first draft");
    expect(await download(owner, file.id, 2)).toBe("second draft");
    expect((await call("GET", `/api/dms/files/${file.id}/content?revision=9`, owner)).status).toBe(404);

    // An empty file has no chunks.
    const empty = await addFile(owner, matter, "empty.txt", Buffer.alloc(0));
    expect(await ok(await call("GET", `/api/dms/files/${empty.id}/content`, owner))).toEqual({ size: 0, sha256: sha(""), links: [] });

    // Rename and move; the tree has everything below, by path.
    const sub = await folder(owner, "Sub", matter);
    expect(await ok(await call("PATCH", `/api/dms/files/${empty.id}`, owner, { name: "Empty.md", folderId: sub }))).toMatchObject({ file: { name: "Empty.md", folderId: sub } });
    expect((await call("PATCH", `/api/dms/files/${file.id}`, owner, { name: "sub" })).status).toBe(409);
    expect(await ok(await call("GET", `/api/dms/folders/${matter}/tree`, owner))).toEqual({
      folders: [{ id: sub, path: "Sub" }],
      files: [
        { id: file.id, path: "Brief.txt", revision: 3, sha256: sha(v1), size: v1.length, updatedAt: expect.any(String) },
        { id: empty.id, path: "Sub/Empty.md", revision: 1, sha256: sha(""), size: 0, updatedAt: expect.any(String) },
      ],
    });
    // A delete names the content it removes, too.
    expect((await call("DELETE", `/api/dms/files/${file.id}?ifSha256=${sha(v2)}`, owner)).status).toBe(409);
    await ok(await call("DELETE", `/api/dms/files/${file.id}?ifSha256=${sha(v1)}`, owner));
    expect((await call("GET", `/api/dms/files/${file.id}`, owner)).status).toBe(404);
  });

  it("keeps what is deleted in trash, a folder with what was in it, and restores it under its id", async () => {
    const owner = await token(admin), colleague = await token(member);
    const matter = await folder(owner, "Matter"), sub = await folder(owner, "Sub", matter);
    const inside = await addFile(owner, sub, "a.txt", Buffer.from("a"));
    const loose = await addFile(owner, matter, "b.txt", Buffer.from("b"));
    await ok(await call("DELETE", `/api/dms/files/${loose.id}`, owner));
    await ok(await call("DELETE", `/api/dms/folders/${sub}`, owner));
    await ok(await call("DELETE", `/api/dms/folders/${sub}`, owner));
    expect(await listing(owner, matter)).toMatchObject({ folders: [], files: [] });
    expect((await ok<{ items: DmsTrashItem[] }>(await call("GET", "/api/dms/trash", owner))).items).toEqual([
      { kind: "folder", id: sub, name: "Sub", path: ["Matter"], deletedAt: expect.any(String), deletedByUserId: admin },
      { kind: "file", id: loose.id, name: "b.txt", path: ["Matter"], deletedAt: expect.any(String), deletedByUserId: admin },
    ]);
    expect((await ok<{ items: DmsTrashItem[] }>(await call("GET", "/api/dms/trash", colleague))).items).toEqual([]);
    // What went with a folder comes back with it, not by itself.
    expect(await read(await call("POST", `/api/dms/files/${inside.id}/restore`, owner))).toMatchObject({ code: "conflict", folder: { id: sub, name: "Sub" } });
    // A name taken meanwhile is numbered.
    await folder(owner, "Sub", matter);
    await addFile(owner, matter, "b.txt", Buffer.from("b2"));
    expect(await ok(await call("POST", `/api/dms/folders/${sub}/restore`, owner))).toMatchObject({ folder: { id: sub, name: "Sub (2)" } });
    expect(await ok(await call("POST", `/api/dms/files/${loose.id}/restore`, owner))).toMatchObject({ file: { id: loose.id, name: "b (2).txt" } });
    expect(names((await listing(owner, sub)).files)).toEqual(["a.txt"]);
    expect((await ok<{ items: DmsTrashItem[] }>(await call("GET", "/api/dms/trash", owner))).items).toEqual([]);
  });

  it("opens a content only to who uploaded it or may read it, and checks it against its hash", async () => {
    const owner = await token(admin), colleague = await token(member);
    const secret = Buffer.from("the settlement figure");
    await addFile(owner, await folder(owner, "Vault"), "figure.txt", secret);
    // Knowing the hash is not enough: the colleague uploads the content themselves.
    const mine = await folder(colleague, "Mine");
    const links = await ok<{ uploads: { index: number; url: string }[] }>(await call("POST", `/api/dms/blobs/${sha(secret)}`, colleague, { size: secret.length }));
    expect(links.uploads.map((link) => link.index)).toEqual([0]);
    expect(await read(await putFile(colleague, mine, "figure.txt", secret))).toMatchObject({ code: "conflict", reason: "missing", missing: [0] });
    // Other bytes under that hash are refused; the same bytes count.
    expect((await fetch(links.uploads[0].url, { method: "PUT", body: "x".repeat(secret.length) })).ok).toBe(true);
    expect((await call("POST", `/api/dms/blobs/${sha(secret)}/0`, colleague, { size: secret.length })).status).toBe(422);
    await upload(colleague, secret);
    expect((await putFile(colleague, mine, "figure.txt", secret)).status).toBe(201);

    // A size that is not the content's proves nothing and takes nothing away from who uploaded it.
    const draft = Buffer.from("an unfiled draft");
    await upload(owner, draft);
    expect((await call("POST", "/api/dms/files", colleague, { folderId: mine, name: "draft.txt", sha256: sha(draft), size: 0 })).status).toBe(422);
    expect((await putFile(owner, mine, "draft.txt", draft)).status).toBe(404);
    expect(await ok(await putFile(owner, (await listing(owner)).folders[0].id, "draft.txt", draft), 201)).toMatchObject({ file: { sha256: sha(draft) } });
    // A content the firm verified keeps its chunks.
    await expect(ownerTransaction((client) => client.query("UPDATE dms_chunks SET object_key = 'elsewhere' WHERE sha256 = $1", [sha(secret)]))).rejects.toThrow(/keeps its chunks/);
    await expect(ownerTransaction((client) => client.query("DELETE FROM dms_chunks WHERE sha256 = $1", [sha(secret)]))).rejects.toThrow(/keeps its chunks/);

    // Whoever may read a revision with the content need not upload it.
    const memo = Buffer.from("shared memo");
    const team = await folder(owner, "Team");
    await addFile(owner, team, "memo.txt", memo);
    await ok(await call("PUT", `/api/dms/folders/${team}/sharing`, owner, { access: "members", orgRole: "editor", members: [{ userId: member, role: "viewer" }] }));
    expect((await ok<{ uploads: unknown[] }>(await call("POST", `/api/dms/blobs/${sha(memo)}`, colleague, { size: memo.length }))).uploads).toEqual([]);
    expect((await putFile(colleague, mine, "memo.txt", memo)).status).toBe(201);

    // The first revision of a content has the firm hash it: other bytes are refused, and go.
    const claimed = sha("something else");
    await upload(owner, Buffer.from("not that"), claimed);
    expect((await call("POST", "/api/dms/files", owner, { folderId: team, name: "lie.txt", sha256: claimed, size: 8 })).status).toBe(422);
    expect((await ok<{ uploads: unknown[] }>(await call("POST", `/api/dms/blobs/${claimed}`, owner, { size: 8 }))).uploads).toHaveLength(1);
  });

  it("audits every change and download for managers; revisions and audit are append only", async () => {
    const owner = await token(admin), colleague = await token(member);
    const matter = await folder(owner, "Matter");
    const file = await addFile(owner, matter, "a.txt", Buffer.from("a"));
    await download(owner, file.id);
    await ok(await call("PATCH", `/api/dms/files/${file.id}`, owner, { name: "b.txt" }));
    await ok(await call("PUT", `/api/dms/folders/${matter}/sharing`, owner, { access: "members", orgRole: "editor", members: [{ userId: member, role: "editor" }] }));
    await download(colleague, file.id);
    expect((await call("GET", `/api/dms/folders/${matter}/audit`, colleague)).status).toBe(403);
    const { entries, nextCursor } = await ok<{ entries: DmsAuditEntry[]; nextCursor: string | null }>(await call("GET", `/api/dms/folders/${matter}/audit`, owner));
    expect(entries.map((entry) => [entry.action, entry.userId])).toEqual([
      ["file.download", member], ["folder.share", admin], ["file.rename", admin], ["file.download", admin], ["file.upload", admin], ["folder.create", admin],
    ]);
    expect(nextCursor).toBeNull();
    await expect(ownerTransaction((client) => client.query("UPDATE dms_audit SET action = 'nothing'"))).rejects.toThrow(/append-only/);
    await expect(ownerTransaction((client) => client.query("DELETE FROM dms_revisions"))).rejects.toThrow(/append-only/);
    await expect(ownerTransaction((client) => client.query("UPDATE dms_revisions SET size = 0"))).rejects.toThrow(/append-only/);
    // Nothing points into another firm's Legal storage.
    await expect(ownerTransaction((client) => client.query(`INSERT INTO dms_files (id, org_id, folder_id, name, current_revision)
      VALUES ($1, $2, $3, 'x.txt', 1)`, [randomUUID(), otherOrg, matter]))).rejects.toThrow(/foreign key/);
    await expect(ownerTransaction((client) => client.query(`INSERT INTO dms_folder_members (folder_id, org_id, user_id, role)
      VALUES ($1, $2, 'user_other', 'manager')`, [matter, otherOrg]))).rejects.toThrow(/foreign key/);
  });

  it("keeps a project's notes and reviews by change number, writing only over what the writer saw", async () => {
    const owner = await token(admin), colleague = await token(member);
    const project = randomUUID();
    await ok(await call("POST", "/api/projects", owner, { id: project, name: "Claim", scope, access: "members", members: [{ userId: member, role: "viewer" }] }), 201);
    const items = `/api/projects/${project}/items`;
    const note = { kind: "note", key: "Call notes-1a2b3c4d.md" };
    expect(await ok(await call("PUT", items, owner, { ...note, body: "hello" }), 201))
      .toMatchObject({ item: { ...note, body: "hello", sha256: sha("hello"), seq: 1, updatedByUserId: admin, deletedAt: null } });
    expect((await call("PUT", items, owner, { ...note, body: "hello" })).status).toBe(200);
    expect(await read(await call("PUT", items, owner, { ...note, body: "other" }))).toMatchObject({ code: "conflict", item: { seq: 1 } });
    expect(await ok(await call("PUT", items, owner, { ...note, body: "hello again", ifSha256: sha("hello") }))).toMatchObject({ item: { seq: 2 } });
    // Reviews are larger than other requests may be.
    const review = { kind: "review", key: `${randomUUID()}.json` };
    await ok(await call("PUT", items, owner, { ...review, body: JSON.stringify({ rows: "x".repeat(200_000) }) }), 201);
    expect((await call("PUT", items, owner, { kind: "review", key: "notes.md", body: "" })).status).toBe(400);
    expect((await call("PUT", items, owner, { kind: "note", key: ".hidden.md", body: "" })).status).toBe(400);
    expect((await call("PUT", items, owner, { kind: "note", key: "Notes/call.md", body: "" })).status).toBe(400);
    // Viewers read.
    expect((await call("PUT", items, colleague, { ...note, body: "mine", ifSha256: sha("hello again") })).status).toBe(403);
    expect(await ok(await call("GET", items, colleague))).toMatchObject({ items: [{ key: note.key, seq: 2 }, { key: review.key, seq: 3 }], seq: 3, more: false });
    // Deleted: a tombstone, at the next change.
    const key = encodeURIComponent(note.key);
    expect((await call("DELETE", `${items}?kind=note&key=${key}&ifSha256=${sha("hello")}`, owner)).status).toBe(409);
    await ok(await call("DELETE", `${items}?kind=note&key=${key}&ifSha256=${sha("hello again")}`, owner));
    expect(await ok(await call("GET", `${items}?since=3`, colleague)))
      .toEqual({ items: [expect.objectContaining({ key: note.key, body: null, sha256: null, seq: 4, deletedAt: expect.any(String) })], seq: 4, more: false });
    expect((await ok<{ items: unknown[] }>(await call("GET", items, colleague))).items).toHaveLength(1);
    expect(await ok(await call("GET", `${items}?since=99`, colleague))).toMatchObject({ reset: true, seq: 4 });
  });

  describe("one firm switch for record sync", () => {
    const enforced = (value: unknown) => ({ mode: "enforced", value });
    const backOfficeOff = enforced({ enabled: false, modelEditors: [], directoryEditors: [], billingMembers: [] });
    const setPolicy = async (entries: Record<string, unknown>, bearer?: string) => {
      const browser = bearer ?? await token(admin, { via: "browser" });
      const { revision } = await ok<{ revision: number }>(await call("GET", "/api/org-policy", browser));
      return call("PUT", "/api/org-policy", browser, { revision, entries });
    };
    type Snapshot = { entries: Record<string, { value: Record<string, unknown> } | undefined>; recordSync: unknown };
    const desktop = async (bearer: string) => ok<Snapshot>(await call("GET", "/api/desktop/policy", bearer));
    const unsubscribed = { plan: { entitled: false, features: ["admin_hub", "org_policies", "settings_presets"], adminDashboard: true } };
    const create = (bearer: string, name: string) => call("POST", "/api/projects", bearer, { id: randomUUID(), name, scope, access: "members" });

    it("unset: each area follows its old policy, as older desktops read it", async () => {
      const owner = await token(admin), colleague = await token(member), shared = randomUUID();
      await ok(await call("POST", "/api/projects", owner, { id: shared, name: "Shared before", scope, access: "members", members: [{ userId: member, role: "viewer" }] }), 201);
      expect(await desktop(colleague)).toMatchObject({ recordSync: { backOffice: "on", projects: "on" }, entries: { "backOffice.sync": { value: { enabled: true } } } });
      expect((await desktop(colleague)).entries["sharing.projects"]).toBeUndefined();

      await ok(await setPolicy({ "sharing.projects": enforced({ allow: false }), "backOffice.sync": backOfficeOff }));
      expect(await desktop(colleague)).toMatchObject({ recordSync: { backOffice: "off", projects: "on" },
        entries: { "sharing.projects": { value: { allow: false } }, "backOffice.sync": { value: { enabled: false } } } });
      expect((await call("GET", "/api/back-office", colleague)).status).toBe(403);
      // sharing.projects stops new projects at the firm; what is shared stays shared.
      expect(await read(await create(owner, "New"))).toMatchObject({ code: "org_policy_sharing_disabled" });
      await ok(await call("GET", `/api/projects/${shared}`, colleague));

      await ok(await setPolicy({ "sharing.projects": enforced({ allow: true }) }));
      expect((await desktop(colleague)).recordSync).toEqual({ backOffice: "on", projects: "on" });
      await ok(await create(owner, "New"), 201);
    });

    it("on: it alone decides, and the old keys say what applies", async () => {
      const owner = await token(admin), colleague = await token(member);
      await ok(await setPolicy({ "records.sync": enforced({ enabled: true }), "sharing.projects": enforced({ allow: false }), "backOffice.sync": backOfficeOff }));
      const snapshot = await desktop(colleague);
      expect(snapshot.recordSync).toEqual({ backOffice: "on", projects: "on" });
      expect(snapshot.entries["records.sync"]).toMatchObject({ value: { enabled: true } });
      expect(snapshot.entries["sharing.projects"]).toBeUndefined();
      expect(snapshot.entries["backOffice.sync"]).toMatchObject({ value: { enabled: true, directoryEditors: [member] } });
      await ok(await call("GET", "/api/back-office", colleague));
      const shared = randomUUID();
      await ok(await call("POST", "/api/projects", owner, { id: shared, name: "Shared", scope, access: "org" }), 201);
      await ok(await call("GET", `/api/projects/${shared}`, colleague));
    });

    it("off: no record at the firm, not even a private project; its owner may still stop one", async () => {
      const owner = await token(admin), colleague = await token(member), shared = randomUUID();
      await ok(await call("POST", "/api/projects", owner, { id: shared, name: "Shared before", scope, access: "members", members: [{ userId: member, role: "viewer" }] }), 201);
      await ok(await setPolicy({ "records.sync": enforced({ enabled: false }), "sharing.projects": enforced({ allow: true }) }));
      expect(await desktop(colleague)).toMatchObject({ recordSync: { backOffice: "off", projects: "off" },
        entries: { "sharing.projects": { value: { allow: false } }, "backOffice.sync": { value: { enabled: false, directoryEditors: [] } } } });
      expect((await call("GET", "/api/back-office", colleague)).status).toBe(403);
      for (const path of ["/api/projects", `/api/projects/${shared}`, `/api/projects/${shared}/files`, `/api/projects/${shared}/items`, `/api/projects/${shared}/folders`, `/api/projects/${shared}/calendar`])
        expect(await read(await call("GET", path, colleague)), path).toMatchObject({ code: "org_policy_sharing_disabled" });
      expect(await read(await create(owner, "Private"))).toMatchObject({ code: "org_policy_sharing_disabled" });
      expect(await read(await call("PATCH", `/api/projects/${shared}`, owner, { name: "Renamed" }))).toMatchObject({ code: "org_policy_sharing_disabled" });
      await ok(await call("DELETE", `/api/projects/${shared}`, owner));
    });

    it("a change of it enters the signed history, as a change of backOffice.* does", async () => {
      await ok(await call("GET", "/api/back-office", await token(member)));
      const signed = async () => ownerTransaction(async (client) => Number((await client.query(
        "SELECT count(*) AS n FROM back_office_revision_entries WHERE org_id = $1 AND proof->>'entityType' = 'policy'", [orgId])).rows[0].n));
      const before = await signed();
      expect(before).toBeGreaterThan(0);
      await ok(await setPolicy({ "records.sync": enforced({ enabled: true }) }));
      expect(await signed()).toBe(before + 1);
      await ok(await setPolicy({ "records.sync": enforced({ enabled: true }), "recorder.allow": enforced(false) }));
      expect(await signed()).toBe(before + 1);
      await ok(await setPolicy({ "records.sync": enforced({ enabled: false }), "recorder.allow": enforced(false) }));
      expect(await signed()).toBe(before + 2);
      // On again, the history still matches what the firm holds.
      await ok(await setPolicy({ "records.sync": enforced({ enabled: true }) }));
      expect(await signed()).toBe(before + 3);
      await ok(await call("GET", "/api/back-office", await token(member)));
    });

    it("can be turned on only with a subscription", async () => {
      const browser = await token(admin, { via: "browser", ...unsubscribed });
      expect(await read(await setPolicy({ "records.sync": enforced({ enabled: true }) }, browser))).toMatchObject({ code: "records_sync_needs_subscription" });
      await ok(await setPolicy({ "records.sync": enforced({ enabled: false }) }, browser));
      await ok(await setPolicy({ "records.sync": enforced({ enabled: true }) }));
      // Already on, a firm whose subscription lapsed still saves its other settings.
      await ok(await setPolicy({ "records.sync": enforced({ enabled: true }), "recorder.allow": enforced(false) }, browser));
      expect(await desktop(await token(member, unsubscribed))).toMatchObject({ recordSync: { backOffice: "unsubscribed" }, entries: { "backOffice.sync": { value: { enabled: false } } } });
      expect(await read(await call("GET", "/api/back-office", await token(member, unsubscribed)))).toMatchObject({ code: "not_entitled" });
    });

    it("without a subscription no project is stored at the firm or served from it, as unset or on", async () => {
      const owner = await token(admin), shared = randomUUID();
      await ok(await call("POST", "/api/projects", owner, { id: shared, name: "Shared before", scope, access: "org" }), 201);
      const lapsed = await token(admin, unsubscribed), colleague = await token(member, unsubscribed);
      for (const policy of [{}, { "records.sync": enforced({ enabled: true }) }]) {
        await ok(await setPolicy(policy));
        expect(await desktop(colleague)).toMatchObject({ recordSync: { backOffice: "unsubscribed", projects: "unsubscribed" },
          entries: { "sharing.projects": { value: { allow: false } }, "backOffice.sync": { value: { enabled: false } } } });
        for (const path of ["/api/projects", `/api/projects/${shared}`, `/api/projects/${shared}/files`, `/api/projects/${shared}/items`])
          expect(await read(await call("GET", path, colleague)), path).toMatchObject({ code: "not_entitled" });
        expect(await read(await create(lapsed, "Private"))).toMatchObject({ code: "not_entitled" });
      }
      await ok(await call("DELETE", `/api/projects/${shared}`, lapsed));
    });
  });

  it("keeps the folders a project shares, in order; projects sit in no folder", async () => {
    const owner = await token(admin), colleague = await token(member);
    const project = randomUUID();
    expect(await ok(await call("POST", "/api/projects", owner, { id: project, name: "Claim", scope, access: "members", layout: 2, members: [{ userId: member, role: "viewer" }] }), 201))
      .toMatchObject({ project: { layout: 2 } });
    const main = randomUUID(), cloud = randomUUID(), storageFolder = await folder(owner, "Claim folder");
    const remote = { id: randomUUID(), connectionId: "conn-1", connectionName: "SharePoint", connectionFingerprint: "f".repeat(64), folder: { path: "/Clients/Acme", name: "Acme" } };
    expect(await ok(await call("PUT", `/api/projects/${project}/folders/${cloud}`, owner, { position: 1, kind: "cloud", name: "Acme", remote })))
      .toMatchObject({ folder: { id: cloud, kind: "cloud", remote, folderId: null } });
    expect((await call("PUT", `/api/projects/${project}/folders/${main}`, owner, { position: 0, kind: "legal-storage", name: "Claim" })).status).toBe(400);
    // A Legal storage folder the caller may open, under its own name.
    const theirs = await folder(colleague, "Theirs");
    expect((await call("PUT", `/api/projects/${project}/folders/${main}`, owner, { position: 0, kind: "legal-storage", folderId: theirs })).status).toBe(404);
    expect(await ok(await call("PUT", `/api/projects/${project}/folders/${main}`, owner, { position: 0, kind: "legal-storage", name: "Claim", folderId: storageFolder })))
      .toMatchObject({ folder: { name: "Claim folder", folderId: storageFolder } });
    expect((await call("PUT", `/api/projects/${project}/folders/${main}`, colleague, { position: 0, kind: "legal-storage", name: "Mine", folderId: storageFolder })).status).toBe(403);
    expect((await ok<{ folders: { id: string }[] }>(await call("GET", `/api/projects/${project}/folders`, colleague))).folders.map((entry) => entry.id)).toEqual([main, cloud]);
    await ok(await call("DELETE", `/api/projects/${project}/folders/${cloud}`, owner));
    expect(await ok(await call("GET", `/api/projects/${project}/folders`, owner))).toEqual({
      folders: [{ id: main, position: 0, kind: "legal-storage", name: "Claim folder", folderId: storageFolder, remote: null, addedByUserId: admin, updatedAt: expect.any(String) }],
    });
    // Its layout is what it was made with.
    await ok(await call("PATCH", `/api/projects/${project}`, owner, { name: "Claim 2", layout: null }));
    expect(await ok(await call("GET", `/api/projects/${project}`, colleague)))
      .toMatchObject({ project: { id: project, layout: 2, permission: "viewer", members: [{ userId: member, role: "viewer" }] } });
    // A folder to put it in is no longer something a project has.
    const placed = await ok<{ project: Record<string, unknown> }>(await call("POST", "/api/projects", owner, { id: randomUUID(), name: "Elsewhere", scope, access: "members", parentId: storageFolder }), 201);
    expect(placed.project).not.toHaveProperty("parentId");
  });
});

describe("Back Office access at the firm", () => {
  const third = "user_third";
  type Record = BackOfficeRecord;
  type Sharing = NonNullable<BackOfficeRecord["sharing"]>;
  let model: BackOfficeModel;
  /** A sync as LegalWork sends it, all in one request; what the caller gets back. */
  const sync = async (bearer: string, changes: unknown[] = []) => {
    const response = await call("POST", "/api/back-office", bearer, { protocol: 1, orderedListFields: true, cursor: 0, changes });
    expect(response.status, await response.clone().text()).toBe(200);
    const snapshot = BackOfficeSnapshotSchema.parse(await response.json());
    model = snapshot.model;
    return snapshot;
  };
  /** What a member's computer is served: the first page of the paged sync. */
  const served = async (bearer: string) => {
    const response = await call("POST", "/api/back-office", bearer, { protocol: 1, orderedListFields: true, cursor: 0, changes: [], page: { access: null } });
    expect(response.status, await response.clone().text()).toBe(200);
    return BackOfficeSnapshotSchema.parse(await response.json()).records.map((row) => row.id).sort();
  };
  const now = new Date().toISOString();
  const create = (objectId: string, values: Record["values"], extra: Partial<Record> = {}) => ({ id: randomUUID(), kind: "record", baseRevision: 0, schemaRevision: model.revision,
    data: { id: randomUUID(), objectId, values, revision: 0, schemaRevision: model.revision, access: "org", members: [], ownerId: member, createdAt: now, updatedAt: now, archivedAt: null, ...extra } });
  /** An edit as LegalWork sends it: the changed values, and which metadata it changes. */
  const edit = (record: Record, change: { values?: Record["values"]; sharing?: Sharing; archivedAt?: string | null }, metadata: string[] = []) => ({
    id: randomUUID(), kind: "record", baseRevision: record.revision, schemaRevision: model.revision, changedFields: Object.keys(change.values ?? {}), changedMetadata: metadata,
    data: { ...record, values: change.values ?? {}, access: "org", members: [], sourceId: undefined, ...(change.sharing ? { sharing: change.sharing } : { sharing: undefined }),
      ...("archivedAt" in change ? { archivedAt: change.archivedAt } : {}) },
  });
  const one = async (bearer: string, change: { data: { id: string } }) => {
    const snapshot = await sync(bearer, [change]);
    return { conflict: snapshot.conflicts[0]?.message ?? null, record: snapshot.records.find((row) => row.id === change.data.id) };
  };
  const saved = async (bearer: string, change: { data: { id: string } }) => {
    const { conflict, record } = await one(bearer, change);
    expect(conflict).toBeNull();
    if (!record) throw new Error("The record is not served to its writer.");
    return record;
  };
  const withRule = (objectId: string, accessRule: NonNullable<BackOfficeModel["objects"][number]["accessRule"]>) =>
    ({ ...model, objects: model.objects.map((object) => object.id === objectId ? { ...object, accessRule } : object) });
  const modelChange = (data: unknown) => ({ id: randomUUID(), kind: "model", baseRevision: model.revision, schemaRevision: model.revision, data });

  describe("a record's first history entry beside a model change in the same request", () => {
    const owner = <T extends pg.QueryResultRow = pg.QueryResultRow>(text: string, values: unknown[] = []) =>
      ownerTransaction(async (client) => (await client.query<T>(text, values)).rows);
    /** The record's entries as its author and an admin read them, in history and in the export. */
    const readable = async (id: string) => {
      const counts: number[] = [];
      for (const bearer of [await token(member), await token(admin)])
        for (const query of ["", "&export=true"]) {
          resetIntakeRateLimits();
          const response = await call("GET", `/api/back-office/history?type=record&id=${id}${query}`, bearer);
          expect(response.status, await response.clone().text()).toBe(200);
          const body = await response.json();
          counts.push((query ? body.body.items : body.items).length);
        }
      return counts;
    };
    /** The model entry that made the revision the record's first entry names is signed before it. */
    const modelFirst = async (id: string) => {
      const read = async (query: string) => {
        resetIntakeRateLimits();
        return (await (await call("GET", `/api/back-office/history?${query}`, await token(admin))).json()).items;
      };
      const [first] = (await read(`type=record&id=${id}`)).slice(-1);
      const made = (await read("type=model&id=model")).find((item: { before: { revision: number } | null; after: { revision: number } | null }) =>
        item.after?.revision === first.modelRevision && item.before?.revision !== first.modelRevision);
      const sequence = async (eventId: string) => Number((await owner<{ n: string }>("SELECT sequence::text AS n FROM back_office_revision_entries WHERE org_id = $1 AND event_id = $2",
        [orgId, eventId]))[0].n);
      // A revision no model entry made is the stream's baseline, signed first.
      if (made) expect(await sequence(made.eventId)).toBeLessThan(await sequence(first.eventId));
      return Boolean(made);
    };
    beforeEach(async () => {
      await ensureConnected();
      await pollOnce();
    });

    it("keeps it in a fresh firm's first sync (the backfills change the model in it)", async () => {
      model = defaultBackOfficeModel();
      const client = create("clients", { name: "Erste Mandantin" });
      expect((await sync(await token(member), [client])).conflicts).toEqual([]);
      expect(await readable(client.data.id)).toEqual([1, 1, 1, 1]);
      await modelFirst(client.data.id);
    });

    it("keeps it when the request also changes the model", async () => {
      await sync(await token(admin));
      const changed = { ...model, objects: model.objects.map((object) => object.id === "clients"
        ? { ...object, fields: [...object.fields, { id: "branche", label: "Branche", type: "text", protected: false, required: false, multiple: false, options: [], visibility: "normal" }] } : object) };
      const client = create("clients", { name: "Mandantin mit Modell" }, { schemaRevision: model.revision + 1 });
      expect((await sync(await token(admin), [modelChange(changed), { ...client, schemaRevision: model.revision + 1 }])).conflicts).toEqual([]);
      expect(await readable(client.data.id)).toEqual([1, 1, 1, 1]);
      await modelFirst(client.data.id);
    });

    it("reads a chain signed in the old order completely, and shows a version whose model is nowhere in it without values", async () => {
      await sync(await token(member));
      const signed = (statement: ReturnType<typeof sql>) =>
        withServiceDatabase("test", () => withBackOfficeRevisions({ orgId, userId: member }, "sync.apply", async (tx) => { await tx.execute(statement); }));
      const version = (id: string, schemaRevision: number) => JSON.stringify({ ...create("clients", { name: "Alte Reihenfolge", branche: "Bau" }).data, id, schemaRevision, revision: 1 });
      // The record's entry first, naming the revision the model's entry after it makes (as LegalWork 0.3.2 signed a sync with a model change).
      const early = randomUUID(), revision = model.revision + 1;
      await signed(sql`INSERT INTO back_office_records (org_id, id, object_id, data, revision, seq) VALUES (${orgId}, ${early}, 'clients', ${version(early, revision)}::jsonb, 1, 1)`);
      const next = { ...model, revision, objects: model.objects.map((object) => object.id === "clients"
        ? { ...object, fields: [...object.fields, { id: "branche", label: "Branche", type: "text", protected: false, required: false, multiple: false, options: [], visibility: "normal" }] } : object) };
      await signed(sql`UPDATE back_office_models SET model = ${JSON.stringify(next)}::jsonb WHERE org_id = ${orgId}`);
      // A version naming a revision no entry has: shown, without values.
      const lost = randomUUID();
      await signed(sql`INSERT INTO back_office_records (org_id, id, object_id, data, revision, seq) VALUES (${orgId}, ${lost}, 'clients', ${version(lost, 999)}::jsonb, 1, 1)`);
      expect(await readable(early)).toEqual([1, 1, 1, 1]);
      expect(await readable(lost)).toEqual([1, 1, 1, 1]);
      for (const [id, values] of [[early, { name: "Alte Reihenfolge", branche: "Bau" }], [lost, {}]] as const) {
        resetIntakeRateLimits();
        const [item] = (await (await call("GET", `/api/back-office/history?type=record&id=${id}`, await token(member))).json()).items;
        expect(item).toMatchObject({ before: null, after: { id, values }, redacted: id === lost });
      }
    });

    it("keeps it on the first sync of a firm LegalWork 0.3.2 kept, with its tasks", async () => {
      await sync(await token(admin));
      // As 0.3.2 left it: the model at template 9, no backfill run, a task only in intake_tasks.
      const old = { ...defaultBackOfficeModel(9), revision: model.revision + 1 };
      await withServiceDatabase("test", () => withBackOfficeRevisions({ orgId, userId: admin }, "sync.apply", async (tx) => {
        await tx.execute(sql`UPDATE back_office_models SET model = ${JSON.stringify(old)}::jsonb, revision = ${old.revision} WHERE org_id = ${orgId}`);
      }));
      await owner("DELETE FROM back_office_backfills WHERE org_id = $1", [orgId]);
      const [{ id: task }] = await owner<{ id: string }>(`INSERT INTO intake_tasks (id, org_id, origin, created_by_user_id, title, description, status, priority, tags, created_at, updated_at)
        VALUES (gen_random_uuid(), $1, 'desktop', $2, 'Aus 0.3.2', '', 'open', 2, '[]', now(), now()) RETURNING id`, [orgId, member]);
      model = old;
      const client = create("clients", { name: "Mandantin nach dem Update" });
      expect((await sync(await token(member), [client])).conflicts).toEqual([]);
      expect(model.revision).toBeGreaterThan(old.revision);
      for (const id of [client.data.id, task]) {
        expect(await readable(id)).toEqual([1, 1, 1, 1]);
        expect(await modelFirst(id)).toBe(true);
      }
    });

    it("keeps it for a record alone", async () => {
      await sync(await token(member));
      const client = create("clients", { name: "Mandantin allein" });
      expect((await sync(await token(member), [client])).conflicts).toEqual([]);
      expect(await readable(client.data.id)).toEqual([1, 1, 1, 1]);
      await modelFirst(client.data.id);
    });
  });

  it("serves a member only what they may read, refuses writes beyond their role, follows linked records, and keeps what older LegalWork versions do not know", async () => {
    plane.directory = { ...directory(), users: [...directory().users, { userId: third, name: "Tim Third", email: "tim@firm.test" }],
      members: [...directory().members, { userId: third, role: "org:member" }] };
    await ensureConnected();
    await pollOnce();
    const [adminToken, memberToken, thirdToken] = await Promise.all([token(admin), token(member), token(third)]);
    await sync(memberToken);
    // A type of the firm's own whose records name a matter in `matter` (not `notes`: template 12 has those).
    const notes = { id: "fileNotes", label: "File note", plural: "File notes", description: "", icon: "database", protected: false, archived: false,
      fields: [{ id: "name", label: "Name", type: "text", protected: false, required: true, multiple: false, options: [], visibility: "normal" },
        { id: "matter", label: "Matter", type: "relation", target: "matters", protected: false, required: false, multiple: false, options: [], visibility: "normal" }] };
    expect((await sync(memberToken, [modelChange({ ...model, objects: [...model.objects, notes] })])).conflicts).toEqual([]);

    // No rule set: a new record is the firm's to edit, as always; a project only its creator's.
    const client = await saved(memberToken, create("clients", { name: "Mandantin" }));
    expect(client.sharing).toEqual({ entries: [{ kind: "firm", role: "edit" }], follows: false });
    const matter = await saved(memberToken, create("matters", { name: "Akte", clients: [client.id] }));
    const project = await saved(memberToken, create("projects", { name: "Projekt", matters: [matter.id] }, { access: "members", sharing: { entries: [], follows: true } }));
    const privateProject = await saved(memberToken, create("projects", { name: "Privat" }, { access: "members" }));
    const note = await saved(memberToken, create("fileNotes", { name: "Notiz", matter: matter.id }));
    expect(privateProject.sharing).toEqual({ entries: [], follows: false });
    expect(await served(thirdToken)).toEqual([client.id, matter.id, note.id, project.id].sort());
    // A private project is its owner's alone, on each of their computers (one account, one answer).
    expect(await served(memberToken)).toContain(privateProject.id);
    expect(await served(adminToken)).not.toContain(privateProject.id);

    // Restricted to two people, the matter goes from a third member, with what follows it and what names it in `matter`.
    let restricted = await saved(memberToken, edit(matter, { sharing: { entries: [{ kind: "user", id: admin, role: "edit" }], follows: false } }, ["sharing"]));
    expect(restricted).toMatchObject({ access: "members", members: [admin] });
    expect(await served(thirdToken)).toEqual([client.id]);
    expect(await served(adminToken)).toEqual(expect.arrayContaining([matter.id, project.id, note.id]));
    expect((await one(thirdToken, edit(note, { values: { name: "Überschrieben" } }))).conflict).toMatch(/unavailable/);
    expect((await one(thirdToken, edit(restricted, { values: { name: "Überschrieben" } }))).conflict).toMatch(/unavailable/);
    // Opened again, they come back.
    restricted = await saved(memberToken, edit(restricted, { sharing: { entries: [{ kind: "firm", role: "edit" }], follows: false } }, ["sharing"]));
    expect(await served(thirdToken)).toEqual([client.id, matter.id, note.id, project.id].sort());
    resetIntakeRateLimits();

    // Roles: view reads, edit changes values, manage (and the owner) changes sharing and archives.
    let shared = await saved(memberToken, create("clients", { name: "Geteilt" }, { sharing: { entries: [{ kind: "user", id: admin, role: "view" }, { kind: "user", id: third, role: "edit" }], follows: false } }));
    expect((await one(adminToken, edit(shared, { values: { name: "Von Ada" } }))).conflict).toMatch(/view only/);
    shared = await saved(thirdToken, edit(shared, { values: { name: "Von Tim" } }));
    expect((await one(thirdToken, edit(shared, { sharing: { entries: [{ kind: "firm", role: "edit" }], follows: false } }, ["sharing"]))).conflict).toMatch(/manage/);
    // Archiving and restoring take `edit`, as today.
    expect((await one(adminToken, edit(shared, { archivedAt: now }, ["archive"]))).conflict).toMatch(/view only/);
    shared = await saved(thirdToken, edit(shared, { archivedAt: now }, ["archive"]));
    shared = await saved(thirdToken, edit(shared, { archivedAt: null }, ["archive"]));
    shared = await saved(memberToken, edit(shared, { sharing: { entries: [{ kind: "user", id: admin, role: "manage" }, { kind: "user", id: third, role: "edit" }], follows: false } }, ["sharing"]));
    // A firm admin gets nothing for being admin, and a group matches nobody yet.
    const own = await saved(memberToken, create("clients", { name: "Eigen" }, { access: "members", sharing: { entries: [{ kind: "group", id: "partners", role: "edit" }], follows: false } }));
    expect(await served(adminToken)).not.toContain(own.id);
    expect((await one(adminToken, edit(own, { sharing: { entries: [{ kind: "firm", role: "edit" }], follows: false } }, ["sharing"]))).conflict).toMatch(/unavailable/);
    // But an admin may change the sharing of what they can read: here they restrict a matter open to the firm to its team.
    const open = await saved(thirdToken, create("matters", { name: "Offene Akte" }, { ownerId: third }));
    expect((await one(memberToken, edit(open, { sharing: { entries: [{ kind: "user", id: member, role: "edit" }], follows: false } }, ["sharing"]))).conflict).toMatch(/manage/);
    expect(await saved(adminToken, edit(open, { sharing: { entries: [{ kind: "user", id: admin, role: "edit" }, { kind: "user", id: member, role: "edit" }], follows: false } }, ["sharing"])))
      .toMatchObject({ ownerId: third, access: "members", members: [admin, member] });
    expect(await served(memberToken)).toContain(open.id);
    expect(await served(thirdToken)).toContain(open.id);
    resetIntakeRateLimits();
    resetIntakeRateLimits();

    // Rules: only a firm admin changes them; they apply to new records only.
    const linked = withRule("clients", { newRecords: "linked", follow: { objectId: "matters", fieldId: "clients" } });
    expect((await sync(memberToken, [modelChange(linked)])).conflicts[0]?.message).toMatch(/administrators/);
    expect((await sync(adminToken, [modelChange(linked)])).conflicts).toEqual([]);
    expect((await sync(adminToken, [modelChange(withRule("matters", { newRecords: "linked", follow: { fieldId: "clients" } }))])).conflicts).toEqual([]);
    expect((await sync(memberToken)).records.find((row) => row.id === client.id)?.sharing).toEqual(client.sharing);
    // A client and a matter that follow each other (a cycle), the matter shared with the third member to view.
    const followingClient = await saved(memberToken, create("clients", { name: "Folgt" }));
    expect(followingClient.sharing).toEqual({ entries: [], follows: true });
    let followingMatter = await saved(memberToken, create("matters", { name: "Folgt auch", clients: [followingClient.id] }));
    expect(await served(thirdToken)).not.toContain(followingClient.id);
    followingMatter = await saved(memberToken, edit(followingMatter, { sharing: { entries: [{ kind: "user", id: third, role: "view" }], follows: true } }, ["sharing"]));
    // Through the matter naming it (the other direction), the client opens to the third member as the matter is: to view.
    expect(await served(thirdToken)).toEqual(expect.arrayContaining([followingMatter.id, followingClient.id]));
    expect((await one(thirdToken, edit(followingClient, { values: { name: "Nein" } }))).conflict).toMatch(/view only/);
    resetIntakeRateLimits();

    // "Apply to existing": counted first, admins only, then every client as a new one is, owners kept.
    const apply = (bearer: string, body: unknown) => call("POST", "/api/back-office/access-rule", bearer, body);
    const rule = { newRecords: "linked", follow: { objectId: "matters", fieldId: "clients" } };
    expect((await apply(memberToken, { objectId: "clients", rule, apply: false })).status).toBe(403);
    expect((await apply(adminToken, { objectId: "clients", rule: { newRecords: "everyone" }, apply: false })).status).toBe(409);
    const preview = await apply(adminToken, { objectId: "clients", rule, apply: false });
    expect(await preview.json()).toEqual({ changed: 3, privateToOthers: 2, applied: false });
    expect((await sync(memberToken)).records.find((row) => row.id === client.id)?.sharing).toEqual(client.sharing);
    expect(await (await apply(adminToken, { objectId: "clients", rule, apply: true })).json()).toEqual({ changed: 3, privateToOthers: 2, applied: true });
    const after = (await sync(memberToken)).records;
    for (const id of [client.id, shared.id, own.id]) expect(after.find((row) => row.id === id)).toMatchObject({ ownerId: member, access: "members", members: [], sharing: { entries: [], follows: true } });
    // The client stays the third member's through the matter naming it; the others are its owner's now.
    expect(await served(thirdToken)).toContain(client.id);
    expect(await served(thirdToken)).not.toContain(shared.id);
    const history = await call("GET", `/api/back-office/history?type=record&id=${shared.id}`, memberToken);
    expect((await history.json()).items[0]).toMatchObject({ action: "access.apply-rule", actor: expect.objectContaining({ id: admin }) });
    resetIntakeRateLimits();

    // An older LegalWork: its edits send `access: "org"` and no entries, its model no rules, its new records no sharing.
    const stored = (await sync(memberToken)).records.find((row) => row.id === project.id);
    if (!stored) throw new Error("The project is its owner's.");
    const older = edit(stored, { values: { name: "Projekt neu" } });
    const { sharing: _dropped, ...legacy } = older.data;
    expect((await saved(memberToken, { ...older, data: legacy })).sharing).toEqual({ entries: [], follows: true });
    const olderModel = { ...model, objects: model.objects.map(({ accessRule: _known, ...object }) => object) };
    expect((await sync(memberToken, [modelChange(olderModel)])).conflicts).toEqual([]);
    expect(model.objects.find((object) => object.id === "clients")?.accessRule).toEqual(rule);
    expect(model.objects.find((object) => object.id === "matters")?.accessRule).toEqual({ newRecords: "linked", follow: { fieldId: "clients" } });
    const { sharing: _none, ...olderClient } = create("clients", { name: "Von älterer Version" }).data;
    const created = await saved(memberToken, { ...create("clients", {}), data: olderClient });
    expect(created.sharing).toEqual({ entries: [], follows: true });
    resetIntakeRateLimits();

    // Naming a client that follows the matters naming it takes edit on it: a viewer cannot open it to their own matter's people.
    const followed = await saved(memberToken, create("clients", { name: "Gefolgt" }, { access: "members", sharing: { entries: [{ kind: "user", id: admin, role: "view" }, { kind: "user", id: third, role: "edit" }], follows: true } }));
    const team: Sharing = { entries: [{ kind: "user", id: admin, role: "edit" }], follows: false };
    expect((await one(adminToken, create("matters", { name: "Admins Akte", clients: [followed.id] }, { ownerId: admin, access: "members", sharing: { entries: [], follows: false } }))).conflict).toMatch(/edit access to the linked record/);
    let named = await saved(thirdToken, create("matters", { name: "Tims Akte", clients: [followed.id] }, { ownerId: third, access: "members", members: [admin], sharing: team }));
    // The matter's people get the client: the admin now edits it.
    await saved(adminToken, edit(followed, { values: { name: "Gefolgt, bearbeitet" } }));
    // Other fields of a matter naming it, and removing the link, need no more than the matter.
    named = await saved(adminToken, edit(named, { values: { name: "Umbenannt" } }));
    named = await saved(adminToken, edit(named, { values: { clients: [] } }));
    expect(named.values.clients).toEqual([]);
    // A client that does not follow is named by whoever can read it, as today.
    const plain = await saved(memberToken, create("clients", { name: "Folgt nicht" }, { access: "members", sharing: { entries: [{ kind: "user", id: admin, role: "view" }], follows: false } }));
    expect((await saved(adminToken, create("matters", { name: "Mit Mandant", clients: [plain.id] }, { ownerId: admin, access: "members", sharing: { entries: [], follows: false } }))).values.clients).toEqual([plain.id]);
    resetIntakeRateLimits();

    // A link to a record the writer cannot read stays when they save, and they may remove it, but never link one anew.
    const closed: Partial<Record> = { access: "members", sharing: { entries: [], follows: false } };
    const secret = await saved(memberToken, create("clients", { name: "Geheim" }, closed));
    const secret2 = await saved(memberToken, create("clients", { name: "Geheim zwei" }, closed));
    let openMatter = await saved(memberToken, create("matters", { name: "Offen mit Geheimnis", clients: [secret.id] }, { sharing: { entries: [{ kind: "firm", role: "edit" }], follows: false } }));
    expect(await served(adminToken)).not.toContain(secret.id);
    openMatter = await saved(adminToken, edit(openMatter, { values: { clients: [secret.id, plain.id] } }));
    expect(openMatter.values.clients).toEqual([secret.id, plain.id]);
    expect((await one(adminToken, edit(openMatter, { values: { clients: [secret.id, plain.id, secret2.id] } }))).conflict).toMatch(/accessible/);
    expect((await saved(adminToken, edit(openMatter, { values: { clients: [plain.id] } }))).values.clients).toEqual([plain.id]);
  });

  it("keeps one sharing per project: the project routes and its record say the same, and a record that follows its matters opens the project's content", async () => {
    plane.directory = { ...directory(), users: [...directory().users, { userId: third, name: "Tim Third", email: "tim@firm.test" }],
      members: [...directory().members, { userId: third, role: "org:member" }] };
    await ensureConnected();
    await pollOnce();
    const [adminToken, memberToken, thirdToken] = await Promise.all([token(admin), token(member), token(third)]);
    await sync(memberToken);
    resetIntakeRateLimits();
    const scope = { documents: true, notes: true, tasks: true, recordings: false, metadata: true };
    const json = async <T = { [key: string]: unknown }>(response: Response, status = 200): Promise<T> => {
      expect(response.status, await response.clone().text()).toBe(status);
      return response.json();
    };
    type Listed = { id: string; permission: string; access: string; orgRole: string; members: { userId: string; role: string }[] };
    const listed = async (bearer: string, since?: string) =>
      json<{ projects: Listed[]; hidden?: string[] }>(await call("GET", `/api/projects${since ? `?updatedSince=${encodeURIComponent(since)}` : ""}`, bearer));
    const permission = async (bearer: string, id: string) => (await listed(bearer)).projects.find((row) => row.id === id)?.permission ?? null;
    const record = async (id: string) => (await sync(memberToken)).records.find((row) => row.id === id);
    const stored = async (id: string) => {
      const found = await record(id);
      if (!found) throw new Error("The project's record is its owner's.");
      return found;
    };
    const share = async (id: string, sharing: Sharing) => saved(memberToken, edit(await stored(id), { sharing }, ["sharing"]));
    const files = async (bearer: string, id: string) => (await call("GET", `/api/projects/${id}/files`, bearer)).status;

    // A project at the firm, then its record (made by its owner's computer): the record takes the project's sharing.
    const id = randomUUID();
    await json(await call("POST", "/api/projects", memberToken, { id, name: "Akte Meyer", scope, access: "members", members: [{ userId: admin, role: "manager" }] }), 201);
    const made = await saved(memberToken, create("projects", { name: "Akte Meyer" }, { id, access: "members", sharing: { entries: [], follows: false } }));
    expect(made.sharing).toEqual({ entries: [{ kind: "user", id: admin, role: "manage" }], follows: false });
    const task = (await saved(memberToken, create("tasks", { name: "Frist prüfen", project: id, status: "Open", priority: "No priority", origin: "Desktop" }))).id;
    resetIntakeRateLimits();

    // Shared through the project route (as every LegalWork version shares): the record follows, with the role.
    await json(await call("PATCH", `/api/projects/${id}`, memberToken, { members: [{ userId: admin, role: "manager" }, { userId: third, role: "viewer" }] }));
    expect((await record(id))?.sharing).toEqual({ entries: [{ kind: "user", id: admin, role: "manage" }, { kind: "user", id: third, role: "view" }], follows: false });
    expect(await served(thirdToken)).toContain(id);
    expect((await one(thirdToken, edit(await stored(id), { values: { name: "Von Tim" } }))).conflict).toMatch(/view only/);
    // An older LegalWork names plain ids: who is a member keeps their role.
    await json(await call("PATCH", `/api/projects/${id}`, memberToken, { memberIds: [admin, third] }));
    expect((await listed(memberToken)).projects.find((row) => row.id === id)?.members).toEqual([{ userId: admin, role: "manager" }, { userId: third, role: "viewer" }]);
    await json(await call("PATCH", `/api/projects/${id}`, memberToken, { members: [{ userId: admin, role: "manager" }] }));
    expect(await served(thirdToken)).not.toContain(id);
    resetIntakeRateLimits();

    // Shared through its record (Back Office): the project's content goes with it, the list, its files and its tasks.
    expect(await permission(thirdToken, id)).toBeNull();
    expect(await files(thirdToken, id)).toBe(404);
    await share(id, { entries: [{ kind: "user", id: admin, role: "manage" }, { kind: "user", id: third, role: "edit" }], follows: false });
    expect(await permission(thirdToken, id)).toBe("editor");
    expect(await files(thirdToken, id)).toBe(200);
    expect(await served(thirdToken)).toContain(task);
    await share(id, { entries: [{ kind: "firm", role: "view" }], follows: false });
    expect((await listed(memberToken)).projects.find((row) => row.id === id)).toMatchObject({ access: "org", orgRole: "viewer", members: [] });
    expect(await permission(thirdToken, id)).toBe("viewer");
    expect(await permission(adminToken, id)).toBe("viewer");
    resetIntakeRateLimits();
    const before = new Date().toISOString();
    await share(id, { entries: [], follows: false });
    expect(await permission(thirdToken, id)).toBeNull();
    expect((await listed(thirdToken, before)).hidden).toContain(id);
    expect(await files(thirdToken, id)).toBe(404);
    expect(await served(thirdToken)).not.toContain(task);
    resetIntakeRateLimits();

    // A firm admin without access neither reads it nor changes who has it; with access (here: to view) they may.
    expect((await call("GET", `/api/projects/${id}`, adminToken)).status).toBe(404);
    expect((await call("PATCH", `/api/projects/${id}`, adminToken, { access: "org" })).status).toBe(404);
    await share(id, { entries: [{ kind: "user", id: admin, role: "view" }], follows: false });
    expect((await call("PATCH", `/api/projects/${id}`, adminToken, { name: "Umbenannt" })).status).toBe(403);
    await json(await call("PATCH", `/api/projects/${id}`, adminToken, { members: [{ userId: admin, role: "viewer" }, { userId: third, role: "editor" }] }));
    expect((await record(id))?.sharing?.entries).toEqual([{ kind: "user", id: admin, role: "view" }, { kind: "user", id: third, role: "edit" }]);
    const history = await call("GET", `/api/back-office/history?type=record&id=${id}&plainVersions=true`, memberToken);
    expect((await history.json()).items[0]).toMatchObject({ action: "project.sharing", actor: expect.objectContaining({ id: admin }) });
    // A colleague (not a manager) does not.
    expect((await call("PATCH", `/api/projects/${id}`, thirdToken, { members: [] })).status).toBe(403);
    resetIntakeRateLimits();

    // "Apply to existing" on projects: the projects' content goes with their records.
    const rule = { newRecords: "creator", follow: { fieldId: "matters" } };
    expect(await json(await call("POST", "/api/back-office/access-rule", adminToken, { objectId: "projects", rule, apply: true }))).toMatchObject({ applied: true });
    expect(await permission(thirdToken, id)).toBeNull();
    expect(await permission(adminToken, id)).toBeNull();
    expect((await listed(memberToken)).projects.find((row) => row.id === id)).toMatchObject({ access: "members", members: [] });
    resetIntakeRateLimits();

    // Following its matter: whoever reads the matter has the project, as editor at most.
    const matter = await saved(memberToken, create("matters", { name: "Meyer ./. Schulz" }, { sharing: { entries: [{ kind: "firm", role: "manage" }], follows: false } }));
    await saved(memberToken, edit(await stored(id), { values: { matters: [matter.id] }, sharing: { entries: [], follows: true } }, ["sharing"]));
    expect(await permission(thirdToken, id)).toBe("editor");
    expect(await files(thirdToken, id)).toBe(200);
    expect(await served(thirdToken)).toContain(task);
    expect((await listed(memberToken)).projects.find((row) => row.id === id)).toMatchObject({ access: "members", members: [] });
    // The matter restricted away from them takes the project with it; who cannot read the matter never sees it.
    const restricted = new Date().toISOString();
    await saved(memberToken, edit(matter, { sharing: { entries: [{ kind: "user", id: third, role: "view" }], follows: false } }, ["sharing"]));
    expect(await permission(thirdToken, id)).toBe("viewer");
    expect(await permission(adminToken, id)).toBeNull();
    expect((await listed(adminToken, restricted)).hidden).toContain(id);
    expect(await files(adminToken, id)).toBe(404);
    resetIntakeRateLimits();
    // The project's sharing through the route keeps it following.
    await json(await call("PATCH", `/api/projects/${id}`, memberToken, { access: "org", orgRole: "viewer" }));
    expect((await record(id))?.sharing).toEqual({ entries: [{ kind: "firm", role: "view" }], follows: true });
    // Its owner stops syncing it: the record is the owner's alone again (still following).
    await json(await call("DELETE", `/api/projects/${id}`, memberToken));
    expect((await record(id))?.sharing).toEqual({ entries: [], follows: true });
    resetIntakeRateLimits();

    // One side alone: a project without a record is shared as before; a record without a project, as its entries say.
    const alone = randomUUID();
    await json(await call("POST", "/api/projects", memberToken, { id: alone, name: "Ohne Datensatz", scope, access: "members", members: [{ userId: third, role: "editor" }] }), 201);
    expect(await permission(thirdToken, alone)).toBe("editor");
    expect(await record(alone)).toBeUndefined();
    const lone = await saved(memberToken, create("projects", { name: "Nur Datensatz" }, { access: "members", sharing: { entries: [{ kind: "user", id: third, role: "edit" }], follows: false } }));
    expect(await served(thirdToken)).toContain(lone.id);
    expect((await call("GET", `/api/projects/${lone.id}`, thirdToken)).status).toBe(404);
    // Someone else's project id is not a record of theirs to make.
    expect((await one(thirdToken, create("projects", { name: "Fremd" }, { id: alone, access: "members" }))).conflict).toMatch(/someone else/);
    resetIntakeRateLimits();

    // Wikis: a project record with a wiki's id, following a matter everyone reads, opens nothing.
    const wiki = randomUUID();
    await json(await call("POST", "/api/wikis", memberToken, { id: wiki, name: "Wissen", access: "members" }), 201);
    const open = await saved(memberToken, create("matters", { name: "Offen" }, { sharing: { entries: [{ kind: "firm", role: "edit" }], follows: false } }));
    await saved(memberToken, create("projects", { name: "Wiki?", matters: [open.id] }, { id: wiki, access: "members", sharing: { entries: [], follows: true } }));
    expect((await json<{ wikis: { id: string }[] }>(await call("GET", "/api/wikis", thirdToken))).wikis.map((row) => row.id)).not.toContain(wiki);
  });

  it("makes one project record with every new matter while the switch is on, and makes its project for the record's owner when a matter colleague opens it", async () => {
    plane.directory = { ...directory(), users: [...directory().users, { userId: third, name: "Tim Third", email: "tim@firm.test" }],
      members: [...directory().members, { userId: third, role: "org:member" }] };
    await ensureConnected();
    await pollOnce();
    const [adminToken, memberToken, thirdToken] = await Promise.all([token(admin), token(member), token(third)]);
    await sync(memberToken);
    resetIntakeRateLimits();
    // The matters' team: the member and the third; the admin cannot read them.
    const team: Sharing = { entries: [{ kind: "user", id: third, role: "edit" }], follows: false };
    const matter = (name: string) => create("matters", { name }, { access: "members", sharing: team });
    const projectsOf = async (id: string) => (await sync(memberToken)).records.filter((row) => row.objectId === "projects" && JSON.stringify(row.values.matters) === JSON.stringify([id]));

    // Off (absent): a new matter gets nothing.
    const before = await saved(memberToken, matter("Ohne Projekt"));
    expect(await projectsOf(before.id)).toEqual([]);
    // Only a firm admin turns it on; a model saved by an older version keeps it.
    const on = { ...model, objects: model.objects.map((object) => object.id === "matters" ? { ...object, createProjects: true } : object) };
    expect((await sync(memberToken, [modelChange(on)])).conflicts[0]?.message).toMatch(/administrators/);
    expect((await sync(adminToken, [modelChange(on)])).conflicts).toEqual([]);
    const older = { ...model, objects: model.objects.map(({ createProjects: _known, ...object }) => object) };
    expect((await sync(memberToken, [modelChange(older)])).conflicts).toEqual([]);
    expect(model.objects.find((object) => object.id === "matters")?.createProjects).toBe(true);
    // It changes nothing for matters already there.
    expect(await projectsOf(before.id)).toEqual([]);

    // A new matter gets one project record: the derived id, its name, the link, its creator, no entries, following.
    let first = await saved(memberToken, matter("Meyer ./. Schulz"));
    const [project] = await projectsOf(first.id);
    expect(project).toMatchObject({ id: matterProjectId(first.id), ownerId: member, access: "members", members: [],
      values: { name: "Meyer ./. Schulz", matters: [first.id], projectType: "Legal Matter" }, sharing: { entries: [], follows: true } });
    // A second save, an older version's new matter (no sharing) and an import of many in one request: one each.
    first = await saved(memberToken, edit(first, { values: { name: "Meyer ./. Schulz u. a." } }));
    expect((await projectsOf(first.id)).map((row) => row.id)).toEqual([project.id]);
    const { sharing: _none, ...legacy } = matter("Von älterer Version").data;
    const olderMatter = await saved(memberToken, { ...matter(""), data: legacy });
    expect((await projectsOf(olderMatter.id)).map((row) => row.id)).toEqual([matterProjectId(olderMatter.id)]);
    const imported = Array.from({ length: 5 }, (_, index) => matter(`Import ${index + 1}`));
    expect((await sync(memberToken, imported)).conflicts).toEqual([]);
    for (const change of imported) expect((await projectsOf(change.data.id)).map((row) => row.id)).toEqual([matterProjectId(change.data.id)]);
    // A matter that brings its project record along (local records published) keeps that one, without a conflict.
    const published = matter("Veröffentlicht");
    const own = create("projects", { name: "Eigenes Projekt", matters: [published.data.id] }, { id: matterProjectId(published.data.id), access: "members", sharing: { entries: [], follows: true } });
    expect((await sync(memberToken, [published, own])).conflicts).toEqual([]);
    expect((await projectsOf(published.data.id)).map((row) => row.values.name)).toEqual(["Eigenes Projekt"]);
    resetIntakeRateLimits();

    // Who reads the matter reads the project and may edit it; who cannot never sees it.
    expect(await served(thirdToken)).toContain(project.id);
    expect(await served(adminToken)).not.toContain(project.id);
    // It took the matter's new name.
    const renamed = (await projectsOf(first.id))[0];
    expect(renamed.values.name).toBe("Meyer ./. Schulz u. a.");
    await saved(thirdToken, edit(renamed, { values: { name: "Von Tim" } }));
    // Its owner turning following off makes it theirs alone, and on again the matter's.
    let current = (await projectsOf(first.id))[0];
    current = await saved(memberToken, edit(current, { sharing: { entries: [], follows: false } }, ["sharing"]));
    expect(await served(thirdToken)).not.toContain(project.id);
    current = await saved(memberToken, edit(current, { sharing: { entries: [], follows: true } }, ["sharing"]));
    expect(await served(thirdToken)).toContain(project.id);
    resetIntakeRateLimits();

    // Opening: whoever cannot edit the record finds the id taken; a matter colleague makes it for the record's owner,
    // with the record's sharing, and edits its content through following.
    const scope = { documents: false, notes: true, tasks: true, recordings: false, metadata: true, reviews: true, calendar: true };
    const open = (bearer: string, id: string, name = "Akte") => call("POST", "/api/projects", bearer, { id, name, scope, access: "members", memberIds: [], layout: 2 });
    expect((await open(adminToken, project.id)).status).toBe(409);
    const opened = await open(thirdToken, project.id);
    expect(opened.status, await opened.clone().text()).toBe(201);
    expect((await opened.json()).project).toMatchObject({ id: project.id, ownerUserId: member, role: "member", permission: "editor", access: "members", members: [] });
    const mine = (await (await call("GET", "/api/projects", memberToken)).json()).projects.find((row: { id: string }) => row.id === project.id);
    expect(mine).toMatchObject({ ownerUserId: member, role: "owner" });
    expect((await call("GET", `/api/projects/${project.id}/files`, thirdToken)).status).toBe(200);
    expect((await call("GET", `/api/projects/${project.id}`, adminToken)).status).toBe(404);
    expect((await projectsOf(first.id))[0]?.sharing).toEqual({ entries: [], follows: true });
    resetIntakeRateLimits();
    // Opened by two at the same moment: one project. The owner opening it is its owner, as always.
    const twice = matterProjectId(imported[0].data.id);
    const both = await Promise.all([open(memberToken, twice), open(thirdToken, twice)]);
    for (const response of both) expect(response.status, await response.clone().text()).toBeLessThan(300);
    expect((await Promise.all(both.map((response) => response.json()))).map((body) => body.project.id)).toEqual([twice, twice]);
    expect((await (await call("GET", `/api/projects/${twice}`, memberToken)).json()).project).toMatchObject({ ownerUserId: member, role: "owner" });
  });

  it("names a matter's project as the matter and archives and restores it with the matter until someone opens or changes it", async () => {
    plane.directory = { ...directory(), users: [...directory().users, { userId: third, name: "Tim Third", email: "tim@firm.test" }],
      members: [...directory().members, { userId: third, role: "org:member" }] };
    await ensureConnected();
    await pollOnce();
    const [adminToken, memberToken, thirdToken] = await Promise.all([token(admin), token(member), token(third)]);
    await sync(memberToken);
    const switched = (on: boolean) => ({ ...model, objects: model.objects.map((object) => object.id === "matters" ? { ...object, createProjects: on } : object) });
    expect((await sync(adminToken, [modelChange(switched(true))])).conflicts).toEqual([]);
    resetIntakeRateLimits();
    const team: Sharing = { entries: [{ kind: "user", id: third, role: "edit" }], follows: false };
    const matter = () => saved(memberToken, create("matters", { name: "Untitled" }, { access: "members", sharing: team }));
    const current = async (id: string) => {
      const found = (await sync(memberToken)).records.find((row) => row.id === id);
      if (!found) throw new Error(`${id} is not served`);
      return found;
    };
    const change = async (bearer: string, id: string, values: Record["values"], archivedAt?: string | null) => {
      resetIntakeRateLimits();
      return saved(bearer, edit(await current(id), archivedAt === undefined ? { values } : { values, archivedAt }, archivedAt === undefined ? [] : ["archive"]));
    };
    const project = (id: string) => current(matterProjectId(id));
    const at = () => new Date().toISOString();

    // Created as "Untitled" (the app's Create), then named, by its owner or a colleague: the project takes each name.
    const first = await matter();
    expect((await project(first.id)).values.name).toBe("Untitled");
    await change(memberToken, first.id, { name: "Meyer ./. Schulz" });
    expect((await project(first.id)).values.name).toBe("Meyer ./. Schulz");
    await change(thirdToken, first.id, { name: "Meyer ./. Schulz u. a." });
    expect((await project(first.id)).values.name).toBe("Meyer ./. Schulz u. a.");
    // Archived with its matter, and restored with it.
    await change(memberToken, first.id, {}, at());
    expect((await project(first.id)).archivedAt).toBe((await current(first.id)).archivedAt);
    await change(memberToken, first.id, {}, null);
    expect((await project(first.id)).archivedAt).toBeNull();

    // Renamed by hand: it keeps its name, and stays when its matter is archived.
    const named = await matter();
    await change(memberToken, matterProjectId(named.id), { name: "Eigener Name" });
    await change(memberToken, named.id, { name: "Akte" });
    expect((await project(named.id)).values.name).toBe("Eigener Name");
    await change(memberToken, named.id, {}, at());
    expect((await project(named.id)).archivedAt).toBeNull();

    // Opened (a project at the firm now): it keeps its name and stays.
    const opened = await matter();
    resetIntakeRateLimits();
    const scope = { documents: false, notes: true, tasks: true, recordings: false, metadata: true, reviews: true, calendar: true };
    expect((await call("POST", "/api/projects", thirdToken, { id: matterProjectId(opened.id), name: "Untitled", scope, access: "members", memberIds: [], layout: 2 })).status).toBe(201);
    await change(memberToken, opened.id, { name: "Geöffnet" });
    expect((await project(opened.id)).values.name).toBe("Untitled");
    await change(memberToken, opened.id, {}, at());
    expect((await project(opened.id)).archivedAt).toBeNull();

    // Archived by hand before its matter: it stays archived when the matter is restored.
    const before = await matter();
    await change(memberToken, matterProjectId(before.id), {}, "2020-01-01T00:00:00.000Z");
    await change(memberToken, before.id, {}, at());
    await change(memberToken, before.id, {}, null);
    expect((await project(before.id)).archivedAt).toBe("2020-01-01T00:00:00.000Z");

    // Its following turned off by its owner: the colleague renaming the matter may not edit it, so it keeps its name.
    const closed = await matter();
    resetIntakeRateLimits();
    await saved(memberToken, edit(await project(closed.id), { sharing: { entries: [], follows: false } }, ["sharing"]));
    await change(thirdToken, closed.id, { name: "Von Tim" });
    expect((await project(closed.id)).values.name).toBe("Untitled");

    // Switched off: nothing follows.
    const off = await matter();
    resetIntakeRateLimits();
    expect((await sync(adminToken, [modelChange(switched(false))])).conflicts).toEqual([]);
    await change(memberToken, off.id, { name: "Aus" });
    await change(memberToken, off.id, {}, at());
    expect(await project(off.id)).toMatchObject({ archivedAt: null, values: { name: "Untitled" } });
  });

  it("keeps the named owner of a record put back by a colleague (a restored firm) as its manager; the sender owns it", async () => {
    plane.directory = { ...directory(), users: [...directory().users, { userId: third, name: "Tim Third", email: "tim@firm.test" }],
      members: [...directory().members, { userId: third, role: "org:member" }] };
    await ensureConnected();
    await pollOnce();
    const [memberToken, thirdToken] = await Promise.all([token(member), token(third)]);
    await sync(memberToken);
    resetIntakeRateLimits();
    // The member's matter, shared with the third to edit, as the third's computer still holds it.
    const shared = await saved(thirdToken, create("matters", { name: "Zurück" }, { access: "members", members: [third],
      sharing: { entries: [{ kind: "user", id: third, role: "edit" }], follows: false } }));
    expect(shared).toMatchObject({ ownerId: third, access: "members", members: [third, member],
      sharing: { entries: [{ kind: "user", id: third, role: "edit" }, { kind: "user", id: member, role: "manage" }], follows: false } });
    expect(await served(memberToken)).toContain(shared.id);
    const mine = (await sync(memberToken)).records.find((row) => row.id === shared.id);
    if (!mine) throw new Error("The named owner reads it.");
    expect((await saved(memberToken, edit(mine, { sharing: { entries: [{ kind: "user", id: third, role: "view" }, { kind: "user", id: member, role: "manage" }], follows: false } }, ["sharing"])))
      .sharing?.entries).toEqual([{ kind: "user", id: third, role: "view" }, { kind: "user", id: member, role: "manage" }]);
    // Named already as manager: left as sent.
    const managed = await saved(thirdToken, create("clients", { name: "Verwaltet" }, { access: "members", sharing: { entries: [{ kind: "user", id: member, role: "manage" }], follows: false } }));
    expect(managed.sharing?.entries).toEqual([{ kind: "user", id: member, role: "manage" }]);
    // A private record of the member's is only on the member's computer: put back by them, it is theirs as before.
    const own = await saved(memberToken, create("clients", { name: "Privat" }, { access: "members", sharing: { entries: [], follows: false } }));
    expect(own).toMatchObject({ ownerId: member, access: "members", members: [], sharing: { entries: [], follows: false } });
    expect(await served(thirdToken)).not.toContain(own.id);
    resetIntakeRateLimits();
    // Naming someone who is not a member of the firm: a plain record of the sender's.
    const stranger = await saved(thirdToken, create("clients", { name: "Fremd" }, { ownerId: "user_gone", access: "members", sharing: { entries: [], follows: false } }));
    expect(stranger).toMatchObject({ ownerId: third, access: "members", members: [], sharing: { entries: [], follows: false } });
    // An ordinary create (an older desktop naming itself, no sharing) is unchanged.
    const { sharing: _none, ...older } = create("clients", { name: "Älter" }, { ownerId: third }).data;
    expect(await saved(thirdToken, { ...create("clients", {}), data: older })).toMatchObject({ ownerId: third, access: "org", members: [],
      sharing: { entries: [{ kind: "firm", role: "edit" }], follows: false } });
  });

  describe("the timesheet's billing state as rows of back_office_time_states (migrations/0015)", () => {
    const owner = <T extends pg.QueryResultRow = pg.QueryResultRow>(text: string, values: unknown[] = []) =>
      ownerTransaction(async (client) => (await client.query<T>(text, values)).rows);
    type Sheet = { entries: { id: string; revision: number; date: string; workerId: string; matterId: string; status: string; narrative: string;
      authorId?: string; groupId?: string; proposalDigest?: string }[];
      invoices: { id: string; number: number; issuedAt: string; entries: { id: string }[] }[]; canInvoice: boolean; window?: unknown };
    const sheet = async (bearer: string, query = "", body?: unknown, status = 200): Promise<Sheet> => {
      resetIntakeRateLimits();
      const response = await call(body === undefined ? "GET" : "POST", `/api/back-office/timesheet${query}`, bearer, body);
      expect(response.status, await response.clone().text()).toBe(status);
      // In no order, as the firm reads the rows (no answer ever had one).
      const answer: Sheet = await response.json();
      const byId = (x: { id: string }, y: { id: string }) => x.id.localeCompare(y.id);
      return status === 200 ? { ...answer, entries: answer.entries.sort(byId), invoices: answer.invoices.sort(byId) } : answer;
    };
    const keyed = async () => Number((await owner<{ n: string }>(`SELECT count(*) AS n FROM back_office_records WHERE org_id = $1
      AND data ?| ARRAY['timesheet', 'issuedInvoice', 'invoiceCreateDigest', 'timePolicy']`, [orgId]))[0].n);
    const queried = async (bearer: string) => {
      resetIntakeRateLimits();
      parsed.count = 0;
      const response = await call("POST", "/api/back-office/query", bearer, { objectId: "timeEntries" });
      expect(response.status, await response.clone().text()).toBe(200);
      const page = await response.json();
      return { parsed: parsed.count, page };
    };

    it("moves the billing state into signed rows, reads the same before, during and after the move, windows the timesheet, decides time entries without their JSON and numbers invoices once", async () => {
      await ensureConnected();
      await pollOnce();
      const [adminToken, memberToken] = await Promise.all([token(admin), token(member)]);
      await sync(adminToken);
      const client = await saved(adminToken, create("clients", { name: "Mandantin Zeit" }));
      const matter = await saved(adminToken, create("matters", { name: "Akte Zeit", clients: [client.id] }));
      const other = await saved(adminToken, create("matters", { name: "Akte Anders", clients: [client.id] }));
      await sheet(adminToken, "", { type: "policy", policy: { scope: "firm", targetId: "firm", revision: 0, effectiveFrom: "2026-01-01", currency: "EUR", hourlyRate: 300 } });
      const record = async (bearer: string, date: string, matterId = matter.id) => {
        const state = await sheet(bearer, "", { type: "create", requestId: randomUUID(), entry: { date, matterId, clientId: client.id, activity: "TEL",
          narrative: `Telefonat ${date}`, workedMinutes: 10, billableMinutes: 10, billable: true } });
        const entry = state.entries.find((item) => item.date === date && item.matterId === matterId);
        if (!entry) throw new Error("The entry is not served to its writer.");
        const submitted = await sheet(bearer, "", { type: "submit", entries: [{ id: entry.id, revision: entry.revision }] });
        return submitted.entries.find((item) => item.id === entry.id) ?? entry;
      };
      const dates = ["2026-03-01", "2026-03-02", "2026-03-03", "2026-03-04", "2026-03-05", "2026-03-06"];
      const entries: Sheet["entries"] = [];
      for (const date of dates) entries.push(await record(adminToken, date));
      entries.push(await record(adminToken, "2026-03-03", other.id));
      await record(memberToken, "2026-03-03");
      const invoice = (entry: { id: string; revision: number; date: string; matterId: string }) => ({ type: "createInvoice", requestId: randomUUID(), invoice: {
        matterId: entry.matterId, clientId: client.id, period: { from: entry.date, to: entry.date }, entries: [{ id: entry.id, revision: entry.revision }],
        adjustmentVersions: [], wording: [], pricing: { mode: "hourly" } } });
      expect((await sheet(adminToken, "", invoice(entries[0]))).invoices.map((item) => item.number)).toEqual([1]);

      // Written as rows: no record keeps a key; each row's change is a signed revision of entity type `timesheet`.
      expect(await keyed()).toBe(0);
      expect(await owner("SELECT kind, count(*)::int AS n FROM back_office_time_states WHERE org_id = $1 GROUP BY kind ORDER BY kind", [orgId]))
        .toEqual([{ kind: "entry", n: 8 }, { kind: "invoice", n: 1 }, { kind: "policy", n: 1 }, { kind: "sequence", n: 1 }]);
      const [signed] = await owner<{ n: number }>(`SELECT count(*)::int AS n FROM back_office_revision_entries WHERE org_id = $1 AND proof->>'entityType' = 'timesheet'`, [orgId]);
      expect(signed.n).toBeGreaterThan(0);
      // Its capture is the record capture of migrations/0000 but for kind and target.
      const [capture] = await owner<{ record: string; time: string }>(`SELECT (SELECT prosrc FROM pg_proc WHERE proname = 'back_office_revision_capture') AS record,
        (SELECT prosrc FROM pg_proc WHERE proname = 'back_office_time_state_capture') AS time`);
      expect(capture.time).toBe(capture.record
        .replace(/kind := CASE TG_TABLE_NAME .*? END;/, "kind := 'timesheet';")
        .replace("target := CASE WHEN kind='model' THEN 'model' ELSE COALESCE(next_row->>'id',previous_row->>'id') END;", "target := COALESCE(next_row->>'id',previous_row->>'id');"));

      const full = await sheet(adminToken), memberFull = await sheet(memberToken);
      expect(full.entries).toHaveLength(7);
      expect(memberFull.entries).toHaveLength(1);
      const served = (await sync(adminToken)).records;
      const entryRecord = served.find((row) => row.id === entries[1].id), invoiceRecord = served.find((row) => row.id === full.invoices[0].id);
      if (!entryRecord || !invoiceRecord) throw new Error("The billing records are not served.");
      // The refusals, from the rows (and below from the keys), with their messages.
      const refusals = async () => {
        resetIntakeRateLimits();
        expect((await one(adminToken, edit(entryRecord, { values: { name: "Umgangen" } }))).conflict).toBe("Edit this entry in the firm timesheet.");
        expect((await one(adminToken, edit(invoiceRecord, { values: { name: "Umgangen" } }))).conflict).toBe("Issued invoices are backed by signed billing revisions.");
      };
      await refusals();

      const moved = async () => (await owner("SELECT data FROM back_office_time_states WHERE org_id = $1 AND id = $2", [orgId, SEQUENCE_ID]))[0]?.data;
      // Moved (nothing to move at the first sync): windows read by the rows.
      expect(await moved()).toEqual({ moved: true });
      // A window: the full answer's entries in it and its invoices issued in it for its matters.
      const windows = async () => {
        const issued = full.invoices[0].issuedAt.slice(0, 10);
        for (const [query, window, keep, keepInvoice] of [
          [`?from=2026-03-02&to=2026-03-04`, { from: "2026-03-02", to: "2026-03-04" }, (e: Sheet["entries"][number]) => e.date >= "2026-03-02" && e.date <= "2026-03-04", () => false],
          [`?matterIds=${matter.id}&workerIds=${admin}`, { matterIds: [matter.id], workerIds: [admin] }, (e: Sheet["entries"][number]) => e.matterId === matter.id && e.workerId === admin, () => true],
          [`?from=${issued}&matterIds=${other.id},${matter.id}`, { from: issued, matterIds: [other.id, matter.id] }, (e: Sheet["entries"][number]) => e.date >= issued, () => true],
        ] as const) {
          const answer = await sheet(adminToken, query);
          expect(answer).toEqual({ ...full, entries: full.entries.filter(keep), invoices: full.invoices.filter(keepInvoice), canInvoice: answer.canInvoice, window });
          expect(answer.canInvoice).toBe(full.entries.filter(keep).some((entry) => entry.status === "confirmed"));
        }
        await sheet(adminToken, "?from=März", undefined, 400);
        await sheet(adminToken, "?workerIds=", undefined, 400);
        // A window that ends before it starts.
        await sheet(adminToken, "?from=2026-03-05&to=2026-03-01", undefined, 400);
      };
      await windows();

      // The record query decides the moved time entries on the index and the rows: none parsed.
      const decided = await queried(adminToken);
      expect(decided.page.records.map((row: { id: string }) => row.id).sort()).toEqual(entries.map((entry) => entry.id).sort());
      expect(decided.parsed).toBe(0);

      // The layout before this migration: the keys in the records, no rows, the old sequence record at 7.
      await withServiceDatabase("test", () => withBackOfficeRevisions({ orgId, userId: admin }, "test.legacy", async (tx) => {
        await tx.execute(sql`UPDATE back_office_records r SET data = r.data || t.data FROM back_office_time_states t WHERE r.org_id = ${orgId} AND t.org_id = r.org_id AND t.id = r.id`);
        await tx.execute(sql`DELETE FROM back_office_time_states WHERE org_id = ${orgId}`);
        const sequence = BackOfficeRecordSchema.parse({ id: SEQUENCE_ID, objectId: invoiceSequenceObject, values: { number: 7 }, revision: 1, schemaRevision: model.revision,
          ownerId: admin, access: "members", members: [], archivedAt: null, createdAt: now, updatedAt: now });
        await tx.insert(backOfficeRecords).values({ orgId, id: SEQUENCE_ID, objectId: invoiceSequenceObject, data: sequence, revision: 1, seq: 1 });
      }));
      expect(await keyed()).toBe(10);
      expect(await moved()).toBeUndefined();
      expect(await sheet(adminToken)).toEqual(full);
      expect(await sheet(memberToken)).toEqual(memberFull);
      await windows();
      const undecided = await queried(adminToken);
      expect(undecided.page).toEqual(decided.page);
      expect(undecided.parsed).toBeGreaterThanOrEqual(entries.length);

      // Moved two records a sync; each step answers the same, and a move cut off resumes.
      const limits = { ...BACKFILL };
      Object.assign(BACKFILL, { batch: 2, ms: 0 });
      try {
        const left = [await keyed()];
        while (left[left.length - 1] > 0) {
          await sync(adminToken);
          left.push(await keyed());
          expect(await sheet(adminToken)).toEqual(full);
          expect(await sheet(memberToken)).toEqual(memberFull);
          await refusals();
        }
        // One batch a sync (the refusals' two syncs move two more each).
        expect(left).toEqual([10, 8, 2, 0]);
      } finally {
        Object.assign(BACKFILL, limits);
      }
      await sync(adminToken);
      expect(await moved()).toEqual({ moved: true });
      await windows();
      expect(await queried(adminToken)).toEqual(decided);

      // Concurrent invoices: the next numbers after the old sequence record's, each once.
      const open = (await sheet(adminToken)).entries.filter((entry) => entry.status === "confirmed" && entry.matterId === matter.id && entry.workerId === admin);
      expect(open.length).toBeGreaterThanOrEqual(3);
      resetIntakeRateLimits();
      const issued = await Promise.all(open.slice(0, 3).map(async (entry) => {
        const response = await call("POST", "/api/back-office/timesheet", adminToken, invoice(entry));
        expect(response.status, await response.clone().text()).toBe(200);
      }));
      expect(issued).toHaveLength(3);
      expect((await sheet(adminToken)).invoices.map((item) => item.number).sort((a, b) => a - b)).toEqual([1, 8, 9, 10]);
      // Two writers of the same number at once: the unique index keeps one.
      const duplicate = (id: string) => ownerTransaction(async (client) => {
        await client.query("SET LOCAL session_replication_role = replica");
        await client.query("INSERT INTO back_office_time_states (org_id, id, kind, record_id, number, data, revision) VALUES ($1, $2, 'invoice', $2, 4242, '{}', 1)", [orgId, id]);
      });
      const [a, b] = [randomUUID(), randomUUID()];
      const raced = await Promise.allSettled([duplicate(a), duplicate(b)]);
      expect(raced.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      expect(raced.flatMap((result) => result.status === "rejected" ? [result.reason.code] : [])).toEqual(["23505"]);
      await ownerTransaction(async (client) => {
        await client.query("SET LOCAL session_replication_role = replica");
        await client.query("DELETE FROM back_office_time_states WHERE org_id = $1 AND id = ANY($2::uuid[])", [orgId, [a, b]]);
      });
    }, 300_000);

    it("shows a time entry's old version only to those who read its project then: by its key before the move, by its signed time state during and after it, never when that is unknown", async () => {
      await ensureConnected();
      await pollOnce();
      const [adminToken, memberToken] = await Promise.all([token(admin), token(member)]);
      await sync(memberToken);
      const scope = { documents: true, notes: true, tasks: false, recordings: false, metadata: true };
      const [a, b] = [randomUUID(), randomUUID()];
      for (const [id, access, members] of [[a, "members", [{ userId: member, role: "viewer" }]], [b, "org", []]] as const) {
        const response = await call("POST", "/api/projects", adminToken, { id, name: `Projekt ${id.slice(0, 4)}`, scope, access, members });
        expect(response.status, await response.clone().text()).toBe(201);
      }
      const client = await saved(adminToken, create("clients", { name: "Mandantin Verlauf" }));
      const matter = await saved(adminToken, create("matters", { name: "Akte Verlauf", clients: [client.id] }));
      for (const projectId of [a, b]) await saved(adminToken, create("projectLinks", { name: "Verknüpfung", projectId, matter: matter.id }));
      await sheet(adminToken, "", { type: "policy", policy: { scope: "firm", targetId: "firm", revision: 0, effectiveFrom: "2026-01-01", currency: "EUR", hourlyRate: 300 } });
      const draft = (projectId: string, narrative: string) => ({ date: "2026-04-01", matterId: matter.id, clientId: client.id, projectId, activity: "TEL",
        narrative, workedMinutes: 10, billableMinutes: 10, billable: true });
      const record = async (projectId: string, narrative: string) => {
        const state = await sheet(memberToken, "", { type: "create", requestId: randomUUID(), entry: draft(projectId, narrative) });
        const entry = state.entries.find((item) => item.narrative === narrative);
        if (!entry) throw new Error("The entry is not served to its writer.");
        return (await sheet(memberToken, "", { type: "submit", entries: [{ id: entry.id, revision: entry.revision }] })).entries.find((item) => item.id === entry.id) ?? entry;
      };
      const signed = (action: string, statement: ReturnType<typeof sql>) =>
        withServiceDatabase("test", () => withBackOfficeRevisions({ orgId, userId: member }, action, async (tx) => { await tx.execute(statement); }));
      // Written as LegalWork did before the move (the billing state in the record's keys), each edited once more so.
      const moving = await record(a, "Auf A, dann B"), staying = await record(b, "Immer auf B");
      await signed("test.legacy", sql`UPDATE back_office_records r SET data = r.data || t.data FROM back_office_time_states t WHERE r.org_id = ${orgId} AND t.org_id = r.org_id AND t.id = r.id`);
      await signed("test.legacy", sql`DELETE FROM back_office_time_states WHERE org_id = ${orgId}`);
      await signed("timesheet.update", sql`UPDATE back_office_records SET revision = revision + 1, data = jsonb_set(jsonb_set(jsonb_set(data, '{revision}', to_jsonb(revision + 1)),
        '{timesheet,entry,revision}', to_jsonb(revision + 1)), '{values,name}', '"Vor dem Umzug bearbeitet"') WHERE org_id = ${orgId} AND id = ANY(${sql.param([moving.id, staying.id])}::uuid[])`);
      expect(await keyed()).toBeGreaterThan(0);
      // The move (during), then edits after it: the entry goes from project A to B.
      await sync(memberToken);
      expect(await keyed()).toBe(0);
      const current = (await sheet(memberToken)).entries;
      const now = (id: string) => current.find((entry) => entry.id === id) ?? moving;
      await sheet(memberToken, "", { type: "update", id: moving.id, revision: now(moving.id).revision, entry: draft(b, "Auf A, dann B") });
      await sheet(memberToken, "", { type: "update", id: staying.id, revision: now(staying.id).revision, entry: draft(b, "Immer auf B, bearbeitet") });
      // A write that leaves the time state (its revision past the state's): the project stays the state's.
      const unknown = await record(b, "Ohne Stand");
      await signed("test.unknown", sql`UPDATE back_office_records SET revision = revision + 1, data = jsonb_set(jsonb_set(data, '{revision}', to_jsonb(revision + 1)),
        '{values,name}', '"Ohne signierten Stand"') WHERE org_id = ${orgId} AND id = ${unknown.id}`);
      // Signed states that disagree at one revision (the project changed, the revision not): that version's project is unknown.
      const c = randomUUID();
      const made = await call("POST", "/api/projects", adminToken, { id: c, name: "Projekt C", scope, access: "org", members: [] });
      expect(made.status, await made.clone().text()).toBe(201);
      const disputed = await record(b, "Strittig");
      await signed("test.disputed", sql`UPDATE back_office_time_states SET project_id = ${c} WHERE org_id = ${orgId} AND id = ${disputed.id}`);
      const later = (await sheet(memberToken)).entries.find((entry) => entry.id === disputed.id) ?? disputed;
      await sheet(memberToken, "", { type: "update", id: disputed.id, revision: later.revision, entry: draft(b, "Strittig, bearbeitet") });

      type Side = { revision: number; values: { name?: string } } | null;
      type Item = { eventId: string; before: Side; after: Side };
      const history = async (bearer: string, id: string) => {
        resetIntakeRateLimits();
        const read = async (query: string) => {
          const response = await call("GET", `/api/back-office/history?type=record&id=${id}${query}`, bearer);
          expect(response.status, await response.clone().text()).toBe(200);
          return response.json();
        };
        const items: Item[] = (await read("")).items, versioned: (Item & { source: string })[] = (await read("&plainVersions=true")).items;
        const exported: Item[] = (await read("&export=true")).body.items;
        // Both shapes and the export answer the same.
        expect(versioned.map(({ source, ...item }) => (expect(source).toBe("signed"), item))).toEqual(items);
        expect(exported.map(({ eventId, before, after }) => ({ eventId, before, after }))).toEqual(items.map(({ eventId, before, after }) => ({ eventId, before, after })));
        return { items, revisions: [...new Set(items.flatMap((item) => [item.before, item.after]).flatMap((side) => side ? [side.revision] : []))].sort((x, y) => x - y) };
      };
      const records = async (id: string) => (await owner<{ n: number }>(`SELECT count(*)::int AS n FROM back_office_revision_entries WHERE org_id = $1
        AND proof->>'entityKey' = $2`, [orgId, backOfficeAuditEntityKey(orgId, "record", id)]))[0].n;

      // Reading A, every version: those with keys (1, 2), the move's (2) and after it (3).
      const all = await history(memberToken, moving.id);
      expect(all.revisions).toEqual([1, 2, 3]);
      expect(all.items).toHaveLength(await records(moving.id));
      // No longer reading A: its versions under A are gone, the one under B stays.
      await owner("DELETE FROM project_members WHERE project_id = $1 AND user_id = $2", [a, member]);
      const hidden = await history(memberToken, moving.id);
      expect(hidden.revisions).toEqual([3]);
      expect(hidden.items).toEqual([expect.objectContaining({ before: null, after: expect.objectContaining({ revision: 3 }) })]);
      // Reading A again: all of them again.
      await owner("INSERT INTO project_members (project_id, user_id, role) VALUES ($1, $2, 'viewer')", [a, member]);
      expect(await history(memberToken, moving.id)).toEqual(all);
      await owner("DELETE FROM project_members WHERE project_id = $1 AND user_id = $2", [a, member]);

      // An entry that never changed project: every version, as signed, whether its project came from its key or its time state.
      const kept = await history(memberToken, staying.id);
      expect(kept.revisions).toEqual([1, 2, 3]);
      expect(kept.items).toHaveLength(await records(staying.id));
      expect(kept.items.slice(0, -1).every((item) => item.before !== null && item.after !== null)).toBe(true);

      // The version past its time state is read under the state's project (B): shown.
      const unknowns = await history(memberToken, unknown.id);
      expect(unknowns.revisions).toEqual([1, 2]);
      expect(unknowns.items[0]).toMatchObject({ before: expect.objectContaining({ revision: 1 }), after: expect.objectContaining({ revision: 2 }) });
      // The disputed version is shown to nobody; the one after it, under its own state, is.
      const disputes = await history(memberToken, disputed.id);
      expect(disputes.revisions).toEqual([2]);
      expect(disputes.items).toEqual([expect.objectContaining({ before: null, after: expect.objectContaining({ revision: 2 }) })]);

      // "Apply to existing" on time entries: each record's revision goes past its state's; its new version is shown, under its project then.
      await sync(adminToken);
      const object = model.objects.find((item) => item.id === "timeEntries");
      if (!object) throw new Error("The model has no time entries.");
      resetIntakeRateLimits();
      const applied = await call("POST", "/api/back-office/access-rule", adminToken, { objectId: "timeEntries", rule: object.accessRule ?? { newRecords: "everyone" }, apply: true });
      expect(applied.status, await applied.clone().text()).toBe(200);
      expect(await owner("SELECT r.revision AS record, t.revision AS state FROM back_office_records r JOIN back_office_time_states t ON t.org_id = r.org_id AND t.id = r.id WHERE r.org_id = $1 AND r.id = $2",
        [orgId, staying.id])).toEqual([{ record: 4, state: 3 }]);
      const shared = await history(memberToken, staying.id);
      expect(shared.revisions).toEqual([1, 2, 3, 4]);
      expect(shared.items[0]).toMatchObject({ before: expect.objectContaining({ revision: 3 }), after: expect.objectContaining({ revision: 4 }) });
      expect(shared.items.slice(1)).toEqual(kept.items);
      // The moved entry's new version is under B (shown); its versions under A stay hidden.
      expect((await history(memberToken, moving.id)).revisions).toEqual([3, 4]);
    }, 300_000);

    it("answers a window of bookings on any date (groupIds, proposalDigests): by the keys the caller is shown, never an entry it may not see, as LegalWork's local timesheet", async () => {
      await ensureConnected();
      await pollOnce();
      const [adminToken, memberToken] = await Promise.all([token(admin), token(member)]);
      await sync(adminToken);
      const scope = { documents: true, notes: true, tasks: false, recordings: false, metadata: true };
      const [open, hidden] = [randomUUID(), randomUUID()];
      for (const [id, access] of [[open, "org"], [hidden, "members"]] as const) {
        const response = await call("POST", "/api/projects", adminToken, { id, name: `Projekt ${id.slice(0, 4)}`, scope, access, members: [] });
        expect(response.status, await response.clone().text()).toBe(201);
      }
      const client = await saved(adminToken, create("clients", { name: "Mandantin Buchung" }));
      const matter = await saved(adminToken, create("matters", { name: "Akte Buchung", clients: [client.id] }));
      for (const projectId of [open, hidden]) await saved(adminToken, create("projectLinks", { name: "Verknüpfung", projectId, matter: matter.id }));
      // The admin reviews what others submit: it reads the member's submitted entries, digests and all.
      await sheet(adminToken, "", { type: "policy", policy: { scope: "firm", targetId: "firm", revision: 0, effectiveFrom: "2025-01-01", currency: "EUR", hourlyRate: 300, reviewerId: admin } });
      const entry = (date: string) => ({ date, clientId: client.id, matterId: matter.id, projectId: open, activity: "RES", narrative: "Gebucht " + date,
        workedMinutes: 17, billable: true, billableMinutes: 20 });
      const book = async (bearer: string, requestId: string, date: string, proposalDigest?: string) => {
        const state = await sheet(bearer, "", { type: "create", requestId, entry: entry(date), ...proposalDigest ? { source: "suggestion", proposalDigest } : {} });
        const made = state.entries.find((item) => item.groupId === requestId);
        if (!made) throw new Error("The entry is not served to its writer.");
        return made;
      };
      // As LegalWork's test (apps/server timesheet-window.test.ts): a suggestion of 10 March booked on 5 March, a booking, entries not asked for.
      const proposal = randomUUID(), digest = "a".repeat(64), group = randomUUID(), theirs = randomUUID(), unreadable = randomUUID();
      await book(adminToken, proposal, "2026-03-05", digest);
      await book(adminToken, group, "2026-04-01");
      for (let day = 1; day <= 20; day++) await book(adminToken, randomUUID(), new Date(Date.UTC(2025, 0, day)).toISOString().slice(0, 10));
      // An invoice of the firm, which no window of bookings answers.
      const billed = await book(adminToken, randomUUID(), "2025-02-01");
      resetIntakeRateLimits();
      const issued = await call("POST", "/api/back-office/timesheet", adminToken, { type: "createInvoice", requestId: randomUUID(), invoice: {
        matterId: matter.id, clientId: client.id, period: { from: billed.date, to: billed.date }, entries: [{ id: billed.id, revision: billed.revision }],
        adjustmentVersions: [], wording: [], pricing: { mode: "hourly" } } });
      expect(issued.status, await issued.clone().text()).toBe(200);
      // The member's own suggestion under the same digest, submitted to the admin, and a booking in a project the member can no longer read.
      const suggested = await book(memberToken, theirs, "2026-03-06", digest);
      await sheet(memberToken, "", { type: "submit", entries: [{ id: suggested.id, revision: suggested.revision }] });
      const lost = await book(memberToken, unreadable, "2026-03-07");
      await withServiceDatabase("test", () => withBackOfficeRevisions({ orgId, userId: admin }, "test.hidden", async (tx) => {
        await tx.execute(sql`UPDATE back_office_time_states SET project_id = ${hidden}, data = jsonb_set(data, '{timesheet,entry,projectId}', to_jsonb(${hidden}::text))
          WHERE org_id = ${orgId} AND id = ${lost.id}`);
      }));
      const adminFull = await sheet(adminToken), memberFull = await sheet(memberToken);
      expect(adminFull.entries.some((item) => item.id === suggested.id)).toBe(true);
      expect(adminFull.invoices).toHaveLength(1);
      expect(memberFull.entries.some((item) => item.id === lost.id)).toBe(false);

      /** The whole answer cut entry by entry as LegalWork's inTimesheetWindow (packages/types), by the keys as answered to this caller. */
      const local = (state: Sheet, window: { [key: string]: string[] }) => ({ ...state, window, invoices: [], entries: state.entries.filter((item) =>
        (!window.workerIds || window.workerIds.includes(item.workerId)) && (!!item.groupId && !!window.groupIds?.includes(item.groupId) ||
          !!item.proposalDigest && !!window.proposalDigests?.includes(item.proposalDigest))) });
      const query = (window: { [key: string]: string[] }) => "?" + new URLSearchParams(Object.entries(window).map(([key, value]) => [key, value.join(",")]));
      const windows: { [key: string]: string[] }[] = [
        { groupIds: [proposal, group, randomUUID()] },
        { proposalDigests: [digest, "b".repeat(64)] },
        { groupIds: [group], proposalDigests: [digest] },
        { groupIds: [group], workerIds: [member] },
        { groupIds: [theirs, unreadable] },
        { proposalDigests: [digest], groupIds: [theirs] },
      ];
      for (const [bearer, full] of [[adminToken, adminFull], [memberToken, memberFull]] as const)
        for (const window of windows) {
          const answer = await sheet(bearer, query(window));
          expect(answer).toEqual({ ...local(full, window), canInvoice: answer.canInvoice });
        }
      const ids = async (bearer: string, window: { [key: string]: string[] }) => (await sheet(bearer, query(window))).entries.map((item) => item.date).sort();
      // Alone and together, on any date.
      expect(await ids(adminToken, { groupIds: [proposal, group] })).toEqual(["2026-03-05", "2026-04-01"]);
      // The member's entry, which the admin reads as its reviewer without its keys, is not found by them; the admin's is not the member's to see.
      expect(adminFull.entries.find((item) => item.id === suggested.id)).not.toHaveProperty("groupId");
      expect(await ids(adminToken, { proposalDigests: [digest] })).toEqual(["2026-03-05"]);
      expect(await ids(adminToken, { groupIds: [group], proposalDigests: [digest] })).toEqual(["2026-03-05", "2026-04-01"]);
      expect(await ids(adminToken, { groupIds: [theirs] })).toEqual([]);
      expect(await ids(memberToken, { proposalDigests: [digest] })).toEqual(["2026-03-06"]);
      // Never an entry the whole answer would not show.
      expect(await ids(memberToken, { groupIds: [unreadable, theirs] })).toEqual(["2026-03-06"]);
      // With dates, all of it together.
      expect(await ids(adminToken, { groupIds: [proposal, group], from: ["2026-03-01"], to: ["2026-03-31"] })).toEqual(["2026-03-05"]);
      // A window of dates still answers its invoices.
      const day = adminFull.invoices[0].issuedAt.slice(0, 10);
      expect((await sheet(adminToken, `?from=${day}&to=${day}`)).invoices).toEqual(adminFull.invoices);
      // A part given twice is refused, not cut to its first.
      for (const twice of [`groupIds=${group}&groupIds=${proposal}`, `proposalDigests=${digest}&proposalDigests=${"b".repeat(64)}`, `workerIds=${admin}&workerIds=${member}`,
        `matterIds=${matter.id}&matterIds=${matter.id}`, "from=2026-03-01&from=2026-03-02", "to=2026-03-01&to=2026-03-02"])
        expect((await sheet(adminToken, `?${twice}`, undefined, 400)) as unknown).toEqual({ code: "invalid_request", message: "Check the timesheet operation and the entry revisions." });
      // More than 100, a malformed digest, an empty list: the existing 400.
      for (const bad of [`?groupIds=${Array.from({ length: 101 }, () => randomUUID()).join(",")}`, `?proposalDigests=${"a".repeat(63)}`,
        `?proposalDigests=${"A".repeat(64)}`, `?proposalDigests=${Array.from({ length: 101 }, (_, i) => i.toString(16).padStart(64, "0")).join(",")}`, "?groupIds="])
        expect((await sheet(adminToken, bad, undefined, 400)) as unknown).toEqual({ code: "invalid_request", message: "Check the timesheet operation and the entry revisions." });
      // From the indexes of the time states, not a scan of the firm's entries: planned over 2000 more of them, then removed.
      const plans: string[] = [];
      const signed = (action: string, statement: ReturnType<typeof sql>) =>
        withServiceDatabase("test", () => withBackOfficeRevisions({ orgId, userId: admin }, action, async (tx) => { await tx.execute(statement); }));
      await signed("test.plan", sql`INSERT INTO back_office_records (org_id, id, object_id, data, revision, seq)
        SELECT ${orgId}, gen_random_uuid(), 'timeEntries', ${JSON.stringify(create("timeEntries", { name: "Plan" }).data)}::jsonb, 1, 1 FROM generate_series(1, 2000)`);
      await signed("test.plan", sql`INSERT INTO back_office_time_states (org_id, id, kind, record_id, data, revision)
        SELECT org_id, id, 'entry', id, jsonb_build_object('timesheet', jsonb_build_object('entry', jsonb_build_object('groupId', gen_random_uuid()::text,
          'proposalDigest', md5(id::text) || md5(id::text)))), 1 FROM back_office_records WHERE org_id = ${orgId} AND data #>> '{values,name}' = 'Plan'`);
      await owner("ANALYZE back_office_time_states");
      // Each condition of windowRows' bookings is an index condition (an OR of them a BitmapOr).
      for (const [path, values] of [["{timesheet,entry,groupId}", [group]], ["{timesheet,entry,proposalDigest}", [digest]]] as const)
        plans.push((await owner<{ "QUERY PLAN": string }>(`EXPLAIN SELECT t.id FROM back_office_time_states t WHERE t.org_id = $1 AND t.kind = 'entry'
          AND t.data #>> '${path}' = ANY($2::text[])`, [orgId, values])).map((row) => row["QUERY PLAN"]).join("\n"));
      await signed("test.plan", sql`DELETE FROM back_office_records WHERE org_id = ${orgId} AND data #>> '{values,name}' = 'Plan'`);
      expect(plans[0]).toMatch(/Index Scan using back_office_time_states_group[^]*Index Cond: .*groupId/);
      expect(plans[1]).toMatch(/Index Scan using back_office_time_states_proposal[^]*Index Cond: .*proposalDigest/);
      expect(await ids(adminToken, { groupIds: [proposal, group] })).toEqual(["2026-03-05", "2026-04-01"]);
      // The invoice rows are not read: with the invoice's state unreadable, a window of bookings answers as before, one of dates fails.
      await signed("test.unreadable", sql`UPDATE back_office_time_states SET data = jsonb_set(data, '{issuedInvoice}', '"unlesbar"') WHERE org_id = ${orgId} AND kind = 'invoice'`);
      expect(await sheet(adminToken, query({ groupIds: [proposal, group] }))).toEqual({ ...local(adminFull, { groupIds: [proposal, group] }), canInvoice: expect.any(Boolean) });
      await sheet(adminToken, `?from=${day}&to=${day}`, undefined, 400);
    }, 300_000);

    describe("invoice numbers as the timesheet always counted them", () => {
      /** The old timesheet's reading of one invoice's number (1eb474c0b, timesheet.ts issueInvoice). */
      const before = (value: unknown) => {
        const text = (typeof value === "string" ? value : "").trim();
        if (!/^\d+$/.test(text)) return "ignored";
        const number = Number(text);
        return !Number.isSafeInteger(number) || number < 1 ? "invalid" : number;
      };
      /** A number of `length` random digits: too long for an index row (54000), as no repetition compresses it. */
      const digits = (length: number) => "1" + Array.from(randomBytes(length - 1), (byte) => byte % 10).join("");
      const odd: unknown[] = ["50", " 50", "50 ", "\t50", "50\n", "\n90\n", "\r\n7\r\n", "\u00a050\u00a0", "\u2003\u20286\ufeff", "\u180e5", "\u200b5",
        "007", "0", "000", "1", "123456789012345", "1234567890123456", "12345678901234567", String(Number.MAX_SAFE_INTEGER), "9007199254740992", "9007199254740993",
        "99999999999999999999999", "", " ", "+5", "-5", "5.0", "5,0", "1e3", "0x10", "\u0661\u0662", "\uff11\uff12", "5 5", 50, null, true, ["5"],
        // Long ones (the value schema takes strings up to 16000 characters), and the edge of the safe integers.
        digits(6000), digits(16000), "1".repeat(6000), "0".repeat(16000), "0".repeat(15999) + "7", ` ${"0".repeat(9000)}12 `, "9007199254740990", "09007199254740991", "0009007199254740992"];
      /** The firm's counts by number, and a fresh recount of its invoices: always equal. */
      const counts = async () => {
        const counted = await owner<{ number: string; invoices: number }>("SELECT number::text, invoices FROM back_office_invoice_numbers WHERE org_id = $1 ORDER BY number", [orgId]);
        const recount = await owner<{ number: string; invoices: number }>(`SELECT n::text AS number, count(*)::int AS invoices FROM (SELECT back_office_invoice_number(data) AS n FROM back_office_records
          WHERE org_id = $1 AND object_id = 'invoices') s WHERE n IS NOT NULL GROUP BY n ORDER BY 1`, [orgId]);
        expect(counted).toEqual(recount);
        return counted;
      };

      it("reads each odd number as the old timesheet did (back_office_invoice_number)", async () => {
        const rows = await owner<{ value: string | null }>(`SELECT back_office_invoice_number(jsonb_build_object('values', jsonb_build_object('invoiceNumber', v)))::text AS value
          FROM jsonb_array_elements($1::jsonb) WITH ORDINALITY AS a(v, i) ORDER BY i`, [JSON.stringify(odd)]);
        const now = rows.map(({ value }) => value === null ? "ignored" : BigInt(value) < 1n || BigInt(value) > BigInt(Number.MAX_SAFE_INTEGER) ? "invalid" : Number(value));
        expect(now).toEqual(odd.map(before));
      });

      it("counts an invoice written with each of them, changed from one to the next and deleted, without failing the write (back_office_invoice_numbered)", async () => {
        await ensureConnected();
        await pollOnce();
        const [first, second] = [randomUUID(), randomUUID()];
        const write = (id: string, value: unknown) => withServiceDatabase("test", () => withBackOfficeRevisions({ orgId, userId: admin }, "test.odd", async (tx) => {
          const data = JSON.stringify({ ...create("invoices", { name: "Ungerade", invoiceNumber: "x" }).data, id });
          await tx.execute(sql`INSERT INTO back_office_records (org_id, id, object_id, data, revision, seq) VALUES (${orgId}, ${id}, 'invoices', ${data}::jsonb, 1, 1)
            ON CONFLICT (org_id, id) DO UPDATE SET data = jsonb_set(back_office_records.data, '{values,invoiceNumber}', ${JSON.stringify(value)}::jsonb), revision = back_office_records.revision + 1`);
        }));
        await sync(await token(admin));
        await write(first, "x");
        await write(second, digits(6000));
        for (const value of [...odd, ...odd.slice().reverse()]) {
          await write(first, value);
          await counts();
        }
        await withServiceDatabase("test", () => withBackOfficeRevisions({ orgId, userId: admin }, "test.odd", async (tx) => {
          await tx.execute(sql`DELETE FROM back_office_records WHERE org_id = ${orgId} AND id IN (${first}, ${second})`);
        }));
        expect(await counts()).toEqual([]);
      }, 300_000);

      it("refuses to issue while numbers are shared, out of range or used up, as before, and counts every way an invoice is written", async () => {
        await ensureConnected();
        await pollOnce();
        const adminToken = await token(admin);
        await sync(adminToken);
        const client = await saved(adminToken, create("clients", { name: "Mandantin Nummern" }));
        const matter = await saved(adminToken, create("matters", { name: "Akte Nummern", clients: [client.id] }));
        await sheet(adminToken, "", { type: "policy", policy: { scope: "firm", targetId: "firm", revision: 0, effectiveFrom: "2026-01-01", currency: "EUR", hourlyRate: 300 } });
        let day = 0;
        const issue = async () => {
          const date = `2026-05-${String(++day).padStart(2, "0")}`;
          const created = await sheet(adminToken, "", { type: "create", requestId: randomUUID(), entry: { date, matterId: matter.id, clientId: client.id, activity: "TEL",
            narrative: `Nummer ${date}`, workedMinutes: 10, billableMinutes: 10, billable: true } });
          const entry = created.entries.find((item) => item.date === date);
          if (!entry) throw new Error("The entry is not served to its writer.");
          resetIntakeRateLimits();
          const response = await call("POST", "/api/back-office/timesheet", adminToken, { type: "createInvoice", requestId: randomUUID(), invoice: {
            matterId: matter.id, clientId: client.id, period: { from: date, to: date }, entries: [{ id: entry.id, revision: entry.revision }],
            adjustmentVersions: [], wording: [], pricing: { mode: "hourly" } } });
          const body = await response.json();
          return response.status === 200 ? Math.max(...body.invoices.map((item: { number: number }) => item.number)) : `${response.status} ${body.message}`;
        };
        const reconcile = "409 Reconcile duplicate or invalid numeric invoice numbers before issuing.", exhausted = "409 The invoice sequence is exhausted.";
        // As an older desktop writes them: any record of `invoices`.
        const manual = async (invoiceNumber: string) => saved(adminToken, create("invoices", { name: `Manuell ${invoiceNumber}`, invoiceNumber }));
        const remove = (id: string) => withServiceDatabase("test", () => withBackOfficeRevisions({ orgId, userId: admin }, "test.remove", async (tx) => {
          await tx.execute(sql`DELETE FROM back_office_records WHERE org_id = ${orgId} AND id = ${id}`);
        }));

        expect(await issue()).toBe(1);
        // Two with one number (record sync, protocol 1): stored, and issuing waits until they differ.
        const fifty = await manual("50"), other = await manual("50");
        expect(await issue()).toBe(reconcile);
        await saved(adminToken, edit(other, { values: { invoiceNumber: "51" } }));
        expect(await issue()).toBe(52);
        // One with a number the firm issued; one with 0; one past the safe integers.
        for (const value of ["52", "0", "9007199254740992"]) {
          const invoice = await manual(value);
          expect(await issue()).toBe(reconcile);
          await remove(invoice.id);
        }
        // Spaces and line ends as JavaScript trims them; the highest number at the edge of the safe integers.
        await manual("90\n");
        expect(await issue()).toBe(91);
        const top = await manual(` ${Number.MAX_SAFE_INTEGER}\u00a0`);
        expect(await issue()).toBe(exhausted);
        await remove(top.id);
        // A number below the firm's last one, not issued: the next is after the last.
        await manual("60");
        expect(await issue()).toBe(92);
        // Archived or not, deleted or renamed, as the trigger keeps them: the counts are those of the records.
        await saved(adminToken, edit(fifty, { values: { invoiceNumber: "x" } }));
        expect((await counts()).map((row) => row.number)).toEqual(["1", "51", "52", "60", "90", "91", "92"]);
        // Thousands of digits (record sync): stored and counted as one invalid number, through every change.
        let long = await manual(digits(6000));
        expect(await issue()).toBe(reconcile);
        const changes: [Parameters<typeof edit>[1], string[], boolean][] = [[{ values: { invoiceNumber: digits(16000) } }, [], true],
          [{ archivedAt: now }, ["archive"], true], [{ archivedAt: null }, ["archive"], true], [{ values: { invoiceNumber: "93" } }, [], false],
          [{ values: { invoiceNumber: digits(16000) } }, [], true]];
        for (const [change, metadata, invalid] of changes) {
          long = await saved(adminToken, edit(long, change, metadata));
          expect((await counts()).some((row) => row.number === "0")).toBe(invalid);
        }
        // Present before the firm's counts are first made (the layout before this migration): counted, not failed.
        const unseed = () => withServiceDatabase("test", () => withBackOfficeRevisions({ orgId, userId: admin }, "test.unseed", async (tx) => {
          await tx.execute(sql`DELETE FROM back_office_time_states WHERE org_id = ${orgId} AND id = ${SEQUENCE_ID}`);
          await tx.execute(sql`DELETE FROM back_office_invoice_numbers WHERE org_id = ${orgId}`);
        }));
        await unseed();
        expect(await issue()).toBe(reconcile);
        // The refused issue made them in its transaction, undone with it; the move (sync) makes them for good.
        await sync(adminToken);
        expect((await counts()).some((row) => row.number === "0")).toBe(true);
        await remove(long.id);
        expect(await counts()).not.toContainEqual(expect.objectContaining({ number: "0" }));
        // Just past the safe integers is invalid; just below them is the last number the firm can issue.
        const past = await manual("9007199254740992");
        await unseed();
        expect(await issue()).toBe(reconcile);
        await remove(past.id);
        await manual("9007199254740990");
        expect(await issue()).toBe(Number.MAX_SAFE_INTEGER);
        expect(await issue()).toBe(exhausted);
        await counts();
      }, 300_000);

      it("reads the old sequence record's number as the timesheet did (Number(number ?? 0)), before the firm's sequence row is made", async () => {
        await ensureConnected();
        await pollOnce();
        const adminToken = await token(admin);
        await sync(adminToken);
        const client = await saved(adminToken, create("clients", { name: "Mandantin Folge" }));
        const matter = await saved(adminToken, create("matters", { name: "Akte Folge", clients: [client.id] }));
        await sheet(adminToken, "", { type: "policy", policy: { scope: "firm", targetId: "firm", revision: 0, effectiveFrom: "2026-01-01", currency: "EUR", hourlyRate: 300 } });
        let day = 0;
        const issue = async () => {
          const date = new Date(Date.UTC(2026, 0, ++day)).toISOString().slice(0, 10);
          const created = await sheet(adminToken, "", { type: "create", requestId: randomUUID(), entry: { date, matterId: matter.id, clientId: client.id, activity: "TEL",
            narrative: `Folge ${date}`, workedMinutes: 10, billableMinutes: 10, billable: true } });
          const entry = created.entries.find((item) => item.date === date);
          if (!entry) throw new Error("The entry is not served to its writer.");
          resetIntakeRateLimits();
          const response = await call("POST", "/api/back-office/timesheet", adminToken, { type: "createInvoice", requestId: randomUUID(), invoice: {
            matterId: matter.id, clientId: client.id, period: { from: date, to: date }, entries: [{ id: entry.id, revision: entry.revision }],
            adjustmentVersions: [], wording: [], pricing: { mode: "hourly" } } });
          const body = await response.json();
          return response.status === 200 ? Math.max(...body.invoices.map((item: { number: number }) => item.number)) : `${response.status} ${body.message}`;
        };
        const exhausted = "409 The invoice sequence is exhausted.";
        // The layout before this migration: no sequence row, the old sequence record with `values` (none: no record).
        const layout = (values?: Record["values"]) => withServiceDatabase("test", () => withBackOfficeRevisions({ orgId, userId: admin }, "test.sequence", async (tx) => {
          await tx.execute(sql`DELETE FROM back_office_time_states WHERE org_id = ${orgId} AND id = ${SEQUENCE_ID}`);
          await tx.execute(sql`DELETE FROM back_office_records WHERE org_id = ${orgId} AND id = ${SEQUENCE_ID}`);
          if (!values) return;
          const sequence = BackOfficeRecordSchema.parse({ id: SEQUENCE_ID, objectId: invoiceSequenceObject, values, revision: 1, schemaRevision: model.revision,
            ownerId: admin, access: "members", members: [], archivedAt: null, createdAt: now, updatedAt: now });
          await tx.insert(backOfficeRecords).values({ orgId, id: SEQUENCE_ID, objectId: invoiceSequenceObject, data: sequence, revision: 1, seq: 1 });
        }));
        // The old timesheet's next number (1eb474c0b, timesheet.ts issueInvoice), after the firm's highest.
        let high = await issue();
        expect(high).toBe(1);
        const old = (values?: Record["values"]) => {
          const number = Math.max(Number(values?.number ?? 0) + 1, Number(high) + 1);
          return Number.isSafeInteger(number) ? number : exhausted;
        };
        const cases: (Record["values"] | undefined)[] = [undefined, {}, { number: null }, { number: 3 }, { number: "7" }, { number: " 9 " }, { number: "" }, { number: "abc" },
          { number: "0x10" }, { number: "1e1" }, { number: "Infinity" }, { number: "-Infinity" }, { number: -50 }, { number: 2.5 }, { number: 30.5 }, { number: true }, { number: false },
          { number: ["40"] }, { number: ["1", "2"] }, { number: [] }, { number: { amountMinor: 5, currency: "EUR" } }, { number: "60.0" }, { number: 1e300 },
          { number: "9007199254740989" }, { number: "9007199254740990" }, { number: 9007199254740991 }, { number: "1".repeat(400) }];
        const got: unknown[] = [], expected: unknown[] = [];
        for (const values of cases) {
          await layout(values);
          expected.push(old(values));
          const answer = await issue();
          got.push(answer);
          if (typeof answer === "number") high = answer;
        }
        expect(got).toEqual(expected);
        expect(got).toContain(exhausted);
        expect(high).toBe(Number.MAX_SAFE_INTEGER);
      }, 300_000);

      it("moves a firm with two issued invoices under one number as it is, and refuses to issue until they differ", async () => {
        await ensureConnected();
        await pollOnce();
        const adminToken = await token(admin);
        await sync(adminToken);
        const client = await saved(adminToken, create("clients", { name: "Mandantin Doppelt" }));
        const matter = await saved(adminToken, create("matters", { name: "Akte Doppelt", clients: [client.id] }));
        await sheet(adminToken, "", { type: "policy", policy: { scope: "firm", targetId: "firm", revision: 0, effectiveFrom: "2026-01-01", currency: "EUR", hourlyRate: 300 } });
        const issue = async (date: string, status = 200) => {
          const created = await sheet(adminToken, "", { type: "create", requestId: randomUUID(), entry: { date, matterId: matter.id, clientId: client.id, activity: "TEL",
            narrative: `Doppelt ${date}`, workedMinutes: 10, billableMinutes: 10, billable: true } });
          const entry = created.entries.find((item) => item.date === date);
          if (!entry) throw new Error("The entry is not served to its writer.");
          resetIntakeRateLimits();
          const response = await call("POST", "/api/back-office/timesheet", adminToken, { type: "createInvoice", requestId: randomUUID(), invoice: {
            matterId: matter.id, clientId: client.id, period: { from: date, to: date }, entries: [{ id: entry.id, revision: entry.revision }],
            adjustmentVersions: [], wording: [], pricing: { mode: "hourly" } } });
          expect(response.status, await response.clone().text()).toBe(status);
          return response.json();
        };
        await issue("2026-06-01");
        const [, second] = (await issue("2026-06-02")).invoices.sort((x: { number: number }, y: { number: number }) => x.number - y.number);
        // The layout before this migration, both issued as number 1 (as a firm may have them), no sequence row.
        await withServiceDatabase("test", () => withBackOfficeRevisions({ orgId, userId: admin }, "test.legacy", async (tx) => {
          await tx.execute(sql`UPDATE back_office_records r SET data = r.data || t.data FROM back_office_time_states t WHERE r.org_id = ${orgId} AND t.org_id = r.org_id AND t.id = r.id`);
          await tx.execute(sql`DELETE FROM back_office_time_states WHERE org_id = ${orgId}`);
          await tx.execute(sql`UPDATE back_office_records SET data = jsonb_set(jsonb_set(jsonb_set(data, '{issuedInvoice,number}', '1'), '{values,invoiceNumber}', '"1"'),
            '{values,name}', '"Invoice 1"') WHERE org_id = ${orgId} AND id = ${second.id}`);
        }));
        const full = await sheet(adminToken);
        expect(full.invoices.map((item) => item.number)).toEqual([1, 1]);
        // The move completes: every record moved, nothing renumbered, one of the two holds number 1 in the index.
        await sync(adminToken);
        expect(await keyed()).toBe(0);
        expect(await sheet(adminToken)).toEqual(full);
        expect((await owner<{ number: string | null }>("SELECT number::text FROM back_office_time_states WHERE org_id = $1 AND kind = 'invoice' ORDER BY number", [orgId]))
          .map((row) => row.number)).toEqual(["1", null]);
        expect((await issue("2026-06-03", 409)).message).toBe("Reconcile duplicate or invalid numeric invoice numbers before issuing.");
        // Told apart (here in the record, as a reconciliation would), issuing goes on after the highest.
        await withServiceDatabase("test", () => withBackOfficeRevisions({ orgId, userId: admin }, "test.reconcile", async (tx) => {
          await tx.execute(sql`UPDATE back_office_records SET data = jsonb_set(data, '{values,invoiceNumber}', '"2"') WHERE org_id = ${orgId} AND id = ${second.id}`);
        }));
        expect(Math.max(...(await issue("2026-06-04")).invoices.map((item: { number: number }) => item.number))).toBe(3);
      }, 300_000);
    });
  });

  describe("billing read online (step 10c): backOffice.billing, billingOnline, the record query of billing types", () => {
    const BILLING = ["invoices", "billingItems", "feeAgreements"];
    const owner = <T extends pg.QueryResultRow = pg.QueryResultRow>(text: string, values: unknown[] = []) =>
      ownerTransaction(async (client) => (await client.query<T>(text, values)).rows);
    /** A protocol 2 computer, with or without billingOnline: what it holds, and what the pages said. */
    const computer = (bearer: string, flag: { billingOnline?: true } = {}) => {
      const records = new Map<string, Record>();
      let held: { position: string; containers: string[] }[] = [];
      const pull = async () => {
        const got = { removed: [] as string[], resets: [] as string[], echo: [] as (boolean | undefined)[], texts: [] as string[] };
        for (;;) {
          const response = await call("POST", "/api/back-office", bearer, { protocol: 2, orderedListFields: true, held, changes: [], ...flag });
          const text = await response.text();
          expect(response.status, text).toBe(200);
          const page = BackOfficeContainerPageSchema.parse(JSON.parse(text));
          got.texts.push(text);
          got.echo.push(page.billingOnline);
          for (const update of page.updates) {
            if (update.reset) {
              got.resets.push(update.container);
              records.clear();
            }
            for (const record of update.records) records.set(record.id, BackOfficeRecordSchema.parse(record));
            for (const id of update.removed) records.delete(id);
            got.removed.push(...update.removed);
          }
          held = page.held;
          if (!page.more) return got;
        }
      };
      const of = (objectId: string) => [...records.values()].filter((record) => record.objectId === objectId);
      return { pull, of, records };
    };
    const query = async (bearer: string, body: unknown, status = 200) => {
      resetIntakeRateLimits();
      const response = await call("POST", "/api/back-office/query", bearer, body);
      const text = await response.text();
      expect(response.status, text).toBe(status);
      return JSON.parse(text);
    };
    const members = async (bearer: string, body?: unknown, status = 200) => {
      resetIntakeRateLimits();
      const response = await call(body === undefined ? "GET" : "PUT", "/api/back-office/billing-members", bearer, body);
      const text = await response.text();
      expect(response.status, text).toBe(status);
      return JSON.parse(text);
    };
    const timesheet = async (bearer: string, body?: unknown) => {
      resetIntakeRateLimits();
      const response = await call(body === undefined ? "GET" : "POST", "/api/back-office/timesheet", bearer, body);
      const text = await response.text();
      expect(response.status, text).toBe(200);
      return JSON.parse(text);
    };
    /** Clients, a matter, an invoice, a billing item and a fee agreement, and a time entry of each member. */
    const firm = async () => {
      await ensureConnected();
      await pollOnce();
      const [adminToken, memberToken] = await Promise.all([token(admin), token(member)]);
      await sync(adminToken);
      const client = await saved(adminToken, create("clients", { name: "Mandantin Online" }));
      const company = await saved(adminToken, create("companies", { name: "Firma Online", vatId: "DE123" }));
      const matter = await saved(adminToken, create("matters", { name: "Akte Online", clients: [client.id] }));
      const amount = { amountMinor: 120_000, currency: "EUR" };
      const invoice = await saved(adminToken, create("invoices", { name: "Rechnung 7", invoiceNumber: "7", status: "Issued", issuedOn: "2026-03-01", netTotal: amount, matter: matter.id }));
      const item = await saved(adminToken, create("billingItems", { name: "Auslage", kind: "Own expense", netAmount: amount, matter: matter.id }));
      const agreement = await saved(adminToken, create("feeAgreements", { name: "Vereinbarung", basis: "Hourly", hourlyRate: amount, matter: matter.id }));
      await timesheet(adminToken, { type: "policy", policy: { scope: "firm", targetId: "firm", revision: 0, effectiveFrom: "2026-01-01", currency: "EUR", hourlyRate: 300 } });
      const entry = async (bearer: string, date: string) => (await timesheet(bearer, { type: "create", requestId: randomUUID(), entry: { date, matterId: matter.id, clientId: client.id,
        activity: "TEL", narrative: "Online " + date, workedMinutes: 10, billableMinutes: 10, billable: true } })).entries.find((item: { date: string }) => item.date === date);
      const mine = await entry(memberToken, "2026-03-02"), theirs = await entry(adminToken, "2026-03-03");
      return { adminToken, memberToken, client, company, matter, invoice, item, agreement, mine, theirs };
    };

    it("backOffice.billing: unset every member has finance; set, a member not listed reads no billing by query or by sync, from the next request, signed", async () => {
      const { adminToken, memberToken, company, invoice, item, agreement, mine } = await firm();
      const p1 = async (bearer: string) => (await sync(bearer)).records.filter((record) => BILLING.includes(record.objectId) || record.objectId === "timeEntries").map((record) => record.id).sort();
      const desk = async (bearer: string) => z.object({ entries: z.object({ "backOffice.sync": z.object({ value: z.object({ billingMembers: z.array(z.string()) }) }) }) })
        .parse(await (await call("GET", "/api/desktop/policy", bearer)).json()).entries["backOffice.sync"].value.billingMembers;
      // Unset: as today.
      expect(await members(adminToken)).toEqual({ revision: expect.any(Number), members: null });
      expect((await query(memberToken, { objectId: "invoices" })).total).toBe(1);
      // A time entry of the member that names the invoice: its name, with finance.
      const billed = await saved(memberToken, create("timeEntries", { name: "Abgerechnet", invoice: invoice.id }));
      expect(await query(memberToken, { objectId: "timeEntries", ids: [billed.id] })).toMatchObject({ restricted: [], links: [{ id: invoice.id, objectId: "invoices", title: "Rechnung 7" }] });
      const adminEntries = (await query(adminToken, { objectId: "timeEntries" })).total;
      const [adminBilling, memberBilling] = [await p1(adminToken), await p1(memberToken)];
      expect(memberBilling).toEqual(expect.arrayContaining([invoice.id, item.id, agreement.id, mine.id, billed.id]));
      expect(adminEntries).toBeGreaterThan(0);
      const device = computer(memberToken);
      await device.pull();
      expect(device.of("invoices").map((record) => record.id)).toEqual([invoice.id]);
      expect(await desk(memberToken)).toEqual([member]);
      expect(device.of("companies").find((record) => record.id === company.id)?.values.vatId).toBe("DE123");
      // Only an admin chooses.
      const { revision } = await members(adminToken);
      await members(memberToken, undefined, 403);
      await members(memberToken, { revision, members: [] }, 403);
      await members(adminToken, { revision: revision + 5, members: [] }, 409);
      await members(adminToken, { revision, members: ["x".repeat(201)] }, 400);
      const signed = async () => Number((await owner<{ n: string }>(`SELECT count(*) AS n FROM back_office_revision_entries WHERE org_id = $1 AND proof->>'entityType' = 'policy'`, [orgId]))[0].n);
      const before = await signed();
      expect(await members(adminToken, { revision, members: [] })).toEqual({ revision: revision + 1, members: [] });
      expect(await signed()).toBe(before + 1);
      // The next request: no billing, only the member's own time; finance fields left out; the admin keeps all.
      await query(memberToken, { objectId: "invoices" }, 403);
      for (const objectId of ["billingItems", "feeAgreements"]) await query(memberToken, { objectId }, 403);
      expect((await query(memberToken, { objectId: "timeEntries" })).records.map((record: Record) => record.id).sort()).toEqual([mine.id, billed.id].sort());
      expect(await query(memberToken, { objectId: "timeEntries", ids: [billed.id] })).toMatchObject({ restricted: [invoice.id], links: [] });
      expect((await query(memberToken, { objectId: "companies", ids: [company.id] })).records[0].values).not.toHaveProperty("vatId");
      expect((await query(adminToken, { objectId: "timeEntries" })).total).toBe(adminEntries);
      // A matter's fee agreement by id, and a link to the invoice: restricted.
      await query(memberToken, { objectId: "feeAgreements", ids: [agreement.id] }, 403);
      expect(await desk(memberToken)).toEqual([]);
      expect(await desk(adminToken)).toEqual([admin]);
      // Protocol 2 reads the core again from the start; protocol 1 starts its pages again.
      const after = await device.pull();
      expect(after.resets).toContain("core");
      expect(device.of("invoices")).toEqual([]);
      expect(device.of("billingItems")).toEqual([]);
      expect(device.of("feeAgreements")).toEqual([]);
      expect(device.of("timeEntries").map((record) => record.id).sort()).toEqual([mine.id, billed.id].sort());
      expect(device.of("companies").find((record) => record.id === company.id)?.values).not.toHaveProperty("vatId");
      expect(await p1(memberToken)).toEqual([mine.id, billed.id].sort());
      expect(await p1(adminToken)).toEqual(adminBilling);
      // Listed: finance again; unset again: every member.
      const listed = await members(adminToken, { revision: revision + 1, members: [member] });
      expect((await query(memberToken, { objectId: "invoices" })).total).toBe(1);
      await members(adminToken, { revision: listed.revision, members: null });
      expect(await members(adminToken)).toEqual({ revision: listed.revision + 1, members: null });
      expect(await p1(memberToken)).toEqual(memberBilling);
    }, 300_000);

    it("billingOnline: echoed, the core without billing but the caller's own time, the rest as without it; a time entry that stops being the caller's own is removed", async () => {
      const { adminToken, memberToken, invoice, mine, theirs } = await firm();
      for (const [bearer, own, other] of [[adminToken, theirs.id, mine.id], [memberToken, mine.id, theirs.id]] as const) {
        const plain = computer(bearer), online = computer(bearer, { billingOnline: true });
        const [p, o] = [await plain.pull(), await online.pull()];
        expect(p.echo.every((echo) => echo === undefined)).toBe(true);
        expect(p.texts.some((text) => text.includes("billingOnline"))).toBe(false);
        expect(o.echo.every((echo) => echo === true)).toBe(true);
        // What the flag leaves out, and nothing else.
        const kept = [...plain.records.values()].filter((record) => !BILLING.includes(record.objectId) && (record.objectId !== "timeEntries" || record.id === own));
        expect([...online.records.values()].sort((x, y) => x.id.localeCompare(y.id))).toEqual(kept.sort((x, y) => x.id.localeCompare(y.id)));
        expect(plain.records.has(invoice.id)).toBe(true);
        expect(online.records.has(other)).toBe(false);
        expect(online.of("timeEntries").every((record) => record.ownerId !== other)).toBe(true);
        expect(online.records.has(own)).toBe(true);
      }
      // The member's entry becomes the admin's (its worker and owner change, a signed write).
      const device = computer(memberToken, { billingOnline: true });
      await device.pull();
      expect(device.records.has(mine.id)).toBe(true);
      // As a write of the firm does it (timesheet.ts save): note who reads it, write, keep the access change.
      await withServiceDatabase("test", () => withBackOfficeRevisions({ orgId, userId: admin }, "test.worker", async (tx) => {
        const [root] = (await tx.execute(sql`UPDATE back_office_models SET cursor = cursor + 1 WHERE org_id = ${orgId} RETURNING cursor, model`)).rows;
        const cursor = Number(root.cursor), stored = BackOfficeModelSchema.parse(root.model);
        const [row] = (await tx.execute(sql`SELECT data FROM back_office_records WHERE org_id = ${orgId} AND id = ${mine.id}`)).rows;
        const access = trackAccess(tx, orgId);
        await access.note(stored, [{ ...BackOfficeRecordSchema.parse(row.data), ownerId: admin }]);
        await tx.execute(sql`UPDATE back_office_time_states SET worker_id = ${admin}, data = jsonb_set(jsonb_set(data, '{timesheet,entry,workerId}', to_jsonb(${admin}::text)),
          '{timesheet,entry,authorId}', to_jsonb(${admin}::text)) WHERE org_id = ${orgId} AND id = ${mine.id}`);
        await tx.execute(sql`UPDATE back_office_records SET seq = ${cursor}, revision = revision + 1, data = jsonb_set(jsonb_set(data, '{revision}', to_jsonb(revision + 1)),
          '{ownerId}', to_jsonb(${admin}::text)) WHERE org_id = ${orgId} AND id = ${mine.id}`);
        await access.finish(stored, cursor);
      }));
      const after = await device.pull();
      // As a record that became unreadable: its id in `removed`, then not held.
      expect(after.removed).toContain(mine.id);
      expect(device.records.has(mine.id)).toBe(false);
      // The admin's computer with the flag gets it now as its own.
      const theirsNow = computer(adminToken, { billingOnline: true });
      await theirsNow.pull();
      expect(theirsNow.records.has(mine.id)).toBe(true);
    }, 300_000);

    /** A time state's worker or a record's owner changed as a firm write does it: noted for access, written, its access change kept. */
    const reassign = (id: string, change: { workerId?: string; ownerId?: string; projectId?: string }) => withServiceDatabase("test", () =>
      withBackOfficeRevisions({ orgId, userId: admin }, "test.reassign", async (tx) => {
        const [root] = (await tx.execute(sql`UPDATE back_office_models SET cursor = cursor + 1 WHERE org_id = ${orgId} RETURNING cursor, model`)).rows;
        const cursor = Number(root.cursor), stored = BackOfficeModelSchema.parse(root.model);
        const [row] = (await tx.execute(sql`SELECT data FROM back_office_records WHERE org_id = ${orgId} AND id = ${id}`)).rows;
        const record = BackOfficeRecordSchema.parse(row.data);
        const access = trackAccess(tx, orgId);
        await access.note(stored, [{ ...record, ...change.ownerId ? { ownerId: change.ownerId } : {} }], change.projectId ? [change.projectId] : []);
        if (change.workerId) await tx.execute(sql`UPDATE back_office_time_states SET worker_id = ${change.workerId},
          data = jsonb_set(data, '{timesheet,entry,workerId}', to_jsonb(${change.workerId}::text)) WHERE org_id = ${orgId} AND id = ${id}`);
        if (change.projectId) await tx.execute(sql`UPDATE back_office_time_states SET project_id = ${change.projectId},
          data = jsonb_set(data, '{timesheet,entry,projectId}', to_jsonb(${change.projectId}::text)) WHERE org_id = ${orgId} AND id = ${id}`);
        await tx.execute(sql`UPDATE back_office_records SET seq = ${cursor}, revision = revision + 1, data = jsonb_set(jsonb_set(data, '{revision}', to_jsonb(revision + 1)),
          '{ownerId}', to_jsonb(${change.ownerId ?? record.ownerId}::text)) WHERE org_id = ${orgId} AND id = ${id}`);
        await access.finish(stored, cursor);
      }));
    const restrict = async (adminToken: string, list: string[] | null) => {
      const { revision } = await members(adminToken);
      await members(adminToken, { revision, members: list });
    };

    it("/api/desktop/policy names who has finance to the firm's admins only", async () => {
      const { adminToken, memberToken } = await firm();
      await restrict(adminToken, [member]);
      const entries = async (bearer: string) => z.object({ entries: z.record(z.string(), z.unknown()) }).parse(await (await call("GET", "/api/desktop/policy", bearer)).json()).entries;
      expect(await entries(adminToken)).toMatchObject({ "backOffice.billing": { mode: "enforced", value: { members: [member] } } });
      const own = await entries(memberToken);
      expect(own).not.toHaveProperty("backOffice.billing");
      expect(own).toMatchObject({ "backOffice.sync": { value: { billingMembers: [member] } } });
    }, 300_000);

    it("the timesheet tells a member without finance nothing about money, and keeps what they record time with", async () => {
      const { adminToken, memberToken, client, matter } = await firm();
      await timesheet(adminToken, { type: "policy", policy: { scope: "firm", targetId: "firm", revision: 0, effectiveFrom: "2026-02-01", currency: "EUR", hourlyRate: 300,
        workerRates: { [member]: 1200 }, reviewerId: admin, incrementMinutes: 6, rounding: "up" } });
      const created = await timesheet(memberToken, { type: "create", requestId: randomUUID(), entry: { date: "2026-03-10", matterId: matter.id, clientId: client.id,
        activity: "TEL", narrative: "Geprüft", workedMinutes: 30, billableMinutes: 30, billable: true } });
      const draft = created.entries.find((item: { date: string }) => item.date === "2026-03-10");
      const submitted = (await timesheet(memberToken, { type: "submit", entries: [{ id: draft.id, revision: draft.revision }] })).entries.find((item: { id: string }) => item.id === draft.id);
      const approved = (await timesheet(adminToken, { type: "review", id: submitted.id, revision: submitted.revision, narrative: "Geprüft", billableMinutes: 30, approve: true }))
        .entries.find((item: { id: string }) => item.id === draft.id);
      expect(approved).toMatchObject({ status: "approved", hourlyRate: 1200, currency: "EUR" });
      const read = async () => {
        resetIntakeRateLimits();
        const response = await call("GET", "/api/back-office/timesheet", memberToken);
        const text = await response.text();
        expect(response.status, text).toBe(200);
        return { text, state: JSON.parse(text) };
      };
      // With finance, as before.
      const full = await read();
      expect(full.state.policies.some((policy: { workerRates?: unknown }) => policy.workerRates)).toBe(true);
      expect(full.state.entries.find((item: { id: string }) => item.id === draft.id)).toMatchObject({ hourlyRate: 1200 });
      await restrict(adminToken, []);
      const { text, state } = await read();
      for (const key of ["hourlyRate", "workerRates", "currency", "agreementId", "agreementClientId", "agreementProjects", "allocationUnavailable", "nonHourlyAgreement",
        "nonHourlyBasis", "nonHourlyApproval", "reviewerId", "policyDigest", "billingAddress", "agreementIds", "invoiceDraft"]) expect(text, key).not.toContain(`"${key}"`);
      expect(state.invoices).toEqual([]);
      expect(text).not.toContain("1200");
      // What they record time with stays: their entry, its hours, narrative, matter and state; the firm's time rules.
      expect(state.entries.find((item: { id: string }) => item.id === draft.id)).toMatchObject({ status: "approved", workedMinutes: 30, narrative: "Geprüft", matterId: matter.id });
      expect(state.entries.every((item: { workerId: string }) => item.workerId === member)).toBe(true);
      expect(state.policies).toEqual(expect.arrayContaining([expect.objectContaining({ scope: "firm", effectiveFrom: "2026-02-01", incrementMinutes: 6, rounding: "up" })]));
      expect(state.matters.map((item: { id: string }) => item.id)).toContain(matter.id);
      // The cursor refusal has its own code.
      const page = await query(memberToken, { objectId: "timeEntries", limit: 1 });
      await restrict(adminToken, null);
      const refused = await query(memberToken, { objectId: "timeEntries", limit: 1, cursor: page.nextCursor ?? "x" }, 400);
      expect(refused).toMatchObject({ code: "back_office_query_cursor", message: "This page belongs to another query, reader or model version. Start again without a cursor." });
    }, 300_000);

    it("switching billingOnline on one computer reads every container again, both ways", async () => {
      const { memberToken, invoice, agreement: theirs } = await firm();
      const records = new Map<string, string>();
      let held: { position: string; containers: string[] }[] = [];
      const pull = async (flag: object) => {
        const resets: string[] = [];
        for (;;) {
          resetIntakeRateLimits();
          const response = await call("POST", "/api/back-office", memberToken, { protocol: 2, orderedListFields: true, held, changes: [], ...flag });
          const text = await response.text();
          expect(response.status, text).toBe(200);
          const page = BackOfficeContainerPageSchema.parse(JSON.parse(text));
          for (const update of page.updates) {
            if (update.reset) {
              resets.push(update.container);
              for (const [id, container] of records) if (container === update.container) records.delete(id);
            }
            for (const record of update.records) records.set(record.id, update.container);
            for (const id of update.removed) records.delete(id);
          }
          held = page.held;
          if (!page.more) return resets;
        }
      };
      await pull({});
      expect([records.has(invoice.id), records.has(theirs.id)]).toEqual([true, true]);
      expect(await pull({ billingOnline: true })).toContain("core");
      expect([records.has(invoice.id), records.has(theirs.id)]).toEqual([false, false]);
      expect(await pull({})).toContain("core");
      expect([records.has(invoice.id), records.has(theirs.id)]).toEqual([true, true]);
      // Unchanged the same way: nothing read again.
      expect(await pull({})).toEqual([]);
    }, 300_000);

    it("without finance a time entry is readable outside the timesheet only by who owns it and works it: every path", async () => {
      const { adminToken, memberToken, matter, mine, theirs } = await firm();
      await sync(adminToken);
      const receipt = { id: "receipt", label: "Receipt", type: "file", protected: false, required: false, multiple: false, options: [], visibility: "normal" };
      expect((await sync(adminToken, [modelChange({ ...model, objects: model.objects.map((object) => object.id === "timeEntries"
        ? { ...object, fields: [...object.fields, receipt] } : object) })])).conflicts).toEqual([]);
      const loose = await saved(memberToken, create("timeEntries", { name: "Ohne Zeitstand", matter: matter.id }));
      await restrict(adminToken, []);
      const before = (await sync(memberToken)).cursor;
      const plain = computer(memberToken), online = computer(memberToken, { billingOnline: true });
      await plain.pull();
      await online.pull();
      expect(plain.records.has(mine.id)).toBe(true);
      // Owned by the member, worked by the admin; owned by the admin, worked by the member.
      await reassign(mine.id, { workerId: admin });
      await reassign(theirs.id, { workerId: member });
      const hidden = [mine.id, theirs.id];
      const p1 = (await sync(memberToken)).records.map((record) => record.id);
      resetIntakeRateLimits();
      const delta = BackOfficeSnapshotSchema.parse(await (await call("POST", "/api/back-office", memberToken, { protocol: 1, orderedListFields: true, cursor: before, changes: [] })).json());
      const [p2, p2online] = [await plain.pull(), await online.pull()];
      expect(p2.removed).toContain(mine.id);
      const queried = (await query(memberToken, { objectId: "timeEntries", ids: [...hidden, loose.id] })).records.map((record: Record) => record.id);
      const history = async (id: string) => {
        resetIntakeRateLimits();
        return (await call("GET", `/api/back-office/history?type=record&id=${id}`, memberToken)).status;
      };
      const caller = { userId: member, orgId, orgName: "Kanzlei Elf", orgRole: "org:member", browser: false, isAdmin: false, plan: { entitled: true, features: [], adminDashboard: false } };
      const file = (id: string) => withServiceDatabase("test", () => authorizeFile(caller, id, "receipt", "timeEntries", false)).then(() => true, () => false);
      for (const id of hidden) {
        expect(p1, id).not.toContain(id);
        expect(delta.records.map((record) => record.id), id).not.toContain(id);
        expect(plain.records.has(id), id).toBe(false);
        expect(online.records.has(id), id).toBe(false);
        expect(p2online.texts.some((text) => text.includes(`"id":"${id}"`))).toBe(false);
        expect(queried, id).not.toContain(id);
        expect(await history(id), id).toBe(404);
        expect(await file(id), id).toBe(false);
      }
      // One without a time state, owned by the member: theirs everywhere.
      expect(p1).toContain(loose.id);
      expect(plain.records.has(loose.id) && online.records.has(loose.id)).toBe(true);
      expect(queried).toEqual([loose.id]);
      expect(await history(loose.id)).toBe(200);
      expect(await file(loose.id)).toBe(true);
      // Sent just now by the member: answered back as their own (the settle path), with and without the flag.
      const sent = await saved(memberToken, edit(loose, { values: { name: "Geändert" } }));
      expect(sent.revision).toBe(loose.revision + 1);
      await online.pull();
      expect(online.records.get(loose.id)?.revision).toBe(sent.revision);
      // The timesheet keeps showing an entry to its worker.
      const sheet = await timesheet(memberToken);
      expect(sheet.entries.map((item: { id: string }) => item.id)).toContain(theirs.id);
      expect(sheet.entries.map((item: { id: string }) => item.id)).not.toContain(mine.id);
      // With finance the member's own record reads again (the admin's is private to the admin either way).
      await restrict(adminToken, null);
      expect((await query(memberToken, { objectId: "timeEntries", ids: hidden })).records.map((record: Record) => record.id)).toEqual([mine.id]);
    }, 300_000);

    it("a write tells no hidden record apart from another: protocol 1 and 2, create, edit and archive", async () => {
      const { adminToken, memberToken, client, matter, invoice, theirs } = await firm();
      const draft = await saved(adminToken, create("timeEntries", { name: "Entwurf", matter: matter.id }, { ownerId: admin }));
      const issuedEntry = (await timesheet(adminToken, { type: "create", requestId: randomUUID(), entry: { date: "2026-03-20", matterId: matter.id, clientId: client.id,
        activity: "TEL", narrative: "Abgerechnet", workedMinutes: 10, billableMinutes: 10, billable: true } })).entries.find((item: { date: string }) => item.date === "2026-03-20");
      resetIntakeRateLimits();
      const issued = await call("POST", "/api/back-office/timesheet", adminToken, { type: "createInvoice", requestId: randomUUID(), invoice: {
        matterId: matter.id, clientId: client.id, period: { from: "2026-03-20", to: "2026-03-20" }, entries: [{ id: issuedEntry.id, revision: issuedEntry.revision }],
        adjustmentVersions: [], wording: [], pricing: { mode: "hourly" } } });
      expect(issued.status, await issued.clone().text()).toBe(200);
      const issuedId = z.object({ invoices: z.array(z.object({ id: z.string() })) }).parse(await issued.json()).invoices[0].id;
      await restrict(adminToken, []);
      await sync(memberToken);
      const hidden = [theirs.id, invoice.id, draft.id, issuedId];
      const answers = new Set<string>();
      for (const id of hidden) {
        const made = create("matters", { name: "Probe" });
        const changes = [{ ...made, data: { ...made.data, id }, baseRevision: 0 },
          { ...made, data: { ...made.data, id, archivedAt: new Date().toISOString() }, baseRevision: 3, changedMetadata: ["archive"], changedFields: [] },
          { ...made, data: { ...made.data, id, objectId: "timeEntries" }, baseRevision: 1, changedFields: ["name"] }];
        for (const change of changes) {
          resetIntakeRateLimits();
          const one = BackOfficeSnapshotSchema.parse(await (await call("POST", "/api/back-office", memberToken, { protocol: 1, orderedListFields: true, cursor: 0, changes: [change] })).json());
          answers.add(JSON.stringify(one.conflicts.map((conflict) => conflict.message)));
          resetIntakeRateLimits();
          const two = BackOfficeContainerPageSchema.parse(await (await call("POST", "/api/back-office", memberToken, { protocol: 2, orderedListFields: true, held: [], changes: [change] })).json());
          answers.add(JSON.stringify(two.conflicts.map((conflict) => conflict.message)));
        }
      }
      expect([...answers]).toEqual([JSON.stringify(["The record is unavailable."])]);
    }, 300_000);

    it("a time entry moving to another project (an access change; it moves no container) puts no id into removed for a member without finance who never held it", async () => {
      const { adminToken, memberToken, client, matter } = await firm();
      const scope = { documents: true, notes: true, tasks: false, recordings: false, metadata: true };
      const [first, second] = [randomUUID(), randomUUID()];
      for (const id of [first, second]) {
        resetIntakeRateLimits();
        expect((await call("POST", "/api/projects", adminToken, { id, name: "Akte", scope, access: "org" })).status).toBe(201);
        await saved(adminToken, create("projectLinks", { name: "Verknüpfung", projectId: id, matter: matter.id }));
      }
      const placed = (await timesheet(adminToken, { type: "create", requestId: randomUUID(), entry: { date: "2026-03-21", matterId: matter.id, clientId: client.id, projectId: first,
        activity: "TEL", narrative: "Im Projekt", workedMinutes: 10, billableMinutes: 10, billable: true } })).entries.find((item: { date: string }) => item.date === "2026-03-21");
      await restrict(adminToken, []);
      const devices = [computer(memberToken), computer(memberToken, { billingOnline: true })];
      for (const device of devices) await device.pull();
      // A time entry stays in the core whatever its project (no container move): its project decides who reads it, an access change.
      const where = async () => (await owner<{ container: string }>(`SELECT container FROM back_office_record_index WHERE org_id = $1 AND record_id = $2`, [orgId, placed.id]))[0].container;
      expect(await where()).toBe("core");
      await reassign(placed.id, { projectId: second });
      expect(await where()).toBe("core");
      for (const device of devices) {
        const got = await device.pull();
        expect(got.removed).not.toContain(placed.id);
        expect(got.texts.some((text) => text.includes(placed.id))).toBe(false);
      }
    }, 300_000);

    it("readers with the caller's finance: a member without it learns no id of billing or of another's time entry through access changes, nor makes a project through billing", async () => {
      const { adminToken, memberToken, matter } = await firm();
      const firmWide = { entries: [{ kind: "firm" as const, role: "edit" as const }], follows: false };
      const bill = await saved(adminToken, create("invoices", { name: "Rechnung 9", matter: matter.id }, { ownerId: admin, sharing: firmWide }));
      const time = await saved(adminToken, create("timeEntries", { name: "Fremde Zeit", matter: matter.id }, { ownerId: admin, sharing: firmWide }));
      // Finance for the admin and a listed colleague only (named nowhere else): a change that takes the colleague's reading is an access change.
      const { revision } = await members(adminToken);
      await members(adminToken, { revision, members: ["user_colleague"] });
      const plain = computer(memberToken), online = computer(memberToken, { billingOnline: true });
      await plain.pull();
      await online.pull();
      const control = computer(adminToken);
      await control.pull();
      // Both become the admin's alone.
      for (const record of [bill, time]) await saved(adminToken, edit(record, { sharing: { entries: [], follows: false } }, ["sharing"]));
      const ids = [bill.id, time.id];
      for (const device of [plain, online]) {
        const got = await device.pull();
        expect(got.texts.some((text) => ids.some((id) => text.includes(id)))).toBe(false);
      }
      // The stored readers count the member's real finance: they could read neither before.
      const stored = await owner<{ readers: { others: boolean; users: { [key: string]: boolean } } }>(
        `SELECT readers FROM back_office_access_changes WHERE org_id = $1 AND record_id = ANY($2::uuid[])`, [orgId, ids]);
      expect(stored.map(({ readers }) => readers)).toEqual([{ others: false, users: { [admin]: true, user_colleague: true } }, { others: false, users: { [admin]: true, user_colleague: true } }]);

      // A project record the member may edit only by following an invoice (a type rule on projects).
      await sync(adminToken);
      const projects = model.objects.find((object) => object.id === "projects");
      if (!projects) throw new Error("No projects type.");
      const invoiceField = { id: "invoice", label: "Invoice", type: "relation", target: "invoices", protected: false, required: false, multiple: false, options: [], visibility: "normal" };
      expect((await sync(adminToken, [modelChange({ ...model, objects: model.objects.map((object) => object.id === "projects"
        ? { ...object, fields: [...object.fields, invoiceField], accessRule: { newRecords: "creator", follow: { fieldId: "invoice" } } } : object) })])).conflicts).toEqual([]);
      const shared = await saved(adminToken, create("invoices", { name: "Rechnung 10" }, { ownerId: admin, sharing: { entries: [{ kind: "user", id: member, role: "edit" }], follows: false } }));
      const first = await saved(adminToken, create("projects", { name: "Akte über Rechnung", invoice: shared.id }, { ownerId: admin, sharing: { entries: [], follows: true } }));
      const make = async (status: number) => {
        resetIntakeRateLimits();
        const response = await call("POST", "/api/projects", memberToken, { id: first.id, name: "Akte über Rechnung", scope: { documents: true, notes: true, tasks: false, recordings: false, metadata: true }, access: "members" });
        expect(response.status, await response.clone().text()).toBe(status);
      };
      const now = await members(adminToken);
      await members(adminToken, { revision: now.revision, members: [] });
      await make(409);
      const again = await members(adminToken);
      await members(adminToken, { revision: again.revision, members: [member] });
      await make(201);
    }, 300_000);

    it("an unflagged protocol 2 request and a protocol 1 request of a member with finance answer every record they may read, per type, at its revision, with its fields, as the database holds them", async () => {
      const { adminToken, memberToken, matter } = await firm();
      // Fixed data besides firm(): one of each kind of access, billing among them.
      await saved(adminToken, create("invoices", { name: "Privat", matter: matter.id }, { ownerId: admin, sharing: { entries: [], follows: false } }));
      await saved(adminToken, create("billingItems", { name: "Geteilt", netAmount: { amountMinor: 500, currency: "EUR" } }, { ownerId: admin,
        sharing: { entries: [{ kind: "user", id: member, role: "view" }], follows: false } }));
      await saved(adminToken, create("timeEntries", { name: "Admins Zeit", matter: matter.id }, { ownerId: admin, sharing: { entries: [], follows: false } }));
      await saved(adminToken, create("companies", { name: "Mit Steuer", vatId: "DE9" }, { ownerId: admin }));
      // Ground truth from the tables: what the member owns or a firm or user entry gives them (no type here follows; no project binds).
      const truth = await owner<{ id: string; object_id: string; revision: number; data: { values: { [key: string]: unknown } } }>(
        `SELECT r.id::text, r.object_id, r.revision, r.data FROM back_office_records r WHERE r.org_id = $1 AND r.object_id NOT IN ('projectLinks', 'invoiceSequences', 'timePolicies')
          AND r.object_id = ANY($3::text[]) AND (r.data->>'ownerId' = $2 OR EXISTS (SELECT 1 FROM back_office_record_access a WHERE a.org_id = r.org_id AND a.record_id = r.id
          AND (a.kind = 'firm' OR a.kind = 'user' AND a.principal_id = $2)))`, [orgId, member, model.objects.map((object) => object.id)]);
      const expected = new Map(truth.map((row) => [row.id, { objectId: row.object_id, revision: row.revision, values: row.data.values }]));
      const byType = (entries: { id: string; objectId: string; revision: number }[]) => {
        const types = new Map<string, string[]>();
        for (const record of entries) types.set(record.objectId, [...(types.get(record.objectId) ?? []), `${record.id}@${record.revision}`].sort());
        return Object.fromEntries([...types].sort());
      };
      const want = byType([...expected].map(([id, record]) => ({ id, ...record })));
      expect(want).toHaveProperty("invoices");
      const p1 = (await sync(memberToken)).records;
      const p2 = computer(memberToken);
      await p2.pull();
      for (const served of [p1, [...p2.records.values()]]) {
        expect(byType(served)).toEqual(want);
        // Every field the database holds, finance fields included (a private one only for its owner).
        for (const record of served) {
          const stored = expected.get(record.id);
          expect(Object.keys(record.values).sort(), record.objectId).toEqual(Object.keys(stored?.values ?? {}).filter((key) => key !== "privateNote" || record.ownerId === member).sort());
        }
      }
    }, 300_000);

    it("the record query of billing types: 5,000 rows walked by cursor while rows are written, its total, group counts and sums against a row-by-row recount, with and without finance", async () => {
      const { adminToken, memberToken, matter } = await firm();
      let cursor = (await sync(adminToken)).cursor;
      /** Changes as LegalWork sends them, 100 a request, from the firm's cursor on (a small answer). */
      const push = async (bearer: string, changes: unknown[]) => {
        for (let start = 0; start < changes.length; start += 100) {
          resetIntakeRateLimits();
          const response = await call("POST", "/api/back-office", bearer, { protocol: 1, orderedListFields: true, cursor, changes: changes.slice(start, start + 100) });
          const text = await response.text();
          expect(response.status, text).toBe(200);
          const answer = BackOfficeSnapshotSchema.parse(JSON.parse(text));
          expect(answer.conflicts).toEqual([]);
          cursor = answer.cursor;
        }
      };
      const kinds = ["Flat fee", "RVG", "Own expense", "Third-party expense"];
      const item = (n: number) => create("billingItems", { name: `Posten ${String(n).padStart(5, "0")}`, kind: kinds[n % 4], matter: matter.id,
        netAmount: { amountMinor: 100 + (n * 7919) % 100_000, currency: n % 3 ? "EUR" : "USD" } });
      await push(adminToken, Array.from({ length: 5000 }, (_, n) => item(n)));
      const statuses = ["Draft", "Submitted", "Approved", "Invoiced"];
      const entry = (n: number, owner: string) => create("timeEntries", { name: `Zeit ${n}`, matter: matter.id, status: statuses[n % 4], billableMinutes: n },
        { ownerId: owner });
      await push(memberToken, Array.from({ length: 120 }, (_, n) => entry(n, member)));
      await push(adminToken, Array.from({ length: 80 }, (_, n) => entry(n, admin)));
      type Page = { records: Record[]; total: number; nextCursor: string | null; groups?: { value: string | null; count: number }[];
        sums?: { fieldId: string; currency: string; amount: number }[] };
      /** Every page of a query, by its cursor; `between` runs before each next page. */
      const walk = async (bearer: string, body: object, between: (page: number) => Promise<void> = async () => {}) => {
        const pages: Page[] = [];
        for (let next: string | null = null, n = 0; n === 0 || next; n++) {
          if (n) await between(n);
          const page: Page = await query(bearer, { ...body, limit: 200, cursor: next });
          pages.push(page);
          next = page.nextCursor;
        }
        return pages;
      };
      const counts = (records: Record[], fieldId: string) => {
        const found = new Map<string | null, number>();
        for (const record of records) {
          const value = record.values[fieldId];
          const key = typeof value === "string" ? value : null;
          found.set(key, (found.get(key) ?? 0) + 1);
        }
        return [...found].map(([value, count]) => ({ value, count })).sort((a, b) => String(a.value).localeCompare(String(b.value)));
      };
      const sorted = (groups: { value: string | null; count: number }[] = []) => [...groups].sort((a, b) => String(a.value).localeCompare(String(b.value)));
      const sums = (records: Record[]) => {
        const found = new Map<string, number>();
        for (const record of records) {
          const money = z.object({ amountMinor: z.number(), currency: z.string() }).safeParse(record.values.netAmount);
          if (money.success) found.set(money.data.currency, (found.get(money.data.currency) ?? 0) + money.data.amountMinor);
        }
        return [...found].map(([currency, minor]) => ({ currency, minor })).sort((a, b) => a.currency.localeCompare(b.currency));
      };

      // With finance: the total, before any row is read, and the first page's groups and sums are the recount of every row.
      const head: Page = await query(adminToken, { objectId: "billingItems", limit: 1, groupField: "kind", sumFields: ["netAmount"] });
      expect(head.total).toBe(5001);
      const stored = await owner<{ data: { values: Record["values"] } }>(`SELECT data FROM back_office_records WHERE org_id = $1 AND object_id = 'billingItems'`, [orgId]);
      const rows = stored.map((row) => ({ values: row.data.values }) as Record);
      expect(sorted(head.groups)).toEqual(counts(rows, "kind"));
      expect((head.sums ?? []).map((sum) => ({ currency: sum.currency, minor: Math.round(sum.amount * 100) })).sort((a, b) => a.currency.localeCompare(b.currency)))
        .toEqual(sums(rows));
      // Walked by name while rows are written: new ones, and existing ones changed (not their name), one at the same time as a page is read.
      const before = new Set(stored.map((row) => z.object({ id: z.string() }).passthrough().parse(row.data).id));
      expect(before.size).toBe(5001);
      const written: string[] = [];
      let counter = 6000;
      const pages = await walk(adminToken, { objectId: "billingItems", sortField: "name" }, async (n) => {
        const fresh = [item(counter++), item(counter++)];
        written.push(...fresh.map((change) => change.data.id));
        const edited = await query(adminToken, { objectId: "billingItems", ids: [...before].slice(n * 37, n * 37 + 2) });
        const edits = edited.records.map((record: Record) => edit(record, { values: { description: `Geändert ${n}` } }, []));
        if (n % 5) await push(adminToken, [...fresh, ...edits]);
        else await Promise.all([push(adminToken, [...fresh, ...edits]), query(adminToken, { objectId: "billingItems", limit: 1 })]);
      });
      const walked = pages.flatMap((page) => page.records.map((record) => record.id));
      expect(new Set(walked).size).toBe(walked.length);
      for (const id of before) expect(walked).toContain(id);
      expect(walked.every((id) => before.has(id) || written.includes(id))).toBe(true);
      expect(pages.length).toBeGreaterThanOrEqual(26);

      // Time entries, with and without finance: total, groups and the rows themselves agree.
      const entriesOf = async (bearer: string) => {
        const all = await walk(bearer, { objectId: "timeEntries", groupField: "status" });
        const records = all.flatMap((page) => page.records);
        expect(new Set(records.map((record) => record.id)).size).toBe(records.length);
        for (const page of all) {
          expect(page.total).toBe(records.length);
          expect(sorted(page.groups)).toEqual(counts(records, "status"));
        }
        return records;
      };
      const withFinance = await entriesOf(memberToken);
      expect(withFinance.length).toBeGreaterThanOrEqual(122);
      const { revision } = await members(adminToken);
      await members(adminToken, { revision, members: [] });
      const own = await entriesOf(memberToken);
      const mine = await owner<{ id: string }>(`SELECT record_id::text AS id FROM back_office_record_index WHERE org_id = $1 AND object_id = 'timeEntries' AND owner_id = $2`, [orgId, member]);
      expect(own.map((record) => record.id).sort()).toEqual(mine.map((row) => row.id).sort());
      expect(own.every((record) => record.ownerId === member)).toBe(true);
      expect(own.length).toBe(121);
      // No billing type, no money field, no total of one; a finance cursor is not continued.
      for (const objectId of BILLING) await query(memberToken, { objectId, limit: 1 }, 403);
      await query(memberToken, { objectId: "timeEntries", sumFields: ["hourlyRate"] }, 400);
      await members(adminToken, { revision: revision + 1, members: null });
      const started: Page = await query(memberToken, { objectId: "timeEntries", limit: 1 });
      const { revision: now } = await members(adminToken);
      await members(adminToken, { revision: now, members: [] });
      await query(memberToken, { objectId: "timeEntries", limit: 1, cursor: started.nextCursor }, 400);
      expect((await query(adminToken, { objectId: "billingItems", limit: 1 })).total).toBe(5001 + written.length);
    }, 900_000);
  });

  describe("by container (protocol 2)", () => {
    type Pulled = { records: number; removed: string[]; resets: string[]; accepted: string[]; conflicts: { id: string; message: string }[]; pages: number };
    /** A computer on protocol 2: what it holds, by container, and where. */
    const computer = (bearer: string) => {
      const records = new Map<string, { container: string; record: unknown }>();
      let held: { position: string; containers: string[] }[] = [];
      const pull = async (changes: unknown[] = []): Promise<Pulled> => {
        const got: Pulled = { records: 0, removed: [], resets: [], accepted: [], conflicts: [], pages: 0 };
        for (let first = true; ; first = false) {
          const response = await call("POST", "/api/back-office", bearer, { protocol: 2, orderedListFields: true, held, changes: first ? changes : [] });
          expect(response.status, await response.clone().text()).toBe(200);
          const page = BackOfficeContainerPageSchema.parse(await response.json());
          if (first) Object.assign(got, { accepted: page.accepted, conflicts: page.conflicts });
          got.pages++;
          for (const update of page.updates) {
            if (update.reset) {
              got.resets.push(update.container);
              for (const [id, kept] of records) if (kept.container === update.container) records.delete(id);
            }
            for (const record of update.records) records.set(record.id, { container: update.container, record });
            for (const id of update.removed) records.delete(id);
            got.records += update.records.length;
            got.removed.push(...update.removed);
          }
          // What it may no longer hold goes with its container.
          const listed = new Set(page.held.flatMap((group) => group.containers));
          for (const [id, kept] of records) if (!listed.has(kept.container)) records.delete(id);
          held = page.held;
          if (!page.more) return got;
        }
      };
      return { records, pull, containers: () => held.flatMap((group) => group.containers).sort(), ids: () => [...records.keys()].sort() };
    };
    const memos = { id: "memos", label: "Memo", plural: "Memos", description: "", icon: "database", protected: false, archived: false,
      fields: [{ id: "name", label: "Name", type: "text", protected: false, required: true, multiple: false, options: [], visibility: "normal" },
        { id: "matter", label: "Matter", type: "relation", target: "matters", protected: false, required: false, multiple: false, options: [], visibility: "normal" }] };
    const withThird = async () => {
      plane.directory = { ...directory(), users: [...directory().users, { userId: third, name: "Tim Third", email: "tim@firm.test" }],
        members: [...directory().members, { userId: third, role: "org:member" }] };
      await ensureConnected();
      await pollOnce();
      const tokens = await Promise.all([token(admin), token(member), token(third)]);
      await sync(tokens[1]);
      return tokens;
    };
    const switched = (on: boolean) => ({ ...model, objects: model.objects.map((object) => object.id === "matters" ? { ...object, createProjects: on } : object) });
    const json = async <T = { [key: string]: unknown }>(response: Response, status = 200): Promise<T> => {
      expect(response.status, await response.clone().text()).toBe(status);
      return response.json();
    };

    it("keeps each computer, step by step, as a fresh read would leave it, and tells it only of records it could read", async () => {
      const [adminToken, memberToken, thirdToken] = await withThird();
      const people: [string, string][] = [[admin, adminToken], [member, memberToken], [third, thirdToken]];
      const computers = new Map(people.map(([user, bearer]) => [user, computer(bearer)]));
      const seen = new Map(people.map(([user]) => [user, new Set<string>()]));
      const last = new Map<string, Pulled>();
      /** Every computer pulls; each is what a fresh read (protocol 2) and protocol 1 give, and was never told of a record it could not read. */
      const check = async (core = false) => {
        resetIntakeRateLimits();
        for (const [user, bearer] of people) {
          const device = computers.get(user);
          if (!device) throw new Error("no computer");
          const pulled = await device.pull();
          last.set(user, pulled);
          // The core is read again only where a step says so.
          expect(pulled.resets.includes("core")).toBe(core);
          const fresh = computer(bearer);
          await fresh.pull();
          expect(Object.fromEntries(device.records)).toEqual(Object.fromEntries(fresh.records));
          expect(device.containers()).toEqual(fresh.containers());
          expect(device.ids()).toEqual((await sync(bearer)).records.map((row) => row.id).sort());
          for (const id of [...pulled.removed, ...device.ids()]) expect(seen.get(user)?.has(id) || device.records.has(id), `${user} told of ${id}`).toBe(true);
          for (const id of device.ids()) seen.get(user)?.add(id);
        }
        resetIntakeRateLimits();
      };
      await check(true);
      expect((await sync(adminToken, [modelChange({ ...switched(true), objects: [...switched(true).objects, memos] })])).conflicts).toEqual([]);
      // A new type changes the core's fields: it is read again.
      await check(true);

      // A client everyone reads; a matter of the member and the third, with its project record (automatic) and memos.
      const team: Sharing = { entries: [{ kind: "user", id: third, role: "edit" }], follows: false };
      const client = await saved(memberToken, create("clients", { name: "Mandantin" }));
      let matter = await saved(memberToken, create("matters", { name: "Akte", clients: [client.id] }, { access: "members", sharing: team }));
      const project = matterProjectId(matter.id);
      const memo = await saved(memberToken, create("memos", { name: "Vermerk", matter: matter.id }));
      await check();
      expect(computers.get(third)?.containers()).toContain(`project:${project}`);
      expect(computers.get(admin)?.containers()).not.toContain(`project:${project}`);
      for (const id of [matter.id, memo.id, project]) expect(computers.get(third)?.records.has(id)).toBe(true);

      // The third opens the project (made for its owner); a project link (as time entries do) needs it: the two who have it get the link.
      await json(await call("POST", "/api/projects", thirdToken, { id: project, name: "Akte", scope: { documents: false, notes: true, tasks: true, recordings: false, metadata: true },
        access: "members", memberIds: [], layout: 2 }), 201);
      await check();
      const open = await saved(memberToken, create("matters", { name: "Offen" }, { sharing: { entries: [{ kind: "firm", role: "edit" }], follows: false } }));
      const entry = await saved(memberToken, create("projectLinks", { name: "Akte", projectId: project, matter: open.id }));
      await check();
      expect(computers.get(third)?.records.has(entry.id)).toBe(true);
      expect(computers.get(member)?.records.has(entry.id)).toBe(true);
      expect(computers.get(admin)?.records.has(entry.id)).toBe(false);

      // The matter restricted to its owner: the third loses it, what names it, the project and its container.
      matter = await saved(memberToken, edit(matter, { sharing: { entries: [], follows: false } }, ["sharing"]));
      await check();
      expect(last.get(third)?.removed.sort()).toEqual([matter.id, memo.id, entry.id].sort());
      expect(computers.get(third)?.containers()).not.toContain(`project:${project}`);
      expect(last.get(admin)).toMatchObject({ records: 0, removed: [] });
      // Opened again: the project's container is read from the start.
      matter = await saved(memberToken, edit(matter, { sharing: team }, ["sharing"]));
      await check();
      expect(last.get(third)?.resets).toEqual([`project:${project}`]);
      resetIntakeRateLimits();

      // The project's members through its route: the admin gets the project and the link, and loses them again.
      await json(await call("PATCH", `/api/projects/${project}`, memberToken, { members: [{ userId: admin, role: "viewer" }] }));
      await check();
      expect(computers.get(admin)?.containers()).toContain(`project:${project}`);
      expect(computers.get(admin)?.records.has(entry.id)).toBe(true);
      await json(await call("PATCH", `/api/projects/${project}`, memberToken, { members: [] }));
      await check();
      expect(computers.get(admin)?.containers()).not.toContain(`project:${project}`);
      expect(last.get(admin)?.removed).toEqual([entry.id]);

      // A client that follows the matters naming it: "apply to existing" makes it the matter team's.
      const rule: NonNullable<BackOfficeModel["objects"][number]["accessRule"]> = { newRecords: "linked", follow: { objectId: "matters", fieldId: "clients" } };
      expect((await sync(adminToken, [modelChange(withRule("clients", rule))])).conflicts).toEqual([]);
      await check();
      await json(await call("POST", "/api/back-office/access-rule", adminToken, { objectId: "clients", rule, apply: true }));
      await check();
      expect(last.get(admin)?.removed).toEqual([client.id]);
      expect(computers.get(third)?.records.has(client.id)).toBe(true);
      // The matter names it no more: the third loses it; named again, it comes back.
      matter = await saved(memberToken, edit(matter, { values: { clients: [] } }));
      await check();
      expect(last.get(third)?.removed).toEqual([client.id]);
      matter = await saved(memberToken, edit(matter, { values: { clients: [client.id] } }));
      await check();
      expect(computers.get(third)?.records.has(client.id)).toBe(true);
      resetIntakeRateLimits();

      // A new project's record following no matter, private; its owner turns following on.
      const own = await saved(memberToken, create("projects", { name: "Eigen", matters: [matter.id] }, { access: "members", sharing: { entries: [], follows: false } }));
      await check();
      expect(computers.get(third)?.containers()).not.toContain(`project:${own.id}`);
      await saved(memberToken, edit(own, { sharing: { entries: [], follows: true } }, ["sharing"]));
      await check();
      expect(computers.get(third)?.containers()).toContain(`project:${own.id}`);

      // The third becomes a firm admin: nothing to read changes.
      plane.directory = { ...directory(), users: [...directory().users, { userId: third, name: "Tim Third", email: "tim@firm.test" }],
        members: [...directory().members, { userId: third, role: "org:admin" }] };
      await pollOnce();
      await check();
      expect(last.get(third)).toMatchObject({ records: 0, removed: [], resets: [] });
      // Archived, a record stays and comes again; a new field reads the core again.
      await saved(memberToken, edit(memo, { archivedAt: now }, ["archive"]));
      await check();
      expect(last.get(third)).toMatchObject({ records: 1, removed: [] });
      const field = { id: "court", label: "Court", type: "text", protected: false, required: false, multiple: false, options: [], visibility: "normal" };
      expect((await sync(adminToken, [modelChange({ ...model, objects: model.objects.map((object) => object.id === "matters" ? { ...object, fields: [...object.fields, field] } : object) })])).conflicts).toEqual([]);
      await check(true);
      expect(last.get(third)?.resets).toEqual(["core"]);
    });

    it("sends a sharing change on one matter to who it concerns, and nothing to anyone else, in a directory of thousands", async () => {
      const [adminToken, memberToken, thirdToken] = await withThird();
      expect((await sync(adminToken, [modelChange({ ...switched(false), objects: [...model.objects, memos] })])).conflicts).toEqual([]);
      const team: Sharing = { entries: [{ kind: "user", id: third, role: "edit" }], follows: false };
      const matter = await saved(memberToken, create("matters", { name: "Akte" }, { access: "members", sharing: team }));
      const named = Array.from({ length: 50 }, (_, index) => create("memos", { name: `Vermerk ${index}`, matter: matter.id }));
      const others = Array.from({ length: 3000 }, (_, index) => create("clients", { name: `Mandant ${index}` }));
      for (let index = 0; index < named.length + others.length; index += 100) {
        resetIntakeRateLimits();
        expect((await sync(memberToken, [...named, ...others].slice(index, index + 100))).conflicts).toEqual([]);
      }
      resetIntakeRateLimits();
      const [ada, max, tim] = [computer(adminToken), computer(memberToken), computer(thirdToken)];
      for (const device of [ada, max, tim]) {
        const first = await device.pull();
        expect(first.pages).toBeGreaterThan(5);
      }
      expect(tim.records.size).toBe(3051);
      expect(ada.records.size).toBe(3000);

      // The third is taken off the matter: it loses the matter and its 50 memos, and gets nothing else.
      const current = (await sync(memberToken)).records.find((row) => row.id === matter.id);
      if (!current) throw new Error("The matter is its owner's.");
      await saved(memberToken, edit(current, { sharing: { entries: [], follows: false } }, ["sharing"]));
      resetIntakeRateLimits();
      const [toAda, toMax, toTim] = [await ada.pull(), await max.pull(), await tim.pull()];
      expect(toTim).toMatchObject({ records: 0, resets: [], pages: 1 });
      expect(toTim.removed.sort()).toEqual([matter.id, ...named.map((change) => change.data.id)].sort());
      expect(toAda).toMatchObject({ records: 0, removed: [], resets: [], pages: 1 });
      expect(toMax).toMatchObject({ records: 1, removed: [], resets: [], pages: 1 });
      // Given back: the 51 again, nothing else.
      await saved(memberToken, edit({ ...current, revision: current.revision + 1 }, { sharing: team }, ["sharing"]));
      resetIntakeRateLimits();
      expect(await tim.pull()).toMatchObject({ records: 51, removed: [], resets: [] });
      expect(await ada.pull()).toMatchObject({ records: 0, removed: [], resets: [] });
    });

    it("never names a record to someone who could not read it, takes queued changes as protocol 1 does, and leaves protocol 1 as it was", async () => {
      const [adminToken, memberToken, thirdToken] = await withThird();
      const tim = computer(thirdToken), ada = computer(adminToken);
      await tim.pull();
      await ada.pull();
      // Private to the member, changed and shared with the admin and taken back before anyone syncs.
      const secret = await saved(memberToken, create("clients", { name: "Geheim" }, { access: "members", sharing: { entries: [], follows: false } }));
      let shared = await saved(memberToken, edit(secret, { sharing: { entries: [{ kind: "user", id: admin, role: "view" }], follows: false } }, ["sharing"]));
      shared = await saved(memberToken, edit(shared, { sharing: { entries: [], follows: false } }, ["sharing"]));
      await saved(memberToken, edit(shared, { values: { name: "Noch geheimer" } }));
      const toTim = await tim.pull();
      expect(toTim.removed).not.toContain(secret.id);
      expect(tim.records.has(secret.id)).toBe(false);
      // The admin could read it after their position: its id may come, nothing more.
      const toAda = await ada.pull();
      expect(toAda.removed).toEqual([secret.id]);
      expect(ada.records.has(secret.id)).toBe(false);
      resetIntakeRateLimits();

      // Queued changes: accepted, refused and conflicting as protocol 1 answers them.
      const viewOnly = await saved(memberToken, create("clients", { name: "Ansicht" }, { sharing: { entries: [{ kind: "user", id: third, role: "view" }], follows: false } }));
      const fresh = create("clients", { name: "Von Tim" }, { ownerId: third });
      const refused = edit(viewOnly, { values: { name: "Nein" } });
      const stale = edit({ ...viewOnly, revision: viewOnly.revision - 1 }, { values: { name: "Alt" } });
      const second = computer(thirdToken);
      const viaTwo = await second.pull([fresh, refused, stale]);
      const viaOne = await sync(thirdToken, [{ ...refused, id: randomUUID() }, { ...stale, id: randomUUID() }]);
      expect(viaTwo.accepted).toEqual([fresh.id]);
      const answers = (conflicts: { message: string }[]) => conflicts.map((conflict) => conflict.message);
      expect(answers(viaTwo.conflicts)).toEqual(answers(viaOne.conflicts));
      expect(viaTwo.conflicts.map((conflict) => conflict.id)).toEqual([refused.id, ...(viaOne.conflicts.length > 1 ? [stale.id] : [])]);
      expect(viaOne.conflicts[0]?.message).toMatch(/view only/);
      expect(second.records.has(fresh.data.id)).toBe(true);
      // Protocol 1 beside it: the same records, its paged read as before.
      expect(second.ids()).toEqual(viaOne.records.map((row) => row.id).sort());
      expect(await served(thirdToken)).toEqual(second.ids());
      // A position the firm cannot place (here: from another index) reads the container again.
      const page = BackOfficeContainerPageSchema.parse(await json(await call("POST", "/api/back-office", thirdToken,
        { protocol: 2, held: [{ position: "1.00000000.00000000.5", containers: ["core"] }], changes: [] })));
      expect(page.updates).toEqual([expect.objectContaining({ container: "core", reset: true })]);
      // That is the same data, read again; a position from a history this firm lacks (or the request's
      // cursor past the firm's) is from another copy: `behind`.
      expect(page.behind).toBe(false);
      const ahead = async (body: object) => BackOfficeContainerPageSchema.parse(await json(await call("POST", "/api/back-office", thirdToken,
        { protocol: 2, held: [], changes: [], ...body }))).behind;
      const [own] = page.held;
      expect(await ahead({ held: [own] })).toBe(false);
      expect(await ahead({ held: [{ ...own, position: own.position.replace(/\.\d+~[0-9a-f]+\./, ".99999~0123456789ab.") }] })).toBe(true);
      expect(await ahead({ cursor: page.cursor + 1 })).toBe(true);
      expect(await ahead({ cursor: page.cursor })).toBe(false);
      // An older firm server: protocol 2 is a bad request there (checked here by what protocol 1 refuses).
      expect((await call("POST", "/api/back-office", thirdToken, { protocol: 3, held: [], changes: [] })).status).toBe(400);
    });

    it("derives a task's sharing from its project and assignee: who gains it gets it at the next round, who loses it is told", async () => {
      const [adminToken, memberToken, thirdToken] = await withThird();
      const scope = { documents: false, notes: true, tasks: true, recordings: false, metadata: true };
      /** A project at the firm (its owner the member) with its record. */
      const project = async (name: string, access: "org" | "members", options: { tasks?: boolean; members?: { userId: string; role: string }[] } = {}) => {
        const id = randomUUID();
        await json(await call("POST", "/api/projects", memberToken, { id, name, scope: { ...scope, tasks: options.tasks ?? true }, access, members: options.members ?? [] }), 201);
        return saved(memberToken, create("projects", { name }, { id, access: "members", sharing: { entries: [], follows: false } }));
      };
      const open = await project("Offen", "org");
      const closed = await project("Geschlossen", "members", { members: [{ userId: admin, role: "viewer" }] });
      const own = await project("Eigen", "org", { tasks: false });
      resetIntakeRateLimits();
      // Without a project a task goes to what the type's rule gives (here: its creator) and its assignee.
      expect((await sync(adminToken, [modelChange(withRule("tasks", { newRecords: "creator" }))])).conflicts).toEqual([]);
      const contact = (userId: string) => saved(memberToken, create("people", { name: userId }, { id: memberContactId(orgId, userId), sourceId: memberSource(userId) }));
      const [thirdContact, adminContact] = [await contact(third), await contact(admin)];
      const values = { status: "Open", priority: "No priority", origin: "Desktop" };
      const latest = async (id: string) => {
        const found = (await sync(memberToken)).records.find((row) => row.id === id);
        if (!found) throw new Error("The task is its owner's.");
        return found;
      };
      // What a computer sends for its sharing is ignored.
      let task = await saved(memberToken, create("tasks", { name: "Frist", assignee: thirdContact.id, ...values }, { sharing: { entries: [{ kind: "firm", role: "manage" }], follows: true } }));
      expect(task.sharing).toEqual({ entries: [{ kind: "user", id: third, role: "edit" }], follows: false });
      expect(await served(thirdToken)).toContain(task.id);
      expect(await served(adminToken)).not.toContain(task.id);
      // The assignee, with edit only, hands it on: their entry goes to the new assignee.
      expect((await one(thirdToken, edit(task, { values: { assignee: adminContact.id } }))).conflict).toBeNull();
      task = await latest(task.id);
      expect(task.sharing).toEqual({ entries: [{ kind: "user", id: admin, role: "edit" }], follows: false });
      expect(await served(thirdToken)).not.toContain(task.id);
      resetIntakeRateLimits();
      // Moved (by the admin, with edit) into a project the firm reads: it follows the project and reaches a second member's computer at its next round.
      const [reader, both] = [computer(thirdToken), computer(adminToken)];
      for (const device of [reader, both]) await device.pull();
      expect(reader.ids()).not.toContain(task.id);
      task = await saved(adminToken, edit(task, { values: { project: open.id } }));
      expect(task.sharing).toEqual({ entries: [], follows: true });
      await reader.pull();
      expect(reader.records.get(task.id)?.container).toBe(`project:${open.id}`);
      await both.pull();
      // Into a project the writer cannot read: refused. Into one the second member does not read: it leaves their computer, the admin's keeps it.
      expect((await one(thirdToken, edit(task, { values: { project: closed.id } }))).conflict).toMatch(/accessible related record/);
      task = await saved(memberToken, edit(task, { values: { project: closed.id } }));
      expect((await reader.pull()).removed).toEqual([task.id]);
      expect(reader.ids()).not.toContain(task.id);
      expect((await both.pull()).removed).toEqual([]);
      expect(both.records.get(task.id)?.container).toBe(`project:${closed.id}`);
      resetIntakeRateLimits();
      // Into a project that keeps its tasks to itself: its owner's alone. Out of every project: the rule and the assignee again.
      task = await saved(memberToken, edit(task, { values: { project: own.id } }));
      expect(task.sharing).toEqual({ entries: [], follows: false });
      expect(await served(adminToken)).not.toContain(task.id);
      task = await saved(memberToken, edit(task, { values: { project: null } }));
      expect(task.sharing).toEqual({ entries: [{ kind: "user", id: admin, role: "edit" }], follows: false });
      // The firm-only fields stay the firm's, on a new task too; any member creates tasks.
      expect((await one(memberToken, edit(task, { values: { noteCount: 5 } }))).conflict).toMatch(/Only the firm writes a task's noteCount/);
      expect((await one(thirdToken, create("tasks", { name: "Neu", intakeEndpointId: inbox, ...values }))).conflict).toMatch(/intakeEndpointId/);
      expect((await saved(thirdToken, create("tasks", { name: "Neu", ...values }))).ownerId).toBe(third);
    });

    describe("the tasks of intake_tasks as records (template 10)", () => {
      const walled = randomUUID();
      const scope = { documents: false, notes: true, tasks: true, recordings: false, metadata: true };
      const owner = <T extends pg.QueryResultRow = pg.QueryResultRow>(text: string, values: unknown[] = []) =>
        ownerTransaction(async (client) => (await client.query<T>(text, values)).rows);
      /** The firm before template 10: no backfill has run. */
      const before = () => owner("DELETE FROM back_office_backfills WHERE org_id = $1", [orgId]);
      const records = async (objectId: string) => new Map((await owner<{ id: string; data: BackOfficeRecord }>(
        "SELECT id, data FROM back_office_records WHERE org_id = $1 AND object_id = $2", [orgId, objectId])).map((row) => [row.id, row.data]));
      const task = (values: { [key: string]: unknown }) => {
        const row = { id: randomUUID(), endpoint_id: null, origin: "desktop", created_by_user_id: member, title: "Aufgabe", description: "", status: "open", priority: 2, tags: [],
          due_date: null, due_date_day: null, assignee_user_id: null, assignment_note: null, workflow_hub_item_id: null, workflow_version: null, cloud_run_id: null,
          deleted_at: null, project_id: null, withdrawn_at: null, created_at: "2026-01-02T03:04:05Z", ...values };
        return owner(`INSERT INTO intake_tasks (id, org_id, endpoint_id, origin, created_by_user_id, title, description, status, priority, tags, due_date, due_date_day,
          assignee_user_id, assignment_note, workflow_hub_item_id, workflow_version, cloud_run_id, deleted_at, project_id, withdrawn_at, created_at, updated_at)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $21)`,
        [row.id, orgId, row.endpoint_id, row.origin, row.created_by_user_id, row.title, row.description, row.status, row.priority, JSON.stringify(row.tags), row.due_date,
          row.due_date_day, row.assignee_user_id, row.assignment_note, row.workflow_hub_item_id, row.workflow_version, row.cloud_run_id, row.deleted_at, row.project_id,
          row.withdrawn_at, row.created_at]).then(() => row.id);
      };
      const connect = async (desktopVisibility: "everyone" | "assignee_and_admins") => {
        plane.directory = { ...directory(), firm: { ...directory().firm, desktopVisibility },
          users: [...directory().users, { userId: third, name: "Tim Third", email: "tim@firm.test" }],
          members: [...directory().members, { userId: third, role: "org:member" }],
          taskSources: [...directory().taskSources, { endpointId: walled, name: "Vertraulich", visibility: "assignee_and_admins", initialStatus: "open", maxAttachmentBytes: 25_000_000, maxSubmissionBytes: 30_000_000 }] };
        await ensureConnected();
        await pollOnce();
        const tokens = await Promise.all([token(admin), token(member), token(third)]);
        await sync(tokens[1]);
        return tokens;
      };

      it("moves each task into a signed record once: values, owner, sharing by origin, archive, parked projects, long descriptions, links and counts", async () => {
        const [, memberToken] = await connect("assignee_and_admins");
        // What the tasks link to, and a project at the firm with its record; another whose record comes later.
        const [matter, client, person, company] = [await saved(memberToken, create("matters", { name: "Akte" })), await saved(memberToken, create("clients", { name: "Mandantin" })),
          await saved(memberToken, create("people", { name: "Zeugin" })), await saved(memberToken, create("companies", { name: "Gegnerin" }))];
        const placed = randomUUID(), later = randomUUID();
        for (const id of [placed, later]) await json(await call("POST", "/api/projects", memberToken, { id, name: "Akte", scope, access: "org" }), 201);
        const placedRecord = await saved(memberToken, create("projects", { name: "Akte" }, { id: placed, access: "members", sharing: { entries: [], follows: false } }));
        resetIntakeRateLimits();
        const long = "Sachverhalt. ".repeat(2000);
        const desktop = await task({ title: "Frist prüfen", description: long, status: "in_progress", priority: 1, tags: ["eilig"], due_date_day: "2026-02-03", assignee_user_id: third });
        const everyone = await task({ origin: "intake", endpoint_id: inbox, created_by_user_id: null, title: "Anfrage", assignee_user_id: member, assignment_note: "Arbeitsrecht",
          workflow_hub_item_id: randomUUID(), workflow_version: 3, cloud_run_id: "run-1" });
        const confidential = await task({ origin: "intake", endpoint_id: walled, created_by_user_id: null, title: "Vertraulich", assignee_user_id: third });
        const withdrawn = await task({ withdrawn_at: "2026-01-03T00:00:00Z" });
        const trashed = await task({ deleted_at: "2026-01-04T00:00:00Z" });
        const inProject = await task({ project_id: placed });
        const parked = await task({ project_id: later });
        for (const target of [matter, client, person, company, placedRecord])
          await owner("INSERT INTO native_record_links (org_id, kind, source_id, project_key, record_id) VALUES ($1, 'task', $2, '', $3)", [orgId, desktop, target.id]);
        await owner("INSERT INTO native_record_links (org_id, kind, source_id, project_key, record_id, present) VALUES ($1, 'task', $2, '', $3, false)", [orgId, everyone, matter.id]);
        for (const body of ["Erste", "Zweite"])
          await owner("INSERT INTO intake_task_notes (id, org_id, task_id, author_user_id, body) VALUES ($1, $2, $3, $4, $5)", [randomUUID(), orgId, desktop, member, body]);
        await owner("INSERT INTO intake_attachments (id, task_id, filename, content_type, size, sha256, bytes) VALUES ($1, $2, 'anlage.pdf', 'application/pdf', 1, 'x', '\\x00')", [randomUUID(), desktop]);
        const warned = vi.spyOn(console, "warn").mockImplementation(() => {});

        await before();
        await sync(memberToken);
        expect(warned.mock.calls.map((call) => String(call[0]))).toEqual(["Back Office: 1 task link(s) to records of other types were not carried into task records."]);
        warned.mockRestore();
        // The type's rule for new tasks comes from the firm's desktop visibility.
        expect(model.objects.find((object) => object.id === "tasks")?.accessRule).toEqual({ newRecords: "creator" });
        let tasks = await records("tasks");
        expect([...tasks.keys()].sort()).toEqual([desktop, everyone, confidential, trashed, inProject].sort());
        const people = await records("people");
        const contactOf = (userId: string) => [...people.values()].find((row) => row.sourceId === memberSource(userId));
        expect(contactOf(third)).toMatchObject({ id: memberContactId(orgId, third), values: { name: "Tim Third", email: "tim@firm.test", active: true }, ownerId: third });
        expect(contactOf(member)?.id).toBe(memberContactId(orgId, member));
        expect(tasks.get(desktop)).toMatchObject({
          ownerId: member, revision: 1, archivedAt: null,
          values: { name: "Frist prüfen", description: long.slice(0, 16000), status: "In progress", priority: "Urgent", dueDate: "2026-02-03T00:00:00", tags: ["eilig"], origin: "Desktop",
            assignee: memberContactId(orgId, third), matters: [matter.id], clients: [client.id], people: [person.id], companies: [company.id], noteCount: 2, attachmentCount: 2 },
          // Without a project: its creator, the assignee, and the rule (creator): nobody else.
          sharing: { entries: [{ kind: "user", id: third, role: "edit" }], follows: false },
        });
        const full = await owner<{ size: string }>("SELECT size FROM intake_attachments WHERE task_id = $1 AND filename = 'Description (full).md'", [desktop]);
        expect(full.map((row) => Number(row.size))).toEqual([Buffer.byteLength(long)]);
        expect(tasks.get(everyone)).toMatchObject({ ownerId: "firm:intake", values: { origin: "Intake", intakeEndpointId: inbox, intakeEndpointName: "Mandate inbox",
          assignmentNote: "Arbeitsrecht", workflowVersion: 3, cloudRunId: "run-1", assignee: memberContactId(orgId, member), noteCount: 0, attachmentCount: 0 },
          sharing: { entries: [{ kind: "firm", role: "edit" }, { kind: "user", id: member, role: "edit" }], follows: false } });
        expect(tasks.get(everyone)?.values).not.toHaveProperty("matters");
        expect(tasks.get(confidential)?.sharing).toEqual({ entries: [{ kind: "user", id: admin, role: "manage" }, { kind: "user", id: third, role: "edit" }], follows: false });
        expect(tasks.get(trashed)?.archivedAt).toBe("2026-01-04T00:00:00.000Z");
        expect(tasks.get(inProject)).toMatchObject({ values: { project: placed }, sharing: { entries: [], follows: true } });
        expect(tasks.has(withdrawn)).toBe(false);

        // Again, guarded or not: nothing changes.
        const written = JSON.stringify([...tasks.values()]);
        await sync(memberToken);
        await before();
        await sync(memberToken);
        expect(JSON.stringify([...(await records("tasks")).values()])).toBe(written);
        expect(await owner("SELECT name FROM back_office_backfills WHERE org_id = $1 ORDER BY name", [orgId])).toEqual([{ name: "calendarEntries" }, { name: "folderConnections" }, { name: "projectItems" }, { name: "tasks" }]);
        resetIntakeRateLimits();

        // The parked task comes with its project's record.
        await saved(memberToken, create("projects", { name: "Akte" }, { id: later, access: "members", sharing: { entries: [], follows: false } }));
        tasks = await records("tasks");
        expect(tasks.get(parked)).toMatchObject({ values: { project: later }, sharing: { entries: [], follows: true } });
        // An interrupted backfill (records written, no guard) goes on with what is left.
        const left = await task({ title: "Übrig" });
        await before();
        await sync(memberToken);
        tasks = await records("tasks");
        expect(tasks.get(left)?.values.name).toBe("Übrig");
        expect(JSON.stringify([...tasks.values()].filter((row) => row.id !== left && row.id !== parked))).toBe(written);
      });

      /** Tasks of the firm's own (one note each), moved by first pages of a paged sync: each request answering 409 keeps its batches. Answers each request's time. */
      const backfillAll = async (count: number) => {
        const [, memberToken] = await connect("everyone");
        await owner(`INSERT INTO intake_tasks (id, org_id, origin, created_by_user_id, title, description, assignee_user_id)
          SELECT gen_random_uuid(), $1, 'desktop', $2, 'Aufgabe ' || n, repeat('Text ', 50), (ARRAY[$2, $3, $4])[1 + n % 3] FROM generate_series(1, $5) n`, [orgId, member, admin, third, count]);
        await owner(`INSERT INTO intake_task_notes (id, org_id, task_id, author_user_id, body) SELECT gen_random_uuid(), $1, id, $2, 'Notiz' FROM intake_tasks WHERE org_id = $1`, [orgId, member]);
        await owner("ANALYZE intake_tasks, intake_task_notes");
        await before();
        const requests: number[] = [];
        for (let moved = 0; ;) {
          const started = performance.now();
          const response = await call("POST", "/api/back-office", memberToken, { protocol: 1, orderedListFields: true, cursor: 0, changes: [], page: { access: null } });
          requests.push(Math.round(performance.now() - started));
          if (response.status === 200) break;
          expect(response.status, await response.clone().text()).toBe(409);
          const now = (await records("tasks")).size;
          expect(now).toBeGreaterThan(moved);
          moved = now;
        }
        const tasks = await records("tasks");
        expect(tasks.size).toBe(count);
        expect([...tasks.values()].every((row) => row.values.noteCount === 1)).toBe(true);
        return requests;
      };

      it("moves a firm's tasks in batches, across requests when they take long", async () => {
        // No time for more than a batch a request (a test seam): each request moves one batch of 50.
        const limits = { ...BACKFILL };
        Object.assign(BACKFILL, { batch: 50, ms: 0 });
        try {
          expect(await backfillAll(120)).toHaveLength(4);
        } finally {
          Object.assign(BACKFILL, limits);
        }
      });

      // On demand: LEGALWORK_TASK_BACKFILL_MEASURE=1 pnpm test:integration -t "measures the backfill".
      it.skipIf(process.env.LEGALWORK_TASK_BACKFILL_MEASURE !== "1")("measures the backfill of 30,000 tasks", async () => {
        const requests = await backfillAll(30000);
        process.stdout.write(`TASK_BACKFILL ${JSON.stringify({ tasks: 30000, ms: requests.reduce((sum, ms) => sum + ms, 0), requests })}\n`);
      }, 300_000);

      it("deletes no pending revision without its signed one, as the tenant or the service", async () => {
        for (const role of ["legalwork_tenant", "legalwork_service"])
          await expect(ownerTransaction(async (client) => {
            const { rows: [pending] } = await client.query<{ id: string }>(`INSERT INTO back_office_revision_pending (org_id, transaction_id, entity_type, entity_id, actor, action, model_revision)
              VALUES ($1, txid_current(), 'record', $2, '{}', 'tasks.backfill', 0) RETURNING id`, [orgId, randomUUID()]);
            await client.query(`SET LOCAL ROLE ${role}`);
            await client.query("SELECT set_config('app.org_id', $1, true), set_config('app.back_office_finalize', '1', true)", [orgId]);
            await client.query("DELETE FROM back_office_revision_pending WHERE id = $1", [pending.id]);
          })).rejects.toThrow(/requires its signed revision/);
      });

      it("commits no record change whose revision is left unsigned, nor one whose pending revision is deleted", async () => {
        await connect("everyone");
        await before();
        const change = async (client: pg.PoolClient) => {
          await client.query("SELECT set_config('app.back_office_org', $1, true), set_config('app.back_office_actor', $2, true)", [orgId, JSON.stringify({ kind: "user", id: member })]);
          const id = randomUUID();
          await client.query(`INSERT INTO back_office_records (org_id, id, object_id, data, revision, seq)
            VALUES ($1, $2::uuid, 'people', jsonb_build_object('id', $2::text, 'objectId', 'people', 'values', '{}'::jsonb), 0, 0)`, [orgId, id]);
        };
        await expect(ownerTransaction(change)).rejects.toThrow(/without signed revision history/);
        await expect(ownerTransaction(async (client) => {
          await change(client);
          await client.query("SELECT set_config('app.back_office_finalize', '1', true)");
          await client.query("DELETE FROM back_office_revision_pending WHERE org_id = $1 AND transaction_id = txid_current()", [orgId]);
        })).rejects.toThrow(/requires its signed revision/);
      });

      describe("a task's parts, Intake's own writes and the old task sync", () => {
        const parts = (taskId: string) => `/api/back-office/records/${taskId}`;
        const upload = (bearer: string, taskId: string, id?: string) => {
          const form = new FormData();
          if (id) form.append("id", id);
          form.append("files[]", new File(["Vollmacht"], "Entwurf.txt", { type: "text/plain" }));
          return handle(new Request(`http://data.firm.test${parts(taskId)}/attachments`, { method: "POST", headers: { authorization: `Bearer ${bearer}` }, body: form }));
        };
        const answer = async (response: Response) => ({ status: response.status, body: await response.text() });
        const values = { status: "Open", priority: "No priority", origin: "Desktop" };

        it("serves a task's notes, attachments and intake to who reads it, takes changes from who edits it, and writes its counts for every reader's next round", async () => {
          const [adminToken, memberToken, thirdToken] = await connect("everyone");
          // A task in a project the admin views and the third does not have.
          const project = randomUUID();
          await json(await call("POST", "/api/projects", memberToken, { id: project, name: "Akte", scope, access: "members", members: [{ userId: admin, role: "viewer" }] }), 201);
          await saved(memberToken, create("projects", { name: "Akte" }, { id: project, access: "members", sharing: { entries: [], follows: false } }));
          const task = await saved(memberToken, create("tasks", { name: "Frist", project, ...values }));
          resetIntakeRateLimits();
          // Who cannot read the task learns nothing: every route answers as for a task that does not exist.
          const missing = randomUUID(), file = randomUUID();
          for (const [method, path] of [["GET", "/notes"], ["POST", "/notes"], ["GET", "/attachments"], ["GET", `/attachments/${file}`], ["DELETE", `/attachments/${file}`], ["GET", "/intake"]]) {
            const body = method === "POST" ? { id: randomUUID(), body: "Notiz" } : undefined;
            const got = await answer(await call(method, `${parts(task.id)}${path}`, thirdToken, body));
            expect(got.status, path).toBe(404);
            expect(got, path).toEqual(await answer(await call(method, `${parts(missing)}${path}`, thirdToken, body)));
          }
          expect(await answer(await upload(thirdToken, task.id))).toEqual(await answer(await upload(thirdToken, missing)));
          resetIntakeRateLimits();
          // Who views it reads, and may not add or remove.
          const viewer = computer(adminToken);
          await viewer.pull();
          expect(await json(await call("GET", `${parts(task.id)}/notes`, adminToken))).toEqual({ notes: [] });
          expect(await json(await call("GET", `${parts(task.id)}/attachments`, adminToken))).toEqual({ attachments: [] });
          expect(await json(await call("GET", `${parts(task.id)}/intake`, adminToken), 404)).toMatchObject({ code: "not_found" });
          expect(await json(await call("POST", `${parts(task.id)}/notes`, adminToken, { id: randomUUID(), body: "Nein" }), 403)).toMatchObject({ code: "forbidden" });
          expect((await upload(adminToken, task.id)).status).toBe(403);

          // Who edits it adds a note (sent twice: one) and a file (sent twice: one); the counts are the firm's write, which the viewer's next round brings.
          const note = { id: randomUUID(), body: "Vollmacht liegt vor.", createdAt: "2026-09-16T09:00:00.000Z" };
          const added = await json(await call("POST", `${parts(task.id)}/notes`, memberToken, note));
          expect(added).toEqual({ ...note, source: "member", authorUserId: member, authorName: "Max Member", authorEmail: "max@firm.test" });
          expect(await json(await call("POST", `${parts(task.id)}/notes`, memberToken, note))).toEqual(added);
          const attachment = randomUUID();
          const [stored] = (await json<{ attachments: unknown[] }>(await upload(memberToken, task.id, attachment), 201)).attachments;
          expect(stored).toMatchObject({ id: attachment, filename: "Entwurf.txt", size: 9 });
          expect(await json(await upload(memberToken, task.id, attachment))).toEqual({ attachments: [stored] });
          const written = (await records("tasks")).get(task.id);
          expect(written).toMatchObject({ revision: task.revision + 2, values: { noteCount: 1, attachmentCount: 1 } });
          expect((await viewer.pull()).records).toBe(1);
          expect(viewer.records.get(task.id)?.record).toEqual(written);
          const bytes = await call("GET", `${parts(task.id)}/attachments/${attachment}`, adminToken);
          expect(bytes.status).toBe(200);
          expect(await bytes.text()).toBe("Vollmacht");
          expect((await call("DELETE", `${parts(task.id)}/attachments/${attachment}`, adminToken)).status).toBe(403);
          for (let again = 0; again < 2; again++) expect(await json(await call("DELETE", `${parts(task.id)}/attachments/${attachment}`, memberToken))).toEqual({ ok: true });
          await viewer.pull();
          expect(viewer.records.get(task.id)?.record).toMatchObject({ values: { noteCount: 1, attachmentCount: 0 } });
          resetIntakeRateLimits();
          // Two notes at the same time: both counted.
          await Promise.all(["Erste", "Zweite"].map(async (body) => json(await call("POST", `${parts(task.id)}/notes`, memberToken, { id: randomUUID(), body }))));
          expect((await json<{ notes: unknown[] }>(await call("GET", `${parts(task.id)}/notes`, adminToken))).notes).toHaveLength(3);
          await viewer.pull();
          expect(viewer.records.get(task.id)?.record).toMatchObject({ values: { noteCount: 3, attachmentCount: 0 } });
        });

        it("answers LegalWork's old task sync 426 once the firm's model has tasks, and as before until then", async () => {
          await ensureConnected();
          await pollOnce();
          const memberToken = await token(member);
          // Back Office never synced: no model, the old routes as before.
          const { id } = await json<{ id: string }>(await call("POST", "/api/intake/tasks", memberToken, { title: "Alt" }), 201);
          expect((await json<{ tasks: { id: string }[] }>(await call("GET", "/api/intake/tasks", memberToken))).tasks.map((row) => row.id)).toEqual([id]);
          expect((await call("PATCH", `/api/intake/tasks/${id}`, memberToken, { status: "done" })).status).toBe(200);
          // The model has tasks: the task is a record, the old sync is refused, the members list stays.
          await sync(memberToken);
          expect((await records("tasks")).get(id)?.values).toMatchObject({ name: "Alt", status: "Done" });
          const old: [string, string, unknown?][] = [["GET", "/api/intake/tasks"], ["POST", "/api/intake/tasks", { title: "Neu" }], ["GET", `/api/intake/tasks/${id}`],
            ["PATCH", `/api/intake/tasks/${id}`, { note: "Notiz" }], ["DELETE", `/api/intake/tasks/${id}`], ["POST", `/api/intake/tasks/${id}/restore`],
            ["POST", `/api/intake/tasks/${id}/withdraw`], ["POST", `/api/intake/tasks/${id}/attachments`, {}], ["GET", `/api/intake/tasks/${id}/attachments/${randomUUID()}`],
            ["DELETE", `/api/intake/tasks/${id}/attachments/${randomUUID()}`]];
          for (const [method, path, body] of old)
            expect(await json(await call(method, path, memberToken, body), 426), `${method} ${path}`).toEqual({ code: "update_required", message: "Update LegalWork to keep syncing tasks." });
          expect((await call("GET", "/api/intake/members", memberToken)).status).toBe(200);
          expect((await records("tasks")).get(id)?.values.status).toBe("Done");
        });

        it("files Intake's tasks as records once its tasks are records, signed as Intake, for each address's readers; triage moves the access", async () => {
          const [adminToken, memberToken, thirdToken] = await connect("assignee_and_admins");
          resetIntakeRateLimits();
          const [tim, max] = [computer(thirdToken), computer(memberToken)];
          for (const device of [tim, max]) await device.pull();
          const workflow = randomUUID();
          const handover = (endpointId: string, title: string, submission: string | null): HandoverItem => {
            const id = randomUUID();
            plane.files.set(`${id}:0`, Buffer.from("%PDF-1"));
            return {
              id,
              payload: {
                task: { id, orgId, endpointId, submissionId: submission, title, description: "Bitte prüfen", dueDate: null, status: "open", priority: 1,
                  assigneeUserId: third, assignmentNote: "Arbeitsrecht", workflowHubItemId: workflow, workflowVersion: 2 },
                submission: submission === null ? null : { id: submission, channel: "email", senderEmail: "mandantin@example.test", authResults: null, rawPayload: { subject: "Anfrage" },
                  permissionDecision: "allowed", permissionReason: "known sender", receivedAt: "2026-09-16T08:00:00.000Z" },
              },
              files: [{ idx: 0, filename: "brief.pdf", contentType: "application/pdf", size: 6 }],
            };
          };
          const submission = randomUUID();
          plane.handover = [handover(inbox, "Anfrage", submission), handover(walled, "Vertraulich", null)];
          const [open, closed] = plane.handover.map((item) => item.id);
          await pollOnce();
          expect(plane.acknowledged).toEqual([open, closed]);
          const tasks = await records("tasks");
          const firm = { origin: "Intake", assignee: memberContactId(orgId, third), assignmentNote: "Arbeitsrecht", workflowHubItemId: workflow, workflowVersion: 2,
            noteCount: 0, attachmentCount: 1, status: "Open", priority: "Urgent", description: "Bitte prüfen" };
          expect(tasks.get(open)).toMatchObject({ ownerId: "firm:intake", values: { ...firm, name: "Anfrage", intakeEndpointId: inbox, intakeEndpointName: "Mandate inbox" },
            sharing: { entries: [{ kind: "firm", role: "edit" }, { kind: "user", id: third, role: "edit" }], follows: false } });
          expect(tasks.get(closed)).toMatchObject({ ownerId: "firm:intake", values: { ...firm, name: "Vertraulich", intakeEndpointId: walled, intakeEndpointName: "Vertraulich" },
            sharing: { entries: [{ kind: "user", id: admin, role: "manage" }, { kind: "user", id: third, role: "edit" }], follows: false } });
          // Signed as Intake, never as a member: the task with its row, its counts after its files.
          const history = await json<{ items: { actor: { id: string; kind: string }; action: string }[] }>(await call("GET", `/api/back-office/history?type=record&id=${closed}&plainVersions=true`, adminToken));
          expect(history.items.map((item) => [item.action, item.actor.id, item.actor.kind])).toEqual([["tasks.intake", "firm:intake", "system"], ["tasks.intake", "firm:intake", "system"]]);
          // The assignee's computer gets both at its next round, the member's only the open one; the submission is there for its readers.
          await tim.pull();
          expect(tim.ids()).toEqual(expect.arrayContaining([open, closed]));
          expect(tim.records.get(closed)?.record).toEqual(tasks.get(closed));
          await max.pull();
          expect(max.ids()).toContain(open);
          expect(max.ids()).not.toContain(closed);
          expect(await json(await call("GET", `${parts(open)}/intake`, thirdToken))).toMatchObject({ submission: { id: submission, channel: "email", rawPayload: { subject: "Anfrage" } } });
          expect((await call("GET", `${parts(closed)}/intake`, memberToken)).status).toBe(404);

          // Triage hands the confidential task to the member: their computer gets it, the third's loses it; the admins keep theirs.
          await withServiceDatabase("test", () => applyTriage(orgId, closed, { assigneeUserId: member, note: "Familienrecht", workflowHubItemId: null, workflowVersion: null }));
          const triaged = (await records("tasks")).get(closed);
          expect(triaged).toMatchObject({ revision: 3, values: { assignee: memberContactId(orgId, member), assignmentNote: "Familienrecht" },
            sharing: { entries: [{ kind: "user", id: admin, role: "manage" }, { kind: "user", id: member, role: "edit" }], follows: false } });
          expect(triaged?.values).not.toHaveProperty("workflowHubItemId");
          expect((await tim.pull()).removed).toEqual([closed]);
          await max.pull();
          expect(max.records.get(closed)?.record).toEqual(triaged);
          // The address goes, its tasks' files before it: the record's count follows, as Intake's write.
          await withServiceDatabase("test", () => deleteAttachmentsOfEndpoint(walled));
          expect((await records("tasks")).get(closed)).toMatchObject({ revision: 4, values: { attachmentCount: 0 } });
          expect((await records("tasks")).get(open)?.values.attachmentCount).toBe(1);
          // Before the backfill ran, a filed task is a row the backfill moves.
          await before();
          plane.handover = [handover(inbox, "Später", null)];
          const later = plane.handover[0].id;
          await pollOnce();
          expect((await records("tasks")).has(later)).toBe(false);
          await sync(memberToken);
          expect((await records("tasks")).get(later)).toMatchObject({ values: { name: "Später", attachmentCount: 1 } });
        });

        it("serves a task's parts to LegalWork's own client (apps/server eigenwelt-intake.ts, task-parts.fixture.ts)", async () => {
          await runFixture("./task-parts.fixture.ts");
        }, 120_000);

        it("brings a task with its parts to a project's readers, takes it with the switch and brings it back (apps/server task store, task-sharing.fixture.ts)", async () => {
          await connect("everyone");
          await runFixture("./task-sharing.fixture.ts");
        }, 300_000);

        it("erases a moved firm's tasks with their notes, attachments and objects, of rows and of records alike, and leaves another firm's", async () => {
          storage.on = true;
          const [, memberToken] = await connect("everyone");
          // A task made as a record (no row) with a note and a file, and a row of the old sync with its own.
          const made = await saved(memberToken, create("tasks", { name: "Frist", ...values }));
          resetIntakeRateLimits();
          await json(await call("POST", `${parts(made.id)}/notes`, memberToken, { id: randomUUID(), body: "Notiz" }));
          await json(await upload(memberToken, made.id), 201);
          const row = await task({ title: "Alt" });
          await owner("INSERT INTO intake_task_notes (org_id, task_id, author_user_id, body) VALUES ($1, $2, $3, 'Alt')", [orgId, row, member]);
          await withServiceDatabase("test", () => putAttachment({ taskId: row, filename: "alt.txt", contentType: "text/plain", bytes: Buffer.from("alt") }));
          // Another firm's task with both.
          await owner("INSERT INTO data_dir_firms (org_id, name) VALUES ($1, 'Andere') ON CONFLICT DO NOTHING", [otherOrg]);
          const other = randomUUID();
          await owner("INSERT INTO intake_tasks (id, org_id, title) VALUES ($1, $2, 'Fremd')", [other, otherOrg]);
          await owner("INSERT INTO intake_task_notes (org_id, task_id, author_user_id, body) VALUES ($1, $2, $3, 'Fremd')", [otherOrg, other, member]);
          await withServiceDatabase("test", () => putAttachment({ taskId: other, filename: "fremd.txt", contentType: "text/plain", bytes: Buffer.from("fremd") }));
          const keys = async (taskIds: string[]) => (await owner<{ key: string }>("SELECT object_key AS key FROM intake_attachments WHERE task_id = ANY($1::uuid[])", [taskIds])).map((entry) => entry.key);
          const ours = await keys([made.id, row]);
          expect(ours).toHaveLength(2);
          for (const key of ours) expect(storage.objects.has(key)).toBe(true);

          // As the platform erases a firm that moved (self-hosted never erases): firm_data_erasable names the firm the transaction erases, and the service may delete its legal storage audit.
          const erasable = (body: string, grant: string) => owner(`CREATE OR REPLACE FUNCTION public.firm_data_erasable(firm text) RETURNS boolean LANGUAGE sql STABLE
            SET search_path TO 'pg_catalog', 'pg_temp' AS $$ ${body} $$; ${grant}`);
          await erasable("SELECT current_setting('app.erase_moved_firm', true) = firm", "GRANT DELETE ON public.dms_audit TO legalwork_service");
          try {
            await eraseHostedCopy(orgId);
          } finally {
            await erasable("SELECT false", "REVOKE DELETE ON public.dms_audit FROM legalwork_service");
          }
          await withServiceDatabase("test", () => processObjectDeletions());
          expect(await owner("SELECT id FROM intake_task_notes WHERE org_id = $1 OR task_id = ANY($2::uuid[])", [orgId, [made.id, row]])).toEqual([]);
          expect(await keys([made.id, row])).toEqual([]);
          for (const key of ours) expect(storage.objects.has(key)).toBe(false);
          expect(await owner("SELECT body FROM intake_task_notes WHERE org_id = $1", [otherOrg])).toEqual([{ body: "Fremd" }]);
          const [kept] = await keys([other]);
          expect(storage.objects.get(kept)?.toString()).toBe("fremd");
        });

        it("derives a project's task sharing again when its switch changes, it stops or starts again: who gained the tasks gets them, who lost them is told", async () => {
          const [adminToken, memberToken] = await connect("everyone");
          const project = randomUUID();
          await json(await call("POST", "/api/projects", memberToken, { id: project, name: "Akte", scope, access: "org" }), 201);
          await saved(memberToken, create("projects", { name: "Akte" }, { id: project, access: "members", sharing: { entries: [], follows: false } }));
          const made = await saved(memberToken, create("tasks", { name: "Frist", project, ...values }));
          expect(made.sharing).toEqual({ entries: [], follows: true });
          const reader = computer(adminToken);
          await reader.pull();
          expect(reader.ids()).toContain(made.id);
          const switched = async (tasks: boolean) => json(await call("PATCH", `/api/projects/${project}`, memberToken, { scope: { ...scope, tasks } }));
          const sharing = async () => (await records("tasks")).get(made.id)?.sharing;
          await switched(false);
          expect(await sharing()).toEqual({ entries: [], follows: false });
          expect((await reader.pull()).removed).toEqual([made.id]);
          // Sent again: nothing to change.
          const revision = (await records("tasks")).get(made.id)?.revision;
          await switched(false);
          expect((await records("tasks")).get(made.id)?.revision).toBe(revision);
          await switched(true);
          expect(await sharing()).toEqual({ entries: [], follows: true });
          await reader.pull();
          expect(reader.ids()).toContain(made.id);
          resetIntakeRateLimits();
          // Stopped: its owner's alone; started again with its tasks shared: the project's readers' again.
          await json(await call("DELETE", `/api/projects/${project}`, memberToken));
          expect(await sharing()).toEqual({ entries: [], follows: false });
          // It goes with the project's container, which the reader no longer holds.
          await reader.pull();
          expect(reader.ids()).not.toContain(made.id);
          await json(await call("POST", "/api/projects", memberToken, { id: project, name: "Akte", scope, access: "org" }));
          expect(await sharing()).toEqual({ entries: [], follows: true });
          await reader.pull();
          expect(reader.records.get(made.id)?.record).toEqual((await records("tasks")).get(made.id));
          const history = await json<{ items: { action: string; actor: { id: string } }[] }>(await call("GET", `/api/back-office/history?type=record&id=${made.id}&plainVersions=true`, memberToken));
          expect(history.items.filter((item) => item.action === "tasks.sharing").map((item) => item.actor.id)).toEqual([member, member, member, member]);
          // Who reads it through its project reads its history too.
          const theirs = await json<{ items: { action: string }[] }>(await call("GET", `/api/back-office/history?type=record&id=${made.id}&plainVersions=true`, adminToken));
          expect(theirs.items.map((item) => item.action)).toEqual(history.items.map((item) => item.action));
        });

        it("never leaves an Intake task readable by no one: the project's switch, triage and a member's move", async () => {
          const [, memberToken] = await connect("everyone");
          const project = randomUUID();
          await json(await call("POST", "/api/projects", memberToken, { id: project, name: "Akte", scope, access: "org" }), 201);
          await saved(memberToken, create("projects", { name: "Akte" }, { id: project, access: "members", sharing: { entries: [], follows: false } }));
          const intake = { origin: "intake", endpoint_id: inbox, created_by_user_id: null, assignee_user_id: third };
          const filed = await task({ ...intake, title: "Anfrage", project_id: project });
          await before();
          await sync(memberToken);
          expect((await records("tasks")).get(filed)).toMatchObject({ values: { project }, sharing: { entries: [], follows: true } });
          const made = await saved(memberToken, create("tasks", { name: "Frist", project, ...values }));
          resetIntakeRateLimits();
          // The switch off: the Intake task leaves the project, with its address's rule and its assignee; a member's task stays, its owner's alone.
          await json(await call("PATCH", `/api/projects/${project}`, memberToken, { scope: { ...scope, tasks: false } }));
          const tasks = await records("tasks");
          expect(tasks.get(filed)?.values).not.toHaveProperty("project");
          expect(tasks.get(filed)?.sharing).toEqual({ entries: [{ kind: "firm", role: "edit" }, { kind: "user", id: third, role: "edit" }], follows: false });
          expect(tasks.get(made.id)).toMatchObject({ values: { project }, sharing: { entries: [], follows: false } });
          // A member may not move it back into the project while it keeps its tasks to itself.
          const moved = await one(memberToken, edit(tasks.get(filed) ?? made, { values: { project } }));
          expect(moved.conflict).toMatch(/came in through Intake/);
          // Triage of an Intake task whose row names the project files it without the project.
          const later = await task({ ...intake, title: "Später", project_id: project });
          await withServiceDatabase("test", () => applyTriage(orgId, later, { assigneeUserId: member, note: "", workflowHubItemId: null, workflowVersion: null }));
          const triaged = (await records("tasks")).get(later);
          expect(triaged?.values).not.toHaveProperty("project");
          expect(triaged?.sharing).toEqual({ entries: [{ kind: "firm", role: "edit" }, { kind: "user", id: member, role: "edit" }], follows: false });
        });

        it("reads a task from its record once tasks are records: retriage, the submission's task, triage's answer, the calendar feed and the old calendar sync's task links", async () => {
          const [adminToken, memberToken, thirdToken] = await connect("everyone");
          // Intake files a task from a submission; a member then edits its record.
          const submission = randomUUID(), id = randomUUID();
          plane.files.set(`${id}:0`, Buffer.from("%PDF-1"));
          plane.handover = [{ id, payload: {
            task: { id, orgId, endpointId: inbox, submissionId: submission, title: "Anfrage", description: "Bitte prüfen", dueDate: null, status: "open", priority: 1,
              assigneeUserId: null, assignmentNote: null, workflowHubItemId: null, workflowVersion: null },
            submission: { id: submission, channel: "email", senderEmail: "mandantin@example.test", authResults: null, rawPayload: {}, permissionDecision: "allowed",
              permissionReason: "known sender", receivedAt: "2026-09-16T08:00:00.000Z" } },
            files: [{ idx: 0, filename: "brief.pdf", contentType: "application/pdf", size: 6 }] }];
          await pollOnce();
          const filed = (await records("tasks")).get(id);
          if (!filed) throw new Error("Intake filed no record.");
          await saved(memberToken, edit(filed, { values: { name: "Kündigung prüfen", description: "Frist beachten", status: "In progress", dueDate: "2026-10-01" } }));
          expect(await withServiceDatabase("test", () => taskForRetriage(orgId, submission))).toEqual({ id, title: "Kündigung prüfen", description: "Frist beachten", attachmentFilenames: ["brief.pdf"] });
          const wire = { id, title: "Kündigung prüfen", description: "Frist beachten", status: "in_progress", dueDate: "2026-10-01T00:00:00", submissionId: submission, endpointId: inbox };
          expect(await withServiceDatabase("test", () => taskOfSubmission(orgId, submission))).toMatchObject(wire);
          expect(await withServiceDatabase("test", () => applyTriage(orgId, id, { assigneeUserId: third, note: "Arbeitsrecht", workflowHubItemId: null, workflowVersion: null })))
            .toMatchObject({ ...wire, assigneeUserId: third, assigneeName: "Tim Third", assignmentNote: "Arbeitsrecht" });

          // A task made as a record, with a due date, in a project the admin reads: in the admin's feed, not in the third's.
          const project = randomUUID();
          await json(await call("POST", "/api/projects", memberToken, { id: project, name: "Akte", scope, access: "members", members: [{ userId: admin, role: "viewer" }] }), 201);
          await saved(memberToken, create("projects", { name: "Akte" }, { id: project, access: "members", sharing: { entries: [], follows: false } }));
          const due = await saved(memberToken, create("tasks", { name: "Schriftsatz", dueDate: "2026-11-02", project, ...values }));
          resetIntakeRateLimits();
          const feed = async (bearer: string) => {
            const { token: link } = await json<{ token: string }>(await call("POST", "/api/calendar/feeds", bearer, { projectId: null }), 201);
            return (await call("GET", `/api/calendar/feed/${link}`)).text();
          };
          const ours = await feed(adminToken);
          expect(ours).toContain(`task-${due.id}@legalwork`);
          expect(ours).toContain("Schriftsatz");
          expect(ours).toContain(`task-${id}@legalwork`);
          expect(await feed(thirdToken)).not.toContain(`task-${due.id}@legalwork`);
          // The old calendar sync (while calendar entries are not records yet) keeps a deadline's link to a task of the project that exists only as a record.
          await owner("DELETE FROM back_office_backfills WHERE org_id = $1 AND name = 'calendarEntries'", [orgId]);
          const entry = { id: randomUUID(), uid: "frist@legalwork.test", projectId: project, title: "Frist", description: "", start: "2026-11-02", end: null, kind: "deadline", status: "active",
            timeZone: "Europe/Berlin", assigneeUserId: null, taskIds: [due.id, randomUUID()], attachmentPaths: [], sessionIds: [], reminders: [], verified: true, revision: 0,
            provenance: { kind: "manual", source: "", reason: "" }, createdAt: now, updatedAt: now, deletedAt: null,
            ical: "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//test//EN\r\nBEGIN:VEVENT\r\nUID:frist@legalwork.test\r\nDTSTAMP:20260101T000000Z\r\nDTSTART;VALUE=DATE:20261102\r\nSUMMARY:Frist\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n" };
          const synced = await json<{ items: { taskIds: string[] }[] }>(await call("POST", `/api/projects/${project}/calendar`, memberToken, { items: [{ data: entry, baseRevision: 0 }] }));
          expect(synced.items.map((item) => item.taskIds)).toEqual([[due.id]]);
        });

        it("takes and serves no task links once the model has tasks: they are the record's fields; a deadline's links stay", async () => {
          const [, memberToken] = await connect("everyone");
          const client = await saved(memberToken, create("clients", { name: "Mandantin" }));
          const made = await saved(memberToken, create("tasks", { name: "Frist", ...values }));
          await owner("INSERT INTO native_record_links (org_id, kind, source_id, project_key, record_id, present) VALUES ($1, 'task', $2, '', $3, true)", [orgId, made.id, client.id]);
          const linked = await json<{ links: unknown[]; accepted: string[] }>(await call("POST", "/api/back-office/native-links", memberToken,
            { changes: [{ kind: "task", sourceId: made.id, projectKey: "", recordId: client.id, stamp: randomUUID(), present: true }] }));
          expect(linked).toEqual({ links: [], accepted: [] });
        });
      });

      describe("calendar entries as records (template 11)", () => {
        const taskValues = { status: "Open", priority: "No priority", origin: "Desktop" };
        /** An entry's iCal, as LegalWork writes one; `lines`: more of its event's properties. */
        const ical = (uid: string, title: string, day: string, lines = "") =>
          `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//test//EN\r\nBEGIN:VEVENT\r\nUID:${uid}\r\nDTSTAMP:20260101T000000Z\r\nDTSTART;VALUE=DATE:${day.replaceAll("-", "")}\r\nSUMMARY:${title}\r\n${lines}END:VEVENT\r\nEND:VCALENDAR\r\n`;
        /** An entry of LegalWork's old calendar sync, in project_calendars. */
        const entry = async (projectId: string, item: { [key: string]: unknown } = {}) => {
          const id = randomUUID(), uid = `${id}@legalwork`;
          const data = { id, uid, projectId, kind: "deadline", title: "Frist", description: "", start: "2026-11-02", end: null, timeZone: "Europe/Berlin", status: "active",
            verified: true, assigneeUserId: null, taskIds: [], attachmentPaths: [], sessionIds: [], reminders: [], provenance: { kind: "manual", source: "", reason: "" },
            ical: ical(uid, "Frist", "2026-11-02"), revision: 1, createdAt: now, updatedAt: now, deletedAt: null, ...item };
          await owner("INSERT INTO project_calendars (project_id, id, uid, revision, operation_hash, data) VALUES ($1, $2, $3, 1, 'x', $4)", [projectId, data.id, data.uid, JSON.stringify(data)]);
          return data;
        };
        /** A project of the member's at the firm (with its record unless `record` is false). */
        const project = async (bearer: string, options: { calendar?: boolean; record?: boolean } = {}) => {
          const id = randomUUID();
          await json(await call("POST", "/api/projects", bearer, { id, name: "Akte", scope: { ...scope, calendar: options.calendar ?? true }, access: "org" }), 201);
          if (options.record !== false) await saved(bearer, create("projects", { name: "Akte" }, { id, access: "members", sharing: { entries: [], follows: false } }));
          return id;
        };

        it("moves each calendar entry into a signed record once: values, sharing by the switch, a long iCal as its file, deadline links, parked projects; the old calendar sync then answers 404", async () => {
          storage.on = true;
          try {
            const [, memberToken] = await connect("everyone");
            const [placed, closed, later] = [await project(memberToken), await project(memberToken, { calendar: false }), await project(memberToken, { record: false })];
            const matter = await saved(memberToken, create("matters", { name: "Akte" }));
            const todo = await saved(memberToken, create("tasks", { name: "Frist", project: placed, ...taskValues }));
            resetIntakeRateLimits();
            const long = "Sachverhalt ".repeat(1500);
            const deadline = await entry(placed, { assigneeUserId: third, taskIds: [todo.id, randomUUID()], reminders: [60, 1440], attachmentPaths: ["Akte/brief.pdf"],
              provenance: { kind: "manual", source: "ZPO", reason: "" } });
            const id = randomUUID();
            const folded = `DESCRIPTION:${long}`.match(/.{1,70}/g)?.join("\r\n ") ?? "";
            const imported = await entry(placed, { id, uid: `${id}@legalwork`, kind: "event", title: "Termin", description: long, provenance: { kind: "imported", source: "kalender.ics" },
              ical: ical(`${id}@legalwork`, "Termin", "2026-11-02", `${folded}\r\n`) });
            const gone = await entry(placed, { deletedAt: "2026-01-04T00:00:00.000Z" });
            const own = await entry(closed);
            const parked = await entry(later);
            for (const target of [matter.id, placed])
              await owner("INSERT INTO native_record_links (org_id, kind, source_id, project_key, record_id) VALUES ($1, 'deadline', $2, $3, $4)", [orgId, deadline.id, placed, target]);
            const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
            await before();
            await sync(memberToken);
            expect(warned.mock.calls.map((call) => String(call[0]))).toEqual(["Back Office: 1 deadline link(s) to records of other types were not carried into calendar entry records."]);
            warned.mockRestore();

            let entries = await records("calendarEntries");
            expect([...entries.keys()].sort()).toEqual([deadline.id, imported.id, gone.id, own.id].sort());
            expect(entries.get(deadline.id)).toMatchObject({ ownerId: member, revision: 1, archivedAt: null, sharing: { entries: [], follows: true }, values: {
              name: "Frist", kind: "Deadline", status: "Active", start: "2026-11-02", day: "2026-11-02", timeZone: "Europe/Berlin", verified: true, assignee: memberContactId(orgId, third),
              project: placed, tasks: [todo.id], matters: [matter.id], reminders: ["60", "1440"], attachmentPaths: "Akte/brief.pdf", provenance: "Manual", provenanceSource: "ZPO",
              uid: deadline.uid, ical: deadline.ical } });
            // A long iCal is the record's file, stored as an uploaded record file; the description is cut (the iCal has it whole).
            const moved = entries.get(imported.id);
            expect(moved?.values).toMatchObject({ kind: "Event", provenance: "Imported", provenanceSource: "kalender.ics", description: long.slice(0, 16000),
              icalFile: [{ recordId: imported.id, fieldId: "icalFile", name: "calendar.ics", contentType: "text/plain", size: Buffer.byteLength(imported.ical) }] });
            expect(moved?.values).not.toHaveProperty("ical");
            const [file] = await owner<{ key: string }>("SELECT object_key AS key FROM back_office_files WHERE org_id = $1 AND record_id = $2 AND uploaded_at IS NOT NULL", [orgId, imported.id]);
            expect(storage.objects.get(file.key)?.toString()).toBe(imported.ical);
            expect(entries.get(gone.id)?.archivedAt).toBe("2026-01-04T00:00:00.000Z");
            expect(entries.get(own.id)?.sharing).toEqual({ entries: [], follows: false });

            // Again, guarded or not: nothing changes. The parked entry comes with its project's record.
            const written = JSON.stringify([...entries.values()]);
            await before();
            await sync(memberToken);
            expect(JSON.stringify([...(await records("calendarEntries")).values()])).toBe(written);
            resetIntakeRateLimits();
            await saved(memberToken, create("projects", { name: "Akte" }, { id: later, access: "members", sharing: { entries: [], follows: false } }));
            entries = await records("calendarEntries");
            expect(entries.get(parked.id)).toMatchObject({ values: { project: later }, sharing: { entries: [], follows: true } });

            // The old calendar sync answers 404 (an older LegalWork keeps its entries and syncs its documents); a deadline's links are fields now.
            expect((await call("GET", `/api/projects/${placed}/calendar`, memberToken)).status).toBe(404);
            expect((await call("POST", `/api/projects/${placed}/calendar`, memberToken, { items: [] })).status).toBe(404);
            const linked = await json<{ links: unknown[]; accepted: string[] }>(await call("POST", "/api/back-office/native-links", memberToken,
              { changes: [{ kind: "deadline", sourceId: deadline.id, projectKey: placed, recordId: matter.id, stamp: randomUUID(), present: true }] }));
            expect(linked).toEqual({ links: [], accepted: [] });
          } finally {
            storage.on = false;
          }
        });

        it("brings an entry, a 1 MB iCal as its file, to a project's readers, takes it with the switch, brings it back, and answers a concurrent change as a conflict (apps/server calendar store, calendar-sharing.fixture.ts)", async () => {
          storage.on = true;
          try {
            await connect("everyone");
            await runFixture("./calendar-sharing.fixture.ts");
          } finally {
            storage.on = false;
          }
        }, 300_000);

        it("serves a firm's own finance field of tasks and calendar entries only to who has finance: sync, the calendar's readers, its feed", async () => {
          const [adminToken, memberToken] = await connect("everyone");
          const placed = await project(memberToken);
          await sync(adminToken);
          const fee = { id: "fee", label: "Fee", type: "text", protected: false, required: false, multiple: false, options: [], visibility: "finance" };
          expect((await sync(adminToken, [modelChange({ ...model, objects: model.objects.map((object) => ["tasks", "calendarEntries"].includes(object.id)
            ? { ...object, fields: [...object.fields, fee] } : object) })])).conflicts).toEqual([]);
          await sync(memberToken);
          const today = new Date().toISOString().slice(0, 10), uid = `${randomUUID()}@legalwork`;
          const due = await saved(memberToken, create("tasks", { name: "Gebühr", dueDate: today, project: placed, fee: "TASK-FEE-7", ...taskValues }));
          const made = await saved(memberToken, create("calendarEntries", { name: "Termin", kind: "Deadline", status: "Active", start: today, day: today, timeZone: "Europe/Berlin",
            verified: true, provenance: "Manual", uid, ical: ical(uid, "Termin", today), project: placed, fee: "ENTRY-FEE-7" }));
          const setFinance = async (list: string[] | null) => {
            resetIntakeRateLimits();
            const { revision } = await json<{ revision: number }>(await call("GET", "/api/back-office/billing-members", adminToken));
            await json(await call("PUT", "/api/back-office/billing-members", adminToken, { revision, members: list }));
          };
          const feed = async () => {
            resetIntakeRateLimits();
            const { token: link } = await json<{ token: string }>(await call("POST", "/api/calendar/feeds", memberToken, { projectId: null }), 201);
            return (await call("GET", `/api/calendar/feed/${link}`)).text();
          };
          const seen = async () => {
            const records = (await sync(memberToken)).records;
            const tasks = await withServiceDatabase("test", () => dueTaskRecords({ orgId, userId: member }, placed));
            const entries = await withServiceDatabase("test", () => visibleCalendarRecords({ orgId, userId: member }, placed));
            const text = await feed();
            expect(text).toContain(uid);
            expect(text).toContain(`task-${due.id}@legalwork`);
            expect(entries?.map((entry) => entry.item.id)).toEqual([made.id]);
            expect(JSON.stringify(entries)).not.toContain("ENTRY-FEE-7");
            expect(text).not.toMatch(/FEE-7/);
            return { task: records.find((record) => record.id === due.id)?.values.fee, entry: records.find((record) => record.id === made.id)?.values.fee,
              read: tasks?.find((task) => task.record.id === due.id)?.record.values.fee };
          };
          expect(await seen()).toEqual({ task: "TASK-FEE-7", entry: "ENTRY-FEE-7", read: "TASK-FEE-7" });
          await setFinance([]);
          expect(await seen()).toEqual({ task: undefined, entry: undefined, read: undefined });
          await setFinance([member]);
          expect(await seen()).toEqual({ task: "TASK-FEE-7", entry: "ENTRY-FEE-7", read: "TASK-FEE-7" });
        });

        it("derives an entry's sharing from its project's calendar switch, takes its links alone, wants the iCal with what it holds, answers a stale change as a conflict, and serves feeds and reminders from the records", async () => {
          const [adminToken, memberToken] = await connect("everyone");
          const placed = await project(memberToken);
          const matter = await saved(memberToken, create("matters", { name: "Akte" }));
          resetIntakeRateLimits();
          const today = new Date().toISOString().slice(0, 10), uid = `${randomUUID()}@legalwork`;
          // What a computer sends for its sharing is ignored: it follows the project.
          const made = await saved(memberToken, create("calendarEntries", { name: "Frist", kind: "Deadline", status: "Active", start: today, day: today, timeZone: "Europe/Berlin",
            verified: true, reminders: ["1440"], provenance: "Manual", uid, ical: ical(uid, "Frist", today), project: placed }, { sharing: { entries: [{ kind: "firm", role: "manage" }], follows: false } }));
          expect(made.sharing).toEqual({ entries: [], follows: true });
          const reader = computer(adminToken);
          await reader.pull();
          expect(reader.ids()).toContain(made.id);
          // Its links alone go without the iCal; its title does not.
          const linked = await saved(memberToken, edit(made, { values: { matters: [matter.id] } }));
          expect(linked.values.matters).toEqual([matter.id]);
          expect((await one(memberToken, edit(linked, { values: { name: "Neu" } }))).conflict).toMatch(/together with its iCal/);
          const renamed = await saved(memberToken, edit(linked, { values: { name: "Neu", ical: ical(uid, "Neu", today) } }));
          // A change from an older revision is a conflict, as LegalWork's calendar store expects.
          expect((await one(memberToken, edit(linked, { values: { verified: false } }))).conflict).toMatch(/changed on another device/);
          resetIntakeRateLimits();

          // Feeds and reminders read the records.
          const feed = async () => {
            const { token: link } = await json<{ token: string }>(await call("POST", "/api/calendar/feeds", adminToken, { projectId: null }), 201);
            return (await call("GET", `/api/calendar/feed/${link}`)).text();
          };
          expect(await feed()).toContain(uid);
          await withServiceDatabase("test", () => collectCloudCalendarReminders());
          const { reminders } = await json<{ reminders: { itemId: string; title: string; revision: number }[] }>(await call("POST", "/api/calendar/reminders", adminToken));
          expect(reminders.filter((reminder) => reminder.itemId === made.id)).toEqual([expect.objectContaining({ title: "Neu", revision: renamed.revision })]);

          // "Share calendar" off: the entry is its owner's alone and leaves the reader; on: back.
          const switched = async (calendar: boolean) => json(await call("PATCH", `/api/projects/${placed}`, memberToken, { scope: { ...scope, calendar } }));
          await switched(false);
          expect((await records("calendarEntries")).get(made.id)?.sharing).toEqual({ entries: [], follows: false });
          expect((await reader.pull()).removed).toEqual([made.id]);
          expect(await feed()).not.toContain(uid);
          await switched(true);
          await reader.pull();
          expect(reader.records.get(made.id)?.record).toEqual((await records("calendarEntries")).get(made.id));
          const history = await json<{ items: { action: string }[] }>(await call("GET", `/api/back-office/history?type=record&id=${made.id}&plainVersions=true`, memberToken));
          expect(history.items.filter((item) => item.action === "calendar.sharing")).toHaveLength(2);
        });
      });

      describe("a project's notes, Tabular Reviews and earlier runs as records (template 12)", () => {
        const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
        const files = (bearer: string, body: unknown) => call("POST", "/api/back-office/files", bearer, body);
        /** A record file as LegalWork's record file sync sends it: prepared, its bytes uploaded, committed. */
        const upload = async (bearer: string, objectId: string, recordId: string, fieldId: string, name: string, contentType: string, bytes: Buffer) => {
          const file = { id: randomUUID(), recordId, fieldId, name, size: bytes.byteLength, sha256: sha256(bytes), contentType };
          expect(await json(await files(bearer, { action: "prepare", objectId, file }))).toMatchObject({ uploaded: false });
          storage.objects.set(`uploads/back-office/${encodeURIComponent(orgId)}/${file.id}`, bytes);
          await json(await files(bearer, { action: "commit", id: file.id }));
          return BackOfficeFileSchema.parse(file);
        };
        const download = (bearer: string, file: { id: string; recordId: string; fieldId: string }, eventId?: string) =>
          files(bearer, { action: "download", id: file.id, recordId: file.recordId, fieldId: file.fieldId, ...(eventId ? { eventId } : {}) });
        const refused = async (response: Response) => ({ status: response.status, ...await response.json() });
        /** A project of the member's at the firm with its record: the admin edits it, the third views it. */
        const project = async (bearer: string) => {
          const id = randomUUID();
          await json(await call("POST", "/api/projects", bearer, { id, name: "Akte", scope: { ...scope, reviews: true }, access: "members",
            members: [{ userId: admin, role: "editor" }, { userId: third, role: "viewer" }] }), 201);
          await saved(bearer, create("projects", { name: "Akte" }, { id, access: "members", sharing: { entries: [], follows: false } }));
          return id;
        };
        const switched = (bearer: string, projectId: string, switches: { notes: boolean; reviews: boolean }) =>
          call("PATCH", `/api/projects/${projectId}`, bearer, { scope: { ...scope, ...switches } });
        const note = (projectId: string, key: string, values: BackOfficeRecord["values"], extra: Partial<BackOfficeRecord> = {}) =>
          create("notes", { name: "Brief", project: projectId, itemKey: key, ...values }, { id: projectItemRecordId(projectId, "note", key), ...extra });

        it("keeps a note with its project's notes switch: its readers get it, a viewer cannot change it, sent sharing is ignored; off it is its owner's alone, its file too, by an earlier event as well", async () => {
          storage.on = true;
          try {
            const [adminToken, memberToken, thirdToken] = await connect("everyone");
            const placed = await project(memberToken);
            resetIntakeRateLimits();
            // What a computer sends for its sharing is ignored: it follows the project.
            const made = await saved(memberToken, note(placed, "Brief-1a2b3c4d.md", { body: "Hallo" }, { sharing: { entries: [{ kind: "firm", role: "manage" }], follows: false } }));
            expect(made.sharing).toEqual({ entries: [], follows: true });
            // A long note's text is its file.
            const key = "Lang-1a2b3c4d.md";
            const file = await upload(memberToken, "notes", projectItemRecordId(placed, "note", key), "bodyFile", key, "text/markdown", Buffer.from("Absatz\n".repeat(4000)));
            const long = await saved(memberToken, note(placed, key, { bodyFile: [file] }));
            const [colleague, viewer] = [computer(adminToken), computer(thirdToken)];
            for (const device of [colleague, viewer]) await device.pull();
            for (const device of [colleague, viewer]) expect(device.ids()).toEqual(expect.arrayContaining([made.id, long.id]));
            await json(await download(thirdToken, file));
            // The viewer writes no note; the editor does.
            expect((await one(thirdToken, edit(made, { values: { body: "Neu" } }))).conflict).toBe("This project is shared with you to view only.");
            expect((await one(thirdToken, note(placed, "Eigen-1a2b3c4d.md", { body: "" }))).conflict).toBe("This project is shared with you to view only.");
            await saved(adminToken, edit(made, { values: { body: "Hallo Welt" } }));
            resetIntakeRateLimits();

            // Off: each note is its owner's alone, on all their computers; no colleague or admin reads it or its file, not by an earlier event either.
            await json(await switched(memberToken, placed, { notes: false, reviews: true }));
            expect([(await records("notes")).get(made.id)?.sharing, (await records("notes")).get(long.id)?.sharing]).toEqual([{ entries: [], follows: false }, { entries: [], follows: false }]);
            for (const device of [colleague, viewer]) {
              await device.pull();
              expect(device.ids()).not.toEqual(expect.arrayContaining([made.id]));
              expect(device.ids()).not.toContain(long.id);
            }
            const own = computer(memberToken);
            await own.pull();
            expect(own.ids()).toEqual(expect.arrayContaining([made.id, long.id]));
            await json(await download(memberToken, file));
            for (const bearer of [adminToken, thirdToken])
              expect(await refused(await download(bearer, file))).toEqual({ status: 404, code: "not_found", message: "The attachment is unavailable." });
            const events = await json<{ items: { eventId: string }[] }>(await call("GET", `/api/back-office/history?type=record&id=${long.id}&plainVersions=true`, memberToken));
            expect(events.items.length).toBeGreaterThan(0);
            for (const { eventId } of events.items)
              expect(await refused(await download(adminToken, file, eventId))).toEqual({ status: 404, code: "not_found", message: "The record history is unavailable." });
            resetIntakeRateLimits();

            // On again: the project's readers have them back.
            await json(await switched(memberToken, placed, { notes: true, reviews: true }));
            await colleague.pull();
            expect(colleague.records.get(made.id)?.record).toEqual((await records("notes")).get(made.id));
            await json(await download(adminToken, file));
            const history = await json<{ items: { action: string }[] }>(await call("GET", `/api/back-office/history?type=record&id=${made.id}&plainVersions=true`, memberToken));
            expect(history.items.filter((item) => item.action === "notes.sharing")).toHaveLength(2);
          } finally {
            storage.on = false;
          }
        });

        it("keeps a note's plain versions instead of signed entries, answers an old desktop's history as before, and erases a private note for its owner alone (migrations/0014)", async () => {
          storage.on = true;
          try {
            const [adminToken, memberToken] = await connect("everyone");
            const placed = await project(memberToken);
            resetIntakeRateLimits();
            await json(await switched(memberToken, placed, { notes: false, reviews: true }));
            const key = "Privat-1a2b3c4d.md", id = projectItemRecordId(placed, "note", key);
            const file = await upload(memberToken, "notes", id, "bodyFile", key, "text/markdown", Buffer.from("Geheim\n".repeat(3000)));
            const made = await saved(memberToken, note(placed, key, { bodyFile: [file] }));
            await saved(memberToken, edit(made, { values: { name: "Geheim" } }));
            const history = (versions: boolean) => call("GET", `/api/back-office/history?type=record&id=${id}${versions ? "&plainVersions=true" : ""}`, memberToken);
            // A new note was never signed: an old desktop's history (no flag) is as before, without the versions.
            expect(BackOfficeHistoryPageSchema.parse(await json(await history(false))).items).toEqual([]);
            const versioned = BackOfficeVersionedHistoryPageSchema.parse(await json(await history(true)));
            expect(versioned.items.map((item) => [item.source, item.proof, z.object({ values: z.object({ name: z.string() }) }).parse(item.after).values.name]))
              .toEqual([["versions", null, "Geheim"], ["versions", null, "Brief"]]);
            const signedOf = async (entityType: "record" | "directory", entityId: string) => Number((await owner<{ n: number }>(
              "SELECT count(*) AS n FROM back_office_revision_entries WHERE org_id = $1 AND proof->>'entityKey' = $2", [orgId, backOfficeAuditEntityKey(orgId, entityType, entityId)]))[0].n);
            expect(await signedOf("record", id)).toBe(0);
            resetIntakeRateLimits();

            // Erase: its owner alone, while nobody else reads it; signed types never.
            const erase = (bearer: string, target: string) => call("POST", `/api/back-office/records/${target}/erase`, bearer);
            expect(await json(await erase(adminToken, id), 404)).toMatchObject({ code: "not_found" });
            await json(await switched(memberToken, placed, { notes: true, reviews: true }));
            expect(await json(await erase(adminToken, id), 403)).toMatchObject({ message: "Only its owner can erase a record." });
            expect(await json(await erase(memberToken, id), 409)).toMatchObject({ message: "Only a private record without signed history can be erased." });
            const matter = await saved(memberToken, create("matters", { name: "Akte" }, { access: "members", sharing: { entries: [], follows: false } }));
            expect(await json(await erase(memberToken, matter.id), 409)).toMatchObject({ message: "Only a private record without signed history can be erased." });
            await json(await switched(memberToken, placed, { notes: false, reviews: true }));
            resetIntakeRateLimits();
            const keyOf = (await owner<{ key: string }>("SELECT object_key AS key FROM back_office_files WHERE org_id = $1 AND id = $2", [orgId, file.id]))[0].key;
            const erased = await json<BackOfficeRecord>(await erase(memberToken, id));
            expect(erased).toMatchObject({ values: { name: "Erased", project: placed }, archivedAt: expect.any(String) });
            expect(erased.values.itemKey).toBeUndefined();
            // The marker is the firm's answer, not stored.
            expect((await records("notes")).get(id)).toEqual({ ...erased, erased: undefined });
            expect(await owner("SELECT id FROM back_office_files WHERE org_id = $1 AND record_id = $2", [orgId, id])).toEqual([]);
            expect(await owner("SELECT object_key FROM object_deletions WHERE object_key = $1", [keyOf])).toHaveLength(1);
            expect(await owner("SELECT version FROM back_office_record_versions WHERE org_id = $1 AND record_id = $2", [orgId, id])).toHaveLength(1);
            expect(await signedOf("directory", `erase:${id}`)).toBe(1);
            expect(BackOfficeVersionedHistoryPageSchema.parse(await json(await history(true))).items).toHaveLength(1);
            // Its owner's computer gets the tombstone as any change; the signed history still verifies at the next write.
            const own = computer(memberToken);
            await own.pull();
            expect(own.records.get(id)?.record).toEqual(erased);
            await saved(memberToken, edit(matter, { values: { name: "Akte 2" } }));
          } finally {
            storage.on = false;
          }
        });

        it("erases with a record all the firm holds of its content: a task's notes, attachments, row, links and feed items, an entry's old calendar rows and reminders, a note's old item row, a review with its runs, a connection's row and folder; refuses a project and an Intake task", async () => {
          storage.on = true;
          try {
            const [, memberToken] = await connect("everyone");
            const placed = await project(memberToken);
            const matter = await saved(memberToken, create("matters", { name: "Akte" }));
            resetIntakeRateLimits();
            // Nothing of the project is shared: each record is its owner's alone.
            await json(await call("PATCH", `/api/projects/${placed}`, memberToken, { scope: { ...scope, notes: false, reviews: false, tasks: false, calendar: false } }));
            const secret = `Geheim-${randomUUID()}`, bytes = Buffer.from(secret);
            const objectKey = (id: string) => `intake/${orgId}/${id}`;

            // A task with a row of the old task sync, its notes, an attachment in storage and one in its row, a native link and a cached feed item.
            const todo = await saved(memberToken, create("tasks", { name: secret, description: secret, project: placed, matters: [matter.id], status: "Open", priority: "No priority", origin: "Desktop" }));
            await task({ id: todo.id, title: secret, description: secret, project_id: placed });
            await owner("INSERT INTO intake_task_notes (org_id, task_id, author_user_id, body) VALUES ($1, $2, $3, $4)", [orgId, todo.id, member, secret]);
            const attachment = randomUUID();
            storage.objects.set(objectKey(attachment), bytes);
            await owner("INSERT INTO intake_attachments (id, task_id, filename, content_type, size, sha256, object_key) VALUES ($1, $2, $3, 'text/plain', 1, 'x', $4)", [attachment, todo.id, `${secret}.txt`, objectKey(attachment)]);
            await owner("INSERT INTO intake_attachments (id, task_id, filename, content_type, size, sha256, bytes) VALUES ($1, $2, 'alt.txt', 'text/plain', 1, 'x', $3)", [randomUUID(), todo.id, bytes]);
            await owner("INSERT INTO native_record_links (org_id, kind, source_id, project_key, record_id) VALUES ($1, 'task', $2, '', $3)", [orgId, todo.id, matter.id]);
            const kept = randomUUID(), feed = randomUUID();
            await owner("INSERT INTO calendar_feeds (hash, org_id, user_id, snapshot) VALUES ($1, $2, $3, $4)", [feed, orgId, member,
              JSON.stringify({ scope: "all", entries: [{ projectId: null, name: "Privat", items: [{ id: todo.id, title: secret }, { id: kept, title: "Bleibt" }] }] })]);

            // A calendar entry with its rows of the old calendar sync and a reminder.
            const today = new Date().toISOString().slice(0, 10), uid = `${randomUUID()}@legalwork`;
            const ics = `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//test//EN\r\nBEGIN:VEVENT\r\nUID:${uid}\r\nDTSTAMP:20260101T000000Z\r\nDTSTART;VALUE=DATE:${today.replaceAll("-", "")}\r\nSUMMARY:${secret}\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n`;
            const entry = await saved(memberToken, create("calendarEntries", { name: secret, kind: "Deadline", status: "Active", start: today, day: today, timeZone: "Europe/Berlin",
              verified: true, reminders: ["1440"], provenance: "Manual", uid, ical: ics, project: placed, attachmentPaths: "Akte/brief.pdf" }));
            const old = JSON.stringify({ id: entry.id, title: secret });
            await owner("INSERT INTO project_calendars (project_id, id, uid, revision, operation_hash, data) VALUES ($1, $2, $3, 1, 'x', $4)", [placed, entry.id, uid, old]);
            await owner("INSERT INTO project_calendar_history (project_id, id, revision, data) VALUES ($1, $2, 1, $3)", [placed, entry.id, old]);
            await owner("INSERT INTO calendar_reminders (key, project_id, item_id, data, due_at) VALUES ($1, $2, $3, $4, now())", [`${placed}:${entry.id}`, placed, entry.id, old]);

            // A note in its file with its row of the old item sync; a review with an earlier run, each in its file and old row.
            // A note's file name is its title: it holds the secret too.
            const key = `${secret}-9f8e7d6c.md`, noteId = projectItemRecordId(placed, "note", key);
            const noteFile = await upload(memberToken, "notes", noteId, "bodyFile", key, "text/markdown", bytes);
            const made = await saved(memberToken, note(placed, key, { name: secret, bodyFile: [noteFile] }));
            const review = randomUUID(), reviewKey = `${review}.json`, reviewId = projectItemRecordId(placed, "review", reviewKey);
            const reviewFile = await upload(memberToken, "reviews", reviewId, "reviewFile", "review.json.gz", "application/octet-stream", gzipSync(bytes));
            const reviewed = await saved(memberToken, create("reviews", { name: secret, status: "Draft", documentCount: 1, columnCount: 1, project: placed, itemKey: reviewKey, reviewFile: [reviewFile] }, { id: reviewId }));
            const runKey = `history/${review}-${randomUUID()}.json`, runId = projectItemRecordId(placed, "run", runKey);
            const runFile = await upload(memberToken, "reviewRuns", runId, "runFile", "review.json.gz", "application/octet-stream", gzipSync(bytes));
            const run = await saved(memberToken, create("reviewRuns", { name: secret, project: placed, itemKey: runKey, review: reviewId, runFile: [runFile] }, { id: runId }));
            for (const [kind, itemKey] of [["note", key], ["review", reviewKey], ["review", runKey]])
              await owner("INSERT INTO project_items (project_id, org_id, kind, key, body, seq, updated_by) VALUES ($1, $2, $3, $4, $5, 1, $6)", [placed, orgId, kind, itemKey, secret, member]);

            // A connection to a cloud folder, with its row of the old folder routes.
            const connectionId = randomUUID(), remote = JSON.stringify({ id: randomUUID(), connectionId: "conn-1", connectionName: "SharePoint",
              connectionFingerprint: "f".repeat(64), folder: { path: `/Clients/${secret}`, name: secret } });
            const folder = await saved(memberToken, create("folderConnections", { name: secret, project: placed, position: 0, shared: false, connectionId, kind: "Cloud storage", remote },
              { id: projectItemRecordId(placed, "folder", connectionId) }));
            await owner(`INSERT INTO project_folders (project_id, id, org_id, position, kind, name, remote, added_by) VALUES ($1, $2, $3, 0, 'cloud', $4, $5, $6)`,
              [placed, connectionId, orgId, secret, remote, member]);
            const keys = (await owner<{ key: string }>("SELECT object_key AS key FROM back_office_files WHERE org_id = $1 AND record_id = ANY ($2)", [orgId, [noteId, reviewId, runId]])).map((row) => row.key);
            expect(keys).toHaveLength(3);
            resetIntakeRateLimits();

            const erase = (target: string) => call("POST", `/api/back-office/records/${target}/erase`, memberToken);
            // A project is more than its record; an Intake task's submission stays with the firm.
            expect(await json(await erase(placed), 409)).toMatchObject({ message: "A project is not erased as a record. Remove the project with Remove project, or choose Leave project." });
            const submission = randomUUID(), filed = await saved(memberToken, create("tasks", { name: "Eingang", project: placed, status: "Open", priority: "No priority", origin: "Desktop" }));
            await owner(`INSERT INTO data_dir_submissions (id, org_id, channel, raw_payload, permission_decision, permission_reason, received_at) VALUES ($1, $2, 'email', '{}', 'allowed', '', now())`, [submission, orgId]);
            await task({ id: filed.id });
            await owner("UPDATE intake_tasks SET submission_id = $1 WHERE id = $2", [submission, filed.id]);
            expect(await json(await erase(filed.id), 409)).toMatchObject({ message: "A task that came in through Intake cannot be erased." });

            for (const target of [todo, entry, made, reviewed, folder]) await json(await erase(target.id));
            // Each record a tombstone, the review's run too, each with its signed erase entry; their versions but the last gone.
            const erased = [todo.id, entry.id, made.id, reviewed.id, run.id, folder.id];
            const stored = new Map((await owner<{ id: string; data: BackOfficeRecord }>("SELECT id, data FROM back_office_records WHERE org_id = $1 AND id = ANY ($2)", [orgId, erased])).map((row) => [row.id, row.data]));
            for (const id of erased) {
              expect(stored.get(id)).toMatchObject({ values: { name: "Erased" }, archivedAt: expect.any(String) });
              expect(await owner("SELECT 1 FROM back_office_revision_entries WHERE org_id = $1 AND proof->>'entityKey' = $2",
                [orgId, backOfficeAuditEntityKey(orgId, "directory", `erase:${id}`)])).toHaveLength(1);
            }
            expect(stored.get(folder.id)?.values).toEqual({ name: "Erased", project: placed, position: 0, connectionId, kind: "Cloud storage" });
            expect(await owner("SELECT record_id FROM back_office_record_versions WHERE org_id = $1 AND record_id = ANY ($2) GROUP BY record_id HAVING count(*) > 1", [orgId, erased])).toEqual([]);
            // Their files and attachments in storage go through the deletion queue; the task's relation to its matter is gone.
            expect((await owner<{ key: string }>("SELECT object_key AS key FROM object_deletions WHERE object_key = ANY ($1)", [[...keys, objectKey(attachment)]])).map((row) => row.key).sort())
              .toEqual([...keys, objectKey(attachment)].sort());
            expect(await owner("SELECT 1 FROM back_office_record_relations WHERE org_id = $1 AND record_id = $2 AND target_id = $3", [orgId, todo.id, matter.id])).toEqual([]);
            // The cached feed keeps the owner's other items.
            expect((await owner<{ snapshot: { entries: { items: { id: string }[] }[] } }>("SELECT snapshot FROM calendar_feeds WHERE hash = $1", [feed]))[0].snapshot.entries[0].items.map((item) => item.id)).toEqual([kept]);
            // Nothing at the firm holds the content any more, outside the sealed signed history.
            for (const table of ["back_office_records", "back_office_record_versions", "back_office_record_index", "back_office_record_relations", "back_office_files", "intake_tasks",
              "intake_task_notes", "intake_attachments", "native_record_links", "project_items", "project_calendars", "project_calendar_history", "calendar_reminders", "calendar_feeds",
              "project_folders", "back_office_revision_pending"])
              expect(await owner(`SELECT 1 FROM ${table} t WHERE to_jsonb(t)::text LIKE $1`, [`%${secret}%`]), table).toEqual([]);
            // Bytes kept in an attachment's row too.
            expect(await owner("SELECT 1 FROM intake_attachments WHERE task_id = $1", [todo.id])).toEqual([]);
            // The rest of the project stays: the matter, the Intake task, the project.
            expect((await records("tasks")).get(filed.id)?.values.name).toBe("Eingang");
            expect((await records("projects")).get(placed)?.archivedAt).toBeNull();
          } finally {
            storage.on = false;
          }
        });

        it("keeps an erased item erased: a second computer's unsent edit, a create under its id, a file and a task's note are refused per record while the rest of the request goes through; erasing again answers the tombstone; the old folder routes leave an erased connection out", async () => {
          storage.on = true;
          try {
            const [, memberToken] = await connect("everyone");
            const placed = await project(memberToken);
            resetIntakeRateLimits();
            await json(await call("PATCH", `/api/projects/${placed}`, memberToken, { scope: { ...scope, notes: false, reviews: false, tasks: false } }));
            const key = "Mandant Müller-1a2b3c4d.md";
            const made = await saved(memberToken, note(placed, key, { name: "Mandant Müller", body: "Vertraulich" }));
            const todo = await saved(memberToken, create("tasks", { name: "Frist", project: placed, status: "Open", priority: "No priority", origin: "Desktop" }));
            const remote = JSON.stringify({ id: randomUUID(), connectionId: "conn-1", connectionName: "SharePoint", connectionFingerprint: "f".repeat(64), folder: { path: "/Clients/Acme", name: "Acme" } });
            const connection = (connectionId: string, shared: boolean) => create("folderConnections", { name: "Acme", project: placed, position: shared ? 0 : 1, shared, connectionId,
              kind: "Cloud storage", remote }, { id: projectItemRecordId(placed, "folder", connectionId) });
            const [open, closed] = [randomUUID(), randomUUID()];
            await saved(memberToken, connection(open, true));
            const hidden = await saved(memberToken, connection(closed, false));
            const erase = (target: string) => call("POST", `/api/back-office/records/${target}/erase`, memberToken);
            const tombstone = await json<BackOfficeRecord>(await erase(made.id));
            await json(await erase(todo.id));
            await json(await erase(hidden.id));
            resetIntakeRateLimits();
            const entries = async (id: string) => (await owner("SELECT 1 FROM back_office_revision_entries WHERE org_id = $1 AND proof->>'entityKey' = $2",
              [orgId, backOfficeAuditEntityKey(orgId, "directory", `erase:${id}`)])).length;
            // Erasing again: the tombstone, no second entry.
            expect(await json(await erase(made.id))).toEqual(tombstone);
            expect(await entries(made.id)).toBe(1);

            // The owner's other computer sends its unsent edit (it brings the note back), and its own new file of the same name; a task's change; a new record beside.
            const revive = edit(made, { values: { name: "Mandant Müller", body: "Vertraulich und neu" }, archivedAt: null }, ["archive"]);
            const again = note(placed, key, { name: "Mandant Müller", body: "Vertraulich" });
            const task = edit(todo, { values: { name: "Frist 2" } });
            const beside = create("matters", { name: "Akte" });
            const answer = await sync(memberToken, [revive, again, task, beside]);
            expect(answer.conflicts).toEqual([revive, again, task].map((change) => ({ id: change.id, message: "This item was erased." })));
            expect(answer.records.some((record) => record.id === beside.data.id)).toBe(true);
            expect((await records("notes")).get(made.id)).toEqual({ ...tombstone, erased: undefined });
            expect(await owner("SELECT version FROM back_office_record_versions WHERE org_id = $1 AND record_id = $2", [orgId, made.id])).toHaveLength(1);
            // No file, no note of a task.
            const bytes = Buffer.from("Vertraulich");
            const file = { id: randomUUID(), recordId: made.id, fieldId: "bodyFile", name: key, size: bytes.byteLength, sha256: sha256(bytes), contentType: "text/markdown" };
            expect(await json(await files(memberToken, { action: "prepare", objectId: "notes", file }), 409)).toMatchObject({ message: "This item was erased." });
            expect(await owner("SELECT 1 FROM back_office_files WHERE org_id = $1 AND record_id = $2", [orgId, made.id])).toEqual([]);
            expect(await json(await call("POST", `/api/back-office/records/${todo.id}/notes`, memberToken, { id: randomUUID(), body: "Notiz" }), 409)).toMatchObject({ message: "This item was erased." });
            expect(await owner("SELECT 1 FROM intake_task_notes WHERE task_id = $1", [todo.id])).toEqual([]);

            // The old folder routes: the shared connection alone; a write to the erased one is refused.
            expect((await json<{ folders: { id: string }[] }>(await call("GET", `/api/projects/${placed}/folders`, memberToken))).folders.map((folder) => folder.id)).toEqual([open]);
            expect(await json(await call("PUT", `/api/projects/${placed}/folders/${closed}`, memberToken, { kind: "cloud", position: 1, name: "Acme", remote: JSON.parse(remote) }), 403))
              .toMatchObject({ message: "This item was erased." });
            expect((await records("folderConnections")).get(hidden.id)?.values).toEqual({ name: "Erased", project: placed, position: 1, connectionId: closed, kind: "Cloud storage" });
          } finally {
            storage.on = false;
          }
        });

        it("marks what its owner erased with erased: true in every answer and nothing else: the sync, its pages, a computer's containers, the record query and the erase; a sent marker is dropped and kept nowhere", async () => {
          storage.on = true;
          try {
            const [, memberToken] = await connect("everyone");
            const placed = await project(memberToken);
            resetIntakeRateLimits();
            await json(await call("PATCH", `/api/projects/${placed}`, memberToken, { scope: { ...scope, notes: false, reviews: false, tasks: false } }));
            // A task and a review with an earlier run, erased; a task its owner archived under the name "Erased", and nothing else.
            const todo = await saved(memberToken, create("tasks", { name: "Frist", project: placed, status: "Open", priority: "No priority", origin: "Desktop" }));
            const review = randomUUID(), reviewKey = `${review}.json`, reviewId = projectItemRecordId(placed, "review", reviewKey);
            const reviewFile = await upload(memberToken, "reviews", reviewId, "reviewFile", "review.json.gz", "application/octet-stream", gzipSync(Buffer.from("{}")));
            await saved(memberToken, create("reviews", { name: "Prüfung", status: "Draft", documentCount: 1, columnCount: 1, project: placed, itemKey: reviewKey, reviewFile: [reviewFile] }, { id: reviewId }));
            const runKey = `history/${review}-${randomUUID()}.json`, runId = projectItemRecordId(placed, "run", runKey);
            const runFile = await upload(memberToken, "reviewRuns", runId, "runFile", "review.json.gz", "application/octet-stream", gzipSync(Buffer.from("{}")));
            await saved(memberToken, create("reviewRuns", { name: "Prüfung", project: placed, itemKey: runKey, review: reviewId, runFile: [runFile] }, { id: runId }));
            const lookalike = await saved(memberToken, create("tasks", { name: "Erased", project: placed }, { archivedAt: now }));
            const erase = (target: string) => call("POST", `/api/back-office/records/${target}/erase`, memberToken);
            expect(await json(await erase(todo.id))).toMatchObject({ id: todo.id, erased: true });
            expect(await json(await erase(reviewId))).toMatchObject({ id: reviewId, erased: true });
            resetIntakeRateLimits();
            // Erased already: the same answer.
            expect(await json(await erase(todo.id))).toMatchObject({ id: todo.id, erased: true });

            // A member sends the marker on an ordinary record, at its create and at an edit: dropped.
            const matter = await saved(memberToken, create("matters", { name: "Akte" }, { erased: true }));
            expect(matter.erased).toBeUndefined();
            const renamed = edit(matter, { values: { name: "Akte 2" } }), sent = { ...renamed, data: { ...renamed.data, erased: true } };
            expect((await saved(memberToken, sent)).erased).toBeUndefined();
            // By protocol 2 too: written, without the marker.
            const laptop = computer(memberToken), renamedAgain = edit({ ...matter, revision: matter.revision + 1 }, { values: { name: "Akte 3" } });
            expect((await laptop.pull([{ ...renamedAgain, data: { ...renamedAgain.data, erased: true } }])).conflicts).toEqual([]);
            expect(laptop.records.get(matter.id)?.record).toMatchObject({ values: { name: "Akte 3" } });
            expect(laptop.records.get(matter.id)?.record).not.toHaveProperty("erased");

            const marked = [todo.id, reviewId, runId].sort();
            const flagged = (rows: readonly { id: string; erased?: true }[]) => rows.filter((row) => row.erased).map((row) => row.id).sort();
            expect(flagged((await sync(memberToken)).records)).toEqual(marked);
            const paged = await call("POST", "/api/back-office", memberToken, { protocol: 1, orderedListFields: true, cursor: 0, changes: [], page: { access: null } });
            expect(flagged(BackOfficeSnapshotSchema.parse(await json(paged)).records)).toEqual(marked);
            // The owner's other computer, from nothing.
            const desk = computer(memberToken);
            await desk.pull();
            expect([...desk.records].filter(([, kept]) => typeof kept.record === "object" && kept.record !== null && "erased" in kept.record).map(([id]) => id).sort()).toEqual(marked);
            const query = async (body: unknown) => flagged((await json<{ records: BackOfficeRecord[] }>(await call("POST", "/api/back-office/query", memberToken, body))).records);
            expect(await query({ objectId: "tasks", archived: true })).toEqual([todo.id]);
            expect(await query({ objectId: "tasks", archived: true, ids: [todo.id, lookalike.id] })).toEqual([todo.id]);
            expect(await query({ objectId: "reviews", archived: true })).toEqual([reviewId]);

            // The lookalike is an ordinary archived task: back and renamed.
            const back = await saved(memberToken, edit(lookalike, { values: { name: "Erledigt" }, archivedAt: null }, ["archive"]));
            expect(back).toMatchObject({ values: { name: "Erledigt" }, archivedAt: null });
            expect(back.erased).toBeUndefined();
            // Kept nowhere: not in a record, its plain versions or the signed history.
            expect(await owner(`SELECT 1 FROM back_office_records r WHERE org_id = $1 AND r.data ? 'erased'`, [orgId])).toEqual([]);
            expect(await owner(`SELECT 1 FROM back_office_record_versions v WHERE org_id = $1 AND v::text LIKE '%"erased"%'`, [orgId])).toEqual([]);
            expect(await owner(`SELECT 1 FROM back_office_revision_entries e WHERE org_id = $1 AND e::text LIKE '%"erased"%'`, [orgId])).toEqual([]);
          } finally {
            storage.on = false;
          }
        });

        it("refuses a note that does not fit: no project, one not readable, its body, key or id, a change of project, and a create under another's id as any stale create", async () => {
          const [adminToken, memberToken] = await connect("everyone");
          const [placed, other] = [await project(memberToken), await project(memberToken)];
          resetIntakeRateLimits();
          const key = "Brief-1a2b3c4d.md";
          const refusal = async (bearer: string, change: { data: { id: string } }) => (await one(bearer, change)).conflict;
          expect(await refusal(memberToken, create("notes", { name: "Brief", body: "", itemKey: key }, { id: projectItemRecordId(placed, "note", key) }))).toBe("A note belongs to a project.");
          expect(await refusal(memberToken, note("Akte", key, { body: "" }))).toBe("Choose an accessible related record.");
          expect(await refusal(memberToken, note(placed, key, {}))).toBe("A note keeps its content in exactly one field.");
          expect(await refusal(memberToken, note(placed, "Brief.txt", { body: "" }))).toBe("A note has no valid key.");
          expect(await refusal(memberToken, note(placed, key, { body: "" }, { id: randomUUID() }))).toBe("A note's id does not match its project and key.");
          const made = await saved(memberToken, note(placed, key, { body: "Hallo" }));
          expect(await refusal(memberToken, edit(made, { values: { project: other } }))).toBe("A note, Tabular Review or earlier run stays in its project.");
          expect(await refusal(memberToken, edit(made, { values: { itemKey: "Anders.md" } }))).toBe("A note's id does not match its project and key.");
          resetIntakeRateLimits();
          // The same note made by a colleague: refused as any stale create, whether they read the member's or not.
          const stale = "The record changed on another device. Review both changes.";
          expect(await refusal(adminToken, note(placed, key, { body: "Meins" }))).toBe(stale);
          await json(await switched(memberToken, placed, { notes: false, reviews: true }));
          expect(await refusal(adminToken, note(placed, key, { body: "Meins" }))).toBe(stale);
          expect((await records("notes")).get(made.id)?.values.body).toBe("Hallo");
        });

        it("takes a Tabular Review as its file and its earlier runs once, then only their archive; checks a file against its record alone; follows the reviews switch", async () => {
          storage.on = true;
          try {
            const [adminToken, memberToken, thirdToken] = await connect("everyone");
            const placed = await project(memberToken);
            resetIntakeRateLimits();
            const review = randomUUID(), reviewId = projectItemRecordId(placed, "review", `${review}.json`);
            const bytes = gzipSync(JSON.stringify({ id: review, name: "Prüfung", documents: [{}, {}], columns: [{}, {}, {}] }));
            // Prepare, commit and download read the record and what it follows, never the firm's whole directory.
            const queries = vi.spyOn(pg.Client.prototype, "query");
            const file = await upload(memberToken, "reviews", reviewId, "reviewFile", "review.json.gz", "application/octet-stream", bytes);
            const written = queries.mock.calls.length;
            const made = await saved(memberToken, create("reviews", { name: "Prüfung", status: "Draft", documentCount: 2, columnCount: 3, project: placed,
              itemKey: `${review}.json`, reviewFile: [file] }, { id: reviewId }));
            const read = queries.mock.calls.length;
            await json(await download(thirdToken, file));
            const texts = queries.mock.calls.map(([query]) => typeof query === "string" ? query : z.object({ text: z.string() }).safeParse(query).data?.text ?? "");
            queries.mockRestore();
            const whole = (text: string) => /from "back_office_records" where "back_office_records"\."org_id" = \$1$/.test(text);
            const routes = [...texts.slice(0, written), ...texts.slice(read)];
            expect(routes.filter((text) => text.includes('from "back_office_records"')).length).toBeGreaterThan(0);
            expect(routes.filter(whole)).toEqual([]);
            // The record write in between (a protocol 1 sync, not the file routes) reads the whole directory: the check sees such a read.
            expect(texts.slice(written, read).filter(whole).length).toBeGreaterThan(0);
            expect(made.sharing).toEqual({ entries: [], follows: true });
            const sent = storage.objects.get((await owner<{ key: string }>("SELECT object_key AS key FROM back_office_files WHERE org_id = $1 AND id = $2", [orgId, file.id]))[0].key);
            expect(sent?.equals(bytes)).toBe(true);

            // An earlier run is written once; then only its archive changes.
            const runKey = `history/${review}-${randomUUID()}.json`, runId = projectItemRecordId(placed, "run", runKey);
            const runFile = await upload(adminToken, "reviewRuns", runId, "runFile", "review.json.gz", "application/octet-stream", bytes);
            const run = await saved(adminToken, create("reviewRuns", { name: "Prüfung", project: placed, itemKey: runKey, review: reviewId, runFile: [runFile] }, { id: runId }));
            expect((await one(adminToken, edit(run, { values: { name: "Neu" } }))).conflict).toBe("An earlier run is written once: only its archive changes.");
            const archived = await saved(adminToken, edit(run, { archivedAt: new Date().toISOString() }, ["archive"]));
            expect(archived.archivedAt).not.toBeNull();
            resetIntakeRateLimits();

            // Reviews off: the review and its runs are their owners' alone, their files too; notes stay shared.
            await json(await switched(memberToken, placed, { notes: true, reviews: false }));
            expect([(await records("reviews")).get(made.id)?.sharing, (await records("reviewRuns")).get(run.id)?.sharing]).toEqual([{ entries: [], follows: false }, { entries: [], follows: false }]);
            expect(await refused(await download(thirdToken, file))).toEqual({ status: 404, code: "not_found", message: "The attachment is unavailable." });
            expect(await refused(await download(memberToken, runFile))).toEqual({ status: 404, code: "not_found", message: "The attachment is unavailable." });
            await json(await download(adminToken, runFile));
            // An earlier run keeps no history (BACK_OFFICE_HISTORY "none"): its change of readers is a signed access entry.
            expect(await owner("SELECT 1 FROM back_office_revision_entries WHERE org_id = $1 AND proof->>'entityKey' = $2",
              [orgId, backOfficeAuditEntityKey(orgId, "directory", `access:${run.id}`)])).toHaveLength(1);
          } finally {
            storage.on = false;
          }
        });

        it("answers LegalWork's old item sync 409 update_required once the firm's model has notes, and as before until then", async () => {
          await ensureConnected();
          await pollOnce();
          const memberToken = await token(member);
          const id = randomUUID(), items = `/api/projects/${id}/items`, put = { kind: "note", key: "Brief.md", body: "Hallo" };
          await json(await call("POST", "/api/projects", memberToken, { id, name: "Akte", scope, access: "org" }), 201);
          // Back Office never synced: no model, the old routes as before.
          await json(await call("PUT", items, memberToken, put), 201);
          expect((await json<{ items: { key: string }[] }>(await call("GET", items, memberToken))).items.map((item) => item.key)).toEqual(["Brief.md"]);
          // The model has notes: a LegalWork before records is told to update, and shows it as this project's sync problem.
          await sync(memberToken);
          const old: [string, string, unknown?][] = [["GET", items], ["PUT", items, { ...put, body: "Neu" }], ["DELETE", `${items}?kind=note&key=Brief.md`]];
          for (const [method, path, body] of old)
            expect(await json(await call(method, path, memberToken, body), 409), `${method} ${path}`).toEqual({ code: "update_required", message: "Update LegalWork to keep syncing notes and Tabular Reviews." });
        });

        it("syncs notes and Tabular Reviews between computers: merges, conflict copies, a viewer's edit beside, the switches, long notes, earlier runs, deletion (apps/server project item records, project-items.fixture.ts)", async () => {
          storage.on = true;
          try {
            await connect("everyone");
            await runFixture("./project-items.fixture.ts", { part: "live" });
          } finally {
            storage.on = false;
          }
        }, 600_000);

        it("syncs folder connections between computers: shared to a colleague, unshared to the owner's other computer, stopped, removed, a refused Legal storage folder, a viewer's change, an old change, the old folder route (apps/server project connection records, project-items.fixture.ts)", async () => {
          storage.on = true;
          try {
            await connect("everyone");
            await runFixture("./project-items.fixture.ts", { part: "connections" });
          } finally {
            storage.on = false;
          }
        }, 600_000);

        it("erases what a computer made privately, a note, a review with its run, a task with its parts and an entry with its iCal: nothing of them stays at the firm, in a table, the signed history, the object store, an export or a reader (erase.fixture.ts)", async () => {
          storage.on = true;
          try {
            const [, memberToken] = await connect("everyone");
            const marker = `Zq${randomBytes(6).toString("hex")}`;
            await runFixture("./erase.fixture.ts", { marker });
            const made = await owner<{ id: string; object_id: string }>("SELECT id, object_id FROM back_office_records WHERE org_id = $1 AND data::text LIKE $2", [orgId, `%${marker}%`]);
            expect(made.map((row) => row.object_id).sort()).toEqual(["calendarEntries", "notes", "reviewRuns", "reviews", "tasks"]);
            const ids = made.map((row) => row.id);
            // What else names the content: the files' hashes (also in their object keys) and those of the task's attachments.
            const hashes = [...(await owner<{ sha: string }>("SELECT data->>'sha256' AS sha FROM back_office_files WHERE org_id = $1 AND record_id = ANY ($2)", [orgId, ids])),
              ...(await owner<{ sha: string }>("SELECT sha256 AS sha FROM intake_attachments WHERE task_id = ANY ($1)", [ids]))].map((row) => row.sha);
            expect(hashes.length).toBeGreaterThanOrEqual(5);
            const fileIds = (await owner<{ id: string }>("SELECT id FROM back_office_files WHERE org_id = $1 AND record_id = ANY ($2)", [orgId, ids])).map((row) => row.id);
            const needles = [marker, Buffer.from(marker).toString("hex"), ...hashes];
            const found = (text: string) => needles.filter((needle) => text.includes(needle));
            const erase = (target: string) => call("POST", `/api/back-office/records/${target}/erase`, memberToken);
            for (const row of made.filter((row) => row.object_id !== "reviewRuns")) {
              resetIntakeRateLimits();
              expect((await json<BackOfficeRecord>(await erase(row.id))).values.name, row.object_id).toBe("Erased");
            }
            await withServiceDatabase("test", () => processObjectDeletions());

            // Every table of the database (what a backup and the hosted copy hold), bytes as hex.
            const tables = (await owner<{ name: string }>("SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'")).map((row) => row.name);
            for (const table of tables)
              expect(found(JSON.stringify(await owner(`SELECT to_jsonb(t)::text AS row FROM public."${table}" t`))), table).toEqual([]);
            // The signed history, opened: no entry holds any of it.
            const chain = await withServiceDatabase("test", () => db.transaction(async (tx) => (await readBackOfficeRevisions(tx, orgId))?.entries ?? []));
            expect(chain.length).toBeGreaterThan(0);
            expect(found(JSON.stringify(chain))).toEqual([]);
            // The object store, gzipped files opened.
            for (const [key, bytes] of storage.objects) {
              const text = bytes[0] === 0x1f && bytes[1] === 0x8b ? gunzipSync(bytes).toString("utf8") : bytes.toString("utf8");
              expect(found(key + text), key).toEqual([]);
            }
            // The hosted copy's export of each table.
            const { publicKey } = createMoveKey();
            for (const table of DATA_EXPORT_TABLES)
              for (let offset: number | null = 0; offset !== null;) {
                const page = await exportFirmRows(orgId, table, offset, publicKey);
                expect(found(JSON.stringify(page)), table).toEqual([]);
                offset = page.nextOffset;
              }
            // The readers: the history of each record in both shapes and as an export, sync by protocol 1 and 2, its former files.
            for (const id of ids)
              for (const query of ["", "&plainVersions=true", "&export=true"]) {
                resetIntakeRateLimits();
                expect(found(JSON.stringify(await json(await call("GET", `/api/back-office/history?type=record&id=${id}${query}`, memberToken)))), query).toEqual([]);
              }
            expect(found(JSON.stringify(await sync(memberToken)))).toEqual([]);
            const own = computer(memberToken);
            await own.pull();
            expect([...own.records.values()].filter((kept) => ids.includes(z.object({ id: z.string() }).parse(kept.record).id))).toHaveLength(5);
            expect(found(JSON.stringify([...own.records.values()]))).toEqual([]);
            for (const id of fileIds) {
              resetIntakeRateLimits();
              expect((await call("POST", "/api/back-office/files", memberToken, { action: "download", id, recordId: ids[0], fieldId: "bodyFile" })).status).toBe(404);
            }
          } finally {
            storage.on = false;
          }
        }, 600_000);

        it("refuses to erase an item whose content the signed history holds, one signed before its release and one whose file alone was signed, and changes nothing", async () => {
          storage.on = true;
          const superuser = new pg.Client({ connectionString: process.env.DATABASE_URL });
          await superuser.connect();
          /** As before migrations/0014: 0000's capture on records and files. */
          const signedAsBefore = async <T>(run: () => Promise<T>) => {
            for (const table of ["back_office_records", "back_office_files"])
              await superuser.query(`ALTER TABLE public.${table} DISABLE TRIGGER back_office_history_capture;
                CREATE TRIGGER test_revision_capture AFTER INSERT OR DELETE OR UPDATE ON public.${table} FOR EACH ROW EXECUTE FUNCTION public.back_office_revision_capture()`);
            try {
              return await run();
            } finally {
              for (const table of ["back_office_records", "back_office_files"])
                await superuser.query(`DROP TRIGGER test_revision_capture ON public.${table}; ALTER TABLE public.${table} ENABLE TRIGGER back_office_history_capture`);
            }
          };
          try {
            const [, memberToken] = await connect("everyone");
            const placed = await project(memberToken);
            resetIntakeRateLimits();
            await json(await switched(memberToken, placed, { notes: false, reviews: false }));
            const signedOf = async (entityType: "record" | "file", entityId: string) => (await owner("SELECT 1 FROM back_office_revision_entries WHERE org_id = $1 AND proof->>'entityKey' = $2",
              [orgId, backOfficeAuditEntityKey(orgId, entityType, entityId)])).length;
            // Signed as before the migration, released at its next write.
            const old = await signedAsBefore(() => saved(memberToken, note(placed, "Alt-1a2b3c4d.md", { name: "Alt", body: "Alt" })));
            await saved(memberToken, edit(old, { values: { body: "Neu" } }));
            expect(await signedOf("record", old.id)).toBe(2);
            // New, its file signed before it came: the record has no signed entry, its file has.
            const key = "Datei-1a2b3c4d.md", id = projectItemRecordId(placed, "note", key);
            const file = await signedAsBefore(() => upload(memberToken, "notes", id, "bodyFile", key, "text/markdown", Buffer.from("Datei ".repeat(3000))));
            resetIntakeRateLimits();
            await saved(memberToken, note(placed, key, { name: "Datei", bodyFile: [file] }));
            expect([await signedOf("record", id), await signedOf("file", file.id)]).toEqual([0, 3]);
            const state = async () => [
              ...(await owner("SELECT to_jsonb(t) AS row FROM back_office_records t WHERE org_id = $1 AND id = ANY ($2)", [orgId, [old.id, id]])),
              ...(await owner("SELECT to_jsonb(t) AS row FROM back_office_record_versions t WHERE org_id = $1 ORDER BY record_id, version", [orgId])),
              ...(await owner("SELECT to_jsonb(t) AS row FROM back_office_files t WHERE org_id = $1 ORDER BY id", [orgId])),
              ...(await owner("SELECT to_jsonb(t) AS row FROM back_office_erasures t WHERE org_id = $1", [orgId])),
              ...(await owner("SELECT count(*) AS n FROM back_office_revision_entries WHERE org_id = $1", [orgId])),
              ...(await owner("SELECT count(*) AS n FROM object_deletions")),
            ];
            const before = await state();
            for (const target of [old.id, id]) {
              resetIntakeRateLimits();
              expect(await json(await call("POST", `/api/back-office/records/${target}/erase`, memberToken), 409)).toMatchObject({ message: "Only a private record without signed history can be erased." });
            }
            expect(await state()).toEqual(before);
          } finally {
            storage.on = false;
            await superuser.end();
          }
        });

        describe("the rows of project_items as records", () => {
          /** A row of LegalWork's old item sync. */
          const item = (projectId: string, kind: "note" | "review", key: string, body: string | null, seq: number, deletedAt: string | null = null) =>
            owner(`INSERT INTO project_items (project_id, org_id, kind, key, body, sha256, seq, updated_by, updated_at, deleted_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, '2026-03-04T05:06:07Z', $9)`,
              [projectId, orgId, kind, key, body, body === null ? null : sha256(Buffer.from(body)), seq, member, deletedAt]);
          /** The firm before the move: no projectItems guard. */
          const unmoved = () => owner("DELETE FROM back_office_backfills WHERE org_id = $1 AND name = 'projectItems'", [orgId]);
          const all = async () => new Map([...await records("notes"), ...await records("reviews"), ...await records("reviewRuns")]);
          /** A record file's bytes as its download link serves them. */
          const fetched = async (bearer: string, file: unknown) => {
            const [descriptor] = z.array(BackOfficeFileSchema).parse(file);
            const { url } = await json<{ url: string }>(await download(bearer, descriptor));
            return storage.objects.get(decodeURIComponent(url.split("/").pop() ?? ""));
          };
          const reviewJson = (id: string, name: string, status: string) => JSON.stringify({ id, name, status, documents: [{}, {}], columns: [{}, {}, {}], rows: [] });

          it("moves each row once into a signed record: notes short and long, a review, an earlier run, a tombstone, sharing by the switch; skips what cannot be one and leaves a computer's record", async () => {
            storage.on = true;
            try {
              const [adminToken, memberToken] = await connect("everyone");
              const [placed, closed] = [await project(memberToken), await project(memberToken)];
              await json(await switched(memberToken, closed, { notes: false, reviews: false }));
              // A computer wrote this note's record first.
              const mine = await saved(memberToken, note(placed, "Eigen-1a2b3c4d.md", { body: "Vom Computer" }));
              resetIntakeRateLimits();
              const long = "Absatz\n".repeat(4000), review = randomUUID(), runKey = `history/${review}-${randomUUID()}.json`;
              const rows: [string, "note" | "review", string, string | null, number, string?][] = [
                [placed, "note", "Brief-1a2b3c4d.md", "Hallo", 1], [placed, "note", "Lang-1a2b3c4d.md", long, 2],
                [placed, "review", `${review}.json`, reviewJson(review, "Prüfung", "needs_review"), 3], [placed, "review", runKey, reviewJson(review, "Prüfung", "complete"), 4],
                [placed, "note", "Alt-1a2b3c4d.md", null, 5, "2026-03-05T00:00:00.000Z"],
                // Keys that differ only in case or Unicode form: the newest (highest change number) wins.
                [placed, "note", "Akte.md", "alt", 7], [placed, "note", "AKTE.md", "neu", 8], [placed, "note", "Résumé.md", "nfd", 10], [placed, "note", "Résumé.md", "nfc", 9],
                [placed, "note", ".versteckt.md", "x", 11], [placed, "review", `${randomUUID()}.json`, "kein JSON", 12],
                [placed, "review", `${randomUUID()}.json`, JSON.stringify({ name: "Groß", data: randomBytes(11 * 1024 * 1024).toString("base64") }), 13],
                [placed, "note", "Eigen-1a2b3c4d.md", "Vom alten Sync", 14],
                [closed, "note", "Privat-1a2b3c4d.md", "Nur meins", 1], [closed, "review", `${review}.json`, reviewJson(review, "Privat", "draft"), 2],
              ];
              for (const row of rows) await item(...row);
              const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
              await unmoved();
              await sync(memberToken);
              expect(warned.mock.calls.map((call) => String(call[0]))).toEqual(["Back Office: 5 note(s) or Tabular Review(s) stay in project_items: 1 too large, "
                + "1 with a key that does not fit, 2 older under a name that differs only in case or form, 1 unreadable."]);
              warned.mockRestore();

              const moved = await all();
              const id = (projectId: string, kind: "note" | "review" | "run", key: string) => projectItemRecordId(projectId, kind, key);
              const reviewId = id(placed, "review", `${review}.json`);
              expect([...moved.keys()].sort()).toEqual([mine.id, id(placed, "note", "Brief-1a2b3c4d.md"), id(placed, "note", "Lang-1a2b3c4d.md"), reviewId, id(placed, "run", runKey),
                id(placed, "note", "Alt-1a2b3c4d.md"), id(placed, "note", "akte.md"), id(placed, "note", "Résumé.md"), id(closed, "note", "Privat-1a2b3c4d.md"),
                id(closed, "review", `${review}.json`)].sort());
              const shared = { entries: [], follows: true }, own = { entries: [], follows: false };
              const base = { ownerId: member, revision: 1, createdAt: "2026-03-04T05:06:07.000Z", updatedAt: "2026-03-04T05:06:07.000Z" };
              expect(moved.get(id(placed, "note", "Brief-1a2b3c4d.md"))).toMatchObject({ ...base, objectId: "notes", archivedAt: null, sharing: shared,
                values: { name: "Brief", body: "Hallo", project: placed, itemKey: "Brief-1a2b3c4d.md" } });
              const longNote = moved.get(id(placed, "note", "Lang-1a2b3c4d.md"));
              expect(longNote?.values).toMatchObject({ name: "Lang", bodyFile: [{ name: "Lang-1a2b3c4d.md", contentType: "text/markdown", size: long.length }] });
              expect(longNote?.values).not.toHaveProperty("body");
              // A colleague who reads the project downloads the files; they unpack to the rows' bodies.
              expect((await fetched(adminToken, longNote?.values.bodyFile))?.toString()).toBe(long);
              const reviewRecord = moved.get(reviewId);
              expect(reviewRecord).toMatchObject({ ...base, objectId: "reviews", sharing: shared, values: { name: "Prüfung", status: "Needs review", documentCount: 2, columnCount: 3,
                project: placed, itemKey: `${review}.json`, reviewFile: [{ name: "review.json.gz", contentType: "application/octet-stream" }] } });
              const packed = await fetched(adminToken, reviewRecord?.values.reviewFile);
              expect(gunzipSync(packed ?? Buffer.alloc(0)).toString()).toBe(reviewJson(review, "Prüfung", "needs_review"));
              // Level 9 without a time in the header: equal content gives equal bytes.
              expect(packed?.equals(gzipSync(reviewJson(review, "Prüfung", "needs_review"), { level: 9 }))).toBe(true);
              const run = moved.get(id(placed, "run", runKey));
              expect(run).toMatchObject({ objectId: "reviewRuns", sharing: shared, values: { name: "Prüfung", review: reviewId, project: placed, itemKey: runKey } });
              expect(gunzipSync((await fetched(adminToken, run?.values.runFile)) ?? Buffer.alloc(0)).toString()).toBe(reviewJson(review, "Prüfung", "complete"));
              expect(moved.get(id(placed, "note", "Alt-1a2b3c4d.md"))).toMatchObject({ archivedAt: "2026-03-05T00:00:00.000Z", values: { name: "Alt", itemKey: "Alt-1a2b3c4d.md" } });
              expect(moved.get(id(placed, "note", "Alt-1a2b3c4d.md"))?.values).not.toHaveProperty("body");
              expect(moved.get(id(placed, "note", "akte.md"))?.values).toMatchObject({ itemKey: "AKTE.md", body: "neu" });
              expect(moved.get(id(placed, "note", "Résumé.md"))?.values).toMatchObject({ itemKey: "Résumé.md", body: "nfd" });
              expect(moved.get(mine.id)?.values.body).toBe("Vom Computer");
              // Notes and reviews off: their owner's alone.
              expect([moved.get(id(closed, "note", "Privat-1a2b3c4d.md"))?.sharing, moved.get(id(closed, "review", `${review}.json`))?.sharing]).toEqual([own, own]);
              const history = await json<{ items: { action: string }[] }>(await call("GET", `/api/back-office/history?type=record&id=${reviewId}&plainVersions=true`, memberToken));
              expect(history.items.map((entry) => entry.action)).toEqual(["projectItems.backfill"]);
              // What could not be moved stays.
              expect(Number((await owner<{ count: string }>("SELECT count(*) FROM project_items WHERE org_id = $1", [orgId]))[0].count)).toBe(rows.length);

              // Again, guarded or not: nothing changes.
              const written = JSON.stringify([...moved.values()]);
              await sync(memberToken);
              await unmoved();
              const quiet = vi.spyOn(console, "warn").mockImplementation(() => {});
              await sync(memberToken);
              quiet.mockRestore();
              expect(JSON.stringify([...(await all()).values()])).toBe(written);
              resetIntakeRateLimits();

              // After the move the project's switch moves them.
              await json(await switched(memberToken, placed, { notes: false, reviews: true }));
              const after = await all();
              expect(after.get(id(placed, "note", "Brief-1a2b3c4d.md"))?.sharing).toEqual(own);
              expect(after.get(reviewId)?.sharing).toEqual(shared);
            } finally {
              storage.on = false;
            }
          });

          it("moves a firm's rows in batches across requests, readers waiting meanwhile, and brings parked rows with their project's record", async () => {
            const [, memberToken] = await connect("everyone");
            const placed = await project(memberToken), later = randomUUID();
            await json(await call("POST", "/api/projects", memberToken, { id: later, name: "Akte", scope: { ...scope, reviews: true }, access: "org" }), 201);
            resetIntakeRateLimits();
            for (let n = 1; n <= 5; n++) await item(placed, "note", `Notiz ${n}.md`, `Text ${n}`, n);
            await item(later, "note", "Geparkt.md", "Wartet", 1);
            await unmoved();
            const limits = { ...BACKFILL };
            // No time for more than a batch a request (a test seam): each request moves two rows.
            Object.assign(BACKFILL, { batch: 2, ms: 0 });
            try {
              const sizes: number[] = [];
              for (;;) {
                const response = await call("POST", "/api/back-office", memberToken, { protocol: 1, orderedListFields: true, cursor: 0, changes: [], page: { access: null } });
                sizes.push((await records("notes")).size);
                if (response.status === 200) break;
                expect(await json(response, 409)).toMatchObject({ code: "conflict", message: "The firm is still moving its tasks, calendar, notes, Tabular Reviews and folder connections into Back Office. LegalWork tries again shortly." });
                // Meanwhile the project's switch moves nothing: the records are not the truth yet.
                await json(await switched(memberToken, placed, { notes: false, reviews: true }));
                expect([...(await records("notes")).values()].every((record) => record.sharing?.follows === true)).toBe(true);
                await json(await switched(memberToken, placed, { notes: true, reviews: true }));
                resetIntakeRateLimits();
              }
              expect(sizes).toEqual([2, 4, 5]);
            } finally {
              Object.assign(BACKFILL, limits);
            }
            expect(await owner("SELECT name FROM back_office_backfills WHERE org_id = $1 AND name = 'projectItems'", [orgId])).toHaveLength(1);
            const parked = projectItemRecordId(later, "note", "Geparkt.md");
            expect((await records("notes")).has(parked)).toBe(false);
            await saved(memberToken, create("projects", { name: "Akte" }, { id: later, access: "members", sharing: { entries: [], follows: false } }));
            expect((await records("notes")).get(parked)).toMatchObject({ ownerId: member, values: { body: "Wartet", project: later }, sharing: { entries: [], follows: true } });
          });

          it("moves the rows while a computer with the same files waits on the 409, and that computer keeps one copy of each (apps/server project item records, project-items.fixture.ts)", async () => {
            storage.on = true;
            const limits = { ...BACKFILL };
            try {
              const [, memberToken] = await connect("everyone");
              const placed = await project(memberToken), reviewId = randomUUID();
              resetIntakeRateLimits();
              // A review as the old item sync sent it: its shared form, as JSON.
              const review = JSON.stringify({ id: reviewId, name: "Prüfung", sessionId: null, revision: 0, createdAt: 1, updatedAt: 1,
                settings: { mode: "llm", jev: null, llm: { providerId: "firm", model: "chat" } }, columns: [], documents: [], cells: [], status: "draft", runId: null, error: null });
              const rows = { note: "Hallo.\n", long: "Absatz\n".repeat(4000), review, reviewId, tombstone: "Alt-1a2b3c4d.md" };
              await runFixture("./project-items.fixture.ts", { part: "rows", project: placed, rows }, async () => {
                await item(placed, "note", "Brief-1a2b3c4d.md", rows.note, 1);
                await item(placed, "note", "Lang-1a2b3c4d.md", rows.long, 2);
                await item(placed, "review", `${reviewId}.json`, review, 3);
                await item(placed, "note", rows.tombstone, null, 4, "2026-03-05T00:00:00.000Z");
                await unmoved();
                // A batch a request (a test seam): the computer's first rounds find the firm still moving.
                Object.assign(BACKFILL, { batch: 1, ms: 0 });
              });
            } finally {
              Object.assign(BACKFILL, limits);
              storage.on = false;
            }
          }, 300_000);

          // On demand: LEGALWORK_ITEM_BACKFILL_MEASURE=1 pnpm test:integration -t "measures the backfill of project items".
          it.skipIf(process.env.LEGALWORK_ITEM_BACKFILL_MEASURE !== "1")("measures the backfill of project items: 10,000 notes, 500 reviews of 2 MB", async () => {
            storage.on = true;
            try {
              const [, memberToken] = await connect("everyone");
              const placed = await project(memberToken);
              /** Moves what project_items holds, one request after another; answers the time taken. */
              const move = async () => {
                await unmoved();
                const started = performance.now();
                let requests = 0;
                for (;; requests++) {
                  const response = await call("POST", "/api/back-office", memberToken, { protocol: 1, orderedListFields: true, cursor: 0, changes: [], page: { access: null } });
                  if (response.status === 200) break;
                  expect(response.status, await response.clone().text()).toBe(409);
                }
                return { ms: Math.round(performance.now() - started), requests: requests + 1 };
              };
              await owner(`INSERT INTO project_items (project_id, org_id, kind, key, body, seq, updated_by) SELECT $1, $2, 'note', 'Notiz ' || n || '.md', repeat('Text ', 400), n, $3
                FROM generate_series(1, 10000) n`, [placed, orgId, member]);
              const notes = await move();
              await owner(`INSERT INTO project_items (project_id, org_id, kind, key, body, seq, updated_by)
                SELECT $1, $2, 'review', gen_random_uuid() || '.json', json_build_object('name', 'Prüfung ' || n, 'status', 'complete', 'documents', '[]'::json, 'columns', '[]'::json,
                  'rows', (SELECT string_agg(md5(random()::text || n || i), '') FROM generate_series(1, 65536) i))::text, 10000 + n, $3 FROM generate_series(1, 500) n`, [placed, orgId, member]);
              const reviews = await move();
              expect([(await records("notes")).size, (await records("reviews")).size]).toEqual([10000, 500]);
              process.stdout.write(`ITEM_BACKFILL ${JSON.stringify({ notes: { ...notes, perSecond: Math.round(10000 / notes.ms * 1000) }, reviews: { ...reviews, perSecond: Math.round(500 / reviews.ms * 1000 * 10) / 10 } })}\n`);
            } finally {
              storage.on = false;
            }
          }, 900_000);
        });
      });

      describe("a project's folder connections as records (template 13)", () => {
        const remote = { id: randomUUID(), connectionId: "conn-1", connectionName: "SharePoint", connectionFingerprint: "f".repeat(64), folder: { path: "/Clients/Acme", name: "Acme" } };
        const dms = async (bearer: string, name: string) =>
          (await json<{ folder: { id: string } }>(await call("POST", "/api/dms/folders", bearer, { name, parentId: null }), 201)).folder.id;
        /** A project of the member's at the firm with its record: the admin edits it, the third views it. */
        const project = async (bearer: string) => {
          const id = randomUUID();
          await json(await call("POST", "/api/projects", bearer, { id, name: "Akte", scope, access: "members", layout: 2,
            members: [{ userId: admin, role: "editor" }, { userId: third, role: "viewer" }] }), 201);
          await saved(bearer, create("projects", { name: "Akte" }, { id, access: "members", sharing: { entries: [], follows: false } }));
          return id;
        };
        const connection = (projectId: string, connectionId: string, values: BackOfficeRecord["values"], extra: Partial<BackOfficeRecord> = {}) =>
          create("folderConnections", { name: "Akte", project: projectId, position: 0, shared: true, connectionId, ...values },
            { id: projectItemRecordId(projectId, "folder", connectionId), ...extra });
        const cloud = (projectId: string, connectionId: string, values: BackOfficeRecord["values"] = {}) =>
          connection(projectId, connectionId, { kind: "Cloud storage", name: "Acme", remote: JSON.stringify(remote), ...values });
        /** The firm before the move: no folderConnections guard. */
        const unmoved = () => owner("DELETE FROM back_office_backfills WHERE org_id = $1 AND name = 'folderConnections'", [orgId]);
        /** A row of the old folder routes. */
        const row = (projectId: string, id: string, values: { position: number; kind: "legal-storage" | "cloud"; name: string; folderId?: string; remote?: unknown; deletedAt?: string }) =>
          owner(`INSERT INTO project_folders (project_id, id, org_id, position, kind, name, folder_id, remote, added_by, updated_at, deleted_at)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, '2026-03-04T05:06:07Z', $10)`,
          [projectId, id, orgId, values.position, values.kind, values.name, values.folderId ?? null, values.remote === undefined ? null : JSON.stringify(values.remote), admin, values.deletedAt ?? null]);
        const listed = async (bearer: string, projectId: string) => call("GET", `/api/projects/${projectId}/folders`, bearer).then((response) => json<{ folders: { [key: string]: unknown }[] }>(response));
        const put = (bearer: string, projectId: string, id: string, body: unknown) => call("PUT", `/api/projects/${projectId}/folders/${id}`, bearer, body);
        const history = async (bearer: string, id: string) =>
          (await json<{ items: { action: string }[] }>(await call("GET", `/api/back-office/history?type=record&id=${id}&plainVersions=true`, bearer))).items.map((item) => item.action);

        it("shares a connection with its project's readers while it is shared, else it is its owner's alone; the firm names a Legal storage folder; stopping the project and restoring it derive it again", async () => {
          const [adminToken, memberToken, thirdToken] = await connect("everyone");
          const placed = await project(memberToken), storage = await dms(memberToken, "Akte Müller");
          resetIntakeRateLimits();
          // Sent sharing and a Legal storage folder's name are the firm's.
          const main = await saved(memberToken, connection(placed, randomUUID(), { kind: "Legal storage", legalStorageFolder: storage, name: "Egal" },
            { sharing: { entries: [{ kind: "firm", role: "manage" }], follows: false } }));
          expect([main.values.name, main.sharing]).toEqual(["Akte Müller", { entries: [], follows: true }]);
          const own = await saved(memberToken, cloud(placed, randomUUID(), { shared: false }));
          expect(own.sharing).toEqual({ entries: [], follows: false });
          const [colleague, viewer, second] = [computer(adminToken), computer(thirdToken), computer(memberToken)];
          for (const device of [colleague, viewer, second]) await device.pull();
          for (const device of [colleague, viewer]) {
            expect(device.ids()).toContain(main.id);
            expect(device.ids()).not.toContain(own.id);
          }
          // An unshared one reaches its owner's other computers, no colleague, not an admin.
          expect(second.ids()).toEqual(expect.arrayContaining([main.id, own.id]));
          // Shared: the project's readers get it; no longer shared, they lose it.
          const opened = await saved(memberToken, edit(own, { values: { shared: true } }));
          expect(opened.sharing).toEqual({ entries: [], follows: true });
          await colleague.pull();
          expect(colleague.ids()).toContain(own.id);
          await saved(memberToken, edit(opened, { values: { shared: false } }));
          await colleague.pull();
          expect(colleague.ids()).not.toContain(own.id);
          resetIntakeRateLimits();

          // The project stops: its connections are their owner's alone; restored, the shared one follows it again.
          await json(await call("DELETE", `/api/projects/${placed}`, memberToken));
          expect((await records("folderConnections")).get(main.id)?.sharing).toEqual({ entries: [], follows: false });
          await json(await call("POST", "/api/projects", memberToken, { id: placed, name: "Akte", scope, access: "members", layout: 2,
            members: [{ userId: admin, role: "editor" }, { userId: third, role: "viewer" }] }));
          const restored = await records("folderConnections");
          expect([restored.get(main.id)?.sharing, restored.get(own.id)?.sharing]).toEqual([{ entries: [], follows: true }, { entries: [], follows: false }]);
          expect((await history(memberToken, main.id)).filter((action) => action === "folderConnections.sharing")).toHaveLength(2);
        });

        it("refuses a connection that does not fit: no project, one not readable, its id, its folder, a change of project, a viewer's write, a Legal storage folder the writer cannot open, a cloud folder that is not one or another firm's", async () => {
          const [adminToken, memberToken, thirdToken] = await connect("everyone");
          const [placed, other] = [await project(memberToken), await project(memberToken)];
          const mine = await dms(memberToken, "Nur meins");
          resetIntakeRateLimits();
          const refusal = async (bearer: string, change: { data: { id: string } }) => (await one(bearer, change)).conflict;
          const id = randomUUID();
          expect(await refusal(memberToken, create("folderConnections", { name: "Akte", kind: "Cloud storage", remote: JSON.stringify(remote), position: 0, connectionId: id },
            { id: projectItemRecordId(placed, "folder", id) }))).toBe("A folder connection belongs to a project.");
          expect(await refusal(memberToken, cloud("Akte", id))).toBe("Choose an accessible related record.");
          expect(await refusal(memberToken, cloud(placed, "main"))).toBe("A folder connection has no valid connection ID.");
          expect(await refusal(memberToken, { ...cloud(placed, id), data: { ...cloud(placed, id).data, id: randomUUID() } })).toBe("A folder connection's id does not match its project and connection ID.");
          expect(await refusal(memberToken, cloud(placed, id, { legalStorageFolder: mine }))).toBe("A folder connection names one folder, in Legal storage or in a cloud storage.");
          expect(await refusal(memberToken, cloud(placed, id, { remote: "{}" }))).toBe("This cloud storage folder cannot be connected.");
          expect(await refusal(memberToken, cloud(placed, id, { remote: JSON.stringify({ ...remote, organizationId: "org_other" }) }))).toBe("Folder connections must belong to this firm.");
          expect(await refusal(thirdToken, cloud(placed, id))).toBe("This project is shared with you to view only.");
          expect(await refusal(adminToken, connection(placed, id, { kind: "Legal storage", legalStorageFolder: mine }))).toBe("Choose a Legal storage folder you can open.");
          expect(await refusal(adminToken, connection(placed, id, { kind: "Legal storage", legalStorageFolder: randomUUID() }))).toBe("Choose a Legal storage folder you can open.");
          const made = await saved(memberToken, cloud(placed, id, { remote: JSON.stringify({ ...remote, organizationId: orgId }) }));
          expect(await refusal(memberToken, edit(made, { values: { project: other } }))).toBe("A folder connection stays in its project.");
          expect(await refusal(memberToken, edit(made, { values: { position: -1 } }))).toBe("A folder connection has its place in its project's list.");
          expect([...(await records("folderConnections")).keys()]).toEqual([made.id]);
        });

        describe("a project without its Back Office record (old desktops only)", () => {
          /** A project the member made from an old desktop: at the firm, without a record; the admin edits it, the third views it. */
          const bare = async (bearer: string) => {
            const id = randomUUID();
            await json(await call("POST", "/api/projects", bearer, { id, name: "Akte", scope, access: "members", layout: 2,
              members: [{ userId: admin, role: "editor" }, { userId: third, role: "viewer" }] }), 201);
            return id;
          };
          const tableRows = async (projectId: string) => owner<{ id: string; position: number; name: string; deleted: boolean }>(
            "SELECT id, position, name, deleted_at IS NOT NULL AS deleted FROM project_folders WHERE project_id = $1 ORDER BY id", [projectId]);
          const ofProject = async (projectId: string) => [...(await records("folderConnections")).values()].filter((record) => record.values.project === projectId);

          it("keeps the old folder routes on the table until the project's record comes; then its rows, also those written meanwhile and a removed one, move once and the routes use the records", async () => {
            const [adminToken, memberToken, thirdToken] = await connect("everyone");
            expect(await owner("SELECT name FROM back_office_backfills WHERE org_id = $1 AND name = 'folderConnections'", [orgId])).toHaveLength(1);
            const placed = await bare(memberToken), storage = await dms(memberToken, "Akte Müller");
            resetIntakeRateLimits();
            const [main, drive, extra] = [randomUUID(), randomUUID(), randomUUID()];
            // Two members' old desktops: put, rename, reorder and remove, answered from the table as before.
            expect(await json(await put(memberToken, placed, main, { kind: "legal-storage", position: 0, name: "Akte", folderId: storage })))
              .toMatchObject({ folder: { id: main, name: "Akte Müller", folderId: storage, addedByUserId: member } });
            expect(await json(await put(adminToken, placed, drive, { kind: "cloud", position: 1, name: "Acme", remote })))
              .toMatchObject({ folder: { id: drive, name: "Acme", remote, addedByUserId: admin } });
            await json(await put(adminToken, placed, drive, { kind: "cloud", position: 0, name: "Acme (neu)", remote }));
            await json(await put(memberToken, placed, main, { kind: "legal-storage", position: 1, folderId: storage }));
            expect((await put(thirdToken, placed, extra, { kind: "cloud", position: 2, name: "Acme", remote })).status).toBe(403);
            await json(await call("DELETE", `/api/projects/${placed}/folders/${main}`, adminToken));
            await json(await put(memberToken, placed, extra, { kind: "cloud", position: 1, name: "Zweiter", remote }));
            resetIntakeRateLimits();
            const listing = await listed(thirdToken, placed);
            expect(listing.folders.map((folder) => [folder.id, folder.position, folder.name])).toEqual([[drive, 0, "Acme (neu)"], [extra, 1, "Zweiter"]]);
            expect((await tableRows(placed)).map((row) => [row.id, row.deleted])).toEqual([[main, true], [drive, false], [extra, false]].sort((a, b) => String(a[0]) < String(b[0]) ? -1 : 1));
            expect(await ofProject(placed)).toEqual([]);
            // A newer computer's sync meanwhile moves nothing of it.
            await sync(memberToken);
            expect(await ofProject(placed)).toEqual([]);
            expect(JSON.stringify(await listed(thirdToken, placed))).toBe(JSON.stringify(listing));

            // Its record comes: the rows move once, the removed one archived; the listing stays as it was, but for who added a
            // connection, now its record's owner, the project's owner (an old desktop does not read it).
            const unattributed = (answer: { folders: { [key: string]: unknown }[] }) => JSON.stringify(answer.folders.map(({ addedByUserId, ...folder }) => folder));
            await saved(memberToken, create("projects", { name: "Akte" }, { id: placed, access: "members", sharing: { entries: [], follows: false } }));
            const moved = await ofProject(placed);
            expect(moved.map((record) => [record.values.connectionId, record.archivedAt !== null, record.sharing?.follows]).sort())
              .toEqual([[drive, false, true], [extra, false, true], [main, true, true]].sort());
            expect(unattributed(await listed(thirdToken, placed))).toBe(unattributed(listing));
            await sync(memberToken);
            expect(await ofProject(placed)).toHaveLength(3);
            // From now on the routes write the records; the table stays as it was.
            const before = JSON.stringify(await tableRows(placed));
            await json(await put(memberToken, placed, main, { kind: "legal-storage", position: 2, folderId: storage }));
            await json(await call("DELETE", `/api/projects/${placed}/folders/${drive}`, adminToken));
            expect((await listed(thirdToken, placed)).folders.map((folder) => folder.id)).toEqual([extra, main]);
            expect(JSON.stringify(await tableRows(placed))).toBe(before);
            expect(await history(memberToken, projectItemRecordId(placed, "folder", main))).toEqual(["folderConnections.legacy", "folderConnections.backfill"]);
          });

          it("does not lose an old desktop's write that waits on the firm's lock while the project's record comes", async () => {
            const [, memberToken] = await connect("everyone");
            const placed = await bare(memberToken), connection = randomUUID();
            resetIntakeRateLimits();
            const waiting = async (count: number) => {
              while (Number((await owner<{ count: string }>("SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND NOT granted"))[0].count) < count);
            };
            let write: Promise<Response> | undefined, record: Promise<unknown> | undefined;
            // The firm's revision lock held: the write queues first, the record's sync after it.
            await ownerTransaction(async (client) => {
              await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`LegalWork.BackOffice.Revision.v1:${orgId}`]);
              write = put(memberToken, placed, connection, { kind: "cloud", position: 0, name: "Acme", remote });
              await waiting(1);
              record = saved(memberToken, create("projects", { name: "Akte" }, { id: placed, access: "members", sharing: { entries: [], follows: false } }));
              await waiting(2);
            });
            await json(await (write ?? Promise.reject(new Error("no write"))));
            await record;
            expect((await ofProject(placed)).map((item) => [item.values.connectionId, item.archivedAt])).toEqual([[connection, null]]);
            expect((await listed(memberToken, placed)).folders.map((folder) => folder.id)).toEqual([connection]);
          });
        });

        describe("the rows of project_folders as records", () => {
          it("moves each row once into a signed record: values, id, owner, a removed one archived, sharing by its project; skips what cannot be one and leaves a computer's record", async () => {
            const [, memberToken] = await connect("everyone");
            const [placed, closed] = [await project(memberToken), await project(memberToken)];
            const storage = await dms(memberToken, "Akte Müller");
            await json(await call("DELETE", `/api/projects/${closed}`, memberToken));
            resetIntakeRateLimits();
            // A computer wrote this connection's record first.
            const first = randomUUID();
            const mine = await saved(memberToken, cloud(placed, first, { name: "Vom Computer" }));
            const [main, drive, gone, broken, stopped] = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];
            await row(placed, main, { position: 0, kind: "legal-storage", name: "Akte Müller", folderId: storage });
            await row(placed, drive, { position: 1, kind: "cloud", name: "Acme", remote });
            await row(placed, gone, { position: 2, kind: "cloud", name: "Alt", remote, deletedAt: "2026-03-05T00:00:00Z" });
            await row(placed, broken, { position: 3, kind: "cloud", name: "Kaputt", remote: { folder: "?" } });
            await row(placed, first, { position: 4, kind: "cloud", name: "Vom alten Sync", remote });
            await row(closed, stopped, { position: 0, kind: "cloud", name: "Gestoppt", remote });
            const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
            await unmoved();
            await sync(memberToken);
            expect(warned.mock.calls.map((call) => String(call[0]))).toEqual(["Back Office: 1 folder connection(s) stay in project_folders: unreadable."]);
            warned.mockRestore();

            const moved = await records("folderConnections");
            const id = (projectId: string, connectionId: string) => projectItemRecordId(projectId, "folder", connectionId);
            expect([...moved.keys()].sort()).toEqual([mine.id, id(placed, main), id(placed, drive), id(placed, gone), id(closed, stopped)].sort());
            const base = { objectId: "folderConnections", ownerId: member, revision: 1, createdAt: "2026-03-04T05:06:07.000Z", updatedAt: "2026-03-04T05:06:07.000Z" };
            expect(moved.get(id(placed, main))).toEqual(expect.objectContaining({ ...base, archivedAt: null, sharing: { entries: [], follows: true },
              values: { name: "Akte Müller", project: placed, kind: "Legal storage", position: 0, legalStorageFolder: storage, shared: true, connectionId: main } }));
            expect(moved.get(id(placed, drive))?.values).toEqual({ name: "Acme", project: placed, kind: "Cloud storage", position: 1, remote: JSON.stringify(remote), shared: true, connectionId: drive });
            expect(moved.get(id(placed, gone))).toMatchObject({ archivedAt: "2026-03-05T00:00:00.000Z", values: { name: "Alt", position: 2 } });
            expect(moved.get(id(closed, stopped))).toMatchObject({ sharing: { entries: [], follows: false }, values: { name: "Gestoppt", shared: true } });
            expect(moved.get(mine.id)?.values.name).toBe("Vom Computer");
            expect(await history(memberToken, id(placed, main))).toEqual(["folderConnections.backfill"]);
            expect(Number((await owner<{ count: string }>("SELECT count(*) FROM project_folders WHERE org_id = $1", [orgId]))[0].count)).toBe(6);

            // Again, guarded or not: nothing changes.
            const written = JSON.stringify([...moved.values()]);
            await sync(memberToken);
            await unmoved();
            const quiet = vi.spyOn(console, "warn").mockImplementation(() => {});
            await sync(memberToken);
            quiet.mockRestore();
            expect(JSON.stringify([...(await records("folderConnections")).values()])).toBe(written);
          });

          it("moves a firm's rows in batches across requests, readers waiting meanwhile, and brings parked rows with their project's record", async () => {
            const [, memberToken] = await connect("everyone");
            const placed = await project(memberToken), later = randomUUID();
            await json(await call("POST", "/api/projects", memberToken, { id: later, name: "Akte", scope, access: "org", layout: 2 }), 201);
            resetIntakeRateLimits();
            for (let n = 0; n < 3; n++) await row(placed, randomUUID(), { position: n, kind: "cloud", name: `Ordner ${n}`, remote });
            const parked = randomUUID();
            await row(later, parked, { position: 0, kind: "cloud", name: "Wartet", remote });
            await unmoved();
            const limits = { ...BACKFILL };
            // A batch a request (a test seam): each request moves one row.
            Object.assign(BACKFILL, { batch: 1, ms: 0 });
            try {
              const sizes: number[] = [];
              for (;;) {
                const response = await call("POST", "/api/back-office", memberToken, { protocol: 1, orderedListFields: true, cursor: 0, changes: [], page: { access: null } });
                sizes.push((await records("folderConnections")).size);
                if (response.status === 200) break;
                expect(await json(response, 409)).toMatchObject({ code: "conflict",
                  message: "The firm is still moving its tasks, calendar, notes, Tabular Reviews and folder connections into Back Office. LegalWork tries again shortly." });
                // Meanwhile the old routes serve the rows.
                expect((await listed(memberToken, placed)).folders).toHaveLength(3);
                resetIntakeRateLimits();
              }
              expect(sizes).toEqual([1, 2, 3]);
            } finally {
              Object.assign(BACKFILL, limits);
            }
            expect(await owner("SELECT name FROM back_office_backfills WHERE org_id = $1 AND name = 'folderConnections'", [orgId])).toHaveLength(1);
            const id = projectItemRecordId(later, "folder", parked);
            expect((await records("folderConnections")).has(id)).toBe(false);
            await saved(memberToken, create("projects", { name: "Akte" }, { id: later, access: "members", sharing: { entries: [], follows: false } }));
            expect((await records("folderConnections")).get(id)).toMatchObject({ ownerId: member, values: { name: "Wartet", project: later }, sharing: { entries: [], follows: true } });
          });
        });

        it("answers LegalWork's old folder routes from the records once they are moved, as the table did: the same listing, an old desktop's put, rename and removal, its refusals", async () => {
          const [, memberToken, thirdToken] = await connect("everyone");
          const [before, after] = [await project(memberToken), await project(memberToken)];
          const storage = await dms(memberToken, "Akte Müller"), theirs = await dms(thirdToken, "Fremd");
          resetIntakeRateLimits();
          /** What an old desktop does (a43db2a52 pushConnection, connection-removed): share two, rename and move one, remove the other, share a third. */
          const [main, drive, extra] = [randomUUID(), randomUUID(), randomUUID()];
          const desktop = async (projectId: string) => {
            await json(await put(memberToken, projectId, main, { kind: "legal-storage", position: 0, name: "Akte", folderId: storage }));
            await json(await put(memberToken, projectId, drive, { kind: "cloud", position: 1, name: "Acme", remote }));
            await json(await put(memberToken, projectId, drive, { kind: "cloud", position: 0, name: "Acme (neu)", remote: { ...remote, folder: { path: "/Clients/Acme 2", name: "Acme 2" } } }));
            await json(await call("DELETE", `/api/projects/${projectId}/folders/${main}`, memberToken));
            await json(await call("DELETE", `/api/projects/${projectId}/folders/${main}`, memberToken));
            await json(await put(memberToken, projectId, extra, { kind: "legal-storage", position: 1, folderId: storage }));
            resetIntakeRateLimits();
            return (await listed(thirdToken, projectId)).folders.map(({ updatedAt, ...folder }) => folder);
          };
          // The old answers, before the move.
          const refusals = async (projectId: string) => [
            (await put(thirdToken, projectId, randomUUID(), { kind: "cloud", position: 0, name: "Acme", remote })).status,
            (await put(memberToken, projectId, randomUUID(), { kind: "legal-storage", position: 0, folderId: theirs })).status,
            (await put(memberToken, projectId, randomUUID(), { kind: "cloud", position: 0, name: "Acme", remote: { ...remote, organizationId: "org_other" } })).status,
            (await put(memberToken, projectId, randomUUID(), { kind: "legal-storage", position: 0, name: "Akte" })).status,
          ];
          await unmoved();
          const old = await desktop(before);
          expect(await refusals(before)).toEqual([403, 404, 400, 400]);
          const text = JSON.stringify(await listed(thirdToken, before));
          // The move: the same listing, byte for byte.
          await sync(memberToken);
          expect(await owner("SELECT name FROM back_office_backfills WHERE org_id = $1 AND name = 'folderConnections'", [orgId])).toHaveLength(1);
          expect(JSON.stringify(await listed(thirdToken, before))).toBe(text);
          // The same desktop's steps after the move: the same state, as records.
          const now = await desktop(after);
          const without = (folders: { [key: string]: unknown }[]) => folders.map(({ id, ...folder }) => folder);
          expect(without(now)).toEqual(without(old));
          expect(now.map((folder) => folder.id)).toEqual([drive, extra]);
          expect(await refusals(after)).toEqual([403, 404, 400, 400]);
          const stored = await records("folderConnections");
          const removed = stored.get(projectItemRecordId(after, "folder", main));
          expect(removed?.archivedAt).not.toBeNull();
          expect(await history(memberToken, projectItemRecordId(after, "folder", main))).toEqual(["folderConnections.legacy", "folderConnections.legacy"]);
          expect(stored.get(projectItemRecordId(after, "folder", extra))?.values).toMatchObject({ name: "Akte Müller", legalStorageFolder: storage, shared: true });
          expect([...stored.values()].filter((record) => record.values.project === after)).toHaveLength(3);
          // Put back after its removal: there again.
          expect(await json(await put(memberToken, after, main, { kind: "legal-storage", position: 2, folderId: storage })))
            .toMatchObject({ folder: { id: main, position: 2, kind: "legal-storage", name: "Akte Müller", folderId: storage, remote: null, addedByUserId: member } });
          expect((await listed(thirdToken, after)).folders.map((folder) => folder.id)).toEqual([drive, extra, main]);
          // An unshared connection (a newer LegalWork's) is not listed and not removed by the old route.
          const own = await saved(memberToken, cloud(after, randomUUID(), { shared: false }));
          expect((await listed(memberToken, after)).folders.map((folder) => folder.id)).not.toContain(own.values.connectionId);
          await json(await call("DELETE", `/api/projects/${after}/folders/${own.values.connectionId}`, memberToken));
          expect((await records("folderConnections")).get(own.id)?.archivedAt).toBeNull();
        });
      });

      describe("a firm's own type under the id of a built-in type (made before LegalWork kept the id)", () => {
        const ownType = (id: string, plural: string, fields: unknown[] = []) => BackOfficeObjectSchema.parse({ id, label: plural, plural,
          fields: [{ id: "name", label: "Name", type: "text", required: true, protected: true }, ...fields] });
        /** The firm's model and records as they are at the firm already, in one signed change. */
        const seed = (seeded: BackOfficeModel, rows: { objectId: string; values: BackOfficeRecord["values"] }[]) => {
          const stored = rows.map((values) => BackOfficeRecordSchema.parse({ id: randomUUID(), objectId: values.objectId, values: values.values, revision: 1, schemaRevision: seeded.revision,
            ownerId: member, access: "org", members: [], archivedAt: null, createdAt: now, updatedAt: now }));
          return withServiceDatabase("test", () => withBackOfficeRevisions({ orgId, userId: admin }, "test.seed", async (tx) => {
            await tx.insert(backOfficeModels).values({ orgId, model: seeded, revision: seeded.revision, cursor: 1 });
            for (const row of stored) await tx.insert(backOfficeRecords).values({ orgId, id: row.id, objectId: row.objectId, data: row, revision: 1, seq: 1 });
            return stored;
          }));
        };
        const join = async () => {
          await ensureConnected();
          await pollOnce();
          return Promise.all([token(admin), token(member)]);
        };
        const backfills = async () => (await owner<{ name: string }>("SELECT name FROM back_office_backfills WHERE org_id = $1 ORDER BY name", [orgId])).map((row) => row.name);

        for (const fields of [[{ id: "author", label: "Author", type: "text" }], [{ id: "project", label: "Project", type: "text" }]])
          it(`keeps a firm at template 11 with its own notes (${fields[0].id}) as it was: sync, the old item sync, no backfill, its records untouched`, async () => {
            const [adminToken, memberToken] = await join();
            const seeded = { ...defaultBackOfficeModel(11), objects: [...defaultBackOfficeModel(11).objects, ownType("notes", "Notizen", fields)] };
            const [note] = await seed(seeded, [{ objectId: "notes", values: { name: "Telefonat", [fields[0].id]: "Akte 12" } }]);
            const id = randomUUID(), items = `/api/projects/${id}/items`, put = { kind: "note", key: "Brief.md", body: "Hallo" };
            await json(await call("POST", "/api/projects", memberToken, { id, name: "Akte", scope, access: "org" }), 201);
            await json(await call("PUT", items, memberToken, put), 201);

            // A member's sync: the model stays at 11 with the firm's own notes, its record as it was.
            const snapshot = await sync(memberToken);
            expect(snapshot.model.templateVersion).toBe(11);
            expect(snapshot.model.objects.find((object) => object.id === "notes")).toEqual(seeded.objects.find((object) => object.id === "notes"));
            expect(snapshot.records.find((row) => row.id === note.id)?.values).toEqual(note.values);
            expect(await served(memberToken)).toContain(note.id);
            // A project record comes: still no item becomes a record of the firm's notes.
            await saved(memberToken, create("projects", { name: "Akte" }, { id, access: "members", sharing: { entries: [], follows: false } }));
            // The old item sync as before (no 409), for desktops before records.
            await json(await call("PUT", items, memberToken, { ...put, body: "Neu", ifSha256: createHash("sha256").update("Hallo").digest("hex") }));
            await json(await call("PUT", items, memberToken, { ...put, key: "Zweiter.md" }), 201);
            expect((await json<{ items: { key: string }[] }>(await call("GET", items, memberToken))).items.map((item) => item.key)).toEqual(["Brief.md", "Zweiter.md"]);
            await json(await call("DELETE", `${items}?kind=note&key=Zweiter.md`, memberToken));
            expect(await backfills()).toEqual(["calendarEntries", "tasks"]);
            const notes = await records("notes");
            expect([...notes.keys()]).toEqual([note.id]);
            expect(notes.get(note.id)).toMatchObject({ revision: 1, values: note.values });

            // A write to the firm's own notes meets the rules of notes: refused, that record alone; the next change goes through.
            const refused = await one(memberToken, edit(note, { values: { name: "Rückruf" } }));
            expect(refused.conflict).toBe("A note belongs to a project.");
            await saved(memberToken, create("clients", { name: "Mandantin" }));
            // A model change may not add a type under a built-in id, also when it claims a later template, nor raise the template.
            expect((await sync(adminToken, [modelChange({ ...model, templateVersion: 12, objects: [...model.objects, ownType("reviews", "Prüfungen")] })])).conflicts.map((row) => row.message))
              .toEqual(["LegalWork keeps the ID “reviews” for its own Tabular Reviews. Choose another ID for this object."]);
            const raised = await sync(adminToken, [modelChange({ ...model, templateVersion: 12 })]);
            expect(raised.conflicts).toEqual([]);
            expect(raised.model.templateVersion).toBe(11);
            expect(raised.model.objects.find((object) => object.id === "notes")).toEqual(seeded.objects.find((object) => object.id === "notes"));
            expect(await backfills()).toEqual(["calendarEntries", "tasks"]);
          });

        it("keeps a firm at template 12 with its own folder connections on the old folder routes: no move, its records untouched", async () => {
          const [, memberToken] = await join();
          const seeded = { ...defaultBackOfficeModel(12), objects: [...defaultBackOfficeModel(12).objects, ownType("folderConnections", "Ordner")] };
          const [own] = await seed(seeded, [{ objectId: "folderConnections", values: { name: "Eigener Ordner" } }]);
          const id = randomUUID(), connection = randomUUID(), folders = `/api/projects/${id}/folders`;
          await json(await call("POST", "/api/projects", memberToken, { id, name: "Akte", scope, access: "org", layout: 2 }), 201);
          expect((await sync(memberToken)).model.templateVersion).toBe(12);
          await saved(memberToken, create("projects", { name: "Akte" }, { id, access: "members", sharing: { entries: [], follows: false } }));
          const remote = { id: randomUUID(), connectionId: "conn-1", connectionName: "SharePoint", connectionFingerprint: "f".repeat(64), folder: { path: "/Clients/Acme", name: "Acme" } };
          expect(await json(await call("PUT", `${folders}/${connection}`, memberToken, { kind: "cloud", position: 0, name: "Acme", remote })))
            .toMatchObject({ folder: { id: connection, kind: "cloud", remote, addedByUserId: member } });
          expect((await json<{ folders: { id: string }[] }>(await call("GET", folders, memberToken))).folders.map((folder) => folder.id)).toEqual([connection]);
          await json(await call("DELETE", `${folders}/${connection}`, memberToken));
          expect(await json(await call("GET", folders, memberToken))).toEqual({ folders: [] });
          expect(await owner("SELECT id FROM project_folders WHERE project_id = $1 AND deleted_at IS NOT NULL", [id])).toHaveLength(1);
          expect([...(await records("folderConnections")).keys()]).toEqual([own.id]);
          expect(await backfills()).toEqual(["calendarEntries", "projectItems", "tasks"]);
        });

        it("keeps a firm at template 9 with its own tasks and calendar entries on the old task sync: no 426, Intake files rows, no task records", async () => {
          const [, memberToken] = await join();
          const seeded = { ...defaultBackOfficeModel(9), objects: [...defaultBackOfficeModel(9).objects, ownType("tasks", "To-dos"),
            ownType("calendarEntries", "Termine", [{ id: "project", label: "Project", type: "text" }, { id: "attachmentPaths", label: "Files", type: "text" }])] };
          const [todo, entry] = await seed(seeded, [{ objectId: "tasks", values: { name: "Akte anlegen" } }, { objectId: "calendarEntries", values: { name: "Termin" } }]);
          const { id } = await json<{ id: string }>(await call("POST", "/api/intake/tasks", memberToken, { title: "Alt" }), 201);
          const snapshot = await sync(memberToken);
          expect(snapshot.model.templateVersion).toBe(9);
          expect(snapshot.records.find((row) => row.id === todo.id)?.values).toEqual(todo.values);
          // The old task sync as before.
          expect((await json<{ tasks: { id: string }[] }>(await call("GET", "/api/intake/tasks", memberToken))).tasks.map((row) => row.id)).toEqual([id]);
          await json(await call("PATCH", `/api/intake/tasks/${id}`, memberToken, { status: "done" }));
          // Intake files its task as a row, as before tasks were records.
          const filed = randomUUID();
          plane.files.set(`${filed}:0`, Buffer.from("%PDF-1"));
          plane.handover = [{ id: filed, files: [{ idx: 0, filename: "brief.pdf", contentType: "application/pdf", size: 6 }], payload: { submission: null,
            task: { id: filed, orgId, endpointId: inbox, submissionId: null, title: "Anfrage", description: "Bitte prüfen", dueDate: null, status: "open", priority: 1,
              assigneeUserId: member, assignmentNote: null, workflowHubItemId: null, workflowVersion: null } } }];
          await pollOnce();
          expect(plane.acknowledged).toEqual([filed]);
          resetIntakeRateLimits();
          expect((await json<{ tasks: { id: string }[] }>(await call("GET", "/api/intake/tasks", memberToken))).tasks.map((row) => row.id).sort()).toEqual([id, filed].sort());
          await sync(memberToken);
          expect([...(await records("tasks")).keys()]).toEqual([todo.id]);
          expect((await records("tasks")).get(todo.id)).toMatchObject({ revision: 1, values: todo.values });
          expect(await backfills()).toEqual([]);
          // The firm's own records take writes under the rules of their ids, record by record: a calendar entry's title wants its iCal.
          expect((await one(memberToken, edit(entry, { values: { name: "Neu" } }))).conflict).toMatch(/together with its iCal/);
          const moved = await saved(memberToken, edit(entry, { values: { project: "Akte 12", attachmentPaths: "brief.pdf" } }));
          expect(moved.values).toEqual({ name: "Termin", project: "Akte 12", attachmentPaths: "brief.pdf" });
          expect((await saved(memberToken, edit(todo, { values: { name: "Akte angelegt" } }))).values.name).toBe("Akte angelegt");
        });
      });
    });

    it("names the core in the poke of a project record's change: the containers a computer may come to hold are found from the core", async () => {
      const [, memberToken] = await withThird();
      const listener = new pg.Client({ connectionString: process.env.DATABASE_URL });
      await listener.connect();
      const named: unknown[] = [];
      listener.on("notification", (message) => {
        const poke = z.object({ org: z.string(), kind: z.string(), containers: z.array(z.string()).nullable().optional() }).safeParse(JSON.parse(message.payload ?? "null"));
        if (poke.success && poke.data.org === orgId && poke.data.kind === "backOffice") named.push(poke.data.containers);
      });
      await listener.query("LISTEN eigenwelt_sync");
      try {
        const settle = () => new Promise((resolve) => setTimeout(resolve, 300));
        const record = await saved(memberToken, create("projects", { name: "Privat" }, { access: "members", sharing: { entries: [], follows: false } }));
        await settle();
        named.length = 0;
        // Shared with the admin, whose computer does not hold the project's container yet.
        await saved(memberToken, edit(record, { sharing: { entries: [{ kind: "user", id: admin, role: "view" }], follows: false } }, ["sharing"]));
        await settle();
        const digest = createHash("sha256").update(`project:${record.id}`).digest("hex").slice(0, 16);
        expect(named.filter((containers) => Array.isArray(containers) && containers.includes(digest))).toEqual([expect.arrayContaining(["core", digest])]);
      } finally {
        await listener.end();
      }
    });

    describe("records from another system (LegalWork docs/back-office.md, \"Records from other systems\")", () => {
      const key = "8a4f2c1e-3b5d-4e6f-9a7b-0c1d2e3f4a5b";
      /** Made up: it may appear nowhere the firm keeps or answers. */
      const ACCESS_KEY = "made-up-access-key-7Qx2-Kanzleisystem";
      const source: BackOfficeExternal = { key, system: "Kanzleisystem", kind: "http-json", runner: "computer", address: "https://records.example.test/v1" };
      const EXTERNAL = "/api/back-office/external", PASS = "/api/back-office/external/pass", REMOVALS = "/api/back-office/external/removals";
      type Uploaded = { written: number; unchanged: number; archived: number; restored: number; refused: { id: string; message: string }[]; heldRemovals: number | null; message?: string };
      type Started = { pass: string | null; full?: boolean; changedSince?: string | null };
      const answers: string[] = [];
      /** A call and its answer as JSON, its text kept to look for the key in. */
      const ask = async <T = { [key: string]: unknown }>(method: string, path: string, bearer: string, body?: unknown, status = 200): Promise<T> => {
        const response = await call(method, path, bearer, body);
        const text = await response.text();
        answers.push(text);
        expect(response.status, text).toBe(status);
        return JSON.parse(text);
      };
      const owner = <T extends pg.QueryResultRow = pg.QueryResultRow>(text: string, values: unknown[] = []) =>
        ownerTransaction(async (client) => (await client.query<T>(text, values)).rows);
      const stored = async (id: string) => (await owner<{ data: BackOfficeRecord }>("SELECT data FROM back_office_records WHERE org_id = $1 AND id = $2", [orgId, id]))[0]?.data;
      const connect = (bearer: string, objectId = "matters", external: BackOfficeExternal | null = source, status = 200) =>
        ask<{ model: BackOfficeModel; source: { count: number } | null; message?: string }>("PUT", EXTERNAL, bearer, { objectId, revision: model.revision, external }, status);
      /** A minute later: `now` may start a pass again (60 seconds after the last one ended). */
      const minuteLater = () => owner("UPDATE back_office_external_passes SET ended_at = ended_at - interval '61 seconds' WHERE org_id = $1", [orgId]);
      const start = async (bearer: string, now = false, objectId = "matters", extra: { full?: true } = {}) => {
        await minuteLater();
        return ask<Started>("POST", PASS, bearer, { key, objectId, start: true, now, ...extra });
      };
      const upload = (bearer: string, pass: string | null, items: unknown[], done = false, extra: { [key: string]: unknown } = {}, status = 200) =>
        ask<Uploaded>("POST", PASS, bearer, { key, objectId: "matters", pass, items, done, ...extra }, status);
      const item = (id: string, name = `Akte ${id}`) => ({ id, name, fileNumber: `F-${id}` });
      /** One whole pass of `items`, in pages of 200; what its last page answered. */
      const passOf = async (bearer: string, items: unknown[], { now = true, objectId = "matters" } = {}) => {
        const { pass } = await start(bearer, now, objectId);
        expect(pass).not.toBeNull();
        let last: Uploaded | null = null;
        for (let at = 0; at === 0 || at < items.length; at += 200) {
          resetIntakeRateLimits();
          last = await ask<Uploaded>("POST", PASS, bearer, { key, objectId, pass, items: items.slice(at, at + 200), done: at + 200 >= items.length });
        }
        if (!last) throw new Error("no page");
        return last;
      };
      /** A day later: a full pass is due again. */
      const dayLater = () => owner("UPDATE back_office_external_passes SET last_full_at = last_full_at - interval '25 hours', started_at = started_at - interval '25 hours' WHERE org_id = $1", [orgId]);
      const marked = (objectId = "matters") => model.objects.find((object) => object.id === objectId)?.external;
      /** The record index equals the one rebuilt from the records, and the signed history verifies. */
      const verified = async () => {
        const [kept, rebuilt] = await ownerTransaction(async (client) => {
          const read = async () => JSON.stringify([
            (await client.query("SELECT record_id, object_id, owner_id, container, archived_at, matter, name_value FROM back_office_record_index WHERE org_id = $1 ORDER BY 1", [orgId])).rows,
            (await client.query("SELECT record_id, field_id, target_id FROM back_office_record_relations WHERE org_id = $1 ORDER BY 1, 2, 3", [orgId])).rows,
            (await client.query("SELECT record_id, kind, principal_id, role FROM back_office_record_access WHERE org_id = $1 ORDER BY 1, 2, 3, 4", [orgId])).rows]);
          const before = await read();
          await client.query("SAVEPOINT rebuilt");
          await client.query("SELECT back_office_index_records($1, NULL)", [orgId]);
          const after = await read();
          await client.query("ROLLBACK TO SAVEPOINT rebuilt");
          return [before, after];
        });
        expect(kept).toEqual(rebuilt);
        return withServiceDatabase("test", () => db.transaction(async (tx) => (await readBackOfficeRevisions(tx, orgId))?.entries ?? []));
      };

      it("connects a type for firm admins only, keeps it out of model changes, and never holds or answers an access key", async () => {
        const [adminToken, memberToken, thirdToken] = await withThird();
        resetIntakeRateLimits();
        expect(await ask("GET", EXTERNAL, memberToken)).toEqual({ sources: [], runners: ["computer", "firm"] });
        const change = (extra: { [key: string]: unknown } = {}) => ({ objectId: "matters", revision: model.revision, external: source, ...extra });
        expect((await ask("PUT", EXTERNAL, memberToken, change(), 403)).message).toBe("Only firm administrators may connect, change or disconnect another system.");
        expect((await ask("PUT", EXTERNAL, adminToken, change({ agentId: "back-office" }), 403)).message)
          .toBe("Only a person can connect, change or disconnect another system, or update its records: the type's Settings in Back Office > Data model.");
        expect((await ask("PUT", EXTERNAL, adminToken, change({ external: { ...source, runner: "firm" } }), 400)).message)
          .toBe("Enter the access key for this system: your firm's server calls it with that key.");
        expect((await ask("PUT", EXTERNAL, adminToken, change({ accessKey: ACCESS_KEY }), 400)).message)
          .toBe("The access key of a system your office's computers reach stays on each computer. Send the change without it.");
        expect((await ask("PUT", EXTERNAL, adminToken, change({ objectId: "tasks" }), 400)).code).toBe("invalid_request");
        expect((await ask("PUT", EXTERNAL, adminToken, change({ revision: model.revision + 1 }), 409)).message).toBe("The shared model changed. Refresh and review the change.");
        // A creator's rule would give their records no reader.
        expect((await sync(adminToken, [modelChange(withRule("matters", { newRecords: "creator" }))])).conflicts).toEqual([]);
        expect((await connect(adminToken, "matters", source, 409)).message).toBe("Records from another system have no creator in LegalWork. Choose who sees new matters first.");
        expect((await sync(adminToken, [modelChange(withRule("matters", { newRecords: "everyone" }))])).conflicts).toEqual([]);
        resetIntakeRateLimits();

        const connected = await connect(adminToken);
        expect(connected.model.objects.find((object) => object.id === "matters")?.external).toEqual(source);
        expect(connected.source).toMatchObject({ key, objectId: "matters", system: "Kanzleisystem", runner: "computer", keySaved: false, count: 0, problem: null, heldRemovals: null, passActive: false });
        // Every computer gets it with the model, by protocol 1 and 2.
        await sync(memberToken);
        expect(marked()).toEqual(source);
        await computer(thirdToken).pull();
        // A model change by sync never sets, changes or removes it; an older version's save (without it) keeps it.
        const renamed = { ...model, objects: model.objects.map((object) => object.id === "matters" ? { ...object, external: { ...source, system: "Anders" } } : object) };
        expect((await sync(adminToken, [modelChange(renamed)])).conflicts.map((conflict) => conflict.message)).toEqual(["Connect or disconnect another system in the type's Settings."]);
        const older = { ...model, objects: model.objects.map(({ external: _unknown, ...object }) => object) };
        expect((await sync(adminToken, [modelChange(older)])).conflicts).toEqual([]);
        expect(marked()).toEqual(source);
        // Changed in its Settings: the name every refusal says.
        resetIntakeRateLimits();
        await connect(adminToken, "matters", { ...source, system: "Kanzleisystem Neu" });
        await sync(memberToken);
        expect(marked()?.system).toBe("Kanzleisystem Neu");
        await connect(adminToken);
        await sync(memberToken);

        // A pass, and failures: a lost lease, a page too large, a pass of a type not connected.
        expect((await passOf(memberToken, [item("A-1")])).written).toBe(1);
        resetIntakeRateLimits();
        expect((await upload(memberToken, randomUUID(), [item("A-2")], false, {}, 409)).message).toBe("Another computer is updating these records.");
        expect((await upload(memberToken, randomUUID(), Array.from({ length: 201 }, (_, index) => item(`B-${index}`)), false, {}, 400)).message)
          .toBe("Send a pass to start, a page of at most 200 records of it, or why it failed.");
        expect((await ask("POST", PASS, memberToken, { key, objectId: "clients", start: true }, 409)).message).toBe("This system is not connected to this record type. Refresh the data model.");
        expect((await ask("POST", PASS, memberToken, { key, objectId: "matters", start: true, agentId: "back-office" }, 403)).code).toBe("forbidden");
        const [state] = (await ask<{ sources: { count: number; lastUpdatedAt: string | null }[] }>("GET", EXTERNAL, memberToken)).sources;
        expect(state.count).toBe(1);
        expect(state.lastUpdatedAt).toMatch(/^\d{4}-\d\d-\d\dT/);

        // Nothing holds it: no answer, table, history entry, sync page or export.
        resetIntakeRateLimits();
        const pages = [JSON.stringify(await sync(memberToken)), JSON.stringify([...(await (async () => { const desk = computer(memberToken); await desk.pull(); return desk.records; })()).values()])];
        const tables = (await owner<{ name: string }>("SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'")).map((row) => row.name);
        for (const table of tables) expect(JSON.stringify(await owner(`SELECT to_jsonb(t)::text AS row FROM public."${table}" t`)).includes(ACCESS_KEY), table).toBe(false);
        expect(JSON.stringify(await verified()).includes(ACCESS_KEY)).toBe(false);
        const { publicKey } = createMoveKey();
        for (const table of DATA_EXPORT_TABLES)
          for (let offset: number | null = 0; offset !== null;) {
            const page = await exportFirmRows(orgId, table, offset, publicKey);
            expect(JSON.stringify(page).includes(ACCESS_KEY), table).toBe(false);
            offset = page.nextOffset;
          }
        expect([...answers, ...pages].filter((text) => text.includes(ACCESS_KEY))).toEqual([]);
      });

      it("indexes a computer's pages as signed records every computer receives: adopts an imported matter, gives a new one its automatic project, archives what a full pass missed within the guard, restores what returns", async () => {
        const [adminToken, memberToken, thirdToken] = await withThird();
        expect((await sync(adminToken, [modelChange({ ...model, objects: model.objects.map((object) => object.id === "matters" ? { ...object, createProjects: true } : object) })])).conflicts).toEqual([]);
        // A matter imported earlier with their id as its source ID, and a project linking it.
        const imported = await saved(memberToken, create("matters", { name: "Muster ./. Beispiel", fileNumber: "12/26" }, { sourceId: "A-1" }));
        const linking = await saved(memberToken, create("projects", { name: "Eigenes Projekt", matters: [imported.id] }));
        resetIntakeRateLimits();
        await connect(adminToken);
        await sync(memberToken);
        const desk = computer(thirdToken);
        await desk.pull();

        // A full pass: another computer gets none meanwhile; its pages are idempotent.
        const first = await start(memberToken);
        expect(first).toEqual({ pass: expect.any(String), full: true, changedSince: null });
        expect(await start(thirdToken, true)).toEqual({ pass: null });
        const page = [item("A-1", "Muster ./. Beispiel GmbH"), item("A-2"), item("A-3")];
        expect(await upload(memberToken, first.pass, page)).toEqual({ written: 3, unchanged: 0, archived: 0, restored: 0, refused: [], heldRemovals: null });
        expect(await upload(memberToken, first.pass, page, true)).toEqual({ written: 0, unchanged: 3, archived: 0, restored: 0, refused: [], heldRemovals: null });
        // Not due again; at once (Update now) an incremental pass from 5 minutes before the last one began.
        expect(await start(memberToken)).toEqual({ pass: null });
        const incremental = await start(memberToken, true);
        expect(incremental).toMatchObject({ full: false, changedSince: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/) });
        expect((await upload(memberToken, incremental.pass, [], true)).archived).toBe(0);

        // Adopted: its id, its project link and the firm's other fields kept; the index and the marker the source's.
        const adopted = await stored(imported.id);
        expect(adopted).toMatchObject({ id: imported.id, ownerId: member, sourceId: `external:${key}:A-1`, values: { name: "Muster ./. Beispiel GmbH", fileNumber: "F-A-1" } });
        expect((await stored(linking.id))?.values.matters).toEqual([imported.id]);
        // New: under its derived id, owned by no member, shared by the type's rule, with its automatic project.
        const second = externalRecordId(key, "matters", "A-2");
        expect(await stored(second)).toMatchObject({ ownerId: "firm:external", sourceId: `external:${key}:A-2`, values: { name: "Akte A-2", fileNumber: "F-A-2" },
          sharing: { entries: [{ kind: "firm", role: "edit" }], follows: false }, archivedAt: null });
        expect(await stored(matterProjectId(second))).toMatchObject({ ownerId: "firm:external", values: { name: "Akte A-2", matters: [second] }, sharing: { entries: [], follows: true } });
        // Every computer receives them: protocol 2 and 1.
        await desk.pull();
        expect(desk.ids()).toEqual(expect.arrayContaining([imported.id, second, matterProjectId(second), externalRecordId(key, "matters", "A-3")]));
        expect((await sync(thirdToken)).records.find((row) => row.id === second)?.values.fileNumber).toBe("F-A-2");

        // A full pass without A-2: archived with its untouched project; back in the next one: restored.
        await dayLater();
        expect((await passOf(memberToken, [page[0], page[2]], { now: false })).archived).toBe(1);
        expect((await stored(second))?.archivedAt).not.toBeNull();
        expect((await stored(matterProjectId(second)))?.archivedAt).not.toBeNull();
        await desk.pull();
        expect((desk.records.get(second)?.record as BackOfficeRecord).archivedAt).not.toBeNull();
        await dayLater();
        expect(await passOf(memberToken, page, { now: false })).toMatchObject({ written: 0, unchanged: 2, restored: 1, archived: 0 });
        expect((await stored(second))?.archivedAt).toBeNull();
        expect((await stored(matterProjectId(second)))?.archivedAt).toBeNull();

        // The removal guard: an emptied list would archive more than max(20, 10 %): nothing is, the state says how many.
        const many = Array.from({ length: 30 }, (_, index) => item(`M-${index}`));
        await passOf(memberToken, [...page, ...many]);
        await dayLater();
        expect(await passOf(memberToken, [], { now: false })).toMatchObject({ archived: 0, heldRemovals: 33 });
        const [held] = (await ask<{ sources: { heldRemovals: number | null; heldPass: number | null; problem: { reason: string } | null; count: number }[] }>("GET", EXTERNAL, memberToken)).sources;
        expect(held).toMatchObject({ heldRemovals: 33, heldPass: expect.any(Number), problem: { reason: "removals_held" }, count: 33 });
        // Only a firm admin removes them ("Remove 33 matters"), by their own request for what the status showed; never with a page.
        resetIntakeRateLimits();
        expect((await ask("POST", PASS, adminToken, { key, objectId: "matters", pass: randomUUID(), items: [], done: true, confirmRemovals: true }, 400)).code).toBe("invalid_request");
        const confirm = { key, objectId: "matters", heldPass: held.heldPass, heldRemovals: 33 };
        expect((await ask("POST", REMOVALS, memberToken, confirm, 403)).message).toBe("Only firm administrators may remove records the other system no longer has.");
        expect((await ask("POST", REMOVALS, adminToken, { ...confirm, agentId: "back-office" }, 403)).message)
          .toBe("Only a person can connect, change or disconnect another system, or update its records: the type's Settings in Back Office > Data model.");
        expect((await ask("POST", REMOVALS, adminToken, { ...confirm, heldRemovals: 32 }, 409)).message).toBe("The records to remove changed. Look again.");
        expect(await ask("POST", REMOVALS, adminToken, confirm)).toMatchObject({ archived: 33, source: { heldRemovals: null, heldPass: null, problem: null } });
        expect((await ask<{ sources: { count: number; problem: null }[] }>("GET", EXTERNAL, memberToken)).sources[0]).toMatchObject({ count: 0, problem: null });

        // Signed as the member who uploaded: indexed, removed; the index and the history verify.
        const chain = await verified();
        const actions = new Set(chain.filter((entry) => entry.payload.entityId === second).map((entry) => `${entry.payload.action}:${entry.payload.actor.id}`));
        // A-2: indexed and restored, archived by a full pass, and archived again when the admin confirmed the emptied list.
        expect([...actions].sort()).toEqual([`external.index:${member}`, `external.removed:${admin}`, `external.removed:${member}`]);

        // Disconnected: ordinary records again, editable, no longer updated; reconnected, found again under their ids.
        resetIntakeRateLimits();
        await connect(adminToken, "matters", null);
        await sync(memberToken);
        const kept = (await sync(memberToken)).records.find((row) => row.id === imported.id);
        if (!kept) throw new Error("The adopted matter is not served.");
        expect((await saved(memberToken, edit(kept, { values: { fileNumber: "Eigene" } }))).values.fileNumber).toBe("Eigene");
        await connect(adminToken);
        await sync(memberToken);
        // All three were removed with the emptied list: back, and A-1's file number the source's again.
        expect(await passOf(memberToken, page)).toMatchObject({ written: 0, unchanged: 0, restored: 3 });
        expect((await stored(imported.id))?.values.fileNumber).toBe("F-A-1");
      });

      /** Matters connected and indexed: A-1 (its record), and the member's computer's record of it from before. */
      const indexed = async () => {
        const [adminToken, memberToken, thirdToken] = await withThird();
        const plain = await saved(memberToken, create("matters", { name: "Eigene Akte" }));
        const before = await saved(memberToken, create("matters", { name: "Alt" }, { sourceId: "A-1" }));
        // Queued on the member's computer while the type was its own: a change of the file number, and a new matter.
        const queuedEdit = edit(before, { values: { fileNumber: "Geändert" } });
        const queuedCreate = create("matters", { name: "Neu von Hand" });
        resetIntakeRateLimits();
        await connect(adminToken);
        await sync(memberToken);
        await passOf(memberToken, [item("A-1")]);
        const record = (await sync(memberToken)).records.find((row) => row.id === before.id);
        if (!record) throw new Error("The matter is not served.");
        return { adminToken, memberToken, thirdToken, plain, record, queuedEdit, queuedCreate };
      };

      it("refuses a member's change of what another system fills, by protocol 1 and 2 and from an older desktop, never of the firm's own fields or its records from before", async () => {
        const { memberToken, thirdToken, plain, record } = await indexed();
        const desk = computer(thirdToken);
        await desk.pull();
        const conflicts = async (change: { data: { id: string } }) => [(await one(memberToken, change)).conflict, (await desk.pull([{ ...change, id: randomUUID() }])).conflicts[0]?.message ?? null];
        expect(await conflicts(edit(record, { values: { fileNumber: "X" } }))).toEqual(Array(2).fill("File number comes from Kanzleisystem. Change it there."));
        expect(await conflicts(edit(record, { archivedAt: new Date().toISOString() }, ["archive"]))).toEqual(Array(2).fill("Matters from Kanzleisystem are removed in Kanzleisystem."));
        const cleared = edit(record, {}, ["sourceId"]), unmarked = { ...cleared, data: { ...cleared.data, sourceId: null } };
        expect(await conflicts(unmarked)).toEqual(Array(2).fill("Matters from Kanzleisystem are removed in Kanzleisystem."));
        resetIntakeRateLimits();
        // An older desktop sends the whole record, without what changed: only what differs counts.
        const whole = (values: BackOfficeRecord["values"]) => ({ id: randomUUID(), kind: "record", baseRevision: record.revision, schemaRevision: model.revision,
          data: { ...record, values: { ...record.values, ...values } } });
        expect((await one(memberToken, whole({ fileNumber: "Alt" }))).conflict).toBe("File number comes from Kanzleisystem. Change it there.");
        // The firm's own fields stay editable, and so do its matters from before.
        const status = await saved(memberToken, whole({ subject: "Mietrecht" }));
        expect(status.values).toMatchObject({ subject: "Mietrecht", fileNumber: "F-A-1" });
        expect((await saved(memberToken, edit(plain, { values: { fileNumber: "Eigen" } }))).values.fileNumber).toBe("Eigen");
        expect(desk.ids()).toContain(record.id);
        await verified();
      });

      it("refuses a change queued before the type was marked and sent later (the computer's rebase path)", async () => {
        const { memberToken, thirdToken, queuedEdit, queuedCreate } = await indexed();
        expect((await one(memberToken, queuedEdit)).conflict).toBe("File number comes from Kanzleisystem. Change it there.");
        expect((await computer(thirdToken).pull([{ ...queuedEdit, id: randomUUID() }])).conflicts[0]?.message).toBe("File number comes from Kanzleisystem. Change it there.");
        expect((await one(memberToken, queuedCreate)).conflict).toBe("Matters come from Kanzleisystem. Add the matter there; it appears here at the next update.");
      });

      it("refuses the computer's version sent again on the current record, and a create, also by protocol 2 (the computer's keep-mine path)", async () => {
        const { memberToken, thirdToken, record, queuedCreate } = await indexed();
        // Rebased onto the record as it is now, its own file number kept: still the source's.
        const mine = edit(record, { values: { fileNumber: "Geändert" } });
        expect((await one(memberToken, mine)).conflict).toBe("File number comes from Kanzleisystem. Change it there.");
        const desk = computer(thirdToken);
        expect((await desk.pull([{ ...mine, id: randomUUID() }])).conflicts[0]?.message).toBe("File number comes from Kanzleisystem. Change it there.");
        expect((await desk.pull([{ ...queuedCreate, id: randomUUID() }])).conflicts[0]?.message).toBe("Matters come from Kanzleisystem. Add the matter there; it appears here at the next update.");
        expect((await stored(record.id))?.values.fileNumber).toBe("F-A-1");
      });

      it("lets one computer at a time update a type by lease: another gets no pass, a lost lease is refused and the next computer takes over", async () => {
        const [adminToken, memberToken, thirdToken] = await withThird();
        await connect(adminToken);
        await sync(memberToken);
        const { pass } = await start(memberToken);
        expect(await start(thirdToken, true)).toEqual({ pass: null });
        expect((await upload(memberToken, pass, [item("A-1")])).written).toBe(1);
        // Its computer went: the lease runs out.
        await owner("UPDATE back_office_external_passes SET lease_until = now() - interval '1 second' WHERE org_id = $1", [orgId]);
        const taken = await start(thirdToken);
        expect(taken).toMatchObject({ pass: expect.any(String), full: true });
        expect((await upload(memberToken, pass, [item("A-2")], true, {}, 409)).message).toBe("Another computer is updating these records.");
        expect(await upload(thirdToken, taken.pass, [item("A-1"), item("A-2")], true)).toMatchObject({ written: 1, unchanged: 1, archived: 0 });

        // A pass the source failed: it ends uncompleted, nothing archived, the lease free, the problem shown until a pass completes.
        await dayLater();
        const broken = await start(thirdToken);
        expect(broken.full).toBe(true);
        const problem = (pass: string | null, status = 200) => ask<{ message?: string }>("POST", PASS, thirdToken, { key, objectId: "matters", pass, problem: "unreachable" }, status);
        expect((await problem(randomUUID(), 409)).message).toBe("Another computer is updating these records.");
        await problem(broken.pass);
        const state = async () => (await ask<{ sources: { problem: { reason: string; at: string } | null; passActive: boolean; count: number; lastFullAt: string | null }[] }>("GET", EXTERNAL, memberToken)).sources[0];
        const failed = await state();
        expect(failed).toMatchObject({ problem: { reason: "unreachable", at: expect.any(String) }, passActive: false, count: 2 });
        expect((await upload(thirdToken, broken.pass, [], true, {}, 409)).message).toBe("Another computer is updating these records.");
        const next = await start(memberToken);
        expect(next.full).toBe(true);
        await upload(memberToken, next.pass, [item("A-1"), item("A-2")]);
        await upload(memberToken, next.pass, [], true);
        expect(await state()).toMatchObject({ problem: null, count: 2 });
        // A pass with a problem it does not know is no request.
        expect((await call("POST", PASS, memberToken, { key, objectId: "matters", pass: next.pass, problem: "removals_held" })).status).toBe(400);
      });

      it("removes what a full pass did not see by the pass, not the clock; holds removing a whole index; counts a refused item as seen; never adopts another source's record; keeps a sealed key to its address", async () => {
        const [adminToken, memberToken] = await withThird();
        await connect(adminToken);
        await sync(memberToken);
        const state = async () => (await ask<{ sources: { problem: { reason: string } | null; heldRemovals: number | null; count: number }[] }>("GET", EXTERNAL, memberToken)).sources[0];
        /** A full pass at once ("Remove N"), its items in pages, then its closing request, as the computer sends them. */
        const full = async (items: ReturnType<typeof item>[]) => {
          resetIntakeRateLimits();
          const { pass } = await start(adminToken, true, "matters", { full: true });
          for (let at = 0; at < items.length; at += 200) await upload(memberToken, pass, items.slice(at, at + 200));
          return upload(memberToken, pass, [], true);
        };
        expect(await full([item("A-1"), item("A-2"), item("A-3")])).toMatchObject({ archived: 0, heldRemovals: null });

        const [a1, a2, a3] = ["A-1", "A-2", "A-3"].map((id) => externalRecordId(key, "matters", id));
        // The clock steps back during a pass: its start reads later than when it saw A-1 and A-2. Only A-3 goes.
        resetIntakeRateLimits();
        const { pass } = await start(adminToken, true, "matters", { full: true });
        await upload(memberToken, pass, [item("A-1"), item("A-2")]);
        await owner("UPDATE back_office_external_passes SET started_at = now() + interval '1 hour' WHERE org_id = $1", [orgId]);
        expect(await upload(memberToken, pass, [], true)).toMatchObject({ archived: 1, heldRemovals: null });
        expect([(await stored(a1))?.archivedAt, (await stored(a2))?.archivedAt, (await stored(a3))?.archivedAt === null]).toEqual([null, null, false]);

        // A refused item counts as seen in its pass. (A record still in the index is never refused today: the firm's model check keeps its
        // values valid, and only a private record of a project type is erased. A-3, archived, is erased here as the erase route would.)
        await ownerTransaction(async (client) => {
          await client.query("SELECT set_config('app.back_office_org', $1, true), set_config('app.back_office_actor', '{\"id\":\"test\"}', true)", [orgId]);
          await client.query("INSERT INTO back_office_erasures (org_id, record_id) VALUES ($1, $2)", [orgId, a3]);
        });
        resetIntakeRateLimits();
        const again = await start(adminToken, true, "matters", { full: true });
        expect((await upload(memberToken, again.pass, [item("A-1"), item("A-2"), item("A-3")])).refused).toEqual([{ id: "A-3", message: "This item was erased." }]);
        expect(await owner("SELECT external_id FROM back_office_external_records e WHERE org_id = $1 AND seen_pass = (SELECT number FROM back_office_external_passes p WHERE p.org_id = $1 AND p.pass_id = $2) ORDER BY 1", [orgId, again.pass]))
          .toEqual([{ external_id: "A-1" }, { external_id: "A-2" }, { external_id: "A-3" }]);
        expect(await upload(memberToken, again.pass, [], true)).toMatchObject({ archived: 0, heldRemovals: null });

        // The whole index (2 of 2) is held, whatever its size; an incremental pass keeps it held, and a failed pass's problem gives way to it again.
        expect(await full([])).toMatchObject({ archived: 0, heldRemovals: 2 });
        const incremental = async () => {
          resetIntakeRateLimits();
          const started = await start(memberToken, true);
          expect(started.full).toBe(false);
          return started.pass;
        };
        expect(await upload(memberToken, await incremental(), [], true)).toMatchObject({ archived: 0, heldRemovals: 2 });
        expect(await state()).toMatchObject({ problem: { reason: "removals_held" }, heldRemovals: 2 });
        await ask("POST", PASS, memberToken, { key, objectId: "matters", pass: await incremental(), problem: "timeout" });
        expect(await state()).toMatchObject({ problem: { reason: "timeout" }, heldRemovals: 2 });
        await upload(memberToken, await incremental(), [], true);
        expect(await state()).toMatchObject({ problem: { reason: "removals_held" }, heldRemovals: 2, count: 2 });
        // 20 of 20 held; a full pass that holds nothing clears it; 1 of 30 goes.
        const twenty = [item("A-1"), item("A-2"), ...Array.from({ length: 18 }, (_, index) => item(`M-${index}`))];
        expect(await full(twenty)).toMatchObject({ heldRemovals: null });
        expect(await state()).toMatchObject({ problem: null, heldRemovals: null, count: 20 });
        expect(await full([])).toMatchObject({ archived: 0, heldRemovals: 20 });
        const thirty = [...twenty, ...Array.from({ length: 10 }, (_, index) => item(`N-${index}`))];
        expect(await full(thirty)).toMatchObject({ archived: 0, heldRemovals: null });
        expect(await full(thirty.slice(0, 29))).toMatchObject({ archived: 1, heldRemovals: null });

        // Another source: its item named with the first one's marker takes nothing of it, even without the first one's rows.
        await connect(adminToken, "matters", null);
        await sync(memberToken);
        await owner("DELETE FROM back_office_external_records WHERE org_id = $1 AND source_key = $2", [orgId, key]);
        const other: BackOfficeExternal = { ...source, key: "1f0e2d3c-4b5a-4968-8776-a5b4c3d2e1f0", system: "Anderes System" };
        await connect(adminToken, "matters", other);
        await sync(memberToken);
        resetIntakeRateLimits();
        const taken = await ask<Started>("POST", PASS, memberToken, { key: other.key, objectId: "matters", start: true, now: true });
        const theirs = `external:${key}:A-1`;
        await ask("POST", PASS, memberToken, { key: other.key, objectId: "matters", pass: taken.pass, items: [item(theirs)], done: false });
        await ask("POST", PASS, memberToken, { key: other.key, objectId: "matters", pass: taken.pass, items: [], done: true });
        expect((await stored(a1))?.sourceId).toBe(`external:${key}:A-1`);
        expect((await stored(externalRecordId(other.key, "matters", theirs)))?.sourceId).toBe(`external:${other.key}:${theirs}`);

        // A sealed key (made up here) belongs to its address: the firm's server at a new address without the key is refused; the name may change; it goes with its source.
        await owner("INSERT INTO back_office_external_sources (org_id, source_key, address, ciphertext, iv, auth_tag, key_version, updated_by) VALUES ($1, $2, $3, 'x', 'x', 'x', 1, $4)",
          [orgId, other.key, other.address, admin]);
        resetIntakeRateLimits();
        expect((await connect(adminToken, "matters", { ...other, runner: "firm", address: "https://elsewhere.example.test/v1" }, 409)).message)
          .toBe("The access key was saved for the old address. Enter it again for the new address.");
        await connect(adminToken, "matters", { ...other, system: "Anderes System 2" });
        await sync(memberToken);
        expect(await owner("SELECT 1 FROM back_office_external_sources WHERE org_id = $1", [orgId])).toHaveLength(1);
        await connect(adminToken, "matters", null);
        expect(await owner("SELECT 1 FROM back_office_external_sources WHERE org_id = $1", [orgId])).toEqual([]);
        await verified();
      });

      it("tells every protocol 2 computer when a pass changes who may read: a matter moved to a client the member may not read, and its automatic project, go", async () => {
        const [adminToken, memberToken] = await withThird();
        const following = withRule("matters", { newRecords: "linked", follow: { fieldId: "clients" } });
        expect((await sync(adminToken, [modelChange({ ...following, objects: following.objects.map((object) => object.id === "matters" ? { ...object, createProjects: true } : object) })])).conflicts).toEqual([]);
        await connect(adminToken);
        await sync(memberToken);
        await connect(adminToken, "clients");
        await sync(memberToken);
        resetIntakeRateLimits();
        await passOf(memberToken, [{ id: "K-1", name: "Geheim" }, { id: "K-2", name: "Offen" }], { objectId: "clients" });
        const [k1, matter] = [externalRecordId(key, "clients", "K-1"), externalRecordId(key, "matters", "M-1")];
        resetIntakeRateLimits();
        const client = (await sync(adminToken)).records.find((row) => row.id === k1);
        if (!client) throw new Error("The client is not served.");
        expect((await one(adminToken, edit(client, { sharing: { entries: [{ kind: "user", id: admin, role: "manage" }], follows: false } }, ["sharing"]))).conflict).toBeNull();
        resetIntakeRateLimits();
        await passOf(memberToken, [{ ...item("M-1"), clientIds: ["K-2"] }]);
        const desk = computer(memberToken);
        resetIntakeRateLimits();
        await desk.pull();
        expect(desk.ids()).toEqual(expect.arrayContaining([matter, matterProjectId(matter)]));
        // The source moves the matter to K-1: the member's computer drops both, as when a member's change does it.
        resetIntakeRateLimits();
        // Written; the member no longer reads it, so to them it is unchanged.
        expect(await passOf(memberToken, [{ ...item("M-1"), clientIds: ["K-1"] }])).toMatchObject({ written: 0, unchanged: 1 });
        resetIntakeRateLimits();
        const pulled = await desk.pull();
        resetIntakeRateLimits();
        // The matter by its id; its project with the project's container, which the member no longer reads.
        expect(pulled.removed).toContain(matter);
        expect(desk.ids().filter((id) => id === matter || id === matterProjectId(matter))).toEqual([]);
        expect((await owner<{ id: string }>("SELECT record_id::text AS id FROM back_office_access_changes WHERE org_id = $1", [orgId])).map((row) => row.id))
          .toEqual(expect.arrayContaining([matter, matterProjectId(matter)]));
        // And back: the admin's pass moves it to K-2 again; the member's computer receives it.
        resetIntakeRateLimits();
        await passOf(adminToken, [{ ...item("M-1"), clientIds: ["K-2"] }]);
        resetIntakeRateLimits();
        await desk.pull();
        expect(desk.ids()).toEqual(expect.arrayContaining([matter, matterProjectId(matter)]));
        await verified();
      }, 120_000);

      it("never lets a member's pass touch or tell a record they cannot read; marks its change waiting, and a reader's next pass is full and writes it; a full pass ahead of time is an admin's", async () => {
        const [adminToken, memberToken] = await withThird();
        await connect(adminToken);
        await sync(memberToken);
        expect((await passOf(memberToken, [item("A-1"), item("A-2"), item("A-3")])).written).toBe(3);
        const a1 = externalRecordId(key, "matters", "A-1");
        resetIntakeRateLimits();
        const record = (await sync(adminToken)).records.find((row) => row.id === a1);
        if (!record) throw new Error("The matter is not served.");
        expect((await one(adminToken, edit(record, { sharing: { entries: [{ kind: "user", id: admin, role: "manage" }], follows: false } }, ["sharing"]))).conflict).toBeNull();
        resetIntakeRateLimits();
        expect(await served(memberToken)).not.toContain(a1);
        const state = async (bearer: string) => (await ask<{ sources: { count: number; lastUpdatedAt: string | null; lastFullAt: string | null }[] }>("GET", EXTERNAL, bearer)).sources[0];
        expect([(await state(memberToken)).count, (await state(adminToken)).count]).toEqual([2, 3]);
        const waiting = async () => (await owner<{ external_id: string }>("SELECT external_id FROM back_office_external_records WHERE org_id = $1 AND waiting ORDER BY 1", [orgId])).map((row) => row.external_id);

        // The same answer whatever comes for it; nothing written; a change of it waits; the window moves on.
        resetIntakeRateLimits();
        expect(await passOf(memberToken, [item("A-1")])).toMatchObject({ written: 0, unchanged: 1, restored: 0, refused: [] });
        expect(await waiting()).toEqual([]);
        const watermark = (await state(adminToken)).lastUpdatedAt;
        expect(await passOf(memberToken, [item("A-1", "Vom Mitglied")])).toMatchObject({ written: 0, unchanged: 1, restored: 0, refused: [] });
        expect((await stored(a1))?.values.name).toBe("Akte A-1");
        expect(await waiting()).toEqual(["A-1"]);
        expect((await state(adminToken)).lastUpdatedAt).not.toBe(watermark);
        // The member's computer running every pass: no extra full pass for them.
        for (let round = 0; round < 3; round++) {
          resetIntakeRateLimits();
          const started = await start(memberToken, true);
          expect(started.full).toBe(false);
          await upload(memberToken, started.pass, [item("A-1", "Vom Mitglied")], true);
        }
        // A full pass ahead of time is an admin's; the member's is incremental.
        resetIntakeRateLimits();
        expect(await start(memberToken, true, "matters", { full: true })).toMatchObject({ full: false });
        await upload(memberToken, (await owner<{ pass: string }>("SELECT pass_id::text AS pass FROM back_office_external_passes WHERE org_id = $1", [orgId]))[0].pass, [], true);
        // A full pass of the member's without it archives nothing of it, nor counts it; it waits.
        await dayLater();
        resetIntakeRateLimits();
        expect(await passOf(memberToken, [item("A-2"), item("A-3")], { now: false })).toMatchObject({ archived: 0, heldRemovals: null });
        expect((await stored(a1))?.archivedAt).toBeNull();
        expect(await waiting()).toEqual(["A-1"]);
        // The admin, who reads it: their next pass is full, whatever is due, and writes it; the mark goes.
        resetIntakeRateLimits();
        const reader = await start(adminToken, true);
        expect(reader).toMatchObject({ full: true, changedSince: null });
        expect(await upload(adminToken, reader.pass, [item("A-1", "Muster ./. Beispiel"), item("A-2"), item("A-3")], true)).toMatchObject({ written: 1, archived: 0 });
        expect((await stored(a1))?.values.name).toBe("Muster ./. Beispiel");
        expect(await waiting()).toEqual([]);
        resetIntakeRateLimits();
        expect((await start(adminToken, true)).full).toBe(false);
        await upload(adminToken, (await owner<{ pass: string }>("SELECT pass_id::text AS pass FROM back_office_external_passes WHERE org_id = $1", [orgId]))[0].pass, [], true);
        // Archived by an admin's full pass: the member's pass does not restore it.
        resetIntakeRateLimits();
        const { pass } = await start(adminToken, true, "matters", { full: true });
        expect(await upload(adminToken, pass, [item("A-2"), item("A-3")], true)).toMatchObject({ archived: 1 });
        resetIntakeRateLimits();
        expect(await passOf(memberToken, [item("A-1", "Muster ./. Beispiel")])).toMatchObject({ written: 0, unchanged: 1, restored: 0 });
        expect((await stored(a1))?.archivedAt).not.toBeNull();
        await verified();
      }, 120_000);

      it("removes held records only as confirmed: the pass that held them and their number, by its own request", async () => {
        const [adminToken, memberToken] = await withThird();
        await connect(adminToken);
        await sync(memberToken);
        const all = Array.from({ length: 30 }, (_, index) => item(`C-${index}`));
        await passOf(memberToken, all);
        const full = async (items: ReturnType<typeof item>[]) => {
          resetIntakeRateLimits();
          const { pass } = await start(adminToken, true, "matters", { full: true });
          return upload(memberToken, pass, items, true);
        };
        const status = async () => (await ask<{ sources: { heldPass: number | null; heldRemovals: number | null }[] }>("GET", EXTERNAL, adminToken)).sources[0];
        expect(await full(all.slice(0, 5))).toMatchObject({ heldRemovals: 25 });
        const first = await status();
        // An incremental pass sees 3 of them again: what was shown no longer holds; nothing goes.
        resetIntakeRateLimits();
        await passOf(memberToken, all.slice(5, 8));
        expect(await status()).toMatchObject({ heldPass: first.heldPass, heldRemovals: 22 });
        expect((await ask("POST", REMOVALS, adminToken, { key, objectId: "matters", heldPass: first.heldPass, heldRemovals: 25 }, 409)).message)
          .toBe("The records to remove changed. Look again.");
        // A later full pass that sees nothing holds all 30: confirming the first one's archives nothing.
        expect(await full([])).toMatchObject({ heldRemovals: 30 });
        expect((await ask("POST", REMOVALS, adminToken, { key, objectId: "matters", heldPass: first.heldPass, heldRemovals: 22 }, 409)).message)
          .toBe("The records to remove changed. Look again.");
        // A full pass with 5: 25 held; confirmed, exactly those 25 go.
        expect(await full(all.slice(0, 5))).toMatchObject({ heldRemovals: 25 });
        const last = await status();
        resetIntakeRateLimits();
        expect(await ask("POST", REMOVALS, adminToken, { key, objectId: "matters", heldPass: last.heldPass, heldRemovals: 25 }))
          .toMatchObject({ archived: 25, source: { count: 5, heldRemovals: null, heldPass: null, problem: null } });
        expect((await Promise.all(all.map((row) => stored(externalRecordId(key, "matters", row.id))))).filter((row) => !row?.archivedAt).map((row) => row?.sourceId))
          .toEqual(all.slice(0, 5).map((row) => `external:${key}:${row.id}`));
        await verified();
      }, 120_000);

      it("never takes over a record made at a derived id while the type was not connected", async () => {
        const [adminToken, memberToken] = await withThird();
        const planted = externalRecordId(key, "matters", "X-1");
        await saved(memberToken, create("matters", { name: "Eigene Akte" }, { id: planted }));
        resetIntakeRateLimits();
        await connect(adminToken);
        await sync(memberToken);
        resetIntakeRateLimits();
        expect(await passOf(memberToken, [item("X-1")])).toMatchObject({ written: 0, refused: [{ id: "X-1", message: "Another record has this record's id." }] });
        expect(await stored(planted)).toMatchObject({ values: { name: "Eigene Akte" }, ownerId: member });
        expect((await stored(planted))?.sourceId).toBeUndefined();
        expect(await owner("SELECT 1 FROM back_office_external_records WHERE org_id = $1", [orgId])).toEqual([]);
      });

      it("starts a pass ahead of time only a minute after the last one ended, for admins too: a loop of now makes one pass", async () => {
        const [adminToken, memberToken] = await withThird();
        await connect(adminToken);
        await sync(memberToken);
        await passOf(memberToken, [item("A-1")]);
        const now = (bearer: string, extra: { full?: true } = {}) => {
          resetIntakeRateLimits();
          return ask<Started>("POST", PASS, bearer, { key, objectId: "matters", start: true, now: true, ...extra });
        };
        for (let round = 0; round < 5; round++) expect(await now(memberToken)).toEqual({ pass: null });
        expect(await now(adminToken, { full: true })).toEqual({ pass: null });
        // A pass the source failed ends too: the next one ahead of time a minute later.
        await minuteLater();
        const failing = await now(memberToken);
        expect(failing.pass).toEqual(expect.any(String));
        await ask("POST", PASS, memberToken, { key, objectId: "matters", pass: failing.pass, problem: "unreachable" });
        expect(await now(memberToken)).toEqual({ pass: null });
        await minuteLater();
        expect((await now(adminToken, { full: true })).full).toBe(true);
      });

      it("holds removals per reader: an admin who cannot read one of three held records sees and confirms two, the third stays held", async () => {
        const [adminToken, memberToken] = await withThird();
        await connect(adminToken);
        await sync(memberToken);
        await passOf(memberToken, [item("A-1"), item("A-2"), item("A-3")]);
        const [a1, a2, a3] = ["A-1", "A-2", "A-3"].map((id) => externalRecordId(key, "matters", id));
        resetIntakeRateLimits();
        const record = (await sync(adminToken)).records.find((row) => row.id === a1);
        if (!record) throw new Error("The matter is not served.");
        expect((await one(adminToken, edit(record, { sharing: { entries: [{ kind: "user", id: member, role: "manage" }], follows: false } }, ["sharing"]))).conflict).toBeNull();
        resetIntakeRateLimits();
        expect(await served(adminToken)).not.toContain(a1);
        // The member's full pass sees none of them: all three held.
        resetIntakeRateLimits();
        const { pass } = await start(adminToken, true, "matters", { full: true });
        expect(await upload(memberToken, pass, [], true)).toMatchObject({ archived: 0, heldRemovals: 3 });
        const status = async (bearer: string) => (await ask<{ sources: { heldPass: number | null; heldRemovals: number | null; problem: { reason: string } | null }[] }>("GET", EXTERNAL, bearer)).sources[0];
        const [mine, theirs] = [await status(memberToken), await status(adminToken)];
        expect(mine).toMatchObject({ heldRemovals: 3, heldPass: expect.any(Number), problem: { reason: "removals_held" } });
        expect(theirs).toMatchObject({ heldRemovals: 2, heldPass: mine.heldPass });
        expect((await ask("POST", REMOVALS, adminToken, { key, objectId: "matters", heldPass: mine.heldPass, heldRemovals: 3 }, 409)).message).toBe("The records to remove changed. Look again.");
        expect(await ask("POST", REMOVALS, adminToken, { key, objectId: "matters", heldPass: mine.heldPass, heldRemovals: 2 }))
          .toMatchObject({ archived: 2, source: { heldPass: null, heldRemovals: null, problem: null } });
        expect([(await stored(a1))?.archivedAt, (await stored(a2))?.archivedAt === null, (await stored(a3))?.archivedAt === null]).toEqual([null, false, false]);
        expect(await status(memberToken)).toMatchObject({ heldRemovals: 1, heldPass: mine.heldPass, problem: { reason: "removals_held" } });
        await verified();
      });

      it("counts as written only what the caller may read once written: a new matter of a client they cannot read is unchanged to them", async () => {
        const [adminToken, memberToken] = await withThird();
        expect((await sync(adminToken, [modelChange(withRule("matters", { newRecords: "linked", follow: { fieldId: "clients" } }))])).conflicts).toEqual([]);
        await connect(adminToken);
        await sync(memberToken);
        await connect(adminToken, "clients");
        await sync(memberToken);
        resetIntakeRateLimits();
        await passOf(memberToken, [{ id: "K-1", name: "Geheim" }, { id: "K-2", name: "Offen" }], { objectId: "clients" });
        const k1 = externalRecordId(key, "clients", "K-1");
        resetIntakeRateLimits();
        const client = (await sync(adminToken)).records.find((row) => row.id === k1);
        if (!client) throw new Error("The client is not served.");
        expect((await one(adminToken, edit(client, { sharing: { entries: [{ kind: "user", id: admin, role: "manage" }], follows: false } }, ["sharing"]))).conflict).toBeNull();
        resetIntakeRateLimits();
        expect(await passOf(memberToken, [{ ...item("M-1"), clientIds: ["K-1"] }, { ...item("M-2"), clientIds: ["K-2"] }])).toMatchObject({ written: 1, unchanged: 1 });
        expect((await stored(externalRecordId(key, "matters", "M-1")))?.values.name).toBe("Akte M-1");
      });

      it("takes a full pass of many records in pages of at most 200, clients before matters, linked by their ids, and stays verifiable", async () => {
        const [adminToken, memberToken] = await withThird();
        await connect(adminToken);
        await sync(memberToken);
        await connect(adminToken, "clients");
        await sync(memberToken);
        const clients = Array.from({ length: 50 }, (_, index) => ({ id: `K-${index}`, name: `Mandant ${index}`, clientNumber: `${1000 + index}` }));
        expect((await passOf(memberToken, clients, { objectId: "clients" })).refused).toEqual([]);
        const matters = Array.from({ length: 450 }, (_, index) => ({ ...item(`A-${index}`), clientIds: [`K-${index % 50}`] }));
        const last = await passOf(memberToken, matters);
        expect(last).toMatchObject({ written: 50, refused: [] });
        const first = await stored(externalRecordId(key, "matters", "A-0"));
        expect(first?.values.clients).toEqual([externalRecordId(key, "clients", "K-0")]);
        expect(await stored(externalRecordId(key, "clients", "K-0"))).toMatchObject({ values: { name: "Mandant 0", clientNumber: "1000" } });
        const states = (await ask<{ sources: { objectId: string; count: number }[] }>("GET", EXTERNAL, memberToken)).sources;
        expect(states.map((state) => [state.objectId, state.count]).sort()).toEqual([["clients", 50], ["matters", 450]]);
        // A matter's clients now come from the source too.
        const record = (await sync(memberToken)).records.find((row) => row.id === first?.id);
        if (!record) throw new Error("The matter is not served.");
        expect((await one(memberToken, edit(record, { values: { clients: [] } }))).conflict).toBe("Clients comes from Kanzleisystem. Change it there.");
        expect((await verified()).length).toBeGreaterThan(500);
      }, 120_000);
      describe("the firm's server as the runner", () => {
        const REFRESH = "/api/back-office/external/refresh";
        const firmSource: BackOfficeExternal = { ...source, runner: "firm" };
        type State = { count: number; keySaved: boolean; runner: string; problem: { reason: string } | null; heldRemovals: number | null; heldPass: number | null; lastUpdatedAt: string | null };
        type Refreshed = { more: boolean; written: number; archived: number; restored: number; source: State; code?: string; message?: string };
        type Item = { id: string; name: string; fileNumber?: string; clientIds?: string[] };
        /** Their records behind the seam, at records.example.test; any other host as the firm's server calls it. */
        const fake = { items: [] as Item[], down: false, pageSize: 500, delay: 0, calls: [] as string[], extra: {} as { [key: string]: unknown }, fail: null as PublicFetchError | null };
        const real = EXTERNAL_SOURCE.fetch, ms = EXTERNAL_SOURCE.ms;
        const logged: string[] = [];
        beforeEach(() => {
          Object.assign(fake, { items: [], down: false, pageSize: 500, delay: 0, calls: [], extra: {}, fail: null });
          EXTERNAL_SOURCE.ms = ms;
          EXTERNAL_SOURCE.fetch = async (url, bearer) => {
            if (url.protocol !== "https:" || url.hostname !== "records.example.test") return real(url, bearer);
            fake.calls.push(`${url.pathname}${url.search}`);
            if (fake.delay) await new Promise((resolve) => setTimeout(resolve, fake.delay));
            if (fake.fail) throw fake.fail;
            if (bearer !== ACCESS_KEY) throw new PublicFetchError("status", 401);
            const [, , , id] = url.pathname.split("/");
            if (id !== undefined) {
              const found = fake.items.find((row) => row.id === decodeURIComponent(id));
              if (!found) throw new PublicFetchError("status", 404);
              return { item: found, details: [{ label: "Gericht", value: "LG Berlin" }], url: `https://records.example.test/akten/${found.id}`, ...fake.extra };
            }
            const at = Number(url.searchParams.get("cursor") ?? 0) || 0, size = Math.min(fake.pageSize, Number(url.searchParams.get("limit")));
            return { items: fake.items.slice(at, at + size), nextCursor: at + size < fake.items.length ? String(at + size) : null, ...fake.extra };
          };
          for (const level of ["log", "info", "warn", "error", "debug"] as const)
            vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { logged.push(args.map((arg) => arg instanceof Error ? `${arg.message}\n${arg.stack}` : JSON.stringify(arg)).join(" ")); });
        });
        afterAll(() => {
          Object.assign(EXTERNAL_SOURCE, { fetch: real, ms });
          vi.restoreAllMocks();
        });
        const connectFirm = async (bearer: string, external: BackOfficeExternal | null = firmSource, accessKey?: string, status = 200) => {
          resetIntakeRateLimits();
          const answer = await ask<{ model: BackOfficeModel; source: State | null; code?: string; message?: string; reason?: string }>("PUT", EXTERNAL, bearer,
            { objectId: "matters", revision: model.revision, external, ...(accessKey === undefined ? {} : { accessKey }) }, status);
          if (status === 200) await sync(bearer);
          return answer;
        };
        const refresh = async (bearer: string, extra: { [key: string]: unknown } = {}, status = 200) => {
          resetIntakeRateLimits();
          if (extra.now !== false) await minuteLater();
          return ask<Refreshed>("POST", REFRESH, bearer, { key, objectId: "matters", now: true, ...extra }, status);
        };
        /** Requests until the pass is done: how many it took and what they did together. */
        const refreshAll = async (bearer: string) => {
          const answers = [await refresh(bearer)];
          while (answers[answers.length - 1].more) answers.push(await refresh(bearer, { now: false }));
          return { answers, written: answers.reduce((sum, answer) => sum + answer.written, 0), last: answers[answers.length - 1] };
        };
        const details = (bearer: string, id: string, status = 200) =>
          ask<{ fetchedAt: string; details: { label: string; value: string }[]; url: string | null; code?: string; reason?: string; message?: string }>(
            "GET", `/api/back-office/external/records/${id}`, bearer, undefined, status);
        const sealed = () => owner<{ address: string }>("SELECT address FROM back_office_external_sources WHERE org_id = $1", [orgId]);
        /** The key nowhere: no answer, log line, table (every text column), history entry, sync page or export. */
        const scan = async (memberToken: string) => {
          resetIntakeRateLimits();
          const pages = [JSON.stringify(await sync(memberToken))];
          const tables = (await owner<{ name: string }>("SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'")).map((row) => row.name);
          for (const table of tables) expect(JSON.stringify(await owner(`SELECT to_jsonb(t)::text AS row FROM public."${table}" t`)).includes(ACCESS_KEY), table).toBe(false);
          expect(JSON.stringify(await verified()).includes(ACCESS_KEY)).toBe(false);
          const { publicKey } = createMoveKey();
          for (const table of DATA_EXPORT_TABLES)
            for (let offset: number | null = 0; offset !== null;) {
              const page = await exportFirmRows(orgId, table, offset, publicKey);
              expect(JSON.stringify(page).includes(ACCESS_KEY), table).toBe(false);
              offset = page.nextOffset;
            }
          expect([...answers, ...pages, ...logged].filter((text) => text.includes(ACCESS_KEY))).toEqual([]);
        };

        /** Runs `run` on a host that answers `allows` for the firm's server's calls (absent: it calls none), then this data service's own again. */
        const onHost = async (allows: DataHost["allowsExternalCall"], run: () => Promise<void>) => {
          const { allowsExternalCall: _own, ...rest } = dataServiceHost;
          installDataHost(allows ? { ...rest, allowsExternalCall: allows } : rest);
          try {
            await run();
          } finally {
            installDataHost(dataServiceHost);
          }
        };
        it("offers the firm's server only where the host lets it call other systems: without that, connecting it is refused before any call, refresh and details answer as for the computers, a saved one is shown with its problem", async () => {
          const [adminToken, memberToken] = await withThird();
          // This data service lets its server call the systems its admins enter.
          expect((await ask<{ runners: string[] }>("GET", EXTERNAL, memberToken)).runners).toEqual(["computer", "firm"]);
          await onHost(undefined, async () => {
            resetIntakeRateLimits();
            expect((await ask<{ runners: string[] }>("GET", EXTERNAL, memberToken)).runners).toEqual(["computer"]);
            expect(await connectFirm(adminToken, firmSource, ACCESS_KEY, 409)).toEqual({ code: "firm_runner_off", message: "Your firm's server does not call other systems. Choose the computers in your office." });
            expect(fake.calls).toEqual([]);
            expect(await sealed()).toEqual([]);
          });
          // One saved here before (a firm moved from a host that called it): shown with its problem, never called.
          fake.items = [item("A-1")];
          await connectFirm(adminToken, firmSource, ACCESS_KEY);
          await refreshAll(memberToken);
          const a1 = externalRecordId(key, "matters", "A-1"), calls = fake.calls.length;
          await onHost(undefined, async () => {
            resetIntakeRateLimits();
            const [state] = (await ask<{ sources: State[] }>("GET", EXTERNAL, memberToken)).sources;
            expect(state).toMatchObject({ runner: "firm", count: 1, problem: { reason: "address" } });
            expect((await refresh(memberToken, {}, 409)).message).toBe("The computers in your office update these records and read their details.");
            resetIntakeRateLimits();
            expect((await details(memberToken, a1, 409)).message).toBe("The computers in your office update these records and read their details.");
            expect(fake.calls).toHaveLength(calls);
          });
        });

        it("asks the host before every call: an address it refuses is `address` when connecting, in a pass and for details, and is not called", async () => {
          const [adminToken, memberToken] = await withThird();
          const refused = async (url: URL) => url.hostname !== "records.example.test";
          await onHost(refused, async () => {
            expect(await connectFirm(adminToken, firmSource, ACCESS_KEY, 422)).toEqual({ code: "external_unreachable",
              message: "Your firm's server calls only public https:// addresses on port 443. Check the address.", reason: "address" });
            expect(fake.calls).toEqual([]);
          });
          fake.items = [item("A-1")];
          await connectFirm(adminToken, firmSource, ACCESS_KEY);
          await refreshAll(memberToken);
          const a1 = externalRecordId(key, "matters", "A-1"), calls = fake.calls.length;
          await onHost(refused, async () => {
            await dayLater();
            expect((await refresh(memberToken)).source).toMatchObject({ problem: { reason: "address" }, count: 1 });
            resetIntakeRateLimits();
            expect(await details(memberToken, a1, 502)).toMatchObject({ code: "external_unreachable", reason: "address" });
            expect(fake.calls).toHaveLength(calls);
          });
          // Allowed again: the next pass reaches it.
          expect((await refresh(memberToken)).source).toMatchObject({ problem: null, count: 1 });
        });

        it("tries a new access key from the firm first and saves nothing when it fails; seals it for its source and address; never calls a private address", async () => {
          const [adminToken, memberToken] = await withThird();
          expect((await connectFirm(memberToken, firmSource, ACCESS_KEY, 403)).message).toBe("Only firm administrators may connect, change or disconnect another system.");
          expect((await connectFirm(adminToken, firmSource, undefined, 400)).message).toBe("Enter the access key for this system: your firm's server calls it with that key.");
          // A wrong key: 422 with why, and nothing kept; so when the source cannot be reached.
          expect(await connectFirm(adminToken, firmSource, "made-up-wrong-key", 422))
            .toEqual({ code: "external_unreachable", message: "Kanzleisystem refused the access key.", reason: "refused" });
          fake.fail = new PublicFetchError("network");
          expect(await connectFirm(adminToken, firmSource, ACCESS_KEY, 422)).toEqual({ code: "external_unreachable", message: "Kanzleisystem could not be reached.", reason: "unreachable" });
          fake.fail = null;
          // What the address shows: not https, user info, another port than 443, a literal address that is not public; no call leaves.
          for (const address of ["https://127.0.0.1/v1", "https://169.254.169.254/latest", "https://[::1]/v1", "https://10.0.0.8/v1", "https://[2002:7f00:1::]/v1",
            "http://records.example.test/v1", "https://records.example.test:8443/v1"])
            expect(await connectFirm(adminToken, { ...firmSource, address }, ACCESS_KEY, 422), address)
              .toEqual({ code: "external_unreachable", message: "Your firm's server calls only public https:// addresses on port 443. Check the address.", reason: "address" });
          // What only DNS shows is not told apart from a name that does not exist.
          for (const address of ["https://localhost/v1", "https://no-such-host.invalid/v1"])
            expect(await connectFirm(adminToken, { ...firmSource, address }, ACCESS_KEY, 422), address)
              .toEqual({ code: "external_unreachable", message: "Kanzleisystem could not be reached.", reason: "unreachable" });
          // A short key, a stale change: refused before any call.
          expect((await connectFirm(adminToken, firmSource, "7-chars", 400)).message).toBe("An access key has at least 8 characters.");
          resetIntakeRateLimits();
          expect((await ask("PUT", EXTERNAL, adminToken, { objectId: "matters", revision: model.revision + 1, external: firmSource, accessKey: ACCESS_KEY }, 409)).message)
            .toBe("The shared model changed. Refresh and review the change.");
          expect(await sealed()).toEqual([]);
          expect(fake.calls).toEqual(["/v1/matters?limit=1", "/v1/matters?limit=1"]);
          expect(marked()).toBeUndefined();

          const connected = await connectFirm(adminToken, firmSource, ACCESS_KEY);
          expect(connected.source).toMatchObject({ runner: "firm", keySaved: true, count: 0 });
          expect(await sealed()).toEqual([{ address: firmSource.address }]);
          expect((await ask<{ runners: string[] }>("GET", EXTERNAL, memberToken)).runners).toEqual(["computer", "firm"]);
          // Its key is for this address: another one needs it again (tried there first); the name may change without it.
          expect((await connectFirm(adminToken, { ...firmSource, address: "https://elsewhere.example.test/v1" }, undefined, 409)).message)
            .toBe("The access key was saved for the old address. Enter it again for the new address.");
          expect((await connectFirm(adminToken, { ...firmSource, system: "Kanzleisystem 2" })).source).toMatchObject({ keySaved: true });
          expect(await sealed()).toEqual([{ address: firmSource.address }]);
          // The computers' pass is not for it; handed to the computers, the firm keeps no key.
          resetIntakeRateLimits();
          expect((await ask("POST", PASS, memberToken, { key, objectId: "matters", start: true, now: true }, 409)).message).toBe("Your firm's server updates these records.");
          expect((await connectFirm(adminToken, { ...source, system: "Kanzleisystem 2" }, ACCESS_KEY, 400)).message)
            .toBe("The access key of a system your office's computers reach stays on each computer. Send the change without it.");
          // Also at an address in the office network: the computers' key is theirs, the firm's goes.
          await connectFirm(adminToken, { ...source, system: "Kanzleisystem 2", address: "http://192.168.1.20/v1" });
          expect(await sealed()).toEqual([]);
          expect((await refresh(memberToken, {}, 409)).message).toBe("The computers in your office update these records and read their details.");
          await scan(memberToken);
        });

        it("runs its pass in slices across requests, one request at a time, as the computers' passes: due rules, guard, a repeated cursor and an answer holding the key refused", async () => {
          const [adminToken, memberToken, thirdToken] = await withThird();
          await connectFirm(adminToken, firmSource, ACCESS_KEY);
          fake.items = Array.from({ length: 5 }, (_, index) => item(`A-${index}`));
          fake.pageSize = 2;
          fake.calls = [];
          EXTERNAL_SOURCE.ms = 0;
          const first = await refreshAll(memberToken);
          expect(first.answers.map((answer) => [answer.more, answer.written])).toEqual([[true, 2], [true, 2], [false, 1]]);
          expect(fake.calls).toEqual(["/v1/matters?limit=500", "/v1/matters?cursor=2&limit=500", "/v1/matters?cursor=4&limit=500"]);
          expect(first.last.source).toMatchObject({ count: 5, problem: null, lastUpdatedAt: expect.any(String) });
          expect((await stored(externalRecordId(key, "matters", "A-0")))?.ownerId).toBe("firm:external");
          // Not due again; at once, incremental from 5 minutes before the last one began.
          expect(await refresh(memberToken, { now: false })).toMatchObject({ more: false, written: 0 });
          fake.calls = [];
          expect((await refreshAll(memberToken)).written).toBe(0);
          expect(fake.calls[0]).toMatch(/^\/v1\/matters\?changedSince=\d{4}-\d\d-\d\dT[^&]+Z&limit=500$/);
          expect((await refresh(memberToken, { confirmRemovals: true }, 400)).code).toBe("invalid_request");
          expect((await refresh(memberToken, { agentId: "back-office" }, 403)).message)
            .toBe("Only a person can connect, change or disconnect another system, or update its records: the type's Settings in Back Office > Data model.");

          // Two computers at once: one runs the pass, the other gets nothing to do.
          EXTERNAL_SOURCE.ms = ms;
          fake.calls = [];
          fake.delay = 200;
          fake.items = Array.from({ length: 6 }, (_, index) => item(`A-${index}`, `Akte ${index} neu`));
          resetIntakeRateLimits();
          const both = await Promise.all([memberToken, thirdToken].map((bearer) => ask<Refreshed>("POST", REFRESH, bearer, { key, objectId: "matters", now: true })));
          expect(both.map((answer) => answer.written).sort()).toEqual([0, 6]);
          expect(both.map((answer) => answer.more)).toEqual([false, false]);
          expect(fake.calls).toHaveLength(3);
          fake.delay = 0;

          // A full pass a day later archives what it no longer saw, within the guard.
          await dayLater();
          fake.items = fake.items.slice(0, 5);
          expect((await refreshAll(memberToken)).last).toMatchObject({ archived: 1, source: { count: 5, heldRemovals: null } });
          await dayLater();
          fake.items = [];
          expect((await refreshAll(memberToken)).last).toMatchObject({ archived: 0, source: { count: 5, heldRemovals: 5, heldPass: expect.any(Number), problem: { reason: "removals_held" } } });

          // A cursor that comes round again, an answer holding the key: invalid_answer, nothing of it written, the index as it was.
          fake.items = [item("A-0", "Schleife")];
          fake.extra = { nextCursor: "loop" };
          EXTERNAL_SOURCE.ms = 0;
          expect((await refresh(memberToken)).more).toBe(true);
          expect((await refresh(memberToken, { now: false })).source).toMatchObject({ problem: { reason: "invalid_answer" }, count: 5 });
          fake.extra = {};
          fake.items = [item("A-0", `Akte ${ACCESS_KEY}`)];
          expect((await refresh(memberToken)).source).toMatchObject({ problem: { reason: "invalid_answer" }, count: 5 });
          expect((await stored(externalRecordId(key, "matters", "A-0")))?.values.name).toBe("Schleife");
          await scan(memberToken);
        }, 120_000);

        it("keeps the index when the source fails, with the problem; a source refusing the key or answering too much or too late says why", async () => {
          const [adminToken, memberToken] = await withThird();
          await connectFirm(adminToken, firmSource, ACCESS_KEY);
          fake.items = [item("A-1"), item("A-2"), item("A-3")];
          expect((await refreshAll(memberToken)).written).toBe(3);
          for (const [error, reason] of [[new PublicFetchError("network"), "unreachable"], [new PublicFetchError("status", 401), "refused"], [new PublicFetchError("status", 500), "unreachable"],
            [new PublicFetchError("too_large"), "too_large"], [new PublicFetchError("timeout"), "timeout"], [new PublicFetchError("redirect"), "unreachable"], [new PublicFetchError("json"), "invalid_answer"]] as const) {
            fake.fail = error;
            await dayLater();
            expect(await refresh(memberToken), reason).toMatchObject({ more: false, written: 0, archived: 0, source: { count: 3, problem: { reason } } });
          }
          expect((await Promise.all(["A-1", "A-2", "A-3"].map((id) => stored(externalRecordId(key, "matters", id))))).map((row) => row?.archivedAt)).toEqual([null, null, null]);
          fake.fail = null;
          expect((await refresh(memberToken)).source).toMatchObject({ count: 3, problem: null });
          await scan(memberToken);
        });

        it("reads a record's details for who may read it, writes changed index fields, and says when the source no longer has it", async () => {
          const [adminToken, memberToken] = await withThird();
          await connectFirm(adminToken, firmSource, ACCESS_KEY);
          fake.items = [item("A-1"), item("A-2")];
          await refreshAll(memberToken);
          const [a1, a2] = [externalRecordId(key, "matters", "A-1"), externalRecordId(key, "matters", "A-2")];
          resetIntakeRateLimits();
          expect(await details(memberToken, a1)).toEqual({ fetchedAt: expect.any(String), details: [{ label: "Gericht", value: "LG Berlin" }], url: "https://records.example.test/akten/A-1" });
          // A restricted matter is not there for the member.
          const record = (await sync(adminToken)).records.find((row) => row.id === a1);
          if (!record) throw new Error("The matter is not served.");
          expect((await one(adminToken, edit(record, { sharing: { entries: [{ kind: "user", id: admin, role: "manage" }], follows: false } }, ["sharing"]))).conflict).toBeNull();
          resetIntakeRateLimits();
          expect((await details(memberToken, a1, 404)).message).toBe("The record is unavailable.");
          expect((await details(memberToken, randomUUID(), 404)).message).toBe("The record is unavailable.");
          const own = await saved(memberToken, create("projects", { name: "Eigenes Projekt" }));
          expect((await details(memberToken, own.id, 404)).message).toBe("This record does not come from another system.");
          // Changed at the source: the index follows, signed by whose request read it (as a computer's page).
          fake.items = [item("A-1"), { ...item("A-2"), name: "Muster ./. Beispiel" }];
          resetIntakeRateLimits();
          await details(memberToken, a2);
          expect((await stored(a2))?.values.name).toBe("Muster ./. Beispiel");
          const chain = await verified();
          expect(chain.filter((entry) => entry.payload.entityId === a2).map((entry) => `${entry.payload.action}:${entry.payload.actor.id}`)).toEqual([`external.index:${member}`, `external.index:${member}`]);
          // Gone there: 410; failing: 502 with why; a link that is not http(s) is not read.
          fake.items = [item("A-1")];
          expect(await details(memberToken, a2, 410)).toEqual({ code: "gone", message: "Kanzleisystem no longer has this record, or it is not shown there." });
          fake.items = [item("A-1"), item("A-2")];
          fake.fail = new PublicFetchError("network");
          expect(await details(memberToken, a2, 502)).toEqual({ code: "external_unreachable", message: "Kanzleisystem could not be reached.", reason: "unreachable" });
          fake.fail = null;
          fake.extra = { url: "javascript:alert(1)" };
          expect(await details(memberToken, a2, 502)).toMatchObject({ reason: "invalid_answer" });
          fake.extra = { details: [{ label: "Notiz", value: ACCESS_KEY }] };
          expect(await details(memberToken, a2, 502)).toMatchObject({ reason: "invalid_answer" });
          await scan(memberToken);
        });
        it("answers a request that comes while another request's slice runs only once that slice ended: more while the pass goes on, so no computer stops asking before it is done", async () => {
          const [adminToken, memberToken, thirdToken] = await withThird();
          await connectFirm(adminToken, firmSource, ACCESS_KEY);
          fake.items = Array.from({ length: 6 }, (_, index) => item(`A-${index}`));
          fake.pageSize = 2;
          EXTERNAL_SOURCE.ms = 0;
          fake.calls = [];
          expect((await refresh(memberToken)).more).toBe(true);
          fake.delay = 300;
          resetIntakeRateLimits();
          const slice = ask<Refreshed>("POST", REFRESH, memberToken, { key, objectId: "matters", now: false });
          await new Promise((resolve) => setTimeout(resolve, 100));
          // The third member's computer asks while the member's slice runs: told to ask again, having called nothing.
          const meanwhile = await ask<Refreshed & { source: { passActive: boolean } }>("POST", REFRESH, thirdToken, { key, objectId: "matters", now: false });
          expect(fake.calls).toHaveLength(2);
          expect([meanwhile.more, meanwhile.written, meanwhile.source.passActive]).toEqual([true, 0, true]);
          expect((await slice).more).toBe(true);
          fake.delay = 0;
          expect(await ask("POST", REFRESH, thirdToken, { key, objectId: "matters", now: false })).toMatchObject({ more: false, written: 2, source: { count: 6, passActive: false } });
          // Done: "Update now" again at once calls nothing.
          expect(await ask("POST", REFRESH, memberToken, { key, objectId: "matters", now: true })).toMatchObject({ more: false, written: 0 });
          expect(fake.calls).toHaveLength(3);
        });

        it("starts a refresh ahead of time only a minute after the last pass ended: a member's loop of now calls the source once", async () => {
          const [adminToken, memberToken] = await withThird();
          await connectFirm(adminToken, firmSource, ACCESS_KEY);
          fake.items = [item("A-1")];
          fake.calls = [];
          await refreshAll(memberToken);
          resetIntakeRateLimits();
          for (let round = 0; round < 5; round++)
            expect(await ask("POST", REFRESH, memberToken, { key, objectId: "matters", now: true })).toMatchObject({ more: false, written: 0, archived: 0, restored: 0 });
          expect(fake.calls).toHaveLength(1);
          // Also while the source fails: one call a minute at most.
          fake.fail = new PublicFetchError("network");
          expect((await refresh(memberToken)).source).toMatchObject({ problem: { reason: "unreachable" } });
          resetIntakeRateLimits();
          for (let round = 0; round < 3; round++) await ask("POST", REFRESH, memberToken, { key, objectId: "matters", now: true });
          expect(fake.calls).toHaveLength(2);
        });

        it("stops a pass of more than 1,000 pages; a list the source refuses or does not have says why", async () => {
          const [adminToken, memberToken] = await withThird();
          await connectFirm(adminToken, firmSource, ACCESS_KEY);
          fake.items = [item("A-1"), item("A-2"), item("A-3")];
          fake.pageSize = 1;
          const pages = EXTERNAL_LIMITS.pages;
          EXTERNAL_LIMITS.pages = 2;
          try {
            // The pages before the limit stay written; the pass ends there.
            expect((await refresh(memberToken)).source).toMatchObject({ problem: { reason: "invalid_answer" }, count: 2 });
            expect(fake.calls.filter((call) => call.includes("limit=500"))).toHaveLength(2);
          } finally {
            EXTERNAL_LIMITS.pages = pages;
          }
          for (const [status, reason] of [[401, "refused"], [403, "refused"], [404, "unreachable"]] as const) {
            fake.fail = new PublicFetchError("status", status);
            expect((await refresh(memberToken)).source, String(status)).toMatchObject({ problem: { reason }, count: 2 });
          }
        });

        it("tells every protocol 2 computer what a firm-run pass, a details read and a confirmation change; signs a hidden record's write so only its readers see it", async () => {
          const [adminToken, memberToken] = await withThird();
          expect((await sync(adminToken, [modelChange(withRule("matters", { newRecords: "linked", follow: { fieldId: "clients" } }))])).conflicts).toEqual([]);
          await connect(adminToken, "clients");
          await sync(memberToken);
          resetIntakeRateLimits();
          await passOf(memberToken, [{ id: "K-1", name: "Geheim" }, { id: "K-2", name: "Offen" }], { objectId: "clients" });
          const k1 = externalRecordId(key, "clients", "K-1");
          resetIntakeRateLimits();
          const client = (await sync(adminToken)).records.find((row) => row.id === k1);
          if (!client) throw new Error("The client is not served.");
          expect((await one(adminToken, edit(client, { sharing: { entries: [{ kind: "user", id: admin, role: "manage" }], follows: false } }, ["sharing"]))).conflict).toBeNull();
          await connectFirm(adminToken, firmSource, ACCESS_KEY);
          const [m1, m2, m3] = ["M-1", "M-2", "M-3"].map((id) => externalRecordId(key, "matters", id));
          fake.items = [{ ...item("M-1"), clientIds: ["K-2"] }, { ...item("M-2"), clientIds: ["K-2"] }, { ...item("M-3"), clientIds: ["K-2"] }];
          await refreshAll(memberToken);
          const desk = computer(memberToken);
          resetIntakeRateLimits();
          await desk.pull();
          expect(desk.ids()).toEqual(expect.arrayContaining([m1, m2, m3]));
          // (a) The source moves M-1 to K-1: the member's computer drops it.
          fake.items = [{ ...item("M-1"), clientIds: ["K-1"] }, ...fake.items.slice(1)];
          expect((await refreshAll(memberToken)).written).toBe(0);
          resetIntakeRateLimits();
          expect((await desk.pull()).removed).toContain(m1);
          // Signed in the member's name, the entry is read only by who may read M-1: not the member.
          resetIntakeRateLimits();
          expect((await ask("GET", `/api/back-office/history?type=record&id=${m1}&plainVersions=true`, memberToken, undefined, 404)).message).toBe("The record history is unavailable.");
          const history = await ask<{ items: { actor: { id: string }; action: string }[] }>("GET", `/api/back-office/history?type=record&id=${m1}&plainVersions=true`, adminToken);
          expect(history.items.map((entry) => `${entry.action}:${entry.actor.id}`)).toContain(`external.index:${member}`);
          // (b) A details read with a new name: the computer receives it.
          fake.items = [fake.items[0], { ...item("M-2"), name: "Muster ./. Beispiel", clientIds: ["K-2"] }, fake.items[2]];
          resetIntakeRateLimits();
          await details(memberToken, m2);
          resetIntakeRateLimits();
          await desk.pull();
          expect(JSON.stringify(desk.records.get(m2)?.record)).toContain("Muster ./. Beispiel");
          // (c) Confirmed removals: the computer receives them archived.
          await dayLater();
          fake.items = [];
          expect((await refreshAll(memberToken)).last.source).toMatchObject({ heldRemovals: 2 });
          const held = (await ask<{ sources: { objectId: string; heldPass: number | null; heldRemovals: number | null }[] }>("GET", EXTERNAL, adminToken)).sources.find((row) => row.objectId === "matters");
          expect(held).toMatchObject({ heldRemovals: 3 });
          expect(await ask("POST", REMOVALS, adminToken, { key, objectId: "matters", heldPass: held?.heldPass, heldRemovals: 3 })).toMatchObject({ archived: 3 });
          resetIntakeRateLimits();
          await desk.pull();
          expect([m2, m3].map((id) => JSON.stringify(desk.records.get(id)?.record).includes('"archivedAt":"'))).toEqual([true, true]);
          await verified();
        }, 120_000);

        it("counts a details read as seeing the record: a confirmation of what was held before it is refused", async () => {
          const [adminToken, memberToken] = await withThird();
          await connectFirm(adminToken, firmSource, ACCESS_KEY);
          fake.items = [item("A-1"), item("A-2"), item("A-3")];
          await refreshAll(memberToken);
          await dayLater();
          fake.items = [];
          expect((await refreshAll(memberToken)).last.source).toMatchObject({ heldRemovals: 3 });
          const held = (await ask<{ sources: { heldPass: number | null }[] }>("GET", EXTERNAL, adminToken)).sources[0];
          fake.items = [item("A-1")];
          const a1 = externalRecordId(key, "matters", "A-1");
          resetIntakeRateLimits();
          await details(memberToken, a1);
          expect((await ask("POST", REMOVALS, adminToken, { key, objectId: "matters", heldPass: held.heldPass, heldRemovals: 3 }, 409)).message).toBe("The records to remove changed. Look again.");
          expect(await ask("POST", REMOVALS, adminToken, { key, objectId: "matters", heldPass: held.heldPass, heldRemovals: 2 })).toMatchObject({ archived: 2 });
          expect((await stored(a1))?.archivedAt).toBeNull();
        });
      });
    });

    /** The made-up source of external-records.fixture.ts, as the firm's server reaches it at records.example.test (the fixture says where). */
    const relay = { address: null as string | null, ms: 10_000 };
    /** A fixture of apps/server run against the data service over HTTP, as LegalWork reaches it, with records and directory sync on for all three. */
    const runFixture = async (file: string, settings: { [key: string]: unknown } = {}, prepare?: () => Promise<void>) => {
      const tokens = await withThird();
      await prepare?.();
      const browser = await token(admin, { via: "browser" });
      const { revision } = await json<{ revision: number }>(await call("GET", "/api/org-policy", browser));
      const everyone = [admin, member, third];
      await json(await call("PUT", "/api/org-policy", browser, { revision, entries: { "records.sync": { mode: "enforced", value: { enabled: true } },
        "backOffice.sync": { mode: "enforced", value: { enabled: true, modelEditors: [admin], directoryEditors: everyone, billingMembers: everyone } } } }));
      const restoreFixture = async (step: string) => {
        const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
        await client.connect();
        try {
          const tables = (await client.query<{ table_name: string }>(`SELECT table_name FROM information_schema.columns
            WHERE table_schema = 'public' AND column_name = 'org_id' AND table_name IN (SELECT table_name FROM information_schema.tables WHERE table_type = 'BASE TABLE')`))
            .rows.map((row) => row.table_name).filter((table) => step !== "empty" || /^(back_office_|project|native_|object_deletions)/.test(table));
          await client.query("BEGIN");
          await client.query("SET LOCAL session_replication_role = replica");
          if (step === "snapshot") await client.query("DROP SCHEMA IF EXISTS fixture_backup CASCADE; CREATE SCHEMA fixture_backup");
          for (const table of tables) {
            if (step === "snapshot") await client.query(`CREATE TABLE fixture_backup."${table}" AS SELECT * FROM public."${table}" WHERE org_id = $1`, [orgId]);
            else await client.query(`DELETE FROM public."${table}" WHERE org_id = $1`, [orgId]);
            if (step === "restore") await client.query(`INSERT INTO public."${table}" SELECT * FROM fixture_backup."${table}"`);
          }
          if (step === "restore") await client.query("DROP SCHEMA fixture_backup CASCADE");
          await client.query("COMMIT");
        } finally {
          await client.end();
        }
      };
      // The data service over HTTP, as LegalWork reaches it; the fixture resets its request limits between steps.
      // A fixture's token is sent on as a fresh one for its user: a long run outlasts the 15 minutes a token lasts.
      const users = new Map(everyone.map((user, index) => [`Bearer ${tokens[index]}`, user]));
      const fresh = new Map<string, { at: number; bearer: Promise<string> }>();
      const renewed = (authorization: string) => {
        const user = users.get(authorization);
        if (!user) return authorization;
        const known = fresh.get(user);
        if (known && Date.now() - known.at < 300_000) return known.bearer;
        const bearer = token(user).then((value) => `Bearer ${value}`);
        fresh.set(user, { at: Date.now(), bearer });
        return bearer;
      };
      const served = createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", () => void (async () => {
          if (req.url === "/__fixture/limits") {
            resetIntakeRateLimits();
            res.end();
            return;
          }
          // The object storage's links (storage.base): what a computer uploads and downloads.
          if (req.url?.startsWith("/__fixture/objects/")) {
            const key = decodeURIComponent(req.url.slice(19));
            if (req.method === "PUT") storage.objects.set(key, Buffer.concat(chunks));
            const bytes = storage.objects.get(key);
            res.writeHead(bytes ? 200 : 404);
            res.end(req.method === "GET" ? bytes : undefined);
            return;
          }
          // Records from another system (external-records.fixture.ts): where the firm's server reaches the made-up source,
          // its time limits, and the firm's passes a minute (the 60-second rule) or a day (a full pass due) older.
          if (req.url === "/__fixture/source") {
            const body = z.object({ address: z.string(), ms: z.number(), slice: z.number() }).parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
            Object.assign(relay, { address: body.address, ms: body.ms });
            EXTERNAL_SOURCE.ms = body.slice;
            res.end();
            return;
          }
          if (req.url === "/__fixture/minute" || req.url === "/__fixture/day") {
            const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
            await client.connect();
            try {
              await client.query(`UPDATE back_office_external_passes SET ended_at = ended_at - interval '61 seconds', started_at = started_at - interval '61 seconds'
                ${req.url === "/__fixture/day" ? ", last_full_at = last_full_at - interval '25 hours'" : ""} WHERE org_id = $1`, [orgId]);
            } finally {
              await client.end();
            }
            res.end();
            return;
          }
          if (req.url === "/__fixture/memory") {
            res.end(JSON.stringify(process.memoryUsage()));
            return;
          }
          // The firm's data set back to a backup (each table's rows of this firm, as a restore leaves them), or a new, empty copy.
          if (req.url?.startsWith("/__fixture/") && ["snapshot", "restore", "empty"].includes(req.url.slice(11))) {
            await restoreFixture(req.url.slice(11));
            res.end();
            return;
          }
          const headers = new Headers();
          for (const [name, value] of Object.entries(req.headers))
            if (typeof value === "string" && !["host", "connection", "content-length"].includes(name)) headers.set(name, name === "authorization" ? await renewed(value) : value);
          const response = await handle(new Request(`https://data.firm.test${req.url}`, { method: req.method, headers, ...(chunks.length ? { body: Buffer.concat(chunks) } : {}) }));
          res.writeHead(response.status, Object.fromEntries(response.headers));
          res.end(Buffer.from(await response.arrayBuffer()));
        })());
      });
      await new Promise<void>((resolve) => served.listen(0, "127.0.0.1", resolve));
      const address = served.address();
      // The user's own home stays out of the computer's reach: macOS may hold a read of a sync app's settings there
      // (cloud-folder.ts) until its privacy prompt is answered, and that read keeps the fixture from ending.
      const home = await mkdtemp(join(tmpdir(), "legalwork-fixture-home-"));
      try {
        if (!address || typeof address === "string") throw new Error("not listening");
        storage.base = `http://127.0.0.1:${address.port}`;
        // A fixture of LegalWork's (apps/server/src/back-office) by name, or this service's own by relative path.
        const fixture = fileURLToPath(new URL(file.startsWith("./") ? file : `../../../../apps/server/src/back-office/${file}`, import.meta.url));
        const child = spawn(process.env.BUN ?? "bun", [fixture], { cwd: fileURLToPath(new URL("../../../../apps/server", import.meta.url)),
          env: { ...process.env, LEGALWORK_PLUGIN_DISCOVERY_HOME: home }, stdio: ["pipe", "inherit", "inherit"] });
        const exited = new Promise((resolve) => child.on("exit", resolve));
        // A fixture that does not end fails its test before vitest gives up on it: the test's own resets still run before the next test.
        let timer: NodeJS.Timeout | undefined;
        const ceiling = new Promise((resolve) => { timer = setTimeout(resolve, (TestRunner.getCurrentTest()?.timeout ?? 30_000) - 15_000, "still running"); });
        try {
          child.stdin.end(JSON.stringify({ url: `http://127.0.0.1:${address.port}`, orgId, admin, member, third, tokens: Object.fromEntries(everyone.map((user, index) => [user, tokens[index]])), ...settings }));
          expect(await Promise.race([exited, ceiling])).toBe(0);
        } finally {
          clearTimeout(timer);
          child.kill("SIGKILL");
          await exited;
        }
      } finally {
        await rm(home, { recursive: true, force: true });
        await new Promise((resolve) => served.close(resolve));
      }
    };

    it("keeps LegalWork's desktops, by protocol 2 and by 1, as the firm serves each user (apps/server container-sync.fixture.ts)", async () => {
      await runFixture("container-sync.fixture.ts");
    }, 600_000);

    describe("records from another system, end to end (apps/server external-records.fixture.ts)", () => {
      const real = EXTERNAL_SOURCE.fetch, slice = EXTERNAL_SOURCE.ms;
      beforeEach(() => {
        Object.assign(relay, { address: null, ms: 10_000 });
        // https://records.example.test, as fetchPublicJson answers: the source's status, a redirect, more than 2 MB, the time limit, JSON.
        EXTERNAL_SOURCE.fetch = async (url, bearer) => {
          if (url.hostname !== "records.example.test" || !relay.address) return real(url, bearer);
          if (url.protocol !== "https:" || url.port) throw new PublicFetchError("url");
          const target = new URL(relay.address);
          target.pathname = url.pathname;
          target.search = url.search;
          let response: Response, bytes: Buffer;
          try {
            response = await fetch(target, { headers: { "x-firm-relay": "1", ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) }, redirect: "manual", signal: AbortSignal.timeout(relay.ms) });
            bytes = Buffer.from(await response.arrayBuffer());
          } catch (error) {
            throw new PublicFetchError(error instanceof Error && error.name === "TimeoutError" ? "timeout" : "network");
          }
          if (response.status >= 300 && response.status < 400) throw new PublicFetchError("redirect");
          if (response.status < 200 || response.status >= 300) throw new PublicFetchError("status", response.status);
          if (bytes.length > 2 * 1024 * 1024) throw new PublicFetchError("too_large");
          try {
            return JSON.parse(bytes.toString("utf8"));
          } catch {
            throw new PublicFetchError("json");
          }
        };
      });
      afterAll(() => {
        Object.assign(EXTERNAL_SOURCE, { fetch: real, ms: slice });
      });
      for (const [part, what] of [["computers", "from the computers in the office: index, sync, details, incremental and full passes, removals held per reader and confirmed, restored, a waiting change"],
        ["firm", "from the firm's server: connect with its refusals, Update now by slices, the 60-second rule, details with gone and the cached copy, removals"],
        ["switch", "from the computers to the firm's server and back, and disconnected"],
        ["assistant", "the assistant: details and save for both runners, refused at connect, keys and removals"]] as const)
        it(`${what} (part ${part})`, async () => {
          try {
            await runFixture("external-records.fixture.ts", { part });
          } finally {
            EXTERNAL_SOURCE.ms = slice;
          }
        }, 900_000);
    });

    it("answers the record query, page by page, as LegalWork's table shows what the firm serves each member (apps/server record-query.fixture.ts)", async () => {
      await runFixture("record-query.fixture.ts", { seeds: 4 });
    }, 600_000);

    it("answers `and` and totals, page by page, as LegalWork's table does (record-query-and.fixture.ts)", async () => {
      await runFixture("./record-query-and.fixture.ts", { seeds: 2 });
    }, 600_000);

    // About 100,000 records (RECORD_QUERY_SCALE scales them); only when asked for.
    it.skipIf(process.env.LEGALWORK_RECORD_QUERY_MEASURE !== "1")("measures the record query (apps/server record-query.measure.fixture.ts)", async () => {
      await runFixture("record-query.measure.fixture.ts", { scale: Number(process.env.RECORD_QUERY_SCALE ?? 1) });
    }, 7_200_000);
  });
});
