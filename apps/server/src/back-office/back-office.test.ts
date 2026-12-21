import { afterEach, describe, expect, test } from "bun:test";
import { BackOfficeStore } from "./store.js";
import { openSqlite } from "../runtime-db.js";
import {
  defaultBackOfficeModel,
  upgradeBackOfficeModel,
  backOfficeProjectContext,
  type BackOfficeActor,
  type BackOfficeRecord,
  type BackOfficeSnapshot,
  BackOfficeViewSchema,
  BackOfficeFieldSchema,
  BackOfficeRecordSchema,
} from "./schema.js";
import { applyImport, parseCsv, previewImport } from "./import.js";
import { mergePublishModel } from "./publish-model.js";
import { everyRecord } from "./record-query.test-support.js";

const owner: BackOfficeActor = {
  userId: "owner",
  model: true,
  edit: true,
  finance: true,
};
const member: BackOfficeActor = {
  userId: "member",
  model: false,
  edit: true,
  finance: false,
};
test("publishing preserves shared fields and labels while adding local extensions", () => {
  const source = defaultBackOfficeModel(),
    team = defaultBackOfficeModel();
  team.objects[0].plural = "Firm matters";
  const field = {
    id: "sharedOnly",
    label: "Shared only",
    type: "text",
    protected: false,
    required: false,
    multiple: false,
    options: [],
    visibility: "normal",
  } satisfies (typeof team.objects)[0]["fields"][number];
  team.objects[0].fields.push(field);
  source.objects[0].fields.push({ ...field, id: "localOnly" });
  const merged = mergePublishModel(source, team);
  expect(merged.objects[0].plural).toBe("Firm matters");
  expect(merged.objects[0].fields.map((field) => field.id)).toEqual(
    expect.arrayContaining(["sharedOnly", "localOnly"]),
  );
  expect(team.objects[0].fields.some((field) => field.id === "localOnly")).toBe(
    false,
  );
});
test("publishing rejects conflicting field types or visibility without changing the model", () => {
  const source = defaultBackOfficeModel(),
    team = defaultBackOfficeModel();
  source.objects[0].fields[0].visibility = "finance";
  expect(() => mergePublishModel(source, team)).toThrow(
    "different local definition",
  );
  expect(team.objects[0].fields[0].visibility).toBe("normal");
});
const opened: BackOfficeStore[] = [];

