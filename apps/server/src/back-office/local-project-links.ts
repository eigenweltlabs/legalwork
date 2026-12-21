import { ApiError } from "../errors.js";
import type { ProjectLink } from "../project-sync-store.js";
import { pendingLocalRecord, pendingLocalRows } from "./first-sync.js";
import {
  backOfficeRelationIds, backOfficeRoleAllows, builtInBackOfficeObject,
  type BackOfficeActor, type BackOfficeRecord,
} from "./schema.js";
import type { BackOfficeStore } from "./store.js";

const unavailable = () => new ApiError(409, "back_office_project_link", "This record or project changed. Reopen the record.");
const hasField = (store: BackOfficeStore, scope: string, field: string) =>
  (field === "matters" || field === "clients") && builtInBackOfficeObject(store.model(scope), "projects")?.fields.some(
    f => f.id === field && f.type === "relation" && f.multiple && f.target === field && f.visibility === "normal",
  );

/** The project service can identify the owner of an older project created before sign-in. */
export function ownedLocalProjects(links: readonly Pick<ProjectLink, "orgId" | "confirmed" | "state" | "role" | "ownerUserId" | "projectId">[], scope: string, actor: BackOfficeActor) {
  return new Set(links.filter(link => link.orgId === scope && link.confirmed && link.state === "active" &&
    link.role === "owner" && link.ownerUserId === actor.userId).map(link => link.projectId));
}

function localProjects(store: BackOfficeStore, scope: string, actor: BackOfficeActor, owned: ReadonlySet<string>, id?: string) {
  return pendingLocalRows(store, scope, actor, "projects", true, false, id, owned).map(project => {
    const assigned = store.db.get("SELECT principal FROM bo_first_sync WHERE id=?", [project.id]);
    const author = project.ownerId === "local" && (owned.has(project.id) || assigned?.principal === actor.principalKey)
      ? { ...actor, userId: "local" } : actor;
    return { project, author, editable: backOfficeRoleAllows(store.role("local", project, author), "edit") };
  });
}

/** Read the pending matter's own links. Firm project choices still use the ordinary paged project search. */
export function localProjectLinks(store: BackOfficeStore, scope: string, actor: BackOfficeActor, recordId: string, owned: ReadonlySet<string>) {
  const target = pendingLocalRecord(store, scope, actor, recordId);
  if (!target || !hasField(store, scope, target.objectId)) throw unavailable();
  const local = hasField(store, "local", target.objectId) ? localProjects(store, scope, actor, owned) : [];
  const title = (project: BackOfficeRecord) => ({ id: project.id, name: String(project.values.name ?? "") });
  const selected = local.filter(({ project }) => backOfficeRelationIds(project.values[target.objectId]).includes(target.id));
  const pending = store.db.all(
    "SELECT project_id,project_created_at FROM bo_first_sync_project_links WHERE principal=? AND scope=? AND record_id=? AND field_id=?",
    [actor.principalKey!, scope, target.id, target.objectId],
  ).flatMap(row => {
    const project = store.raw(scope, String(row.project_id));
    return project?.objectId === "projects" && !project.archivedAt && project.createdAt === row.project_created_at &&
      store.canRead(scope, project, actor) ? [title(project)] : [];
  });
  return {
    projects: [...selected.map(({ project }) => title(project)), ...pending],
    localProjects: local.filter(item => item.editable || selected.includes(item)).map(({ project }) => title(project)),
  };
}

function setLink(store: BackOfficeStore, scope: string, actor: BackOfficeActor, project: BackOfficeRecord, target: BackOfficeRecord, add: boolean) {
  const field = target.objectId;
  const ids = backOfficeRelationIds(project.values[field]);
  if (ids.includes(target.id) === add) return false;
  store.saveRecord(scope, actor, {
    id: project.id, objectId: "projects", revision: project.revision,
    values: { [field]: add ? [...ids, target.id] : ids.filter(id => id !== target.id) },
  });
  return true;
}

