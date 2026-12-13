import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { backOfficeTestConfig } from "./config.test-support.js";
import { backOfficeStore, closeBackOfficeStoreForTests } from "./store.js";
import { backOfficeAccess, backOfficeDirectoryIdentity } from "./access.js";
import { nativeRows } from "./native-rows.js";
import { changeNativeLinks, nativeSources, prepareFormLinks, visibleNativeLinks } from "./native-links.js";
import { writeNative } from "./native-write.js";
import { calculateDeadline } from "../calendar/deadline-rules.js";
import { runtimeDbPath } from "../runtime-db.js";
import { everyRecord } from "./record-query.test-support.js";

test("the deadlines table edits original records, preserve deadline receipts and resolve links from either side", async () => {
  const root = await mkdtemp(join(tmpdir(), "legalwork-native-records-"));
  const config = backOfficeTestConfig(root, {
    workspaces: [{ id: "project", name: "Example", path: root, preset: "starter", workspaceType: "local" }],
  });
  if (runtimeDbPath(config) !== join(root, "runtime.sqlite"))
    throw Error("The fixture requires its own database");
  const access = await backOfficeAccess(config),
    store = await backOfficeStore(config);
  try {
    const directoryId = await backOfficeDirectoryIdentity(config, access.scope, store);
    const base = {
      id: crypto.randomUUID(),
      directoryId,
      userId: access.actor.userId,
      workspaceId: "project",
    };
    const write = (body: Record<string, unknown>) =>
      writeNative(config, store, access.scope, access.actor, { ...base, ...body });
    const sources = await nativeSources(config);
    const calc = calculateDeadline({
      rule: "de-zpo-period",
      region: "NW",
      triggerDate: "2026-01-31",
      duration: 1,
      unit: "months",
      source: "Test order",
    });
    const receipt = sources.calendars.recordCalculation("project", calc, "fixture");
    const item = sources.calendars.create(
      "project",
      { title: "Appeal", start: receipt.deadlineDay, timeZone: receipt.timeZone },
      receipt.id,
    );
    const edit = { action: "edit", id: item.id, fields: { due: "2026-03-03" } };
    await expect(write(edit)).rejects.toMatchObject({ code: "override_reason_required" });
    await write({ ...edit, reason: "Extension granted" });
    expect(sources.calendars.history("project", item.id).map((r) => r.provenance.kind)).toEqual([
      "manual",
      "calculated",
    ]);
    const newId = crypto.randomUUID(),
      create = {
        id: newId,
        action: "create",
        fields: { name: "Second deadline", due: "2026-12-11", zone: "Europe/Berlin" },
      };
    await write(create);
    await write(create);
    expect(sources.calendars.list("project").filter((r) => r.id === newId)).toHaveLength(1);
    await expect(write({ action: "edit", id: newId, fields: { name: "New" }, expected: { name: "Someone else's title" } }))
      .rejects.toMatchObject({ code: "native_field_conflict" });

    const target = store.saveRecord("local", access.actor, {
      objectId: "matters",
      revision: 0,
      values: { name: "Acme" },
    });
    const source = { kind: "deadline" as const, projectKey: "project", sourceId: newId };
    changeNativeLinks(store, access, sources, source, [target.id], []);
    expect(visibleNativeLinks(store, access, sources, { recordId: target.id })).toEqual([
      { ...source, recordId: target.id },
    ]);
    expect(
      (await nativeRows(config, store, "local", access.actor, false, "project")).records.find(row => row.sourceId === newId)?.record
        .values.linked,
    ).toEqual([target.id]);
    await expect(write({ action: "archive", id: newId, directoryId: "other-firm" })).rejects.toMatchObject({
      code: "native_account",
    });
    expect(() =>
      changeNativeLinks(store, { ...access, actor: { ...access.actor, edit: false } }, sources, source, [], [target.id]),
    ).toThrow();
    expect(() => changeNativeLinks(store, access, sources, source, [crypto.randomUUID()], [])).toThrow();
    await write({ action: "archive", id: newId });
    expect(visibleNativeLinks(store, access, sources)).toHaveLength(0);
    await write({ action: "restore", id: newId });
    expect(visibleNativeLinks(store, access, sources)).toHaveLength(1);
    expect(everyRecord(store, "local", access.actor).map((r) => r.id)).toEqual([target.id]);
  } finally {
    await closeBackOfficeStoreForTests(config);
    await rm(root, { force: true, recursive: true });
  }
});


test("deadline forms commit links with their native record and merge link-only edits", async () => {
  const root = await mkdtemp(join(tmpdir(), "legalwork-form-links-"));
  const config = backOfficeTestConfig(root, {
    workspaces: [{ id: "project", name: "Example", path: root, preset: "starter", workspaceType: "local" }],
  });
  const access = await backOfficeAccess(config), store = await backOfficeStore(config);
  try {
    const sources = await nativeSources(config);
    const guard = { directoryId: await backOfficeDirectoryIdentity(config, access.scope, store), userId: access.actor.userId };
    const record = (objectId: string, name: string) => store.saveRecord("local", access.actor, { objectId, revision: 0, values: { name } }).id;
    const matter = record("matters", "Form matter"), person = record("people", "Form person");
    const links = async (add: string[], remove: string[] = []) => {
      const prepared = await prepareFormLinks(config, { ...guard, add, remove }, "deadline", "project");
      if (!prepared) throw Error("Missing writer");
      return prepared.write;
    };
    const deadline = sources.calendars.create("project", { title: "File", start: "2026-11-27" }, undefined, undefined, undefined, await links([matter]));
    const source = { kind: "deadline" as const, sourceId: deadline.id, projectKey: "project" };
    const invalidDeadline = await links([crypto.randomUUID()]);
    expect(() => sources.calendars.patch("project", deadline.id, { title: "Unsaved", revision: 1 }, invalidDeadline)).toThrow();
    expect(sources.calendars.get("project", deadline.id).title).toBe("File");
    sources.calendars.patch("project", deadline.id, { revision: 1, title: "Updated elsewhere" });
    sources.calendars.patch("project", deadline.id, { revision: 1 }, await links([person], [matter]));
    expect(sources.calendars.get("project", deadline.id)).toMatchObject({ title: "Updated elsewhere", revision: 2 });
    expect(visibleNativeLinks(store, access, sources, source).map(r => r.recordId)).toEqual([person]);
    expect(visibleNativeLinks(store, access, sources, { recordId: person })).toHaveLength(1);
  } finally {
    await closeBackOfficeStoreForTests(config);
    await rm(root, { force: true, recursive: true });
  }
});
