import { expect, test } from "bun:test";
import type { ProjectField } from "@legalwork/types/workspace";
import { localizedProjectFields, projectFieldLabel } from "../src/react-app/domains/workspace/project-field-labels";

test("suggested labels map between English and German without changing values or options", () => {
  const german: ProjectField = { id: "client", label: "Mandant", labelSource: "suggested", type: "text", value: "Acme" };
  expect(projectFieldLabel(german, "en")).toBe("Client");
  expect(projectFieldLabel(german, "de")).toBe("Mandant");
  const localized = localizedProjectFields([german], "en");
  expect(localized[0]).toEqual({ ...german, label: "Client" });
  expect(localizedProjectFields(localized, "de")[0]).toEqual(german);
  expect(german.label).toBe("Mandant");
});

test("legacy saved presets map only when their id and original label match", () => {
  const legacy: ProjectField = { id: "client", label: "Mandant", type: "text", value: null };
  expect(projectFieldLabel(legacy, "en")).toBe("Client");
  expect(localizedProjectFields([legacy], "en")[0].labelSource).toBe("suggested");
  expect(projectFieldLabel({ ...legacy, id: "custom-client" }, "en")).toBe("Mandant");
  expect(projectFieldLabel({ ...legacy, label: "My client" }, "de")).toBe("My client");
  expect(projectFieldLabel({ ...legacy, labelSource: "custom" }, "en")).toBe("Mandant");
  expect(localizedProjectFields([{ ...legacy, labelSource: "custom" }], "en")[0].label).toBe("Mandant");
});

test("a saved selection keeps its choices and value in every language", () => {
  const saved: ProjectField = { id: "status", label: "Status", labelSource: "suggested", type: "select", options: ["Open", "Closed"], value: "Open" };
  expect(localizedProjectFields([saved], "de")[0]).toEqual({ ...saved, label: "Sachstand" });
});
