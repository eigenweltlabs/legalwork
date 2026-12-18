import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { defaultBackOfficeModel, type BackOfficeObject } from "../contract/index.ts";
import type { intakeTasks } from "../db/schema.ts";
import { backfilledTask, firmOnlyChanges, fullDescriptionId, INTAKE_OWNER, memberContact, taskRowValues, triageFields, type BackfillContext } from "./task-records.ts";
import { memberContactId, verifiedTimekeeper } from "./timesheet-storage.ts";

const model = defaultBackOfficeModel(10);
const objectOf = (id: string): BackOfficeObject => {
  const found = model.objects.find(object => object.id === id);
  if (!found) throw new Error(id);
  return found;
};
const tasks = objectOf("tasks");
const created = new Date("2026-01-02T03:04:05.000Z");
const row = (overrides: Partial<typeof intakeTasks.$inferSelect> = {}): typeof intakeTasks.$inferSelect => ({
  id: randomUUID(), orgId: "org", endpointId: null, origin: "desktop", submissionId: null, createdByUserId: "lawyer", title: " Frist prüfen ",
  description: "Bitte prüfen.", status: "in_progress", priority: 1, tags: ["eilig"], dueDate: null, dueDateDay: "2026-02-03", assigneeUserId: null,
  assignmentNote: null, workflowHubItemId: null, workflowVersion: null, cloudRunId: null, lastLocalRunAt: null, lastLocalRunByUserId: null,
  deletedAt: null, projectId: null, withdrawnAt: null, fieldTimes: {}, createdAt: created, updatedAt: created, ...overrides,
});
const context = (overrides: Partial<BackfillContext> = {}): BackfillContext => ({
  object: tasks, schemaRevision: 7, endpoint: null, assignee: null, project: null, projectShared: false, admins: ["admin"], links: [],
  noteCount: 0, attachmentCount: 0, ...overrides,
});

