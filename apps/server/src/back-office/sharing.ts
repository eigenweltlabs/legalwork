// A record's sharing and a type's access rule, for the screens (docs/back-office.md, "Access").
import type { ServerConfig } from "../types.js";
import { ApiError } from "../errors.js";
import { ensureFreshPlatformToken } from "../eigenwelt-refresh.js";
import { intakeListMembers, intakeRequest, requireIntakeClient } from "../eigenwelt-intake.js";
import { taskStore } from "../task-store.js";
import { requireBackOfficePrincipal } from "./accounts.js";
import { timeMemberContactId, timeMemberUserId } from "./time-member-identity.js";
import type { BackOfficeStore } from "./store.js";
import {
  BACK_OFFICE_FOLLOW_DEPTH,
  BackOfficeAccessRuleApplyResultSchema,
  backOfficeMayShare,
  backOfficeAccessRule,
  backOfficeSharing,
  backOfficeRelationIds,
  type BackOfficeAccessEntry,
  type BackOfficeAccessRole,
  type BackOfficeAccessRule,
  type BackOfficeActor,
  type BackOfficeModel,
  type BackOfficeRecord,
} from "./schema.js";

type Named = BackOfficeAccessEntry & { name: string | null };

/**
 * The records these records link to that this user cannot read: shown as
 * Restricted, never by name. In a team directory this computer holds only what
 * the firm lets the user read, and records are archived, never deleted, so a
 * linked record missing here is one they may not see (or one that has not
 * arrived yet, until the next sync).
 */
export function restrictedLinks(store: BackOfficeStore, scope: string, actor: BackOfficeActor, records: readonly BackOfficeRecord[]) {
  const model = store.model(scope), here = new Set(records.map(record => record.id)), restricted = new Set<string>();
  for (const record of records) {
    const object = model.objects.find(item => item.id === record.objectId);
    for (const field of object?.fields ?? []) {
      if (field.type !== "relation" || !field.target || field.target.startsWith("@")) continue;
      for (const id of backOfficeRelationIds(record.values[field.id])) {
        if (here.has(id) || restricted.has(id)) continue;
        const target = store.raw(scope, id);
        if (!target || !store.canRead(scope, target, actor, model)) restricted.add(id);
      }
    }
  }
  return [...restricted];
}

/** A member's name, from their contact in People where this computer holds it. */
function memberName(store: BackOfficeStore, scope: string, actor: BackOfficeActor, model: BackOfficeModel, userId: string) {
  const contact = store.raw(scope, timeMemberContactId(scope, userId));
  return contact && timeMemberUserId(scope, contact) === userId && store.canRead(scope, contact, actor, model) && typeof contact.values.name === "string"
    ? contact.values.name : null;
}

/**
 * A record's sharing: its owner, its entries, whether it follows (and by which
 * relation, from its type's rule), its people through following (`followers`,
 * each with the records it has them through, named in `followed`), the caller's own role, whether
 * they may change the sharing (`canShare`), and a project's switches (`scope`, null until set). Only
 * records this computer holds count, so followers are those the caller can see.
 */
export function recordSharing(store: BackOfficeStore, scope: string, actor: BackOfficeActor, id: string) {
  const model = store.model(scope), record = store.raw(scope, id);
  const role = record ? store.role(scope, record, actor, model) : null;
  const object = record && model.objects.find(item => item.id === record.objectId);
  if (!record || !role || !object) throw new ApiError(404, "back_office_record", "The record is unavailable.");
  const named = (entry: BackOfficeAccessEntry): Named => ({ ...entry, name: entry.kind === "user" ? memberName(store, scope, actor, model, entry.id) : null });
  const lookup = store.accessLookup(scope);
  const followers = new Map<string, Named & { through: string[] }>();
  const linked = new Map<string, { id: string; objectId: string; name: string }>();
  const visit = (current: BackOfficeRecord, path: ReadonlySet<string>) => {
    const definition = model.objects.find(item => item.id === current.objectId);
    const follow = definition && backOfficeSharing(current).follows ? backOfficeAccessRule(definition).follow : undefined;
    if (!follow || path.size > BACK_OFFICE_FOLLOW_DEPTH) return;
    const followed = follow.objectId ? lookup.linking(follow.objectId, follow.fieldId, current.id)
      : [current.values[follow.fieldId]].flat().flatMap(target => typeof target === "string" ? lookup.record(target) ?? [] : []);
    for (const other of followed) {
      if (path.has(other.id) || !store.canRead(scope, other, actor, model)) continue;
      linked.set(other.id, { id: other.id, objectId: other.objectId, name: String(other.values.name ?? "") });
      const owner: BackOfficeAccessEntry = { kind: "user", id: other.ownerId, role: "manage" };
      for (const entry of [owner, ...backOfficeSharing(other).entries]) {
        const key = entry.kind === "firm" ? "firm" : `${entry.kind}:${entry.id}`, role: BackOfficeAccessRole = entry.role === "manage" ? "edit" : entry.role;
        const known = followers.get(key);
        if (!known) followers.set(key, { ...named({ ...entry, role }), through: [other.id] });
        else {
          if (!known.through.includes(other.id)) known.through.push(other.id);
          if (known.role === "view") known.role = role;
        }
      }
      visit(other, new Set(path).add(other.id));
    }
  };
  visit(record, new Set([record.id]));
  const sharing = backOfficeSharing(record);
  return {
    recordId: record.id, objectId: record.objectId, revision: record.revision, role, canShare: backOfficeMayShare(role, Boolean(actor.admin)),
    owner: { id: record.ownerId, name: memberName(store, scope, actor, model, record.ownerId) },
    entries: sharing.entries.map(named), follows: sharing.follows, scope: sharing.scope ?? null,
    follow: backOfficeAccessRule(object).follow ?? null, followers: [...followers.values()], followed: [...linked.values()],
  };
}

