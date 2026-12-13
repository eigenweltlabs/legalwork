import { ApiError } from "../errors.js";
import type { ServerConfig } from "../types.js";
import { backOfficeAccess, backOfficeDirectoryIdentity } from "./access.js";
import { linkChangesSchema } from "./native-links.js";
import { backOfficeTaskLinkFields as taskLinkFields, type BackOfficeActor, type BackOfficeRecord, type BackOfficeValue } from "./schema.js";
import { backOfficeStore, type BackOfficeStore } from "./store.js";

// A task's links (docs/back-office.md, "Tasks and calendar entries") are its link fields (backOfficeTaskLinkFields).

const tasksObject = (store: BackOfficeStore, scope: string) => store.model(scope).objects.find(object => object.id === "tasks" && !object.archived);
const ids = (value: BackOfficeValue | undefined) => Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : [];

function readable(store: BackOfficeStore, scope: string, actor: BackOfficeActor, id: string) {
  const record = store.raw(scope, id);
  return record && !record.archivedAt && store.canRead(scope, record, actor) ? record : null;
}

/** The records a task links to that this actor may read. */
export function taskLinkIds(store: BackOfficeStore, scope: string, actor: BackOfficeActor, task: BackOfficeRecord): string[] {
  return [...new Set(taskLinkFields(tasksObject(store, scope)).flatMap(field => ids(task.values[field.id])))]
    .filter(id => readable(store, scope, actor, id));
}

/**
 * The link fields that change when these records are added and removed: an added record goes
 * into the first field for its type. A record of a type without such a field is refused
 * (`strict`) or left out.
 */
export function taskLinkValues(store: BackOfficeStore, scope: string, actor: BackOfficeActor, values: BackOfficeRecord["values"], add: string[], remove: string[], strict = true) {
  const fields = taskLinkFields(tasksObject(store, scope));
  const next = new Map(fields.map(field => [field.id, ids(values[field.id]).filter(id => !remove.includes(id))]));
  for (const id of add) {
    const target = readable(store, scope, actor, id);
    const field = target && fields.find(item => item.target === target.objectId);
    if (!target && strict) throw new ApiError(404, "native_link_missing", "This record is unavailable.");
    if (target && !field && strict)
      throw new ApiError(400, "task_link_type", "Tasks cannot be linked to this type of record. A firm can allow it by adding a field to Tasks in Back Office > Data model.");
    const list = field && next.get(field.id);
    if (list && !list.includes(id)) list.push(id);
  }
  return Object.fromEntries([...next].filter(([id, list]) => JSON.stringify(list) !== JSON.stringify(ids(values[id]))));
}

/** The tasks that link to a record, from the record index, as this actor may read them. */
export function taskBacklinks(store: BackOfficeStore, scope: string, actor: BackOfficeActor, targetId: string): BackOfficeRecord[] {
  const fields = taskLinkFields(tasksObject(store, scope)).map(field => field.id);
  if (!fields.length) return [];
  return store.db.all(`SELECT DISTINCT r.record_id FROM bo_record_relations r JOIN bo_record_index i ON i.scope=r.scope AND i.record_id=r.record_id
    WHERE r.scope=? AND r.target_id=? AND r.field_id IN (SELECT value FROM json_each(?)) AND i.object_id='tasks' AND i.archived_at IS NULL ORDER BY i.name, r.record_id`,
  [scope, targetId, JSON.stringify(fields)]).flatMap(row => readable(store, scope, actor, String(row.record_id)) ?? []);
}

/**
 * "Link records" of a new task (the create route's `backOfficeLinks`): the values of its link
 * fields, for the account the form was opened with, in the task directory `scope`.
 */
export async function taskFormLinks(config: ServerConfig, raw: unknown, scope: string): Promise<Record<string, string[]>> {
  if (raw === undefined) return {};
  const changes = linkChangesSchema.parse(raw);
  const access = await backOfficeAccess(config);
  const store = await backOfficeStore(config);
  if (access.scope !== scope || changes.directoryId !== await backOfficeDirectoryIdentity(config, scope, store) || changes.userId !== access.actor.userId)
    throw new ApiError(409, "native_link_account", "The account changed.");
  return taskLinkValues(store, scope, access.actor, {}, changes.add, []);
}
