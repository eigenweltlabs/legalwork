// A firm for task tests: its record directory (protocol 1, every round a whole listing),
// the record part routes for notes, attachments and intake, the org policy and the
// members list. Every computer of a test talks to the same one through a fetch spy.
import { Database } from "bun:sqlite";
import { z } from "zod";
import { spyOn } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { backOfficeTestConfig } from "./back-office/config.test-support.js";
import {
  BACK_OFFICE_ERASED,
  BACK_OFFICE_FIRM_ONLY_FIELDS,
  BackOfficeChangeSchema,
  BackOfficeFilesSchema,
  BackOfficeRecordSchema,
  backOfficeItemShapeError,
  backOfficeRecordLinks,
  backOfficeRecordRole,
  backOfficeRoleAllows,
  canonicalBackOfficeAudit,
  defaultBackOfficeModel,
  withBackOfficeSharing,
  type BackOfficeModel,
  type BackOfficeRecord,
  type BackOfficeValue,
} from "./back-office/schema.js";
import { backOfficeStore, closeBackOfficeStoreForTests } from "./back-office/store.js";
import { syncBackOffice } from "./back-office/sync.js";
import { memberSource, timeMemberContactId } from "./back-office/time-member-identity.js";
import { closeEigenweltConnectionForTests, writeEigenweltConnection } from "./eigenwelt-connection-store.js";
import { resetOrgPolicyRuntimeForTests, scheduleOrgPolicySync } from "./org-policy.js";
import { syncTaskRecords } from "./task-records.js";
import { runtimeDbPath } from "./runtime-db.js";
import { taskStore, type TaskStore } from "./task-store.js";
import type { ServerConfig } from "./types.js";

export const FIRM_URL = "http://127.0.0.1:55498";
export const FIRM_ORG = "org_kanzlei";

type Note = { id: string; body: string; source: "member" | "agent"; authorUserId: string; authorName: string | null; authorEmail: null; createdAt: string };
type Attachment = { id: string; filename: string; contentType: string; size: number; bytes: Uint8Array };
/** A project's notes, Tabular Reviews, earlier runs and folder connections: their sharing is the firm's to derive (design D of step 8). */
const PROJECT_ITEMS = ["notes", "reviews", "reviewRuns", "folderConnections"];

export class FakeFirm {
  model: BackOfficeModel = defaultBackOfficeModel();
  readonly records = new Map<string, BackOfficeRecord>();
  readonly notes = new Map<string, Note[]>();
  readonly attachments = new Map<string, Attachment[]>();
  readonly submissions = new Map<string, unknown>();
  /** Record files (an entry's iCal file) by id, uploaded through the record file routes. */
  readonly files = new Map<string, Uint8Array>();
  /** Record files read, by id. */
  readonly fileReads: string[] = [];
  readonly members: { userId: string; name: string; email: null; role: string }[] = [];
  /** The projects' switches for their notes and reviews (`projects.scope` at the firm); a project without an entry shares neither. */
  readonly projectScopes = new Map<string, { notes: boolean; reviews: boolean }>();
  /** Legal storage folders no member may open: a folder connection naming one is refused. */
  readonly closedFolders = new Set<string>();
  /** Set: the firm refuses every write of a folder connection with this message. */
  connectionRefusal: string | null = null;
  /** Requests to the record part routes, as `METHOD path`. */
  readonly partRequests: string[] = [];
  cursor = 1;
  /** Off: every request fails as if the firm could not be reached. */
  online = true;
  /** On: the part routes refuse every write with 403 (the member may not edit the task, at the firm). */
  refuseParts = false;
  /** On: the firm is still moving its old tables into records, and answers every record sync with its 409. */
  moving = false;
  /** The firm's policy for record sync (off: switched off, or no subscription), and its revision. */
  private syncEnabled = true;
  private policyRevision = 1;

  allowSync(enabled: boolean) {
    this.syncEnabled = enabled;
    this.policyRevision += 1;
  }