/** The firm's members, to share with: fetched when the firm can be reached, else as this computer last had them. */
export async function firmMembers(config: ServerConfig, scope: string, actor: BackOfficeActor) {
  if (scope === "local" || !actor.principalKey) return [];
  const store = await taskStore(config);
  try {
    await ensureFreshPlatformToken(config);
    const connection = await requireBackOfficePrincipal(config, actor.principalKey);
    if (connection.account?.orgId === scope) store.replaceMembers(scope, await intakeListMembers(requireIntakeClient(connection)));
  } catch {
    // Offline or refused: the list kept here still names the colleagues.
  }
  return store.listMembers(scope);
}

/**
 * A type's rule as it applies (`explicit`: set in the model, else today's default) and whether the caller may change it.
 * For matters also `createProjects`: whether a new matter gets a project.
 */
export function accessRuleState(store: BackOfficeStore, scope: string, actor: BackOfficeActor, objectId: string) {
  const model = store.model(scope), object = model.objects.find(item => item.id === objectId && !item.archived);
  if (!object) throw new ApiError(404, "back_office_object", "The object is unavailable.");
  return { objectId, revision: model.revision, rule: backOfficeAccessRule(object), explicit: Boolean(object.accessRule), canChange: scope === "local" || Boolean(actor.admin),
    ...(objectId === "matters" ? { createProjects: Boolean(object.createProjects) } : {}) };
}

/** The model with this type's rule, or (matters) whether a new one gets a project. */
export function modelWithAccessRule(model: BackOfficeModel, objectId: string, change: { rule?: BackOfficeAccessRule; createProjects?: boolean }): BackOfficeModel {
  if (!model.objects.some(item => item.id === objectId && !item.archived)) throw new ApiError(404, "back_office_object", "The object is unavailable.");
  return { ...model, objects: model.objects.map(item => item.id === objectId ? { ...item,
    ...(change.rule ? { accessRule: change.rule } : {}), ...(change.createProjects === undefined ? {} : { createProjects: change.createProjects }) } : item) };
}

/** "Apply to existing" at the firm, which holds the records the admin cannot read. */
export async function firmAccessRule(config: ServerConfig, actor: BackOfficeActor, body: { objectId: string; rule: BackOfficeAccessRule; apply: boolean }) {
  if (!actor.principalKey) throw new ApiError(403, "back_office_firm", "Sign in to your firm to open team records.");
  if (!actor.admin) throw new ApiError(403, "back_office_access_rule", "Only firm administrators can apply a rule to existing records.");
  await ensureFreshPlatformToken(config);
  const client = requireIntakeClient(await requireBackOfficePrincipal(config, actor.principalKey));
  try {
    return BackOfficeAccessRuleApplyResultSchema.parse(await intakeRequest(client, "POST", "/api/back-office/access-rule", body));
  } catch (error) {
    // A data service from before access rules has no such route.
    if (error instanceof ApiError && (error.status === 404 || error.details === 405))
      throw new ApiError(501, "back_office_access_rule_unavailable", "Your firm's data service cannot apply rules to existing records yet.");
    throw error;
  }
}
