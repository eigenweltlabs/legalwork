import { expect, test } from "bun:test";
import type { ProjectField } from "@legalwork/types/workspace";
import { placeProjectFields } from "./project-record-fields.js";
import { builtInBackOfficeObject, defaultBackOfficeModel, type BackOfficeField } from "./schema.js";

const model = defaultBackOfficeModel();
const objectIds = new Set(model.objects.map(object => object.id));
const type = () => builtInBackOfficeObject(model, "projects")?.fields ?? [];
const text = (id: string, label: string): ProjectField => ({ id, label, labelSource: "custom", type: "text", value: null });

test("a detail of the type's own fields' name or id never takes them; Matters and Clients stay the record's own", () => {
  const details: ProjectField[] = [
    { id: "matter", label: "Matters", type: "backoffice", objectId: "matters", multiple: true, value: null },
    text("name", "Name"), text("projectType", "Project type"), text("note", "Matters"),
  ];
  const { ids, fields } = placeProjectFields(type(), details, objectIds);
  expect(ids).toEqual({ name: "custom_name", projectType: "custom_projectType", note: "note" });
  expect(fields.slice(-3).map(field => [field.id, field.label])).toEqual([["custom_name", "Name"], ["custom_projectType", "Project type"], ["note", "Matters"]]);
});

test("a new field never takes the id of another detail of the same project", () => {
  // The type has a number field `x`; the text detail `x` gets `x_2`, not the id of the project's detail `x_2`.
  const base: BackOfficeField[] = [...type(), { id: "x", label: "X", type: "number", protected: false, required: false, multiple: false, options: [], visibility: "normal" }];
  const { ids } = placeProjectFields(base, [text("x", "Text"), text("x_2", "Other")], objectIds);
  expect(ids).toEqual({ x_2: "x_2", x: "x_3" });
});

test("what the type cannot hold stays out: too many choices, too long a choice, an unknown type, more than 100 fields", () => {
  const options = Array.from({ length: 101 }, (_, index) => `Option ${index}`);
  const details: ProjectField[] = [
    { id: "many", label: "Many", type: "select", options, value: null },
    { id: "long", label: "Long", type: "select", options: ["x".repeat(121)], value: null },
    { id: "unknown", label: "Unknown", type: "backoffice", objectId: "invoicesOfAnotherApp", multiple: true, value: null },
  ];
  expect(placeProjectFields(type(), details, objectIds).ids).toEqual({});
  const full = [...type(), ...Array.from({ length: 100 - type().length }, (_, index): BackOfficeField =>
    ({ id: `filler${index}`, label: `Filler ${index}`, type: "number", protected: false, required: false, multiple: false, options: [], visibility: "normal" }))];
  expect(placeProjectFields(full, [text("extra", "Extra")], objectIds)).toEqual({ fields: full, ids: {} });
});

test("a finance or private field of the same name is not a detail's field", () => {
  const base: BackOfficeField[] = [...type(), { id: "fee", label: "Fee", type: "text", protected: false, required: false, multiple: false, options: [], visibility: "finance" }];
  expect(placeProjectFields(base, [text("custom", "Fee")], objectIds).ids).toEqual({ custom: "custom" });
});
