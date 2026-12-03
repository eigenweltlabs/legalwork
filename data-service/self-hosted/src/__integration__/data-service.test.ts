/** The data service on its own database, against a stand-in for Eigenwelt's
 * data plane: connecting with its own key, signed calls, the poll (directory, revocations, handed-over tasks,
 * workflows), the firm-data routes with data tokens, CORS, several replicas,
 * and the move of a hosted firm's data. */
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { calculateJwkThumbprint, decodeJwt, decodeProtectedHeader, exportJWK, importJWK, jwtVerify, SignJWT, type JWTPayload } from "jose";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";
import { DATA_PLANE_AUDIENCE, DATA_REQUEST_TOKEN_TYPE, dataRequestBodyHash, dataServiceFingerprint, type DataDirectory, type DataTokenClaims, type DataUpdateAnswer, type HandoverItem } from "@teameigenweltlabs/data-service-core/contract";
import { createMoveKey, isMoveKey, MOVED_SECRET, moveKeyDigest, sealForMove } from "@teameigenweltlabs/data-service-core/secrets/moving";
import { db } from "@teameigenweltlabs/data-service-core/db/client";
import { withServiceDatabase } from "@teameigenweltlabs/data-service-core/db/context";
import { newBackOfficeAuditKey } from "@teameigenweltlabs/data-service-core/back-office/audit-integrity";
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

// No object storage, as a data service without one runs; a test that needs one turns this on.
const storage = vi.hoisted(() => ({ on: false, objects: new Map<string, Buffer>() }));
vi.mock("@teameigenweltlabs/data-service-core/storage/object-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@teameigenweltlabs/data-service-core/storage/object-store")>();
  const memory = {
    put: async (key: string, bytes: Buffer) => { storage.objects.set(key, Buffer.from(bytes)); },
    get: async (key: string) => storage.objects.get(key) ?? null,
    size: async (key: string) => storage.objects.get(key)?.byteLength ?? null,
  };
  return { ...actual, objectStore: () => (storage.on ? memory : actual.objectStore()) };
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
  Object.assign(plane, { moveRequired: false, status: "active", knownKey: null, connectionId: null, enrolled: null, approve: true, enrollCalls: 0, holds: [], revocations: [], handover: [], acknowledged: [], workflows: null, exports: {}, moveKeys: [], sealTo: undefined, directory: undefined, issuer: undefined, calendarFeeds: [], update: undefined, reports: [] });
  resetUpdatesForTest();
  plane.objects.clear();
  Object.assign(storage, { on: false, objects: new Map() });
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
    expect((await call("GET", "/api/intake/tasks", await token(admin))).status).toBe(200);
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

