import { expect, test } from "bun:test";
import { BackOfficeFieldSchema, BackOfficeRecordSchema, defaultBackOfficeModel, type BackOfficeValue } from "@legalwork/types/back-office";
import { type ProjectField } from "@legalwork/types/workspace";
import { isProjectQuickAction, projectLinkedIds, projectQuickActionLabel, projectRecordFields, relatedRecords } from "../src/react-app/domains/workspace/project-connections";

function record(objectId: string, name: string, values: Record<string, BackOfficeValue> = {}) {
  return BackOfficeRecordSchema.parse({ id: crypto.randomUUID(), objectId, values: { name, ...values }, revision: 1, schemaRevision: 1,
    ownerId: "owner", createdAt: "2026-11-09T10:00:00Z", updatedAt: "2026-11-09T10:00:00Z", archivedAt: null });
}

test("a quick action belongs to its field, even when two roles point to the same object", () => {
  const role: ProjectField = { id: "witness", label: "Witness", labelSource: "custom", type: "backoffice", objectId: "people", multiple: false, quickAction: true, value: null };
  const other = { ...role, id: "owner", label: "Project owner", quickAction: false };
  expect([role, other].filter(isProjectQuickAction)).toEqual([role]);
  expect(projectQuickActionLabel(role)).toBe("Add Witness");
});

test("a project's matters come from its Matter details, else from its record; unavailable and archived ones are left out", () => {
  const client = record("clients", "ABC"), hidden = crypto.randomUUID(), person = record("people", "Not a matter");
  const a = record("matters", "Acquisition", { clients: [client.id, hidden, person.id] });
  const b = record("matters", "Finance", { clients: [client.id] });
  const field: ProjectField = { id: "matter", label: "Matters", type: "backoffice", objectId: "matters", multiple: true, value: { directoryId: "firm-a", recordIds: [a.id, b.id] } };
  const project = record("projects", "Akte", { matters: [b.id], clients: [client.id] });
  const records = [client, person, a, b, project];
  expect(projectLinkedIds([field, { ...field, id: "otherRole" }], project, "firm-a", "matters")).toEqual([a.id, b.id]);
  expect(projectLinkedIds([field], project, "firm-b", "matters")).toEqual([]);
  // No Matter detail: the record's Matters (linked in Back Office).
  expect(projectLinkedIds([], project, "firm-a", "matters")).toEqual([b.id]);
  expect(projectLinkedIds([], undefined, "firm-a", "matters")).toEqual([]);
  expect(projectLinkedIds([field], project, "firm-a", "clients")).toEqual([client.id]);
  const direct: ProjectField = { ...field, objectId: "clients", value: { directoryId: "firm-a", recordIds: [hidden] } };
  expect(projectLinkedIds([direct], project, "firm-a", "clients")).toEqual([hidden]);
  expect(projectLinkedIds([direct], project, "firm-b", "clients")).toEqual([]);
  expect(relatedRecords([a.id, hidden, person.id], records, "matters")).toEqual([a]);
  expect(relatedRecords(a.values.clients, records, "clients")).toEqual([client]);
  expect(relatedRecords(a.values.clients, records.map(row => row.id === client.id ? { ...row, archivedAt: "2026-11-09T12:00:00Z" } : row), "clients")).toEqual([]);
});

test("Project Home shows the record's fields its details lack: the firm's own, and Matters or Clients linked in Back Office", () => {
  const model = defaultBackOfficeModel(), shipped = model.objects.find(object => object.id === "projects");
  if (!shipped) throw new Error("Template 9 has the projects type.");
  const caseNumber = BackOfficeFieldSchema.parse({ id: "caseNumber", label: "Court case number", type: "text" });
  const fee = BackOfficeFieldSchema.parse({ id: "budget", label: "Budget", type: "currency", visibility: "finance" });
  const object = { ...shipped, fields: [...shipped.fields, caseNumber, fee] };
  const matter = record("matters", "Acquisition");
  const project = record("projects", "Akte", { matters: [matter.id], subject: "Kündigung" });
  const details: ProjectField[] = [{ id: "subject", label: "Subject", type: "text", value: "Kündigung" }];
  const ids = (fields: ProjectField[], finance = false) => projectRecordFields(object, project, fields, finance).map(field => field.id);
  // The template's other standard fields and the project type stay out of sight, as before.
  expect(ids(details)).toEqual(["matters", "caseNumber"]);
  expect(ids(details, true)).toEqual(["matters", "caseNumber", "budget"]);
  // A Matter detail shows the record's Matters; a detail with the field's id shows it.
  const matterDetail: ProjectField = { id: "matter", label: "Matters", type: "backoffice", objectId: "matters", multiple: true, value: null };
  expect(ids([...details, matterDetail, { id: "caseNumber", label: "Case", type: "text", value: null }])).toEqual([]);
  expect(projectRecordFields(object, undefined, details, true)).toEqual([]);
});
