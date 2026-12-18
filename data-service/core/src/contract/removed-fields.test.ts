import { describe, expect, it } from "vitest";
import { defaultBackOfficeModel, validateBackOfficeValues } from "./back-office.ts";

// A model change may drop a field whose values were cleared: a record's null for it is no value (service.ts checks every record).
describe("a removed field", () => {
  it("holds no record back once its value was cleared", () => {
    const matters = defaultBackOfficeModel().objects.find(object => object.id === "matters");
    if (!matters) throw new Error("The template has matters.");
    expect(() => validateBackOfficeValues(matters, { name: "Case", custom_note: null })).not.toThrow();
    expect(() => validateBackOfficeValues(matters, { name: "Case", custom_note: "Call back" })).toThrow(/Unknown field custom_note/);
  });
});