test("saved views retain all four layouts and validate their grouping and date fields", async () => {
  const store = await database();
  const base = {
    objectId: "matters",
    name: "View",
    columns: ["name", "status"],
  };
  for (const type of ["table", "kanban", "calendar", "list"]) {
    const view = store.saveView("local", owner, {
      ...base,
      id: crypto.randomUUID(),
      type,
      groupField: "status",
      dateField: "openedOn",
    });
    expect(String(view.type)).toBe(type);
  }
  expect(store.views("local")).toHaveLength(4);
  const calendar = store
    .views("local")
    .find((view) => view.type === "calendar")!;
  expect(
    store.saveView("local", owner, {
      id: calendar.id,
      name: "Partial rename",
      expected: calendar,
    }),
  ).toMatchObject({ type: "calendar", dateField: "openedOn" });
  expect(() =>
    store.saveView("local", owner, {
      ...base,
      id: crypto.randomUUID(),
      type: "kanban",
      groupField: "clients",
    }),
  ).toThrow("single-relation");
  expect(() =>
    store.saveView("local", owner, {
      ...base,
      id: crypto.randomUUID(),
      type: "calendar",
      dateField: "status",
    }),
  ).toThrow("date field");
  expect(() =>
    store.saveView(
      "local",
      { ...member, edit: false },
      { ...base, id: crypto.randomUUID() },
    ),
  ).toThrow("cannot save");
  expect(
    BackOfficeViewSchema.parse({ ...base, id: crypto.randomUUID() }).type,
  ).toBe("table");
  const view = store.views("local")[1];
  store.saveView("local", owner, { ...view, name: "Renamed", archived: true, expected: view });
  expect(
    store.views("local").find((item) => item.id === view.id),
  ).toMatchObject({ name: "Renamed", archived: true });
});
test("stale view edits cannot revert another window's rename or recreate a deleted view", async () => {
  const store = await database();
  const original = store.saveView("local", owner, {
    id: crypto.randomUUID(), objectId: "matters", name: "Original", columns: ["name", "status"],
  });
  const renamed = store.saveView("local", owner, { ...original, name: "Renamed", expected: original });
  const auditBeforeConflict = store.db.all("SELECT * FROM bo_audit");
  const outboxBeforeConflict = store.db.all("SELECT * FROM bo_outbox");
  expect(() => store.saveView("local", owner, { ...original, columns: ["name"], expected: original })).toThrow("changed elsewhere");
  expect(store.views("local").find(view => view.id === original.id)).toEqual(renamed);
  expect(store.db.all("SELECT * FROM bo_audit")).toEqual(auditBeforeConflict);
  expect(store.db.all("SELECT * FROM bo_outbox")).toEqual(outboxBeforeConflict);
  expect(() => store.saveView("local", owner, { ...renamed, name: "Unguarded" })).toThrow("original view settings");
  const updated = store.saveView("local", owner, { ...renamed, columns: ["name"], expected: renamed });
  expect(updated.name).toBe("Renamed");
  expect(updated.columns).toEqual(["name"]);
  const missing = { ...updated, id: crypto.randomUUID() };
  expect(() => store.saveView("local", owner, { ...missing, expected: missing })).toThrow("changed elsewhere");
  expect(store.views("local")).toEqual([updated]);
});
afterEach(() => {
  for (const store of opened.splice(0)) store.close();
});
async function database() {
  const store = new BackOfficeStore(await openSqlite(":memory:"));
  opened.push(store);
  return store;
}
function add(
  store: BackOfficeStore,
  objectId: string,
  name: string,
  values = {},
) {
  return store.saveRecord("local", owner, {
    objectId,
    revision: 0,
    values: { name, ...values },
  });
}
const snapshot = (
  records: BackOfficeRecord[],
  accepted: string[] = [],
): BackOfficeSnapshot => ({
  protocol: 1,
  model: defaultBackOfficeModel(),
  records,
  views: [],
  cursor: 1,
  accepted,
  conflicts: [],
});

test("shared list fields need an affirmative capability before staging writes", async () => {
  const store = await database();
  store.bindAccount("firm", owner);
  const team = { ...owner, replicaId: store.replicaId("firm")! };
  const baseline = snapshot([]);
  store.receive("firm", baseline, team);
  const candidate = structuredClone(baseline.model);
  candidate.objects[0].fields.push(BackOfficeFieldSchema.parse({ id: "items", label: "Items", type: "textList" }));
  expect(store.previewModel("firm", team, candidate, candidate.revision).valid).toBe(false);
  expect(() => store.saveModel("firm", team, candidate, candidate.revision)).toThrow("Update the firm platform");
  expect(store.pending("firm")).toHaveLength(0);
  store.receive("firm", { ...baseline, orderedListFields: true }, team);
  expect(store.previewModel("firm", team, candidate, candidate.revision).valid).toBe(true);
  expect(store.saveModel("firm", team, candidate, candidate.revision).revision).toBe(candidate.revision + 1);
});

test("sync keeps read-only field previews apart from edits and removes restricted previews", async () => {
  const store = await database();
  store.bindAccount("firm", owner);
  const team = { ...owner, replicaId: store.replicaId("firm")! };
  const record = BackOfficeRecordSchema.parse({
    ...add(store, "people", "Mara"),
    fieldPreviews: [
      { id: "upcoming", label: "Upcoming field", visibility: "normal", value: "One\nTwo" },
      { id: "rateNotes", label: "Rates", visibility: "finance", value: "Restricted preview" },
    ],
  });
  store.receive("firm", snapshot([record]), team);
  expect(everyRecord(store, "firm", team)[0].fieldPreviews).toEqual(record.fieldPreviews);
  expect(() => store.saveRecord("firm", team, {
    id: record.id, objectId: record.objectId, revision: record.revision, values: { upcoming: "Attempted edit" },
  })).toThrow("Unknown field upcoming");
  const saved = store.saveRecord("firm", team, {
    id: record.id, objectId: record.objectId, revision: record.revision, values: { name: "Mara Lee" },
  });
  expect(saved.fieldPreviews).toEqual(record.fieldPreviews);
  expect(store.pending("firm")[0].change.data).not.toHaveProperty("fieldPreviews");
  store.restrictTeamAccess("firm", { ...team, finance: false });
  expect(store.raw("firm", record.id)?.fieldPreviews?.map(field => field.id)).toEqual(["upcoming"]);
});