describe("tasks as records at the firm", () => {
  it("refuses only a change of a firm-only field, not the same value sent back", () => {
    expect(firmOnlyChanges("tasks", ["name", "noteCount"], { name: "x", noteCount: 3 }, { name: "y", noteCount: 3 })).toEqual([]);
    expect(firmOnlyChanges("tasks", ["noteCount", "assignmentNote"], { noteCount: 4, assignmentNote: null }, { noteCount: 3 })).toEqual(["noteCount"]);
    expect(firmOnlyChanges("tasks", ["intakeEndpointId"], { intakeEndpointId: "x" })).toEqual(["intakeEndpointId"]);
    expect(firmOnlyChanges("matters", ["noteCount"], { noteCount: 1 })).toEqual([]);
  });

  it("maps a task filed from LegalWork: values, owner, archive, and its creator, assignee and the type's rule", () => {
    const task = row({ deletedAt: new Date("2026-03-01T00:00:00.000Z"), assigneeUserId: "colleague" });
    const record = backfilledTask(task, context({ assignee: { contactId: memberContactId("org", "colleague"), userId: "colleague" }, noteCount: 2, attachmentCount: 1,
      links: [{ fieldId: "matters", id: "m" }, { fieldId: "matters", id: "m" }] }));
    expect(record).toMatchObject({
      id: task.id, objectId: "tasks", ownerId: "lawyer", revision: 1, schemaRevision: 7, archivedAt: "2026-03-01T00:00:00.000Z", createdAt: created.toISOString(),
      values: { name: "Frist prüfen", description: "Bitte prüfen.", status: "In progress", priority: "Urgent", dueDate: "2026-02-03T00:00:00", tags: ["eilig"],
        origin: "Desktop", assignee: memberContactId("org", "colleague"), matters: ["m"], noteCount: 2, attachmentCount: 1 },
      sharing: { entries: [{ kind: "firm", role: "edit" }, { kind: "user", id: "colleague", role: "edit" }], follows: false },
    });
    expect(record.values).not.toHaveProperty("project");
    const creatorOnly = { ...tasks, accessRule: { newRecords: "creator" as const } };
    expect(backfilledTask(row(), context({ object: creatorOnly })).sharing).toEqual({ entries: [], follows: false });
  });

  it("gives a task Intake filed its address's rule, and one in a project its project's", () => {
    const intake = row({ createdByUserId: null, origin: "intake", endpointId: randomUUID(), assigneeUserId: "lawyer", assignmentNote: "Fachgebiet" });
    const assignee = { contactId: memberContactId("org", "lawyer"), userId: "lawyer" };
    const walled = backfilledTask(intake, context({ assignee, admins: ["admin", "second"], endpoint: { name: "Postfach", visibility: "assignee_and_admins" } }));
    expect(walled.ownerId).toBe(INTAKE_OWNER);
    expect(walled.values).toMatchObject({ origin: "Intake", intakeEndpointName: "Postfach", assignmentNote: "Fachgebiet" });
    expect(walled.sharing?.entries).toEqual([{ kind: "user", id: "admin", role: "manage" }, { kind: "user", id: "second", role: "manage" }, { kind: "user", id: "lawyer", role: "edit" }]);
    expect(backfilledTask(intake, context({ endpoint: { name: null, visibility: "everyone" } })).sharing?.entries).toEqual([{ kind: "firm", role: "edit" }]);
    const project = randomUUID();
    expect(backfilledTask(row({ projectId: project }), context({ project, projectShared: true })).sharing).toEqual({ entries: [], follows: true });
    expect(backfilledTask(intake, context({ project, projectShared: false, endpoint: { name: null, visibility: "everyone" } })).sharing).toEqual({ entries: [], follows: false });
  });

  it("takes what triage decided into the record's values as backfilling does, and removes what it no longer says", () => {
    const triaged = row({ assignmentNote: "n".repeat(20000), workflowHubItemId: randomUUID(), workflowVersion: 3 });
    expect(triageFields(triaged, memberContactId("org", "lawyer"))).toEqual({ assignee: memberContactId("org", "lawyer"), assignmentNote: "n".repeat(16000),
      workflowHubItemId: triaged.workflowHubItemId, workflowVersion: 3 });
    expect(triageFields(row({ assignmentNote: "" }), null)).toEqual({ assignee: null, assignmentNote: null, workflowHubItemId: null, workflowVersion: null });
    const filed = backfilledTask(triaged, context({ assignee: { contactId: memberContactId("org", "lawyer"), userId: "lawyer" } })).values;
    for (const [field, value] of Object.entries(triageFields(triaged, memberContactId("org", "lawyer")))) expect(filed[field], field).toEqual(value);
  });

  it("cuts what a record cannot hold", () => {
    const record = backfilledTask(row({ title: "  ", description: "x".repeat(20000), tags: ["a".repeat(300)] }), context());
    expect(record.values).toMatchObject({ name: "Task", description: "x".repeat(16000), tags: ["a".repeat(200)] });
    expect(fullDescriptionId(record.id)).toBe(fullDescriptionId(record.id));
    expect(backfilledTask(row({ title: "t".repeat(600) }), context()).values.name).toBe("t".repeat(500));
  });

  it("reads a task record back as its row, as backfilling maps the row: what the record changed, and a cut description whole while unchanged", () => {
    const task = row({ description: "x".repeat(20000), assignmentNote: "Arbeitsrecht", workflowHubItemId: randomUUID(), workflowVersion: 2, projectId: randomUUID(),
      deletedAt: new Date("2026-03-01T00:00:00.000Z"), lastLocalRunAt: new Date("2026-02-01T08:00:00.000Z") });
    const record = backfilledTask(task, context({ project: task.projectId }));
    const fields = ["description", "status", "priority", "tags", "dueDate", "dueDateDay", "assignmentNote", "workflowHubItemId", "workflowVersion", "cloudRunId", "lastLocalRunAt",
      "updatedAt", "deletedAt", "projectId"] as const;
    expect(taskRowValues(record, task, { userId: "lawyer", name: "Lea" })).toEqual({ ...Object.fromEntries(fields.map(field => [field, task[field]])),
      title: "Frist prüfen", assigneeUserId: "lawyer", assigneeName: "Lea" });
    const edited = { ...record, values: { ...record.values, description: "kurz", status: "Done", priority: "Low", dueDate: "2026-04-05T10:00:00.000Z", project: null } };
    expect(taskRowValues(edited, task, null)).toMatchObject({ description: "kurz", status: "done", priority: 4, dueDate: new Date("2026-04-05T10:00:00.000Z"), dueDateDay: null,
      projectId: null, assigneeUserId: null });
  });

  it("makes a member's contact time tracking recognizes", () => {
    const contact = memberContact("org", objectOf("people"), 7, { userId: "lawyer", name: null, email: "l@firm.test" }, created.toISOString());
    expect(contact.values).toMatchObject({ name: "l@firm.test", email: "l@firm.test", active: true });
    expect(verifiedTimekeeper("org", contact)).toBe("lawyer");
    expect(contact.ownerId).toBe("lawyer");
  });
});
