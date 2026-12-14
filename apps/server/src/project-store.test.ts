import { randomUUID } from "node:crypto";
import { afterEach, expect, test } from "bun:test";
import {
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import type { ProjectDetails } from "@legalwork/types/workspace";
import { basename, dirname, join } from "node:path";
import {
  createDefaultProjectFolder,
  ensureProjectId,
  projectLinkedFolders,
  projectStorageMovedTo,
  projectStorageMoving,
  readProjectDetails,
  updateProjectDetails,
  updateProjectFolders,
  whileProjectStorageMoves,
} from "./project-store.js";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true });
});
async function folder() {
  const root = await mkdtemp(join(tmpdir(), "legalwork-project-"));
  roots.push(root);
  return root;
}

test("default creation reserves separate folders, sanitizes names and leaves existing documents alone", async () => {
  const root = await folder();
  const first = await createDefaultProjectFolder("Matter / Alpha", root);
  await writeFile(join(first, "contract.txt"), "original");
  const second = await createDefaultProjectFolder("Matter / Alpha", root);
  expect(first).not.toBe(second);
  expect(dirname(first)).toBe(root);
  expect(dirname(second)).toBe(root);
  expect(basename(second)).toBe("Matter - Alpha (2)");
  expect(await readFile(join(first, "contract.txt"), "utf8")).toBe("original");
  expect(dirname(await createDefaultProjectFolder("../../escape", root))).toBe(
    root,
  );
});

test("metadata reads do not create files; typed fields survive reopening without moving documents", async () => {
  const root = await folder();
  await writeFile(join(root, "contract.txt"), "original");
  expect(await readProjectDetails(root)).toEqual({
    version: 1,
    revision: 0,
    fields: [],
  });
  expect(await readdir(root)).toEqual(["contract.txt"]);
  const saved = await updateProjectDetails(root, {
    revision: 0,
    fields: [
      { id: "client", label: "Client", type: "text", value: "Acme" },
      { id: "value", label: "Value", type: "number", value: 500 },
      { id: "due", label: "Deadline", type: "date", value: "2026-09-24" },
      {
        id: "status",
        label: "Status",
        type: "select",
        value: "Open",
        options: ["Open", "Closed"],
      },
    ],
  });
  expect(saved.revision).toBe(1);
  expect(await readProjectDetails(root)).toEqual(saved);
  expect(await readFile(join(root, "contract.txt"), "utf8")).toBe("original");
  expect(await readdir(join(root, ".legalwork"))).toEqual(["project.json"]);
});

test("simultaneous stale updates cannot silently overwrite a successful edit", async () => {
  const root = await folder();
  const results = await Promise.allSettled([
    updateProjectDetails(root, {
      revision: 0,
      fields: [{ id: "a", label: "A", type: "text", value: "one" }],
    }),
    updateProjectDetails(root, {
      revision: 0,
      fields: [{ id: "b", label: "B", type: "text", value: "two" }],
    }),
  ]);
  expect(
    results.filter((result) => result.status === "fulfilled"),
  ).toHaveLength(1);
  expect(results.filter((result) => result.status === "rejected")).toHaveLength(
    1,
  );
  expect((await readProjectDetails(root)).revision).toBe(1);
});

test("malformed metadata is preserved and invalid field values are rejected", async () => {
  const root = await folder();
  for (const field of [
    { id: "a", label: "A", type: "number", value: "NaN" },
    { id: "a", label: "A", type: "date", value: "2026-02-30" },
    { id: "a", label: "A", type: "select", value: "Other", options: ["Open"] },
  ])
    await expect(
      updateProjectDetails(root, { revision: 0, fields: [field] }),
    ).rejects.toThrow();
  await mkdir(join(root, ".legalwork"));
  const path = join(root, ".legalwork", "project.json");
  await writeFile(path, "{broken");
  await expect(
    updateProjectDetails(root, { revision: 0, fields: [] }),
  ).rejects.toThrow("preserved");
  expect(await readFile(path, "utf8")).toBe("{broken");
});

test("metadata never follows a linked metadata directory outside the project", async () => {
  const root = await folder();
  const outside = await folder();
  await symlink(outside, join(root, ".legalwork"));
  await expect(
    updateProjectDetails(root, { revision: 0, fields: [] }),
  ).rejects.toThrow();
  expect(await readdir(outside)).toEqual([]);
});


