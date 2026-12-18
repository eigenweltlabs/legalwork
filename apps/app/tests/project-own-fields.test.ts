import { expect, test } from "bun:test";
import { defaultBackOfficeModel, type BackOfficeField } from "@legalwork/types/back-office";
import { projectOwnFields, type ProjectField } from "@legalwork/types/workspace";

const reference = (id: string, objectId: string, directoryId = "local:here"): ProjectField =>
  ({ id, label: id, type: "backoffice", objectId, multiple: true, value: { directoryId, recordIds: [crypto.randomUUID()] } });
const projects = defaultBackOfficeModel().objects.find(object => object.id === "projects")?.fields ?? [];
const subject: BackOfficeField = { id: "subject", label: "Subject", type: "text", protected: false, required: false, multiple: false, options: [], visibility: "normal" };

test("the project's own fields are what its record does not hold", () => {
  const matter = reference("matter", "matters"), client = reference("client", "clients"), court = reference("court", "companies");
  const second = reference("second_matter", "matters", "local:elsewhere");
  const own: ProjectField = { id: crypto.randomUUID(), label: "Gegner-Az.", labelSource: "custom", type: "text", value: "GZ 1" };
  const held: ProjectField = { id: "subject", label: "Subject", type: "text", value: "Kündigung" };
  const notHeld: ProjectField = { id: "subject", label: "Subject", type: "number", value: 3 };
  // Matters and Clients are the record's; the first of each only.
  expect(projectOwnFields([matter, client, second, court, own], projects)).toEqual([second, court, own]);
  // A field the firm added to the type holds the detail of its id, if it takes it as it is.
  expect(projectOwnFields([held, own], [...projects, subject])).toEqual([own]);
  expect(projectOwnFields([notHeld], [...projects, subject])).toEqual([notHeld]);
  expect(projectOwnFields([held], [...projects, { ...subject, visibility: "finance" }])).toEqual([held]);
  expect(projectOwnFields([held], projects)).toEqual([held]);
});