describe("Legal storage's folders", () => {
  const scope = { documents: true, notes: true, tasks: false, recordings: false, metadata: true };
  const sha = "a".repeat(64);
  const json = async (response: Response) => await response.json() as Record<string, unknown>;
  const ids = (list: unknown) => (Array.isArray(list) ? list : []).map((item: { id: string }) => item.id).sort();
  const folders = async (bearer: string, since?: string) => await json(await call("GET", `/api/drive/folders${since ? `?updatedSince=${encodeURIComponent(since)}` : ""}`, bearer));
  const projectsOf = async (bearer: string, since?: string) => await json(await call("GET", `/api/projects${since ? `?updatedSince=${encodeURIComponent(since)}` : ""}`, bearer));

  it("share a folder with what is in it, with a role, and take it away again", async () => {
    await ensureConnected();
    await pollOnce();
    const owner = await token(admin), colleague = await token(member);
    const clients = randomUUID(), acme = randomUUID(), claim = randomUUID();
    expect((await call("POST", "/api/drive/folders", owner, { id: clients, name: "Clients" })).status).toBe(201);
    expect((await call("POST", "/api/drive/folders", owner, { id: acme, name: "Acme", parentId: clients })).status).toBe(201);
    expect((await call("POST", "/api/projects", owner, { id: claim, name: "Claim", scope, access: "members", parentId: acme })).status).toBe(201);
    // A new folder is its maker's alone.
    expect((await folders(colleague)).folders).toEqual([]);
    expect((await projectsOf(colleague)).projects).toEqual([]);

    // Shared as a viewer: the folder, the folder in it and the project in that, to read only.
    const before = new Date(Date.now() - 1000).toISOString();
    expect((await call("PATCH", `/api/drive/folders/${clients}`, owner, { members: [{ userId: member, role: "viewer" }] })).status).toBe(200);
    const seen = await folders(colleague, before);
    expect(ids(seen.folders)).toEqual([clients, acme].sort());
    expect(seen.folders).toEqual(expect.arrayContaining([expect.objectContaining({ id: acme, parentId: clients, permission: "viewer" })]));
    expect((await projectsOf(colleague, before)).projects).toEqual([expect.objectContaining({ id: claim, parentId: acme, permission: "viewer" })]);
    expect((await call("POST", `/api/drive/folders/${acme}/blobs/${sha}`, colleague, { size: 1 })).status).toBe(403);
    expect((await call("POST", `/api/projects/${claim}/blobs/${sha}`, colleague, { size: 1 })).status).toBe(403);
    expect((await call("PATCH", `/api/drive/folders/${acme}`, colleague, { access: "org" })).status).toBe(403);
    expect((await call("PATCH", `/api/drive/folders/${acme}`, colleague, { name: "ACME" })).status).toBe(403);

    // An editor writes; a manager also shares, what is in the folder too.
    expect((await call("PATCH", `/api/drive/folders/${clients}`, owner, { members: [{ userId: member, role: "editor" }] })).status).toBe(200);
    expect((await call("POST", `/api/drive/folders/${acme}/blobs/${sha}`, colleague, { size: 1 })).status).toBe(200);
    expect((await call("PATCH", `/api/drive/folders/${acme}`, colleague, { access: "org" })).status).toBe(403);
    expect((await call("PATCH", `/api/drive/folders/${clients}`, owner, { members: [{ userId: member, role: "manager" }] })).status).toBe(200);
    expect((await call("PATCH", `/api/projects/${claim}`, colleague, { access: "members", members: [{ userId: member, role: "manager" }] })).status).toBe(200);

    // A folder never goes into itself or one inside it.
    expect((await call("PATCH", `/api/drive/folders/${clients}`, owner, { parentId: acme })).status).toBe(400);
    // Only an empty folder is removed.
    expect((await call("DELETE", `/api/drive/folders/${clients}`, owner)).status).toBe(409);

    // Taken away from the folder, what was shared only through it goes out of view, and listings say so.
    expect((await call("PATCH", `/api/projects/${claim}`, owner, { members: [] })).status).toBe(200);
    const later = new Date(Date.now() - 1000).toISOString();
    expect((await call("PATCH", `/api/drive/folders/${clients}`, owner, { members: [] })).status).toBe(200);
    const gone = await folders(colleague, later);
    expect(gone.folders).toEqual([]);
    expect(Array.isArray(gone.hidden) ? [...gone.hidden].sort() : gone.hidden).toEqual([clients, acme].sort());
    expect((await projectsOf(colleague, later)).hidden).toEqual([claim]);
  });

  it("what is shared deeper in sits where it is: the folders above by name only", async () => {
    await ensureConnected();
    await pollOnce();
    const owner = await token(admin), colleague = await token(member);
    const clients = randomUUID(), acme = randomUUID(), claims = randomUUID(), other = randomUUID(), claim = randomUUID();
    expect((await call("POST", "/api/drive/folders", owner, { id: clients, name: "Clients" })).status).toBe(201);
    expect((await call("POST", "/api/drive/folders", owner, { id: acme, name: "Acme", parentId: clients })).status).toBe(201);
    expect((await call("POST", "/api/drive/folders", owner, { id: claims, name: "Claims", parentId: acme })).status).toBe(201);
    expect((await call("POST", "/api/drive/folders", owner, { id: other, name: "Other client", parentId: clients })).status).toBe(201);
    expect((await call("POST", "/api/projects", owner, { id: claim, name: "Claim", scope, access: "members", parentId: other })).status).toBe(201);
    expect((await folders(colleague)).limited).toEqual([]);

    // A folder and a project shared deep in: the folders above them come by name and place only.
    expect((await call("PATCH", `/api/drive/folders/${claims}`, owner, { members: [{ userId: member, role: "editor" }] })).status).toBe(200);
    expect((await call("PATCH", `/api/projects/${claim}`, owner, { members: [{ userId: member, role: "viewer" }] })).status).toBe(200);
    const seen = await folders(colleague);
    expect(ids(seen.folders)).toEqual([claims]);
    expect(seen.folders).toEqual([expect.objectContaining({ id: claims, parentId: acme })]);
    expect((await projectsOf(colleague)).projects).toEqual(expect.arrayContaining([expect.objectContaining({ id: claim, parentId: other })]));
    // One project, as the listing has it, with roles.
    expect(await json(await call("GET", `/api/projects/${claim}`, colleague))).toEqual({ project: expect.objectContaining({ id: claim, permission: "viewer", members: [{ userId: member, role: "viewer" }] }) });
    expect((await call("GET", `/api/projects/${randomUUID()}`, colleague)).status).toBe(404);
    const limited = Array.isArray(seen.limited) ? seen.limited : [];
    expect([...limited].sort((left, right) => String(left.id).localeCompare(String(right.id))))
      .toEqual([{ id: clients, name: "Clients", parentId: null }, { id: acme, name: "Acme", parentId: clients }, { id: other, name: "Other client", parentId: clients }]
        .sort((left, right) => left.id.localeCompare(right.id)));
    // Nothing else in them: not their files, not their sharing, not a folder in them.
    expect((await call("GET", `/api/drive/folders/${acme}`, colleague)).status).toBe(404);
    expect((await call("GET", `/api/drive/folders/${acme}/files`, colleague)).status).toBe(404);
    expect((await call("POST", "/api/drive/folders", colleague, { id: randomUUID(), name: "Mine", parentId: acme })).status).toBe(403);
    // Inside what is shared, the colleague adds as usual.
    expect((await call("POST", "/api/drive/folders", colleague, { id: randomUUID(), name: "Drafts", parentId: claims })).status).toBe(201);

    // Shared from the top, the folders are the colleague's to see, no longer limited.
    expect((await call("PATCH", `/api/drive/folders/${clients}`, owner, { members: [{ userId: member, role: "viewer" }] })).status).toBe(200);
    expect((await folders(colleague)).limited).toEqual([]);
    // And taken away again: only what was shared deeper in stays, with its path.
    expect((await call("PATCH", `/api/drive/folders/${clients}`, owner, { members: [] })).status).toBe(200);
    expect(ids((await folders(colleague)).limited)).toEqual([clients, acme, other].sort());
  });
});
