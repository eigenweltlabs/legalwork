// The folders of LegalWork storage, as LegalWork reads them: each folder with
// the folder it is in, who has access with which role, and the caller's own
// role. Its loose files are its documents (projects/http, kind `folder`).

import type { ProjectCaller } from "../projects/access.ts";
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