  /** A firm write of a record (intake filing, the counts): a new revision. */
  write(id: string, objectId: string, values: Record<string, BackOfficeValue>, overrides: Partial<BackOfficeRecord> = {}): BackOfficeRecord {
    const existing = this.records.get(id);
    const now = new Date().toISOString();
    const record = BackOfficeRecordSchema.parse({
      id, objectId, revision: (existing?.revision ?? 0) + 1, schemaRevision: this.model.revision,
      ownerId: existing?.ownerId ?? "firm:intake", access: "org", members: [], archivedAt: null,
      createdAt: existing?.createdAt ?? now, updatedAt: now,
      ...existing, ...overrides, values: { ...existing?.values, ...values },
    });
    this.records.set(id, { ...record, revision: (existing?.revision ?? 0) + 1, updatedAt: now });
    this.cursor += 1;
    return this.records.get(id)!;
  }

  /** A member's contact at the firm, as tasks name their assignee. */
  contact(userId: string, name: string): string {
    const id = timeMemberContactId(FIRM_ORG, userId);
    this.write(id, "people", { name, active: true }, { sourceId: memberSource(userId), ownerId: userId });
    if (!this.members.some((member) => member.userId === userId)) this.members.push({ userId, name, email: null, role: "member" });
    return id;
  }

  private counts(taskId: string) {
    if (!this.records.has(taskId)) return;
    this.write(taskId, "tasks", { noteCount: this.notes.get(taskId)?.length ?? 0, attachmentCount: this.attachments.get(taskId)?.length ?? 0 });
  }

  addNote(taskId: string, note: { id: string; body: string; createdAt?: string; source?: Note["source"] }, authorUserId = "user_firm") {
    const notes = this.notes.get(taskId) ?? [];
    if (!notes.some((item) => item.id === note.id)) {
      notes.push({ id: note.id, body: note.body, source: note.source ?? "member", authorUserId, authorName: null, authorEmail: null, createdAt: note.createdAt ?? new Date().toISOString() });
    }
    this.notes.set(taskId, notes);
    this.counts(taskId);
  }

  addAttachment(taskId: string, file: { id: string; filename: string; contentType: string; bytes: Uint8Array }) {
    const files = this.attachments.get(taskId) ?? [];
    if (!files.some((item) => item.id === file.id)) files.push({ ...file, size: file.bytes.byteLength });
    this.attachments.set(taskId, files);
    this.counts(taskId);
    return files.find((item) => item.id === file.id)!;
  }

  /** A member's role on a record, as the firm decides it (a project's items follow their project). */
  private role(record: BackOfficeRecord, userId: string) {
    return backOfficeRecordRole(record, { userId, model: false, edit: true, finance: false }, this.model, {
      record: (id) => this.records.get(id),
      linking: (objectId, fieldId, id) => [...this.records.values()].filter((other) => backOfficeRecordLinks(other, objectId, fieldId, id)),
    });
  }

  /** Whether a project shares its item `record`: the switch (a folder connection's own), on a project the firm has. */
  private itemsShared(projectId: unknown, record: BackOfficeRecord) {
    const project = typeof projectId === "string" ? this.records.get(projectId) : undefined;
    const scope = typeof projectId === "string" ? this.projectScopes.get(projectId) : undefined;
    return Boolean(project && !project.archivedAt && (record.objectId === "folderConnections" ? record.values.shared === true : record.objectId === "notes" ? scope?.notes : scope?.reviews));
  }

  /** A project's switches changed: its items' sharing is derived again, each a new revision. */
  shareProject(projectId: string, scope: { notes: boolean; reviews: boolean }) {
    this.projectScopes.set(projectId, scope);
    for (const record of [...this.records.values()]) {
      if (!PROJECT_ITEMS.includes(record.objectId) || record.values.project !== projectId) continue;
      this.write(record.id, record.objectId, {}, withBackOfficeSharing(record, { entries: [], follows: this.itemsShared(projectId, record) }));
    }
  }