describe("Back Office records and protected model", () => {
  test("installs the starter once and preserves existing records", async () => {
    const store = await database();
    const model = store.model("local");
    add(store, "people", "Mara");
    expect(store.model("local")).toEqual(model);
    expect(everyRecord(store, "local", owner).length).toBe(1);
  });
  test("a project can link to several matters and each matter to several projects", async () => {
    const store = await database(),
      a = add(store, "matters", "Acquisition"),
      b = add(store, "matters", "Employment");
    add(store, "projectLinks", "Project A", {
      projectId: "project-a",
      matter: a.id,
    });
    add(store, "projectLinks", "Project A", {
      projectId: "project-a",
      matter: b.id,
    });
    add(store, "projectLinks", "Project B", {
      projectId: "project-b",
      matter: a.id,
    });
    expect(store.records("local", owner, "projectLinks").length).toBe(3);
    expect(() =>
      add(store, "projectLinks", "Duplicate", {
        projectId: "project-a",
        matter: a.id,
      }),
    ).toThrow("already linked");
  });
  test("a stale edit never overwrites a newer value", async () => {
    const store = await database(),
      record = add(store, "companies", "Company");
    store.saveRecord("local", owner, {
      ...record,
      revision: record.revision,
      values: { industry: "Software" },
    });
    expect(() =>
      store.saveRecord("local", owner, { ...record, values: { name: "Old" } }),
    ).toThrow(expect.objectContaining({ status: 409, code: "back_office_conflict" }));
    expect(store.raw("local", record.id)?.values.industry).toBe("Software");
  });
  test("field patches preserve values unknown to an older client", async () => {
    const store = await database(),
      record = add(store, "matters", "Matter", {
        externalReference: "External",
      });
    store.saveRecord("local", owner, {
      ...record,
      values: { name: "Renamed" },
    });
    expect(store.raw("local", record.id)?.values.externalReference).toBe(
      "External",
    );
  });
  test("protects system relationships and field visibility", async () => {
    const store = await database(),
      model = store.model("local"),
      next = structuredClone(model);
    next.objects[0].fields.find((field) => field.id === "clients")!.multiple =
      false;
    expect(() => store.saveModel("local", owner, next, model.revision)).toThrow(
      "protected",
    );
    expect(store.model("local").revision).toBe(1);
  });
  test("persists quick-create fields and rejects missing or duplicate field references", async () => {
    const store = await database(), model = store.model("local");
    expect(model.objects[0].quickCreateFields).toBeUndefined();
    const candidate = structuredClone(model);
    candidate.objects[0].quickCreateFields = ["clients", "fileNumber"];
    const saved = store.saveModel("local", owner, candidate, model.revision);
    expect(store.model("local").objects[0].quickCreateFields).toEqual(["clients", "fileNumber"]);
    for (const fields of [["missing"], ["clients", "clients"]]) {
      const invalid = structuredClone(saved);
      invalid.objects[0].quickCreateFields = fields;
      expect(() => store.saveModel("local", owner, invalid, saved.revision)).toThrow("Quick-create fields");
      expect(store.model("local").revision).toBe(saved.revision);
    }
    const minimal = structuredClone(saved);
    minimal.objects[0].quickCreateFields = [];
    store.saveModel("local", owner, minimal, saved.revision);
    expect(store.model("local").objects[0].quickCreateFields).toEqual([]);
  });
  test("permits additive fields and rejects destructive changes to populated fields", async () => {
    const store = await database(),
      model = store.model("local"),
      next = structuredClone(model);
    next.objects[0].fields.push({
      id: "customReference",
      label: "Custom reference",
      type: "text",
      protected: false,
      required: false,
      multiple: false,
      options: [],
      visibility: "normal",
    });
    const saved = store.saveModel("local", owner, next, model.revision);
    const matter = add(store, "matters", "Case", { customReference: "Value" });
    const changed = structuredClone(saved);
    changed.objects[0].fields = changed.objects[0].fields.filter(
      (field) => field.id !== "customReference",
    );
    expect(() =>
      store.saveModel("local", owner, changed, saved.revision),
    ).toThrow("migration");
    expect(store.raw("local", matter.id)?.values.customReference).toBe("Value");
  });
  test("separates finance and private notes and enforces those permissions on writes", async () => {
    const store = await database(),
      record = add(store, "timeEntries", "Draft", {
        privateNote: "Internal strategy",
        hourlyRate: { amountMinor: 30000, currency: "EUR" },
        billingNarrative: "Review",
      });
    const viewer = { ...member, userId: owner.userId };
    const visible = store.records("local", viewer, "timeEntries")[0];
    expect(visible.values.privateNote).toBe("Internal strategy");
    const reviewer = store.records(
      "local",
      { ...member, finance: true },
      "timeEntries",
    )[0];
    expect(reviewer.values.privateNote).toBeUndefined();
    expect(reviewer.values.hourlyRate).toEqual({
      amountMinor: 30000,
      currency: "EUR",
    });
    expect(visible.values.hourlyRate).toBeUndefined();
    expect(visible.values.billingNarrative).toBe("Review");
    expect(() =>
      store.saveRecord("local", viewer, {
        ...record,
        values: { hourlyRate: { amountMinor: 100, currency: "EUR" } },
      }),
    ).toThrow("cannot edit");
  });
  test("restricted matters hide their linked time records", async () => {
    const store = await database(),
      matter = store.saveRecord("local", owner, {
        objectId: "matters",
        revision: 0,
        access: "members",
        values: { name: "Private matter" },
      });
    add(store, "timeEntries", "Work", { matter: matter.id });
    expect(everyRecord(store, "local", member)).toEqual([]);
  });
  test("archive and restore keep identity and audit the operation", async () => {
    const store = await database(),
      record = add(store, "people", "Mara");
    const archived = store.saveRecord("local", owner, {
      ...record,
      values: {},
      archived: true,
    });
    expect(everyRecord(store, "local", owner)).toEqual([]);
    const restored = store.saveRecord("local", owner, {
      ...archived,
      values: {},
      archived: false,
    });
    expect(restored.id).toBe(record.id);
    expect(store.history("local", owner, record.id)).toHaveLength(3);
  });
});
describe("Back Office imports and synchronization", () => {
  test("CSV parsing preserves quoted commas, quotes and line breaks", () => {
    expect(
      parseCsv('name,note\r\n"Mara, Weber","One\nTwo ""quoted"""'),
    ).toEqual([
      ["name", "note"],
      ["Mara, Weber", 'One\nTwo "quoted"'],
    ]);
  });
  test("CSV preview detects invalid rows and commit is atomic", async () => {
    const store = await database();
    const plan = previewImport(
      store,
      "local",
      owner,
      "people",
      "name,email\nMara,invalid",
      { name: "name", email: "email" },
    );
    expect(plan.valid).toBe(false);
    expect(() => applyImport(store, "local", owner, plan.planId)).toThrow();
    expect(everyRecord(store, "local", owner)).toEqual([]);
  });
  test("matching names warn but matching source IDs update", async () => {
    const store = await database(),
      record = store.saveRecord("local", owner, {
        objectId: "companies",
        revision: 0,
        sourceId: "42",
        values: { name: "Company" },
      });
    const plan = previewImport(
      store,
      "local",
      owner,
      "companies",
      "name,external\nNew name,42",
      { name: "name", $sourceId: "external" },
    );
    const imported = applyImport(store, "local", owner, plan.planId);
    expect(imported[0].id).toBe(record.id);
    expect(imported[0].sourceId).toBe("42");
    expect(everyRecord(store, "local", owner)).toHaveLength(1);
  });
  test("a row is checked against the type's names and links an accessible active record by id", async () => {
    const store = await database(), client = add(store, "clients", "Client");
    const gone = add(store, "clients", "Gone");
    store.saveRecord("local", owner, { id: gone.id, objectId: "clients", revision: gone.revision, values: {}, archived: true });
    add(store, "matters", "CASE");
    const plan = previewImport(store, "local", owner, "matters", `name,client\ncase,${client.id}\nOther,${gone.id}\nThird,${crypto.randomUUID()}`, { name: "name", clients: "client" });
    expect(plan.rows.map(row => [row.warning ?? null, row.error ?? null])).toEqual([
      ["A record has the same name. It will stay separate unless you link its source ID first.", null],
      [null, "Use an accessible record ID or source:source-ID for Clients."],
      [null, "Use an accessible record ID or source:source-ID for Clients."],
    ]);
    expect(plan.rows[0].values.clients).toEqual([client.id]);
  });
  test("a changed record invalidates the reviewed CSV plan", async () => {
    const store = await database();
    const plan = previewImport(store, "local", owner, "people", "name\nMara", {
      name: "name",
    });
    add(store, "people", "Jonas");
    expect(() => applyImport(store, "local", owner, plan.planId)).toThrow(
      "Preview again",
    );
  });
  test("replayed accepted operations disappear from the outbox once", async () => {
    const store = await database();
    const record = store.saveRecord("firm", owner, {
      objectId: "people",
      revision: 0,
      values: { name: "Mara" },
    });
    const id = store.pending("firm")[0].change.id;
    store.receive("firm", snapshot([record], [id]), owner);
    store.receive("firm", snapshot([record], [id]), owner);
    expect(store.pending("firm")).toEqual([]);
    expect(everyRecord(store, "firm", owner)).toHaveLength(1);
  });
  test("an access revocation removes the live replica and retains a queued draft", async () => {
    const store = await database();
    const record = store.saveRecord("firm", owner, {
      objectId: "matters",
      revision: 0,
      values: { name: "Case" },
    });
    store.receive(
      "firm",
      snapshot([record], [store.pending("firm")[0].change.id]),
      owner,
    );
    store.saveRecord("firm", owner, {
      id: record.id,
      objectId: "matters",
      revision: 1,
      values: { name: "Local edit" },
    });
    store.receive("firm", snapshot([]), owner);
    expect(everyRecord(store, "firm", owner)).toEqual([]);
    expect(store.pending("firm")).toHaveLength(1);
  });
});