test("default folders use portable names on Windows and macOS", async () => {
  const root = await folder();
  for (const name of ["CON", "aux.txt", "LPT1", "COM9", "..", "Matter:Alpha?", "Trailing...  "]) {
    const created = await createDefaultProjectFolder(name, root);
    expect(dirname(created)).toBe(root);
    expect(basename(created)).not.toMatch(/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i);
    expect(basename(created)).not.toMatch(/[<>:"/\\|?*]|[. ]$/);
  }
});

test("new-project field defaults are optional and never replace a folder's existing metadata", async () => {
  const { parseProjectFieldDefaults, initializeProjectFields } = await import("./project-store.js");
  const root = await folder();
  const fields = parseProjectFieldDefaults([
    { id: "client", label: "Client", type: "text", value: "must not become a default" },
    { id: "status", label: "Status", type: "select", options: ["Open", "Closed"], value: null },
    { id: "opened", label: "Opened on", type: "date", value: null },
  ]);
  expect(fields.every((field) => field.value === null)).toBe(true);
  const created = await initializeProjectFields(root, fields);
  expect(created.fields).toEqual(fields);
  const edited = await updateProjectDetails(root, {
    revision: created.revision, fields: [{ id: "existing", label: "Existing", type: "text", value: "Keep me" }],
  });
  expect(await initializeProjectFields(root, fields)).toEqual(edited);
  const cleared = await updateProjectDetails(root, { revision: edited.revision, fields: [] });
  expect(await initializeProjectFields(root, fields)).toEqual(cleared);
  expect(() => parseProjectFieldDefaults([{ id: "x", label: "", type: "text", value: null }])).toThrow();
});

test("an explicitly empty default schema is saved and stays empty when defaults change", async () => {
  const { initializeProjectFields, parseProjectFieldDefaults } = await import("./project-store.js");
  const root = await folder();
  const created = await initializeProjectFields(root, []);
  expect(created).toEqual({ version: 1, revision: 1, fields: [] });
  const laterDefaults = parseProjectFieldDefaults([{ id: "client", label: "Client", type: "text", value: null }]);
  expect(await initializeProjectFields(root, laterDefaults)).toEqual(created);
  expect(await readProjectDetails(root)).toEqual(created);
});

test("agent metadata updates preserve custom definitions and reject unknown, stale or wrongly typed values", async () => {
  const { updateProjectFieldValues } = await import("./project-store.js");
  const root = await folder();
  const initial = await updateProjectDetails(root, { revision: 0, fields: [
    { id: "custom_contact", label: "Our contact", labelSource: "custom", type: "text", value: "Keep me" },
    { id: "custom_budget", label: "Agreed budget", type: "number", value: null },
    { id: "phase", label: "Phase", type: "select", options: ["Diligence", "Closed"], value: null },
    { id: "deadline", label: "Deadline", type: "date", value: null },
  ] });
  const values: Record<string, string | number> = { custom_budget: 3500, phase: "Diligence", deadline: "2026-10-01" };
  const updated = await updateProjectFieldValues(root, { revision: initial.revision, values });
  expect(updated.fields).toEqual(initial.fields.map((field) => field.type === "backoffice" ? field : ({ ...field, value: values[field.id] ?? field.value })));
  await expect(updateProjectFieldValues(root, { revision: initial.revision, values: { custom_budget: 1 } })).rejects.toMatchObject({ status: 409 });
  for (const values of [{ invented: "x" }, { phase: "Unknown" }, { custom_budget: "3500" }, { deadline: "2026-02-30" }]) {
    await expect(updateProjectFieldValues(root, { revision: updated.revision, values })).rejects.toMatchObject({ status: 400 });
    expect(await readProjectDetails(root)).toEqual(updated);
  }
});

test("Back Office metadata references survive disk and agent edits without accepting names or a second record in a single field", async () => {
  const { updateProjectFieldValues } = await import("./project-store.js");
  const root = await folder(), first = crypto.randomUUID(), second = crypto.randomUUID();
  const initial = await updateProjectDetails(root, { revision: 0, fields: [{ id: "agreement", label: "Agreement", type: "backoffice", objectId: "feeAgreements", multiple: false, value: null }] });
  const value = { directoryId: "team:firm-a", recordIds: [first] };
  const updated = await updateProjectFieldValues(root, { revision: initial.revision, values: { agreement: value } });
  expect(await readProjectDetails(root)).toMatchObject({ fields: [{ id: "agreement", label: "Agreement", type: "backoffice", objectId: "feeAgreements", multiple: false, value }] });
  for (const next of ["Agreement name", { ...value, recordIds: [first, second] }]) {
    await expect(updateProjectFieldValues(root, { revision: updated.revision, values: { agreement: next } })).rejects.toMatchObject({ status: 400 });
  }
  expect(await readProjectDetails(root)).toEqual(updated);
});

test("a folder on a drive or in a sync app is a folder connection, never a storage link to open through a connector", async () => {
  const root = await folder();
  const fingerprint = "a".repeat(64);
  const drive = "5feb7f3c-4607-4951-ac1f-8fcce521878d", online = "0b8a1f2e-3c4d-4e5f-8a9b-1c2d3e4f5a6b";
  await updateProjectFolders(root, () => [
    { id: drive, kind: "cloud", name: "Akte", shared: true,
      remote: { id: drive, connectionId: "legalwork:shared-folder", connectionName: "Tresorit", connectionFingerprint: fingerprint, folder: { path: "Mandate/Akte", name: "Akte", id: "main" } } },
    { id: online, kind: "cloud", name: "Klage", shared: true,
      remote: { id: online, connectionId: "storage-1", connectionName: "Google Drive", connectionFingerprint: fingerprint, folder: { path: "Klage", name: "Klage" } } },
  ]);
  const details = await readProjectDetails(root);
  expect(details.remote?.folders.map((link) => link.id)).toEqual([online]);
  // Saved by an earlier version with the drive's folder among the links: it is still no storage link here.
  const earlier: Pick<ProjectDetails, "remote"> = { remote: { version: 1, initialization: "none", folders: (details.folders ?? []).flatMap((entry) => entry.remote ? [entry.remote] : []) } };
  expect(projectLinkedFolders(earlier).map((link) => link.id)).toEqual([online]);
});


test("a details write asked for while a project's storage moves is written after the move, which never waits for it", async () => {
  const root = await folder(), firmProject = randomUUID();
  await updateProjectDetails(root, { revision: 0, fields: [] });
  const before = await readFile(join(root, ".legalwork", "project.json"), "utf8");
  let identified: Promise<ProjectDetails> | undefined;
  const listed = await whileProjectStorageMoves([root], async () => {
    // The user accepts the firm's project meanwhile: its id must become the firm's.
    identified = ensureProjectId(root, firmProject);
    await new Promise((done) => setTimeout(done, 20));
    expect(await readFile(join(root, ".legalwork", "project.json"), "utf8")).toBe(before);
    return readdir(join(root, ".legalwork"));
  });
  expect(listed).toEqual(["project.json"]);
  expect((await identified)?.projectId).toBe(firmProject);
  expect((await readProjectDetails(root)).projectId).toBe(firmProject);
});

test("a write asked for during the move goes to the project's new place", async () => {
  const from = await folder(), to = await folder(), firmProject = randomUUID();
  await updateProjectDetails(from, { revision: 0, fields: [] });
  let identified: Promise<ProjectDetails> | undefined;
  await whileProjectStorageMoves([from, to], async () => {
    identified = ensureProjectId(from, firmProject);
    await mkdir(join(to, ".legalwork"), { recursive: true });
    await writeFile(join(to, ".legalwork", "project.json"), await readFile(join(from, ".legalwork", "project.json")));
    projectStorageMovedTo(from, to);
  });
  await identified;
  expect((await readProjectDetails(to)).projectId).toBe(firmProject);
  expect((await readProjectDetails(from)).projectId).toBeUndefined();
});

test("moves of the same folder overlap: it is free when the last ends, and the passes that left it alone are asked again once each", async () => {
  const root = await folder();
  const asked: string[] = [];
  let firstDone = () => {};
  const first = whileProjectStorageMoves([root], () => new Promise<void>((done) => { firstDone = done; }));
  let secondDone = () => {};
  const second = whileProjectStorageMoves([root], () => new Promise<void>((done) => { secondDone = done; }));
  await new Promise((done) => setTimeout(done, 10));
  expect(projectStorageMoving(root, "notes", () => asked.push("notes"))).toBe(true);
  expect(projectStorageMoving(root, "notes", () => asked.push("notes"))).toBe(true);
  expect(projectStorageMoving(root, "record", () => asked.push("record"))).toBe(true);
  firstDone();
  await first;
  expect(projectStorageMoving(root)).toBe(true);
  expect(asked).toEqual([]);
  secondDone();
  await second;
  expect(projectStorageMoving(root)).toBe(false);
  expect(asked).toEqual(["notes", "record"]);
});
