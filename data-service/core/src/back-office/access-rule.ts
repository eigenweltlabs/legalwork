import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import {
  BackOfficeAccessRuleApplySchema,
  BackOfficeModelSchema,
  backOfficeAccessRule,
  backOfficeNewSharing,
  backOfficeSentSharing,
  backOfficeSharing,
  canonicalBackOfficeAudit,
  sameBackOfficeSharing,
  withBackOfficeSharing,
} from "../contract/index.ts";
import { backOfficeModels, backOfficeOperations, backOfficeRecords } from "../db/schema.ts";
import { IntakeError } from "../http/errors.ts";
import { type DataCaller } from "../host/contract.ts";
import { parseDirectoryRecord } from "./permissions.ts";
import { withBackOfficeRevisions } from "./revision-history.ts";
import { trackAccess } from "./access-changes.ts";
import { directoryActor } from "./service.ts";
import { applyProjectSharing, touchFollowingProjects } from "../projects/record-sharing.ts";

/**
 * "Apply to existing" (docs/back-office.md, "Access"): a firm admin gives every
 * record of a type what its rule gives a new one, owners kept, or counts first.
 * Records the admin cannot read change too, so it runs here, not on a computer.
 * Each change is a signed revision with the admin as its actor; protocol 1
 * computers read the directory again (the access epoch), protocol 2 computers
 * get what changed for them (access-changes.ts).
 */
export async function applyAccessRule(caller: DataCaller, raw: unknown) {
  await directoryActor(caller);
  const input = BackOfficeAccessRuleApplySchema.parse(raw);
  if (caller.orgRole !== "org:admin")
    throw new IntakeError(403, "forbidden", "Only firm administrators may apply a rule to existing records.");
  return withBackOfficeRevisions(caller, "access.apply-rule", async (tx) => {
    const [root] = await tx.select().from(backOfficeModels).where(eq(backOfficeModels.orgId, caller.orgId)).for("update");
    const model = root && BackOfficeModelSchema.parse(root.model);
    const object = model && model.objects.find(item => item.id === input.objectId && !item.archived);
    if (!root || !object) throw new IntakeError(409, "conflict", "This record type is unavailable. Refresh the data model.");
    if (canonicalBackOfficeAudit(backOfficeAccessRule(object)) !== canonicalBackOfficeAudit(input.rule))
      throw new IntakeError(409, "conflict", "The rule changed. Review it and try again.");
    const sharing = backOfficeNewSharing(object);
    const rows = await tx.select({ data: backOfficeRecords.data }).from(backOfficeRecords)
      .where(and(eq(backOfficeRecords.orgId, caller.orgId), eq(backOfficeRecords.objectId, object.id)));
    // A project's switches stay (backOfficeSentSharing): the rule says who has it.
    const changed = rows.map(row => parseDirectoryRecord(row.data)).filter(record => !sameBackOfficeSharing(backOfficeSharing(record), backOfficeSentSharing(sharing, record.sharing)));
    const privateToOthers = changed.filter(record => record.ownerId !== caller.userId &&
      !backOfficeSharing(record).entries.some(entry => entry.kind === "firm")).length;
    if (!input.apply || !changed.length) return { changed: changed.length, privateToOthers, applied: input.apply };
    const access = trackAccess(tx, caller.orgId);
    await access.note(model, changed);
    let cursor = root.cursor;
    const updatedAt = new Date().toISOString();
    for (const record of changed) {
      cursor++;
      const { sharing: next, access, members } = withBackOfficeSharing(record, sharing), revision = record.revision + 1;
      // Only the sharing changes: the firm's own keys in the record (timesheet state) stay.
      await tx.update(backOfficeRecords).set({
        data: sql`${backOfficeRecords.data} || ${JSON.stringify({ sharing: next, access, members, revision, updatedAt })}::jsonb`, revision, seq: cursor,
      }).where(and(eq(backOfficeRecords.orgId, caller.orgId), eq(backOfficeRecords.id, record.id)));
      // A project the firm stores goes with its record.
      if (object.id === "projects") await applyProjectSharing(tx, caller.orgId, record.id, sharing);
    }
    await touchFollowingProjects(tx, caller.orgId, changed.map(record => record.id));
    await tx.insert(backOfficeOperations).values({ orgId: caller.orgId, id: randomUUID(), userId: caller.userId, hash: "access.apply-rule", result: { cursor, reauthorize: true } });
    await tx.update(backOfficeModels).set({ cursor }).where(eq(backOfficeModels.orgId, caller.orgId));
    await access.finish(model, cursor);
    return { changed: changed.length, privateToOthers, applied: true };
  });
}
