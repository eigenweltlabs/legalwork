import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import {
  BackOfficeRecordSchema,
  defaultBackOfficeModel,
  type BackOfficeActor,
} from "../contract/index.ts";
import { directorySnapshotRecords } from "./permissions.ts";
const actor: BackOfficeActor = {
  userId: "lawyer",
  edit: true,
  model: false,
  finance: false,
};
function record(objectId: string, values = {}, ownerId = "lawyer") {
  const now = new Date().toISOString();
  return BackOfficeRecordSchema.parse({
    id: randomUUID(),
    objectId,
    values: { name: objectId, ...values },
    ownerId,
    revision: 1,
    schemaRevision: 1,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
  });
}
describe("Back Office permission-filtered team snapshots", () => {
  it("sharing one project never reveals the other projects on the same matter", () => {
    const matter = record("matters"),
      a = record("projectLinks", { projectId: "project-a", matter: matter.id }),
      b = record("projectLinks", { projectId: "project-b", matter: matter.id });
    const visible = directorySnapshotRecords(
      defaultBackOfficeModel(),
      [matter, a, b],
      actor,
      new Set(["project-a"]),
    );
    expect(visible.map((row) => row.id)).toEqual([matter.id, a.id]);
    expect(a.values.projectId).toBe("project-a");
    expect(b.values.projectId).toBe("project-b");
  });
  it("redacts rates from authors and private notes from billing reviewers", () => {
    const time = record("timeEntries", {
      privateNote: "Strategy",
      billingNarrative: "Review",
      hourlyRate: { amountMinor: 30000, currency: "EUR" },
    });
    const own = directorySnapshotRecords(
      defaultBackOfficeModel(),
      [time],
      actor,
      new Set(),
    )[0];
    expect(own.values.privateNote).toBe("Strategy");
    expect(own.values.hourlyRate).toBeUndefined();
    const reviewer = directorySnapshotRecords(
      defaultBackOfficeModel(),
      [time],
      { ...actor, userId: "partner", finance: true },
      new Set(),
    )[0];
    expect(reviewer.values.privateNote).toBeUndefined();
    expect(reviewer.values.hourlyRate).toEqual({
      amountMinor: 30000,
      currency: "EUR",
    });
  });
  it("keeps restricted matters and dependent billing records out of snapshots", () => {
    const matter = {
      ...record("matters", {}, "other"),
      access: "members",
      members: [],
    };
    const parsed = BackOfficeRecordSchema.parse(matter),
      time = record("timeEntries", { matter: parsed.id });
    expect(
      directorySnapshotRecords(
        defaultBackOfficeModel(),
        [parsed, time],
        { ...actor, finance: true },
        new Set(),
      ),
    ).toEqual([]);
  });
  it("removes a project link immediately when project access is revoked", () => {
    const matter = record("matters"),
      link = record("projectLinks", {
        projectId: "project-a",
        matter: matter.id,
      });
    expect(
      directorySnapshotRecords(
        defaultBackOfficeModel(),
        [matter, link],
        actor,
        new Set(),
      ).map((row) => row.id),
    ).toEqual([matter.id]);
  });
});
