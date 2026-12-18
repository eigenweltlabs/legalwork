import { expect, test } from "bun:test";
import type { ProjectField } from "@legalwork/types/workspace";
import { detailsLanguage, detailsTable, earlierTemplate } from "./project-details.js";
import { backOfficeMatterProject, defaultBackOfficeModel, projectDetailsAccessRule, projectDetailsModelAddition, type BackOfficeField, type BackOfficeModel, type BackOfficeObject } from "./schema.js";

const text = (id: string, label = id, labelSource: "suggested" | "custom" = "suggested"): ProjectField => ({ id, label, labelSource, type: "text", value: null });
const ids = (...list: string[]) => list.map(id => text(id));

test("a project's template is the one with most of its fields, then the one it lacks the fewest fields of", () => {
  expect(earlierTemplate(ids("matter", "client"))?.fields).toEqual(["matter", "client"]);
  expect(earlierTemplate(ids("matter", "matter_number", "client", "subject"))).toMatchObject({ id: "legal_matter", type: "Legal Matter" });
  expect(earlierTemplate(ids("counterparty", "contract_type", "reference", "project_owner", "status"))).toMatchObject({ id: "contracts", type: "Contract & Deal" });
  expect(earlierTemplate(ids("research_question", "status"))?.id).toBe("research");
  expect(earlierTemplate(ids("process", "vendor"))).toMatchObject({ id: "administration" });
  expect(earlierTemplate(ids("process", "vendor"))?.type).toBeUndefined();
  expect(earlierTemplate(ids("my_own"))).toBeNull();
  // A template the user made, and a built-in one the user renamed (its project type stays).
  const saved = [{ id: "t1", name: "Arbeitsrecht", fields: ["matter", "client", "dismissal"] }, { id: "internal", name: "Intern", fields: ["objective", "budget_code"] }];
  expect(earlierTemplate(ids("matter", "client", "dismissal"), saved)).toMatchObject({ id: "t1", name: "Arbeitsrecht" });
  expect(earlierTemplate(ids("matter", "client"), saved)?.id).toBe("legal_matter");
  expect(earlierTemplate(ids("objective", "budget_code"), saved)).toMatchObject({ id: "internal", name: "Intern", type: "Internal Project" });
});

test("a table is named in the project's language, after the template", () => {
  expect(detailsLanguage([text("objective", "Ziel")])).toBe("de");
  expect(detailsLanguage([text("objective", "Objective"), text("x", "Ziel", "custom")])).toBe("en");
  expect(detailsTable(earlierTemplate(ids("contract_value")), "de")).toEqual({ id: "projectDetails_contracts", label: "Vertragsdetails" });
  expect(detailsTable(null, "en")).toEqual({ id: "projectDetails_other", label: "Other project details" });
  expect(detailsTable({ id: "a b/c", name: "Arbeitsrecht", fields: ["x"] }, "de")).toEqual({ id: "projectDetails_template_a_b_c", label: "Arbeitsrecht – Details" });
});

const field = (id: string, extra: Partial<BackOfficeField> = {}): BackOfficeField =>
  ({ id, label: id, type: "text", protected: false, required: false, multiple: false, options: [], visibility: "normal", ...extra });
const table = (id: string, fields: BackOfficeField[] = []): BackOfficeObject => ({ id, label: id, plural: id, description: "", icon: "database", protected: false, archived: false,
  fields: [field("name", { required: true }), ...fields], accessRule: projectDetailsAccessRule(id) });
const change = (model: BackOfficeModel, edit: (object: BackOfficeObject) => BackOfficeObject, added: BackOfficeObject[] = []): BackOfficeModel =>
  ({ ...model, objects: [...model.objects.map(edit), ...added] });
const link = (id: string) => field(id, { type: "relation", target: id });

test("who edits records may add a details table, its fields and choices, and the projects type's link to it; nothing else", () => {
  const model = defaultBackOfficeModel();
  const same = (object: BackOfficeObject) => object;
  const withLink = (id: string) => (object: BackOfficeObject) => object.id === "projects" ? { ...object, fields: [...object.fields, link(id)] } : object;
  const first = change(model, withLink("projectDetails_contracts"), [table("projectDetails_contracts", [field("status", { type: "select", options: ["Open"] })])]);
  expect(projectDetailsModelAddition(model, first)).toBe(true);
  // Grown: a new field and a new choice of its own.
  const grown = change(first, object => object.id !== "projectDetails_contracts" ? object
    : { ...object, fields: [...object.fields.map(item => item.id === "status" ? { ...item, options: ["Open", "Closed"] } : item), field("currency")] });
  expect(projectDetailsModelAddition(first, grown)).toBe(true);
  expect(projectDetailsModelAddition(model, model)).toBe(false);
  // Refused: another table, another rule, a removed choice, a field of another type, a link to several, a protected field.
  expect(projectDetailsModelAddition(model, change(model, same, [table("contracts")]))).toBe(false);
  expect(projectDetailsModelAddition(model, change(model, withLink("projectDetails_x"), [{ ...table("projectDetails_x"), accessRule: { newRecords: "everyone" } }]))).toBe(false);
  expect(projectDetailsModelAddition(grown, first)).toBe(false);
  expect(projectDetailsModelAddition(model, change(model, object => object.id === "matters" ? { ...object, fields: [...object.fields, field("projectDetails_note")] } : object))).toBe(false);
  expect(projectDetailsModelAddition(model, change(model, object => object.id === "projects" ? { ...object, fields: [...object.fields, link("projectDetails_x"), field("note")] } : object,
    [table("projectDetails_x")]))).toBe(false);
  expect(projectDetailsModelAddition(model, change(model, object => object.id === "projects" ? { ...object, fields: [...object.fields, { ...link("projectDetails_x"), multiple: true }] } : object,
    [table("projectDetails_x")]))).toBe(false);
  expect(projectDetailsModelAddition(model, change(model, withLink("projectDetails_x"), [table("projectDetails_x", [field("secret", { visibility: "private" })])]))).toBe(false);
  // A matter's practice area may get a choice; its status may not.
  const choice = (id: string) => change(model, object => object.id !== "matters" ? object
    : { ...object, fields: object.fields.map(item => item.id === id ? { ...item, options: [...item.options, "Steuerrecht"] } : item) });
  expect(projectDetailsModelAddition(model, choice("practiceArea"))).toBe(true);
  expect(projectDetailsModelAddition(model, choice("status"))).toBe(false);
});

test("a matter made from a project's details gets no project of its own", () => {
  const model = change(defaultBackOfficeModel(), object => object.id === "matters" ? { ...object, createProjects: true } : object);
  const matter = { id: crypto.randomUUID(), objectId: "matters", values: { name: "Akte" } };
  expect(backOfficeMatterProject(model, matter, "p")).not.toBeNull();
  expect(backOfficeMatterProject(model, { ...matter, sourceId: "legalwork-project:123" }, "p")).toBeNull();
});