const removePending = (store: BackOfficeStore, principal: string, recordId: string, projectId: string) =>
  store.db.run("DELETE FROM bo_first_sync_project_links WHERE principal=? AND record_id=? AND project_id=?", [principal, recordId, projectId]);

/** Same-directory links live on the project. A firm project must never reference an unapproved local record. */
export function changeLocalProjectLink(store: BackOfficeStore, scope: string, actor: BackOfficeActor, owned: ReadonlySet<string>,
  input: { recordId: string; projectId: string; localProject: boolean; add: boolean; confirmedFollow: boolean }) {
  return store.transaction(() => {
    const target = pendingLocalRecord(store, scope, actor, input.recordId);
    if (!target || !actor.principalKey || !hasField(store, scope, target.objectId)) throw unavailable();
    if (!input.localProject && !input.add) {
      // Cancelling a private selection must still work if the project became read-only.
      removePending(store, actor.principalKey, target.id, input.projectId);
      return { confirmFollow: false };
    }
    const local = input.localProject ? localProjects(store, scope, actor, owned, input.projectId)[0] : undefined;
    const project = input.localProject ? local?.project : store.raw(scope, input.projectId);
    if (!project || project.archivedAt || project.objectId !== "projects") throw unavailable();
    if (input.localProject ? !local?.editable || !hasField(store, "local", target.objectId)
      : !backOfficeRoleAllows(store.role(scope, project, actor), "edit")) throw unavailable();
    const follows = target.objectId === "matters" && project.sharing?.follows === true;
    if (input.add && follows && !input.confirmedFollow) return { confirmFollow: true };
    if (local) {
      setLink(store, "local", local.author, project, target, input.add);
    } else {
      store.db.run(`INSERT OR REPLACE INTO bo_first_sync_project_links
        (principal,scope,record_id,project_id,field_id,project_created_at,confirmed_follow) VALUES(?,?,?,?,?,?,?)`,
        [actor.principalKey, scope, target.id, project.id, target.objectId, project.createdAt, Number(follows)]);
    }
    return { confirmFollow: false };
  }, { actor, action: "record.write" });
}

/** Only an acknowledgement for this account can release a link. Merge into the latest editable project exactly once. */
export function applyConfirmedProjectLinks(store: BackOfficeStore, scope: string, actor: BackOfficeActor) {
  const principal = actor.principalKey;
  if (!principal || scope === "local" || !actor.edit) return false;
  store.requireAccount(scope, actor);
  const links = store.db.all(`SELECT l.* FROM bo_first_sync_project_links l JOIN bo_first_sync s
    ON s.id=l.record_id AND s.principal=l.principal WHERE l.principal=? AND l.scope=? AND s.confirmed=1`, [principal, scope]);
  if (!links.length) return false;
  return store.transaction(() => {
    let changed = false;
    for (const link of links) {
      // After acknowledgement the normal project picker takes over. Never replay a stale
      // choice if access is later restored or a changed sharing rule is reversed.
      removePending(store, principal, String(link.record_id), String(link.project_id));
      const project = store.raw(scope, String(link.project_id)), target = store.raw(scope, String(link.record_id));
      if (!target || target.archivedAt || target.objectId !== link.field_id || !hasField(store, scope, target.objectId) ||
          !project || project.archivedAt || project.objectId !== "projects" || project.createdAt !== link.project_created_at ||
          !store.canRead(scope, target, actor) || !backOfficeRoleAllows(store.role(scope, project, actor), "edit")) continue;
      // Do not widen a project's audience if its sharing rule changed after the local selection.
      if (target.objectId === "matters" && project.sharing?.follows && !link.confirmed_follow) continue;
      try {
        if (setLink(store, scope, actor, project, target, true)) changed = true;
      } catch (error) {
        if (!(error instanceof ApiError && [400, 403, 404, 409].includes(error.status))) throw error;
      }
    }
    return changed;
  }, { actor, action: "record.write" });
}
