import { describe, expect, it } from "vitest";
import { backOfficeMatterProject, defaultBackOfficeModel, projectDetailsAccessRule, projectDetailsModelAddition, type BackOfficeField, type BackOfficeModel, type BackOfficeObject } from "./back-office.ts";

// The firm's side of apps/server/src/back-office/project-details.test.ts: which model change a member who edits records may make.
const field = (id: string, extra: Partial<BackOfficeField> = {}): BackOfficeField =>
  ({ id, label: id, type: "text", protected: false, required: false, multiple: false, options: [], visibility: "normal", ...extra });
const table = (id: string): BackOfficeObject => ({ id, label: id, plural: id, description: "", icon: "database", protected: false, archived: false,
  fields: [field("name", { required: true }), field("objective")], accessRule: projectDetailsAccessRule(id) });
const withLink = (model: BackOfficeModel, id: string, extra: Partial<BackOfficeField> = {}): BackOfficeModel => ({ ...model, objects: [...model.objects.map(object =>
  object.id === "projects" ? { ...object, fields: [...object.fields, field(id, { type: "relation", target: id, ...extra })] } : object), table(id)] });

describe("earlier project details", () => {
  it("lets who edits records add a details table and the projects type's link to it, nothing else", () => {
    const model = defaultBackOfficeModel();
    expect(projectDetailsModelAddition(model, withLink(model, "projectDetails_internal"))).toBe(true);
    expect(projectDetailsModelAddition(model, withLink(model, "projectDetails_internal", { multiple: true }))).toBe(false);
    expect(projectDetailsModelAddition(model, { ...model, objects: [...model.objects, { ...table("projectDetails_x"), accessRule: { newRecords: "everyone" } }] })).toBe(false);
    expect(projectDetailsModelAddition(model, { ...model, objects: model.objects.map(object => object.id === "matters" ? { ...object, label: "Akte" } : object) })).toBe(false);
    // A matter's practice area may get a choice; its status may not.
    const choice = (id: string): BackOfficeModel => ({ ...model, objects: model.objects.map(object => object.id !== "matters" ? object
      : { ...object, fields: object.fields.map(item => item.id === id ? { ...item, options: [...item.options, "Steuerrecht"] } : item) }) });
    expect(projectDetailsModelAddition(model, choice("practiceArea"))).toBe(true);
    expect(projectDetailsModelAddition(model, choice("status"))).toBe(false);
  });

  it("makes no project for a matter made from a project's details", () => {
    const model = { ...defaultBackOfficeModel(), objects: defaultBackOfficeModel().objects.map(object => object.id === "matters" ? { ...object, createProjects: true } : object) };
    const matter = { id: "0f8e3c5a-1b2c-4d3e-8f90-123456789abc", objectId: "matters", values: { name: "Akte" } };
    expect(backOfficeMatterProject(model, matter, "p")).not.toBeNull();
    expect(backOfficeMatterProject(model, { ...matter, sourceId: "legalwork-project:p" }, "p")).toBeNull();
  });
});
