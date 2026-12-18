// Run by data-service.test.ts ("moves the firm's older projects while LegalWork's computers sync them …"), with bun
// from apps/server: LegalWork's project sync, record sync and item reconciler, unchanged, on three computers against
// the firm, before and after a firm admin moves the firm's projects on the older layout to layout 2
// (data-service projects/layout-move.ts; apps/server project-legacy-migration.ts followFirmLayoutMove).
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import { BackOfficeSnapshotSchema, projectItemRecordId, type BackOfficeRecord } from "../../../../apps/server/src/back-office/schema.js";
import { backOfficeStore, closeBackOfficeStoreForTests } from "../../../../apps/server/src/back-office/store.js";
import { cancelScheduledBackOfficeSync, syncBackOffice } from "../../../../apps/server/src/back-office/sync.js";
import { backOfficeAccess } from "../../../../apps/server/src/back-office/access.js";
import { backOfficeTestConfig } from "../../../../apps/server/src/back-office/config.test-support.js";
import { syncProjectRecords } from "../../../../apps/server/src/back-office/project-records.js";
import { closeEigenweltConnectionForTests, writeEigenweltConnection } from "../../../../apps/server/src/eigenwelt-connection-store.js";
import { stopMirrors } from "../../../../apps/server/src/legal-storage/mirrors.js";
import { resetOrgPolicyRuntimeForTests, scheduleOrgPolicySync } from "../../../../apps/server/src/org-policy.js";
import { syncProjectItemRecords } from "../../../../apps/server/src/project-item-records.js";
import { workspaceContentPath } from "../../../../apps/server/src/project-storage.js";
import { readProjectDetails } from "../../../../apps/server/src/project-store.js";
import { projectSyncStore } from "../../../../apps/server/src/project-sync-store.js";
import { runProjectSync, saveProjectSyncSettings, startProjectSyncTimer } from "../../../../apps/server/src/project-sync.js";
import { registerLocalProject } from "../../../../apps/server/src/routes/workspaces.js";
import { stopSyncWork } from "../../../../apps/server/src/sync-work.js";
import { syncTaskRecords } from "../../../../apps/server/src/task-records.js";
import type { ServerConfig, WorkspaceInfo } from "../../../../apps/server/src/types.js";

let input = "";
for await (const chunk of process.stdin) input += chunk;
const settings = z.object({ url: z.string().url(), orgId: z.string(), admin: z.string(), member: z.string(), third: z.string(), tokens: z.record(z.string(), z.string()) })
  .parse(JSON.parse(input));
process.env.EIGENWELT_PLATFORM_URL = settings.url;
delete process.env.LEGALWORK_RUNTIME_DB;
const root = await mkdtemp(join(tmpdir(), "legalwork-layout-move-"));
const configs: ServerConfig[] = [];
const ALL = { documents: true, notes: true, tasks: true, recordings: false, metadata: true, reviews: true, calendar: true };
type Desk = { config: ServerConfig; user: string; label: string };