describe("Back Office compatibility, previews and isolation", () => {
  test("the next template adds fields without replacing firm labels or extensions", () => {
    const current = defaultBackOfficeModel();
    current.objects[0].plural = "Firm matters";
    current.objects[0].fields.push({
      id: "custom",
      label: "Firm reference",
      type: "text",
      protected: false,
      required: false,
      multiple: false,
      options: [],
      visibility: "normal",
    });
    const baseline = defaultBackOfficeModel();
    baseline.templateVersion = current.templateVersion + 1;
    baseline.objects[0].fields.push({
      id: "future",
      label: "Future reference",
      type: "text",
      protected: true,
      required: false,
      multiple: false,
      options: [],
      visibility: "normal",
    });
    const next = upgradeBackOfficeModel(current, baseline);
    expect(next.objects[0].plural).toBe("Firm matters");
    expect(next.objects[0].fields.map((field) => field.id)).toContain("custom");
    expect(next.objects[0].fields.map((field) => field.id)).toContain("future");
    expect(upgradeBackOfficeModel(next, baseline)).toEqual(next);
  });
  test("model preview reports affected records and never changes the stored model", async () => {
    const store = await database();
    add(store, "matters", "Case");
    const model = store.model("local"),
      candidate = structuredClone(model);
    candidate.objects[0].label = "File";
    const preview = store.previewModel(
      "local",
      owner,
      candidate,
      model.revision,
    );
    expect(preview.valid).toBe(true);
    expect(preview.changes[0].records).toBe(1);
    expect(store.model("local")).toEqual(model);
    candidate.objects[0].fields.find((field) => field.id === "name")!.required =
      false;
    expect(
      store.previewModel("local", owner, candidate, model.revision).valid,
    ).toBe(false);
  });
  test("a field whose values were cleared can be removed; a filled one cannot", async () => {
    const store = await database();
    const before = store.model("local");
    const note = BackOfficeFieldSchema.parse({ id: "custom_note", label: "Note", type: "text" });
    const model = store.saveModel("local", owner, { ...before, objects: before.objects.map((object) =>
      object.id === "matters" ? { ...object, fields: [...object.fields, note] } : object) }, before.revision);
    const without = { ...model, objects: model.objects.map((object) =>
      object.id === "matters" ? { ...object, fields: object.fields.filter((field) => field.id !== note.id) } : object) };
    const filled = add(store, "matters", "Case", { custom_note: "Call back" });
    expect(store.previewModel("local", owner, without, model.revision).valid).toBe(false);
    const cleared = store.saveRecord("local", owner, { id: filled.id, objectId: "matters", revision: filled.revision, values: { custom_note: null } });
    expect(cleared.values.custom_note).toBeNull();
    expect(store.previewModel("local", owner, without, model.revision).valid).toBe(true);
    store.saveModel("local", owner, without, model.revision);
    // The record stays editable and no longer shows the field.
    const renamed = store.saveRecord("local", owner, { id: cleared.id, objectId: "matters", revision: cleared.revision, values: { name: "Case 2" } });
    expect(renamed.values).toEqual(expect.not.objectContaining({ custom_note: null }));
    expect(renamed.values.name).toBe("Case 2");
  });
  test("a bounded sync round preserves more than 100 unsent local creations", async () => {
    const store = await database();
    const records = [];
    for (let index = 0; index < 101; index++)
      records.push(
        store.saveRecord("firm", owner, {
          objectId: "people",
          revision: 0,
          values: { name: `Person ${index}` },
        }),
      );
    const accepted = store.pending("firm").map((entry) => entry.change.id);
    store.receive("firm", snapshot(records.slice(0, 100), accepted), owner);
    expect(store.syncState("firm").pending).toBe(1);
    expect(everyRecord(store, "firm", owner)).toHaveLength(101);
  });
  test("server permission rejection clears the team replica and blocks queued writes", async () => {
    const store = await database();
    store.setSync("firm", true);
    store.saveRecord("firm", owner, {
      objectId: "people",
      revision: 0,
      values: { name: "Queued" },
    });
    store.suspendTeam("firm", "Access revoked");
    expect(everyRecord(store, "firm", owner)).toEqual([]);
    expect(store.pending("firm")[0].error).toBe("Access revoked");
    expect(store.syncState("firm").enabled).toBe(false);
  });
  test("client roles are distinct from billing recipients in project context", async () => {
    const store = await database(),
      client = add(store, "clients", "Client"),
      recipient = add(store, "clients", "Insurer"),
      matter = add(store, "matters", "Case");
    add(store, "parties", "Mandant", {
      matter: matter.id,
      role: "Client",
      client: client.id,
    });
    add(store, "parties", "Payor", {
      matter: matter.id,
      role: "Billing recipient",
      client: recipient.id,
    });
    add(store, "projectLinks", "Project", {
      projectId: "project-a",
      matter: matter.id,
    });
    expect(
      backOfficeProjectContext(
        everyRecord(store, "local", owner),
        "project-a",
      ).clients.map((record) => record.id),
    ).toEqual([client.id]);
    expect(
      backOfficeProjectContext(everyRecord(store, "local", owner), "unlinked")
        .matters,
    ).toEqual([]);
  });
  test("CSV relations resolve explicit source IDs and reject name guesses and duplicate sources", async () => {
    const store = await database(),
      client = store.saveRecord("local", owner, {
        objectId: "clients",
        revision: 0,
        sourceId: "42",
        values: { name: "Client" },
      });
    const plan = previewImport(
      store,
      "local",
      owner,
      "matters",
      "name,client\nCase,source:42",
      { name: "name", clients: "client" },
    );
    expect(plan.valid).toBe(true);
    expect(
      applyImport(store, "local", owner, plan.planId)[0].values.clients,
    ).toEqual([client.id]);
    expect(
      previewImport(
        store,
        "local",
        owner,
        "matters",
        "name,client\nCase,Client",
        { name: "name", clients: "client" },
      ).valid,
    ).toBe(false);
    expect(
      previewImport(store, "local", owner, "people", "name,id\nA,42\nB,42", {
        name: "name",
        $sourceId: "id",
      }).valid,
    ).toBe(false);
  });
  test("invalid relation imports leave the directory unchanged", async () => {
    const store = await database();
    const plan = previewImport(
      store,
      "local",
      owner,
      "matters",
      "name,parent\nA,missing",
      { name: "name", parentMatter: "parent" },
    );
    expect(plan.valid).toBe(false);
    expect(() => applyImport(store, "local", owner, plan.planId)).toThrow();
    expect(everyRecord(store, "local", owner)).toEqual([]);
  });
});