  /** Why the firm refuses a change of a project's item (null: it takes it), in the firm's words. */
  private itemRefusal(change: BackOfficeRecord, current: BackOfficeRecord | undefined, userId: string): string | null {
    // A change sends what it changes: the record it makes is checked.
    const record = { ...change, values: { ...current?.values, ...change.values } };
    const shape = backOfficeItemShapeError(record);
    if (shape) return shape;
    if (current && current.values.project !== record.values.project)
      return record.objectId === "folderConnections" ? "A folder connection stays in its project." : "A note, Tabular Review or earlier run stays in its project.";
    const project = this.records.get(String(record.values.project));
    if (!project || !backOfficeRoleAllows(this.role(current ?? project, userId), "edit")) return "This project is shared with you to view only.";
    if (record.objectId === "folderConnections" && this.connectionRefusal) return this.connectionRefusal;
    if (record.objectId === "folderConnections" && !record.archivedAt && this.closedFolders.has(String(record.values.legalStorageFolder))) return "Choose a Legal storage folder you can open.";
    if (record.objectId === "reviewRuns" && current && canonicalBackOfficeAudit(current.values) !== canonicalBackOfficeAudit(record.values)) return "An earlier run is written once: only its archive changes.";
    return null;
  }

  /** As the firm decides it, simply: a record not following its project and shared with nobody is its owner's. */
  private visible(record: BackOfficeRecord, userId: string) {
    if (PROJECT_ITEMS.includes(record.objectId)) return this.role(record, userId) !== null;
    const sharing = record.sharing;
    return !sharing || sharing.follows || record.ownerId === userId || sharing.entries.some((entry) => entry.kind !== "user" || entry.id === userId);
  }

  private takeChanges(changes: unknown[], userId: string) {
    const accepted: string[] = [], conflicts: { id: string; message: string }[] = [];
    for (const raw of changes) {
      const change = BackOfficeChangeSchema.parse(raw);
      if (change.kind !== "record") {
        accepted.push(change.id);
        continue;
      }
      const parsed = BackOfficeRecordSchema.parse(change.data);
      const current = this.records.get(parsed.id);
      // As the real firm: an erased record takes nothing more.
      if (current?.erased) {
        conflicts.push({ id: change.id, message: BACK_OFFICE_ERASED });
        continue;
      }
      if ((current?.revision ?? 0) !== change.baseRevision) {
        conflicts.push({ id: change.id, message: "The record changed on another device. Review both changes." });
        continue;
      }
      // As the real firm: only it writes the firm-only fields (a new task's are empty).
      const firmOnly = (BACK_OFFICE_FIRM_ONLY_FIELDS[parsed.objectId] ?? []).find((id) => (current ? change.changedFields?.includes(id) : true) &&
        (parsed.values[id] ?? null) !== (current?.values[id] ?? null));
      if (firmOnly) {
        conflicts.push({ id: change.id, message: `Only the firm writes a task's ${firmOnly}. Send the change without them.` });
        continue;
      }
      const item = PROJECT_ITEMS.includes(parsed.objectId);
      const refusal = item ? this.itemRefusal(parsed, current, userId) : null;
      if (refusal) {
        conflicts.push({ id: change.id, message: refusal });
        continue;
      }
      // Its sharing is derived, whatever was sent.
      const record = item ? withBackOfficeSharing(parsed, { entries: [], follows: this.itemsShared(current?.values.project ?? parsed.values.project, { ...parsed, values: { ...current?.values, ...parsed.values } }) }) : parsed;
      this.write(record.id, record.objectId, record.values, { ...record, values: record.values });
      accepted.push(change.id);
    }
    return { accepted, conflicts };
  }

