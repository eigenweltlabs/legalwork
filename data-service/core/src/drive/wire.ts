// The folders of Legal storage, as LegalWork reads them: each folder with
// the folder it is in, who has access with which role, and the caller's own
// role. Its loose files are its documents (projects/http, kind `folder`).

import { and, eq, isNull, or } from "drizzle-orm";

import { db } from "../db/client.ts";
import { projects } from "../db/schema.ts";
import { type ProjectCaller, projectVisible } from "../projects/access.ts";
import { sharingOf, type ProjectRow } from "../projects/wire.ts";

export async function serializeFolders(rows: ProjectRow[], caller: ProjectCaller) {
  const sharing = await sharingOf(rows, caller);
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    ownerUserId: row.ownerUserId,
    ...sharing(row),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  }));
}

/** A folder above something the caller sees, that they do not see themselves: its name and place only. */
export type LimitedFolder = { id: string; name: string; parentId: string | null };

/**
 * Limited access, as in SharePoint: the folders above every folder and
 * project the caller sees, that they do not see themselves, by name and
 * place only. With them, what is shared with someone sits where it is at
 * the firm, the same path for everyone; nothing else in them is theirs to
 * read. All of them, each time.
 */
export async function limitedFolders(caller: ProjectCaller): Promise<LimitedFolder[]> {
  const seen = await db.select({ id: projects.id, parentId: projects.parentId }).from(projects)
    .where(or(projectVisible(caller, "folder"), projectVisible(caller, "project")));
  const seenIds = new Set(seen.map((row) => row.id));
  const above = seen.filter((row) => row.parentId !== null && !seenIds.has(row.parentId));
  if (above.length === 0) return [];
  const folders = new Map((await db.select({ id: projects.id, name: projects.name, parentId: projects.parentId }).from(projects)
    .where(and(eq(projects.orgId, caller.orgId), eq(projects.kind, "folder"), isNull(projects.deletedAt))))
    .map((row) => [row.id, row]));
  const limited = new Map<string, LimitedFolder>();
  for (const row of above) {
    for (let id = row.parentId, depth = 0; id !== null && depth < 64 && !seenIds.has(id) && !limited.has(id); depth++) {
      const folder = folders.get(id);
      if (!folder) break;
      limited.set(id, folder);
      id = folder.parentId;
    }
  }
  return [...limited.values()];
}
