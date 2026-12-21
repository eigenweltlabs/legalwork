import { expect, test } from "bun:test";
import { backOfficeTaskLinkFields, defaultBackOfficeModel } from "@legalwork/types/back-office";
import { formerDeadlineViews, formerTaskViews, linkTargetAllowed } from "../src/react-app/domains/back-office/native-model";

const tasks = defaultBackOfficeModel().objects.find(object => object.id === "tasks");

test("Link records on a task offers the types of its link fields, a firm's own included", () => {
  expect(backOfficeTaskLinkFields(tasks).map(field => [field.id, field.target])).toEqual([
    ["matters", "matters"], ["clients", "clients"], ["people", "people"], ["companies", "companies"]]);
  const fees = { id: "fees", label: "Fees", type: "relation" as const, target: "feeAgreements", multiple: true, required: false, protected: false, visibility: "normal" as const, options: [] };
  const own = tasks && { ...tasks, fields: [...tasks.fields, fees] };
  const targets = backOfficeTaskLinkFields(own).map(field => field.target ?? "");
  expect(targets).toContain("feeAgreements");
  expect(targets).not.toContain("projects");
  const field = { options: targets };
  expect(["matters", "feeAgreements"].every(id => linkTargetAllowed(field, id))).toBe(true);
  expect(linkTargetAllowed(field, "invoices")).toBe(false);
  // A field naming no types: any but tasks.
  expect(linkTargetAllowed({ options: [] }, "invoices")).toBe(true);
  expect(linkTargetAllowed({ options: [] }, "tasks")).toBe(false);
});

test("a view of the former Tasks table carries its filters over in the record's terms", () => {
  const id = crypto.randomUUID();
  const [view] = formerTaskViews(JSON.stringify([{ id, objectId: "task", name: "Mine", columns: ["name", "due", "linked"], widths: { linked: 200, due: 120 },
    filters: { assignee: "member:owner", priority: "Urgent" },
    filterCriteria: { mode: "all", conditions: [{ fieldId: "status", operator: "is", values: ["In progress"] }, { fieldId: "linked", operator: "not_empty", values: [] }] },
    sortField: "linked", groupField: "priority", dateField: "due" }]));
  expect(view).toMatchObject({ id, objectId: "tasks", columns: ["name", "dueDate"], widths: { dueDate: 120 }, filters: { priority: "Urgent" }, sortField: "name", groupField: "priority", dateField: "dueDate",
    filterCriteria: { mode: "all", conditions: [{ fieldId: "status", operator: "is", values: ["In progress"] }] } });
  expect(formerTaskViews("not json")).toEqual([]);
  expect(formerTaskViews(null)).toEqual([]);
});

test("a view of the former Deadlines table carries its filters over in the calendar entry's terms", () => {
  const id = crypto.randomUUID();
  const [view] = formerDeadlineViews(JSON.stringify([{ id, objectId: "deadline", name: "Done", columns: ["name", "due", "zone", "linked"], widths: { due: 120 },
    filters: { assignee: "member:owner", status: "Erledigt" },
    filterCriteria: { mode: "all", conditions: [{ fieldId: "status", operator: "is", values: ["Cancelled"] }, { fieldId: "linked", operator: "not_empty", values: [] }] },
    sortField: "due", groupField: "status", dateField: "due" }]));
  expect(view).toMatchObject({ id, objectId: "calendarEntries", columns: ["name", "day", "timeZone"], widths: { day: 120 }, filters: { status: "Completed" }, sortField: "day", groupField: "status", dateField: "day",
    filterCriteria: { mode: "all", conditions: [{ fieldId: "status", operator: "is", values: ["Cancelled"] }] } });
  expect(formerDeadlineViews("[{}]")).toEqual([]);
});