  async answer(url: URL, init: RequestInit | undefined, userId: string): Promise<Response> {
    const path = url.pathname, method = init?.method ?? "GET";
    if (path === "/api/desktop/policy") return Response.json({ schemaVersion: 1, orgId: FIRM_ORG, orgName: "Kanzlei", revision: this.policyRevision, role: "member", updatedAt: null,
      entries: { "backOffice.sync": { mode: "enforced", value: { enabled: this.syncEnabled, modelEditors: [], directoryEditors: this.members.map((member) => member.userId), billingMembers: [] } } } });
    if (path === "/api/desktop/policy/secrets") return Response.json({ schemaVersion: 1, revision: this.policyRevision, secrets: {} });
    if (path === "/api/intake/members") return Response.json(this.members);
    if (path === "/api/back-office") {
      const body = JSON.parse(String(init?.body));
      if (body.protocol === 2) return Response.json({ code: "invalid_request", message: "Protocol 1 only." }, { status: 400 });
      if (this.moving) return Response.json({ code: "conflict", message: "The firm is still moving its tasks, calendar, notes and Tabular Reviews into Back Office. LegalWork tries again shortly." }, { status: 409 });
      const { accepted, conflicts } = this.takeChanges(body.changes ?? [], userId);
      return Response.json({ protocol: 1, model: this.model, records: [...this.records.values()].filter((record) => this.visible(record, userId)), views: [], cursor: this.cursor, accepted, conflicts });
    }
    if (path === "/api/back-office/files") {
      const body = z.object({ action: z.string(), id: z.string().optional(), recordId: z.string().optional(), file: z.object({ id: z.string() }).optional() }).parse(JSON.parse(String(init?.body)));
      const id = body.file?.id ?? body.id ?? "";
      if (body.action === "prepare") return Response.json({ uploaded: this.files.has(id), url: `${FIRM_URL}/files/${id}` });
      // A file is read by who reads its record, and only one the record holds.
      const record = this.records.get(body.recordId ?? "");
      const held = record && this.visible(record, userId) && Object.values(record.values).some((value) => BackOfficeFilesSchema.safeParse(value).data?.some((file) => file.id === id));
      if (body.action === "download") return this.files.has(id) && held ? Response.json({ url: `${FIRM_URL}/files/${id}` }) : Response.json({ code: "not_found", message: "The attachment is unavailable." }, { status: 404 });
      return Response.json({});
    }
    const file = path.match(/^\/files\/([^/]+)$/);
    if (file && method === "PUT") {
      this.files.set(file[1], new Uint8Array(await new Response(init?.body ?? null).arrayBuffer()));
      return new Response(null, { status: 200 });
    }
    if (file) {
      this.fileReads.push(file[1]);
      return new Response(this.files.get(file[1])?.slice() ?? null, { status: this.files.has(file[1]) ? 200 : 404 });
    }
    const part = path.match(/^\/api\/back-office\/records\/([^/]+)\/(notes|attachments|intake)(?:\/([^/]+))?$/);
    if (!part) return new Response(null, { status: 404 });
    this.partRequests.push(`${method} ${path}`);
    const [, taskId, kind, attachmentId] = part;
    if (!this.records.has(taskId)) return Response.json({ code: "not_found", message: "No such record." }, { status: 404 });
    if (this.refuseParts && method !== "GET") return Response.json({ code: "forbidden", message: "You may not change this task." }, { status: 403 });
    if (kind === "intake") {
      return this.submissions.has(taskId) ? Response.json({ submission: this.submissions.get(taskId) }) : Response.json({ code: "not_found" }, { status: 404 });
    }
    if (kind === "notes") {
      if (method === "POST") {
        const note = JSON.parse(String(init?.body));
        this.addNote(taskId, note, userId);
        return Response.json(this.notes.get(taskId)?.find((item) => item.id === note.id));
      }
      return Response.json({ notes: this.notes.get(taskId) ?? [] });
    }
    const item = (file: Attachment) => ({ id: file.id, filename: file.filename, contentType: file.contentType, size: file.size });
    if (attachmentId && method === "DELETE") {
      this.attachments.set(taskId, (this.attachments.get(taskId) ?? []).filter((file) => file.id !== attachmentId));
      this.counts(taskId);
      return Response.json({ ok: true });
    }
    if (attachmentId) {
      const file = this.attachments.get(taskId)?.find((entry) => entry.id === attachmentId);
      return file ? new Response(file.bytes.slice(), { headers: { "Content-Type": file.contentType } }) : Response.json({ code: "not_found" }, { status: 404 });
    }
    if (method === "POST") {
      const form = await new Request(url, { method, body: init?.body ?? null }).formData();
      const upload = form.get("files[]"), id = form.get("id");
      if (!(upload instanceof File) || typeof id !== "string") return Response.json({ code: "invalid_request" }, { status: 400 });
      return Response.json(item(this.addAttachment(taskId, { id, filename: upload.name, contentType: upload.type, bytes: new Uint8Array(await upload.arrayBuffer()) })));
    }
    return Response.json({ attachments: (this.attachments.get(taskId) ?? []).map(item) });
  }
}

export type Computer = { config: ServerConfig; userId: string; root: string };

/**
 * The firm and its computers. Each computer has its own runtime database and
 * is signed in as its member; `sync` runs a record round and the task step after it.
 */