async function call(user: string, method: string, path: string, body?: unknown) {
  await fetch(`${settings.url}/__fixture/limits`, { method: "POST" });
  return fetch(`${settings.url}${path}`, { method, headers: { authorization: `Bearer ${settings.tokens[user]}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}
async function firm(user: string, method: string, path: string, body?: unknown): Promise<unknown> {
  const response = await call(user, method, path, body);
  const text = await response.text();
  assert.ok(response.ok, `${method} ${path}: ${response.status} ${text}`);
  return text ? JSON.parse(text) : null;
}
const records = async (user: string): Promise<BackOfficeRecord[]> =>
  BackOfficeSnapshotSchema.parse(await firm(user, "POST", "/api/back-office", { protocol: 1, orderedListFields: true, cursor: 0, changes: [] })).records;

/** A member's computer, signed in to the firm with record sync on. */
async function computer(user: string, label: string): Promise<Desk> {
  const home = join(root, label);
  await mkdir(home, { recursive: true });
  const config = backOfficeTestConfig(home, { token: "integration-only", hostToken: "integration-only-host", projectsDirectory: join(home, "Projects"), authorizedRoots: [home] });
  configs.push(config);
  await writeEigenweltConnection(config, {
    account: { userId: user, orgId: settings.orgId, orgName: "Integration firm", userName: label, userEmail: null, orgRole: user === settings.admin ? "org:admin" : "org:member" },
    platformURL: settings.url, platformToken: settings.tokens[user], accessTokenExpiresAt: Date.now() + 30 * 86_400_000,
  });
  await scheduleOrgPolicySync(config, { force: true });
  await backOfficeAccess(config, true);
  (await backOfficeStore(config)).setSync(settings.orgId, true);
  return { config, user, label };
}

/** A project as an older LegalWork made it (its folder is the project), with its files. */
async function older(desk: Desk, name: string, files: Record<string, string>): Promise<WorkspaceInfo> {
  const folderPath = join(desk.config.projectsDirectory ?? "", name);
  await mkdir(folderPath, { recursive: true });
  const { workspace } = await registerLocalProject(desk.config, { folderPath, name, preset: "starter" });
  for (const [path, text] of Object.entries(files)) await write(workspaceContentPath(workspace), path, text);
  return workspace;
}
/** A file as it is a minute after it was saved: past the settle time. */
async function write(folder: string, path: string, text: string) {
  await mkdir(dirname(join(folder, path)), { recursive: true });
  await writeFile(join(folder, path), text);
  const past = new Date(Date.now() - 60_000);
  await utimes(join(folder, path), past, past);
}

/** A round of everything a computer syncs: projects, records, then the projects' notes and connections. */
async function sync(...desks: Desk[]) {
  for (const desk of desks) {
    await fetch(`${settings.url}/__fixture/limits`, { method: "POST" });
    const projects = await runProjectSync(desk.config);
    assert.equal(projects.error, null, `${desk.label}: ${projects.error}`);
    await syncProjectRecords(desk.config);
    for (let pass = 0; pass < 2; pass++) {
      cancelScheduledBackOfficeSync(desk.config);
      await syncBackOffice(desk.config);
      await syncTaskRecords(desk.config, { complete: true });
      await syncProjectItemRecords(desk.config, { complete: true, now: () => Date.now() + 60_000 });
    }
    cancelScheduledBackOfficeSync(desk.config);
  }
}
const named = (desk: Desk, name: string) => {
  const workspace = desk.config.workspaces.find((entry) => entry.name === name);
  assert.ok(workspace, `${desk.label} has no project ${name}`);
  return workspace;
};
const text = (path: string) => readFile(path, "utf8").catch(() => null);
const exists = (path: string) => stat(path).then(() => true, () => false);

async function main() {
  const max = await computer(settings.member, "Max"), ada = await computer(settings.admin, "Ada"), tim = await computer(settings.third, "Tim");

  // 1. Two projects of Max's on the older layout, synced: one shared with Ada and Tim, one with the whole firm.
  const muller = await older(max, "Akte Müller", { "Vertrag.pdf": "PDF Vertrag", "Schriftsätze/Klage.docx": "Klage", "Notes/Telefonat.md": "# Telefonat\nMandant rief an." });
  const meier = await older(max, "Akte Meier", { "Brief.docx": "Brief", "Notes/Plan.md": "Plan" });
  await saveProjectSyncSettings(max.config, muller, { access: "members", memberIds: [settings.admin, settings.third], scope: ALL });
  await saveProjectSyncSettings(max.config, meier, { access: "org", memberIds: [], scope: ALL });
  await sync(max, ada, tim);
  const ids = new Map<string, string>();
  for (const workspace of [muller, meier]) {
    const id = (await readProjectDetails(workspace.path)).syncProjectId;
    assert.ok(id);
    ids.set(workspace.name, id);
  }
  for (const desk of [ada, tim]) {
    assert.equal(await text(join(workspaceContentPath(named(desk, "Akte Müller")), "Schriftsätze", "Klage.docx")), "Klage");
    assert.equal(await text(join(workspaceContentPath(named(desk, "Akte Meier")), "Notes", "Plan.md")), "Plan");
  }
  const listed = z.object({ projects: z.array(z.object({ id: z.string(), layout: z.number().nullable().optional() })) }).parse(await firm(settings.member, "GET", "/api/projects"));
  assert.deepEqual(listed.projects.filter((project) => [...ids.values()].includes(project.id)).map((project) => project.layout ?? null), [null, null]);
  // The project records the owner's computer made: the moved notes become records of them.
  const projectRecords = (await records(settings.member)).filter((record) => record.objectId === "projects").map((record) => record.id);
  for (const id of ids.values()) assert.ok(projectRecords.includes(id), `no record of project ${id}`);
  console.log("layout move 1: two older projects synced to three computers");

  // 2. Ada, a firm admin, moves them.
  const result = z.object({ legacy: z.number(), moved: z.number(), failed: z.array(z.unknown()) });
  assert.equal((await call(settings.member, "POST", "/api/back-office/project-layout", { apply: false })).status, 403);
  assert.deepEqual(result.parse(await firm(settings.admin, "POST", "/api/back-office/project-layout", { apply: false })), { legacy: 2, moved: 0, failed: [] });
  assert.deepEqual(result.parse(await firm(settings.admin, "POST", "/api/back-office/project-layout", { apply: true })), { legacy: 0, moved: 2, failed: [] });
  console.log("layout move 2: the firm moved both");

  // 3. Each computer follows, once: the firm's folder in Legal storage is the main folder, the old folder stays as its own.
  await sync(max, ada, tim, max, ada, tim);
  const mullerId = ids.get("Akte Müller") ?? "", meierId = ids.get("Akte Meier") ?? "";
  const connections = z.object({ folders: z.array(z.object({ id: z.string(), kind: z.string(), folderId: z.string().nullable(), name: z.string() })) });
  const main = connections.parse(await firm(settings.third, "GET", `/api/projects/${mullerId}/folders`)).folders[0];
  assert.equal(main.kind, "legal-storage");
  assert.equal(main.name, "Akte Müller");
  for (const desk of [max, ada, tim]) {
    for (const [name, id] of ids) {
      const workspace = named(desk, name);
      const details = await readProjectDetails(workspace.path);
      assert.equal(details.layout, 2, `${desk.label}: ${name} is not layout 2`);
      assert.equal(details.projectId, id);
      assert.equal(details.folders?.[0]?.kind, "legal-storage", `${desk.label}: ${name}'s main folder is ${details.folders?.[0]?.kind}`);
      const own = details.folders?.find((folder) => folder.kind === "local");
      assert.ok(own?.path && !own.shared, `${desk.label}: ${name} lost its old folder`);
      assert.ok(await exists(join(workspace.path, ".legalwork", "project.legacy.json")));
      assert.equal((await projectSyncStore(desk.config)).movedAtFirm(id), false);
    }
    // Nothing went: the old folder has its documents, the notes are where layout 2 keeps them, no copies beside them.
    const mullerHere = named(desk, "Akte Müller"), own = (await readProjectDetails(mullerHere.path)).folders?.find((folder) => folder.kind === "local");
    assert.equal(await text(join(own?.path ?? "", "Vertrag.pdf")), "PDF Vertrag");
    assert.equal(await text(join(mullerHere.path, "Notes", "Telefonat.md")), "# Telefonat\nMandant rief an.");
    assert.deepEqual(await readdir(join(mullerHere.path, "Notes")), ["Telefonat.md"]);
    assert.deepEqual(await readdir(join(named(desk, "Akte Meier").path, "Notes")), ["Plan.md"]);
  }
  // The firm holds the documents in Legal storage, the notes as records, no files in the projects.
  const listing = z.object({ files: z.array(z.object({ name: z.string() })), folders: z.array(z.object({ name: z.string() })) })
    .parse(await firm(settings.third, "GET", `/api/dms/folders?parent=${main.folderId}`));
  assert.deepEqual([listing.files.map((file) => file.name).sort(), listing.folders.map((folder) => folder.name)], [["Vertrag.pdf"], ["Schriftsätze"]]);
  for (const id of [mullerId, meierId]) {
    const files = z.object({ files: z.array(z.unknown()) }).parse(await firm(settings.member, "GET", `/api/projects/${id}/files`));
    assert.equal(files.files.length, 0);
  }
  const note = (await records(settings.admin)).find((record) => record.id === projectItemRecordId(mullerId, "note", "Telefonat.md"));
  assert.equal(note?.values.body, "# Telefonat\nMandant rief an.");
  console.log("layout move 3: every computer follows; documents in Legal storage, notes as records, nothing lost");

  // 4. Afterwards the notes sync as records: Max's edit reaches Ada and Tim.
  await write(join(named(max, "Akte Müller").path, "Notes"), "Telefonat.md", "# Telefonat\nMandant rief an.\nRückruf vereinbart.");
  await sync(max, ada, tim);
  assert.equal((await records(settings.admin)).find((record) => record.id === note?.id)?.values.body, "# Telefonat\nMandant rief an.\nRückruf vereinbart.");
  for (const desk of [ada, tim]) assert.equal(await text(join(named(desk, "Akte Müller").path, "Notes", "Telefonat.md")), "# Telefonat\nMandant rief an.\nRückruf vereinbart.");
  // And no computer sent a document back to the project: the older sync never ran again.
  for (const id of [mullerId, meierId])
    assert.equal(z.object({ files: z.array(z.unknown()) }).parse(await firm(settings.member, "GET", `/api/projects/${id}/files`)).files.length, 0);
  console.log("layout move 4: notes sync as records after the move, documents never go back to the project");
}

try {
  await main();
} finally {
  for (const config of configs) {
    // As the server stops: its sync run ends, then the timer's stop closes the project folders' watchers the rounds opened.
    await stopSyncWork(config);
    startProjectSyncTimer(config)();
    stopMirrors(config);
    await resetOrgPolicyRuntimeForTests(config);
    await closeEigenweltConnectionForTests(config);
    await closeBackOfficeStoreForTests(config);
  }
  await rm(root, { recursive: true, force: true });
}
