// Run by data-service.test.ts ("moves projects' earlier details to the firm …"), with bun from apps/server: LegalWork's
// project sync and record sync, unchanged, on two computers against the firm. A member's projects from an older version
// bring their details to the firm (apps/server back-office/project-details.ts) while answers cross and an admin changes
// the firm's model. At every step each detail is in project.json or at the firm.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { ProjectField } from "@legalwork/types/workspace";
import { backOfficeAccess } from "../../../../apps/server/src/back-office/access.js";
import { backOfficeTestConfig } from "../../../../apps/server/src/back-office/config.test-support.js";
import { syncProjectRecords } from "../../../../apps/server/src/back-office/project-records.js";
import { BackOfficeSnapshotSchema } from "../../../../apps/server/src/back-office/schema.js";
import { backOfficeStore, closeBackOfficeStoreForTests } from "../../../../apps/server/src/back-office/store.js";
import { cancelScheduledBackOfficeSync, syncBackOffice } from "../../../../apps/server/src/back-office/sync.js";
import { closeEigenweltConnectionForTests, writeEigenweltConnection } from "../../../../apps/server/src/eigenwelt-connection-store.js";
import { resetOrgPolicyRuntimeForTests, scheduleOrgPolicySync } from "../../../../apps/server/src/org-policy.js";
import { readProjectDetails, updateProjectDetails } from "../../../../apps/server/src/project-store.js";
import { runProjectSync, saveProjectSyncSettings } from "../../../../apps/server/src/project-sync.js";
import { registerLocalProject } from "../../../../apps/server/src/routes/workspaces.js";
import { settleSyncWork, stopSyncWork } from "../../../../apps/server/src/sync-work.js";
import type { ServerConfig, WorkspaceInfo } from "../../../../apps/server/src/types.js";

let input = "";
for await (const chunk of process.stdin) input += chunk;
const settings = z.object({ url: z.string().url(), orgId: z.string(), admin: z.string(), member: z.string(), tokens: z.record(z.string(), z.string()) }).parse(JSON.parse(input));
process.env.EIGENWELT_PLATFORM_URL = settings.url;
delete process.env.LEGALWORK_RUNTIME_DB;
const root = await mkdtemp(join(tmpdir(), "legalwork-details-move-"));
const configs: ServerConfig[] = [];

/** All values the firm's records hold for a user, as one text. */
async function atFirm(user: string) {
  await fetch(`${settings.url}/__fixture/limits`, { method: "POST" });
  const response = await fetch(`${settings.url}/api/back-office`, { method: "POST", headers: { authorization: `Bearer ${settings.tokens[user]}`, "content-type": "application/json" },
    body: JSON.stringify({ protocol: 1, orderedListFields: true, cursor: 0, changes: [] }) });
  assert.ok(response.ok, `the firm answered ${response.status}`);
  return JSON.stringify(BackOfficeSnapshotSchema.parse(await response.json()).records.filter((record) => !record.archivedAt).map((record) => record.values));
}

async function computer(user: string, label: string) {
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
  const store = await backOfficeStore(config);
  store.setSync(settings.orgId, true);
  return { config, store };
}

/** A project as an older version left it: its details in project.json, without the mark of the move, shared with the firm. */
async function older(config: ServerConfig, name: string, fields: ProjectField[]): Promise<WorkspaceInfo> {
  const folderPath = join(config.projectsDirectory ?? "", name);
  await mkdir(folderPath, { recursive: true });
  const { workspace } = await registerLocalProject(config, { folderPath, name, preset: "starter" });
  await updateProjectDetails(workspace.path, { revision: 0, fields });
  const file = join(workspace.path, ".legalwork", "project.json");
  const { detailsMoved: _moved, ...written } = z.record(z.string(), z.unknown()).parse(JSON.parse(await readFile(file, "utf8")));
  await writeFile(file, JSON.stringify(written));
  await saveProjectSyncSettings(config, workspace, { access: "org", memberIds: [], scope: { documents: true, notes: true, tasks: true, recordings: false, metadata: true, reviews: true, calendar: true } });
  return workspace;
}
const detail = (id: string, value: string): ProjectField => ({ id, label: id, labelSource: "suggested", type: "text", value });