export async function fakeFirm() {
  const firm = new FakeFirm();
  const computers: Computer[] = [];
  const original = process.env.EIGENWELT_PLATFORM_URL;
  const runtime = process.env.LEGALWORK_RUNTIME_DB;
  process.env.EIGENWELT_PLATFORM_URL = FIRM_URL;
  delete process.env.LEGALWORK_RUNTIME_DB;
  const network = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (!firm.online) throw new TypeError("fetch failed");
    const token = new Headers(init?.headers).get("authorization")?.replace(/^Bearer token-/, "") ?? "";
    return firm.answer(url, init, token);
  }, { preconnect: globalThis.fetch.preconnect }));

  const signIn = async (computer: Computer) => {
    await writeEigenweltConnection(computer.config, {
      platformURL: FIRM_URL, platformToken: `token-${computer.userId}`, refreshToken: `refresh-${computer.userId}`, refreshRequestId: null,
      accessTokenExpiresAt: Date.now() + 3_600_000,
      account: { userId: computer.userId, orgId: FIRM_ORG, orgName: "Kanzlei", orgRole: "org:member", userName: computer.userId, userEmail: null },
    });
    await scheduleOrgPolicySync(computer.config, { force: true });
    (await backOfficeStore(computer.config)).setSync(FIRM_ORG, true);
  };

  /** `before`: what the runtime database holds before the app first opens it (old task tables, say). */
  const computer = async (userId: string, name = userId, options: { signedIn?: boolean; before?: (db: Database) => void } = {}): Promise<Computer> => {
    const root = await mkdtemp(join(tmpdir(), "legalwork-task-firm-"));
    const made = { config: backOfficeTestConfig(root), userId, root };
    computers.push(made);
    if (options.before) {
      const db = new Database(runtimeDbPath(made.config));
      options.before(db);
      db.close();
    }
    firm.contact(userId, name);
    if (options.signedIn !== false) await signIn(made);
    return made;
  };

  /** A record round, then what follows it for tasks. */
  const sync = async (computer: Computer) => {
    await syncBackOffice(computer.config);
    await syncTaskRecords(computer.config, { complete: true });
    return taskStore(computer.config);
  };

  const close = async () => {
    for (const { config, root } of computers.splice(0)) {
      await resetOrgPolicyRuntimeForTests(config);
      await closeEigenweltConnectionForTests(config);
      await closeBackOfficeStoreForTests(config);
      await rm(root, { recursive: true, force: true });
    }
    network.mockRestore();
    if (original === undefined) delete process.env.EIGENWELT_PLATFORM_URL;
    else process.env.EIGENWELT_PLATFORM_URL = original;
    if (runtime !== undefined) process.env.LEGALWORK_RUNTIME_DB = runtime;
  };

  return { firm, computer, signIn, sync, close };
}

