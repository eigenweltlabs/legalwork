import type { Database } from "bun:sqlite";
import { BackOfficeObjectSchema, BackOfficeRecordSchema, defaultBackOfficeModel, type BackOfficeRecord } from "./schema.js";

/** The user's own type under `id`, as the assistant's model tool made it: fields of theirs, one with the id of a built-in field. */
export const ownBackOfficeType = (id: string, plural: string) => BackOfficeObjectSchema.parse({ id, label: plural, plural,
  fields: [{ id: "name", label: "Name", type: "text", required: true }, { id: "court", label: "Gericht", type: "text" }, { id: "project", label: "Vorgang", type: "text" }] });

/**
 * This computer's directory as an older build left it in a runtime database not yet opened: the model at
 * `template` with the user's own type under `id`, and one record of it. Returns the record.
 */
export function writeOwnTypeDirectory(db: Database, template: number, id: string, values: Record<string, string> = {}): BackOfficeRecord {
  const shipped = defaultBackOfficeModel(template), at = new Date(0).toISOString();
  const record = BackOfficeRecordSchema.parse({ id: crypto.randomUUID(), objectId: id, values: { name: "Meine Liste", court: "LG Köln", ...values }, revision: 1,
    schemaRevision: shipped.revision, ownerId: "local", createdAt: at, updatedAt: at, archivedAt: null });
  db.exec("CREATE TABLE IF NOT EXISTS bo_models (scope TEXT PRIMARY KEY, data TEXT NOT NULL)");
  db.exec("CREATE TABLE IF NOT EXISTS bo_records (scope TEXT NOT NULL, id TEXT NOT NULL, object_id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(scope,id))");
  db.run("INSERT INTO bo_models VALUES('local',?)", [JSON.stringify({ ...shipped, objects: [...shipped.objects, ownBackOfficeType(id, "Mine")] })]);
  db.run("INSERT INTO bo_records VALUES('local',?,?,?)", [record.id, id, JSON.stringify(record)]);
  return record;
}