test("conflict review combines queued field edits and discarding leaves unrelated edits intact", async () => {
  const store = await database();
  const record = store.saveRecord("firm", owner, {
    objectId: "people",
    revision: 0,
    values: { name: "Mara" },
  });
  store.receive(
    "firm",
    snapshot([record], [store.pending("firm")[0].change.id]),
      owner,
  );
  const renamed = store.saveRecord("firm", owner, {
    id: record.id,
    objectId: "people",
    revision: 1,
    values: { name: "Mara Weber" },
  });
  store.saveRecord("firm", owner, {
    id: record.id,
    objectId: "people",
    revision: renamed.revision,
    values: { email: "mara@example.test" },
  });
  store.saveRecord("firm", owner, {
    objectId: "people",
    revision: 0,
    values: { name: "Other draft" },
  });
  const operation = store.pending("firm")[0].change.id,
    intent = store.queuedRecordIntent("firm", operation);
  expect(intent.fields.sort()).toEqual(["email", "name"]);
  expect(intent.record.values.email).toBe("mara@example.test");
  store.discardQueued("firm", operation);
  expect(store.pending("firm")).toHaveLength(1);
  expect(
    everyRecord(store, "firm", owner).map((record) => record.values.name),
  ).toEqual(["Other draft"]);
});