/** The task tables of the old task sync, as a computer of the release before kept them. */
export function oldTaskTables(db: Database) {
  db.exec(`CREATE TABLE tasks (id TEXT PRIMARY KEY NOT NULL, origin TEXT NOT NULL DEFAULT 'desktop', title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'open', priority INTEGER NOT NULL DEFAULT 2,
    tags_json TEXT NOT NULL DEFAULT '[]', due_date TEXT, assignee_user_id TEXT, assignee_name TEXT, created_by_user_id TEXT,
    endpoint_id TEXT, endpoint_name TEXT, submission_id TEXT, submission_json TEXT, assignment_note TEXT, workflow_hub_item_id TEXT,
    workflow_version INTEGER, cloud_run_id TEXT, last_local_run_at TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    deleted_at INTEGER, remote_org_id TEXT, remote_updated_at TEXT, synced_at INTEGER, sync_error TEXT)`);
  db.exec("CREATE TABLE task_projects (task_id TEXT PRIMARY KEY NOT NULL, project_id TEXT NOT NULL)");
  db.exec(`CREATE TABLE task_notes (id TEXT PRIMARY KEY NOT NULL, task_id TEXT NOT NULL, body TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'member',
    author_user_id TEXT, author_name TEXT, author_email TEXT, created_at INTEGER NOT NULL, synced_at INTEGER)`);
  db.exec(`CREATE TABLE task_sync_outbox (seq INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL, op_json TEXT NOT NULL,
    created_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT)`);
  const insert = db.prepare(`INSERT INTO tasks (id, title, description, status, created_at, updated_at, deleted_at, remote_org_id, remote_updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  return {
    task: (id: string, title: string, values: { description?: string; status?: string; deletedAt?: number; orgId?: string | null; remoteUpdatedAt?: string | null } = {}) =>
      insert.run(id, title, values.description ?? "", values.status ?? "open", 1_000, 2_000, values.deletedAt ?? null, values.orgId ?? null, values.remoteUpdatedAt ?? null),
    queued: (taskId: string, op: unknown) => db.run("INSERT INTO task_sync_outbox (task_id, op_json, created_at) VALUES (?, ?, ?)", [taskId, JSON.stringify(op), 2_000]),
    note: (taskId: string, id: string, body: string, synced = false) =>
      db.run("INSERT INTO task_notes (id, task_id, body, author_user_id, created_at, synced_at) VALUES (?, ?, ?, ?, ?, ?)", [id, taskId, body, "user_anna", 1_500, synced ? 1_600 : null]),
    project: (taskId: string, workspaceId: string) => db.run("INSERT INTO task_projects VALUES (?, ?)", [taskId, workspaceId]),
  };
}

/**
 * A firm's directory as one computer received it, without a server: every
 * `deliver` hands the store the whole listing, as a sync round does, and makes
 * the firm's directory the store's task directory.
 */
export class FirmCopy {
  readonly records = new Map<string, BackOfficeRecord>();
  private cursor = 1;
  constructor(readonly orgId: string, readonly userId: string, readonly model: BackOfficeModel = defaultBackOfficeModel()) {}

  get actor() {
    return { userId: this.userId, model: false, edit: true, finance: false };
  }

  /** A record as the firm has it now (a new revision of one it had). */
  write(id: string, objectId: string, values: Record<string, BackOfficeValue>, overrides: Partial<BackOfficeRecord> = {}): BackOfficeRecord {
    const existing = this.records.get(id);
    const at = overrides.updatedAt ?? new Date().toISOString();
    const record = BackOfficeRecordSchema.parse({
      id, objectId, schemaRevision: this.model.revision, ownerId: "firm:intake", access: "org", members: [], archivedAt: null,
      createdAt: at, ...existing, ...overrides, revision: (existing?.revision ?? 0) + 1, updatedAt: at,
      values: { ...existing?.values, ...values },
    });
    this.records.set(id, record);
    this.cursor += 1;
    return record;
  }

  contact(userId: string, name = userId): string {
    const id = timeMemberContactId(this.orgId, userId);
    if (!this.records.has(id)) this.write(id, "people", { name, active: true }, { sourceId: memberSource(userId), ownerId: userId });
    return id;
  }

  /** The firm no longer lists the record (deleted, or no longer visible to this member). */
  drop(id: string) {
    this.records.delete(id);
    this.cursor += 1;
  }

  deliver(store: Pick<TaskStore, "records" | "useDirectory">, answer: { accepted: string[]; conflicts: { id: string; message: string }[] } = { accepted: [], conflicts: [] }) {
    store.records.receive(this.orgId, { protocol: 1, model: this.model, records: [...this.records.values()], views: [], cursor: this.cursor, ...answer }, this.actor);
    store.useDirectory({ scope: this.orgId, actor: this.actor });
  }

  /** A sync round: the firm takes the queued changes (one made on another revision than its own is refused), then delivers. */
  round(store: Pick<TaskStore, "records" | "useDirectory">) {
    const answer: { accepted: string[]; conflicts: { id: string; message: string }[] } = { accepted: [], conflicts: [] };
    for (const { change } of store.records.pending(this.orgId)) {
      if (change.kind !== "record") {
        answer.accepted.push(change.id);
        continue;
      }
      const record = BackOfficeRecordSchema.parse(change.data);
      if ((this.records.get(record.id)?.revision ?? 0) !== change.baseRevision) {
        answer.conflicts.push({ id: change.id, message: "The record changed on another device." });
        continue;
      }
      this.records.set(record.id, { ...record, revision: change.baseRevision + 1 });
      this.cursor += 1;
      answer.accepted.push(change.id);
    }
    this.deliver(store, answer);
  }
}
