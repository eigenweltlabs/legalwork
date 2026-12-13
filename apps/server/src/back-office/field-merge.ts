// Tasks and a project's items merge a change the firm refused field by field, not as a whole
// (docs/back-office.md, "Merging tasks"). Every other type keeps the whole-change rebase in store.ts.
import { createHash } from "node:crypto";
import { z } from "zod";
import { mergeText } from "../text-merge.js";
import { BACK_OFFICE_BODY_FIELDS, canonicalBackOfficeAudit, type BackOfficeChange, type BackOfficeRecord, type BackOfficeValue } from "./schema.js";

/** Types whose refused changes merge field by field. */
const FIELD_MERGED = ["tasks", "folderConnections", ...Object.keys(BACK_OFFICE_BODY_FIELDS)];
/** Their fields merged as text where both sides changed them. */
const MERGED_TEXT = ["name", "description"];

const digest = (value: BackOfficeValue | undefined) => createHash("sha256").update(canonicalBackOfficeAudit(value ?? null)).digest("hex");
const text = (value: BackOfficeValue | undefined) => (typeof value === "string" ? value : "");

const FieldBaseSchema = z.object({ values: z.record(z.string(), z.string()), archived: z.boolean(), text: z.record(z.string(), z.string()) });
type FieldBase = z.infer<typeof FieldBaseSchema>;
/** A task text both sides changed in the same words: the firm's is kept, mine and the base are reported. */
export type BackOfficeTextConflict = { recordId: string; fieldId: string; mine: string; theirs: string; base: string };

/** What a queued change of a task keeps of the record it was made on: a digest per changed field, the archive, the texts. */
export function fieldMergeBase(base: BackOfficeRecord, fields: string[]): { fieldBase?: FieldBase } {
  if (!FIELD_MERGED.includes(base.objectId)) return {};
  return { fieldBase: { values: Object.fromEntries(fields.map(id => [id, digest(base.values[id])])), archived: Boolean(base.archivedAt),
    text: Object.fromEntries(fields.filter(id => MERGED_TEXT.includes(id)).map(id => [id, text(base.values[id])])) } };
}

/** A queued change's field base, as fieldMergeBase stored it (none: not merged field by field). */
export function storedFieldBase(stored: unknown): FieldBase | undefined {
  return z.object({ fieldBase: FieldBaseSchema.optional() }).parse(stored).fieldBase;
}

/**
 * What is left of a refused change of a task against the firm's record now, field by field: a
 * field the firm left as it was stays mine; the title or description both changed merge as text,
 * and where they cannot, the firm's stays and the conflict is reported; a project item's body both
 * changed keeps the firm's (its computer merges the files: BACK_OFFICE_BODY_FIELDS); any other field both
 * changed goes to whoever wrote last, this change's time against the firm's `updatedAt` (it
 * approximates the time of each field's edit). A value the firm holds already is left out.
 * `archive`: whether the change still archives or restores.
 */
export function mergeFieldByField(change: BackOfficeChange, draft: BackOfficeRecord, base: FieldBase, remote: BackOfficeRecord) {
  const mineLater = Date.parse(draft.updatedAt) > Date.parse(remote.updatedAt);
  const values: Record<string, BackOfficeValue> = {}, conflicts: BackOfficeTextConflict[] = [];
  for (const id of change.changedFields ?? []) {
    const mine = draft.values[id] ?? null, theirs = remote.values[id];
    let value: BackOfficeValue | undefined;
    if (digest(theirs) === base.values[id]) value = mine;
    else if (BACK_OFFICE_BODY_FIELDS[draft.objectId]?.includes(id)) continue;
    else if (Object.hasOwn(base.text, id)) {
      const merged = mergeText(base.text[id], text(mine), text(theirs));
      if (merged === null) conflicts.push({ recordId: draft.id, fieldId: id, mine: text(mine), theirs: text(theirs), base: base.text[id] });
      else value = merged;
    } else if (mineLater) value = mine;
    if (value !== undefined && digest(value) !== digest(theirs)) values[id] = value;
  }
  const archive = Boolean(change.changedMetadata?.includes("archive")) && Boolean(draft.archivedAt) !== Boolean(remote.archivedAt) &&
    (Boolean(remote.archivedAt) === base.archived || mineLater);
  return { values, archive, conflicts };
}