test("preview template migration removes provider fields while preserving import identity and firm fields", async () => {
  const store = await database();
  const record = add(store, "companies", "Legacy company");
  const legacyModel = { ...defaultBackOfficeModel(2), revision: store.model("local").revision };
  const company = legacyModel.objects.find(
    (object) => object.id === "companies",
  )!;
  const legacyField = {
    ...company.fields[0],
    id: "actaportId",
    label: "Actaport ID",
    required: false,
  };
  company.fields.push(legacyField);
  company.fields.push({
    ...legacyField,
    id: "firmReference",
    label: "Firm reference",
    protected: false,
  });
  store.transaction(() => {
    store.db.run("UPDATE bo_models SET data=? WHERE scope='local'", [
      JSON.stringify(legacyModel),
    ]);
    store.db.run("UPDATE bo_records SET data=? WHERE scope='local' AND id=?", [
      JSON.stringify({
        ...record,
        values: {
          ...record.values,
          actaportId: "legacy-42",
          firmReference: "F-1",
        },
      }),
      record.id,
    ]);
  });
  const upgraded = store.model("local");
  expect(upgraded.templateVersion).toBe(14);
  expect(
    upgraded.objects
      .flatMap((object) => object.fields)
      .some((field) => field.id === "actaportId"),
  ).toBe(false);
  expect(
    upgraded.objects
      .find((object) => object.id === "companies")
      ?.fields.some((field) => field.id === "firmReference"),
  ).toBe(true);
  const migrated = everyRecord(store, "local", owner)[0];
  expect(migrated.sourceId).toBe("legacy-42");
  expect(migrated.values).toEqual({
    name: "Legacy company",
    firmReference: "F-1",
  });
  const updated = store.saveRecord("local", owner, {
    id: record.id,
    objectId: "companies",
    revision: record.revision,
    values: { name: "Updated" },
  });
  expect(updated.sourceId).toBe("legacy-42");
  expect(BackOfficeRecordSchema.parse(updated).values).not.toHaveProperty(
    "actaportId",
  );
  expect(
    store.saveRecord("local", owner, {
      id: record.id,
      objectId: "companies",
      revision: updated.revision,
      values: {},
      sourceId: null,
    }).sourceId,
  ).toBeNull();
  const view = BackOfficeViewSchema.parse({
    id: crypto.randomUUID(),
    objectId: "companies",
    name: "Legacy",
    columns: ["name", "actaportId"],
    filters: { actaportId: "42" },
    widths: { actaportId: 100 },
    sortField: "actaportId",
  });
  expect(view.columns).toEqual(["name"]);
  expect(view.filters).toEqual({});
  expect(view.widths).toEqual({});
  expect(view.sortField).toBe("name");
});
