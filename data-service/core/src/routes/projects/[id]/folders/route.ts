import { and, asc, eq, isNull } from "drizzle-orm";

import { oldProjectConnections } from "../../../../back-office/folder-connections.ts";
import { db } from "../../../../db/client.ts";
import { projectFolders } from "../../../../db/schema.ts";
import { parseOrThrow, UuidSchema } from "../../../../http/request.ts";
import { memberRoute } from "../../../../http/route.ts";
import { projectFor, toConnection } from "../../../../projects/wire.ts";

export const dynamic = "force-dynamic";

/** The folders the project shares with its people, in order: the first is its main folder. Once they are records, from those. */
export const GET = memberRoute<{ id: string }>("read", async (caller, _req, { id }) => {
  const project = await projectFor(caller, parseOrThrow(UuidSchema, id, "project id"), "viewer");
  const records = await oldProjectConnections(caller.orgId, project.id);
  if (records) return { folders: records };
  const rows = await db.select().from(projectFolders).where(and(eq(projectFolders.projectId, project.id), isNull(projectFolders.deletedAt)))
    .orderBy(asc(projectFolders.position), asc(projectFolders.id));
  return { folders: rows.map(toConnection) };
});