async function main() {
  const max = await computer(settings.member, "Max"), ada = await computer(settings.admin, "Ada");
  const details: [string, ProjectField[]][] = [
    ["Gutachten", [detail("research_question", "Is clause 5 void?"), detail("jurisdiction", "Germany")]],
    ["Kanzleiumzug", [detail("objective", "New office by March"), detail("priority", "Very high")]],
    ["Akte Weber", [detail("matter_number", "2026/4711"), detail("subject", "Dismissal of Weber"), detail("external_reference", "GZ-88"), detail("own_note", "Bring the original")]],
  ];
  const projects: { workspace: WorkspaceInfo; values: string[] }[] = [];
  for (const [name, fields] of details)
    projects.push({ workspace: await older(max.config, name, fields), values: fields.map((field) => String(field.value)) });

  const check = async (step: string) => {
    const firm = await atFirm(settings.member);
    for (const { workspace, values } of projects) {
      const here = JSON.stringify((await readProjectDetails(workspace.path)).fields);
      for (const value of values) assert.ok(here.includes(value) || firm.includes(value), `${step}: "${value}" of ${workspace.name} is neither in project.json nor at the firm`);
    }
    assert.equal(max.store.syncState(settings.orgId).error, null, step);
  };
  const moved = async () => (await Promise.all(projects.map(({ workspace }) => readProjectDetails(workspace.path)))).every((entry) => entry.detailsMoved);

  assert.equal((await runProjectSync(max.config)).error, null);
  await check("before");
  let rounds = 0;
  for (; !(await moved()); rounds++) {
    assert.ok(rounds < 20, "the details did not finish moving");
    await fetch(`${settings.url}/__fixture/limits`, { method: "POST" });
    // The answer of a sync that runs already meets what the move queues meanwhile.
    await Promise.all([syncBackOffice(max.config), syncProjectRecords(max.config)]);
    await check(`round ${rounds}`);
    if (rounds === 0) {
      // Ada changes the firm's model while Max's tables wait.
      await settleSyncWork(max.config);
      await syncProjectRecords(max.config);
      cancelScheduledBackOfficeSync(max.config);
      assert.ok(max.store.pending(settings.orgId, 0).some((entry) => entry.change.kind === "model"));
      await syncBackOffice(ada.config);
      const { actor } = await backOfficeAccess(ada.config), model = ada.store.model(settings.orgId);
      ada.store.saveModel(settings.orgId, actor, { ...model, objects: model.objects.map((object) => object.id !== "projects" ? object : { ...object, fields: [...object.fields,
        { id: "floor", label: "Floor", type: "text", protected: false, required: false, multiple: false, options: [], visibility: "normal" }] }) }, model.revision);
      await syncBackOffice(ada.config);
      assert.equal(ada.store.syncState(settings.orgId).pending, 0);
    }
  }
  await syncBackOffice(max.config);
  assert.equal(max.store.syncState(settings.orgId).pending, 0);

  // All of it is at the firm, project.json has none of it, and a colleague reads it.
  assert.equal((await runProjectSync(max.config)).error, null);
  await syncBackOffice(ada.config);
  const firm = await atFirm(settings.admin), here = JSON.stringify(["projectDetails_research", "projectDetails_internal", "projectDetails_legal_matter", "matters"]
    .flatMap((objectId) => ada.store.db.all("SELECT data FROM bo_records WHERE scope=? AND object_id=?", [settings.orgId, objectId]).map((row) => String(row.data))));
  for (const { workspace, values } of projects) {
    assert.deepEqual((await readProjectDetails(workspace.path)).fields, []);
    for (const value of values) {
      assert.ok(firm.includes(value), `the firm lacks "${value}" of ${workspace.name}`);
      assert.ok(here.includes(value), `Ada lacks "${value}" of ${workspace.name}`);
    }
  }
  const fields = ada.store.model(settings.orgId).objects.find((object) => object.id === "projects")?.fields.map((field) => field.id) ?? [];
  for (const id of ["floor", "projectDetails_research", "projectDetails_internal", "projectDetails_legal_matter"]) assert.equal(fields.filter((field) => field === id).length, 1, id);
  console.log(`details move: three projects' details at the firm after ${rounds} rounds`);
}

try {
  await main();
} finally {
  for (const config of configs) {
    cancelScheduledBackOfficeSync(config);
    await stopSyncWork(config);
    await resetOrgPolicyRuntimeForTests(config);
    await closeBackOfficeStoreForTests(config);
    await closeEigenweltConnectionForTests(config);
  }
  await rm(root, { recursive: true, force: true });
}
process.exit(0);
