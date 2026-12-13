import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";

import { beforeConnectionRecords, writeOldConnection } from "../../../../../back-office/folder-connections.ts";
import { db } from "../../../../../db/client.ts";
import { folderFor, VIEWER } from "../../../../../dms/access.ts";
import { projectFolders } from "../../../../../db/schema.ts";
import { IntakeError } from "../../../../../http/errors.ts";
import { parseOrThrow, readIntakeJson, UuidSchema } from "../../../../../http/request.ts";
import { memberRoute } from "../../../../../http/route.ts";
import { RemoteFolderSchema } from "../../../../../projects/remote-config.ts";
import { projectFor, toConnection, touchProject } from "../../../../../projects/wire.ts";

export const dynamic = "force-dynamic";

const position = z.number().int().min(0).max(1000), name = z.string().trim().min(1).max(255);
const PutSchema = z.discriminatedUnion("kind", [
  // Its name is the Legal storage folder's own.
  z.object({ kind: z.literal("legal-storage"), position, name: name.optional(), folderId: UuidSchema }).strict(),
  z.object({ kind: z.literal("cloud"), position, name, remote: RemoteFolderSchema }).strict(),
]);

type Params = { id: string; connectionId: string };

/**
 * Share a folder with the project, or change where it is in the list (editors; a Legal storage folder they may open).
 * Once connections are records, the caller's write of its record (back-office/folder-connections.ts).
 */
export const PUT = memberRoute<Params>("write", async (caller, req, params) => {
  const project = await projectFor(caller, parseOrThrow(UuidSchema, params.id, "project id"), "editor");
  const id = parseOrThrow(UuidSchema, params.connectionId, "folder connection id");
  const input = parseOrThrow(PutSchema, await readIntakeJson(req), "folder connection");
  if (input.kind === "cloud" && input.remote.organizationId && input.remote.organizationId !== caller.orgId)
    throw new IntakeError(400, "invalid_request", "folder connections must belong to this firm");
  const values = {
    position: input.position, kind: input.kind,
    name: input.kind === "legal-storage" ? (await folderFor(caller, input.folderId, VIEWER)).chain[0].name : input.name,
    folderId: input.kind === "legal-storage" ? input.folderId : null, remote: input.kind === "cloud" ? input.remote : null,
    updatedAt: new Date(), deletedAt: null,
  };
  const before = await beforeConnectionRecords(caller.orgId, project.id, async () => {
    const [row] = await db.insert(projectFolders).values({ projectId: project.id, id, orgId: caller.orgId, addedBy: caller.userId, ...values })
      .onConflictDoUpdate({ target: [projectFolders.projectId, projectFolders.id], set: values }).returning();
    await touchProject(project.id);
    return { folder: toConnection(row) };
  });
  return before ?? { folder: await writeOldConnection(caller, project.id, id.toLowerCase(), {
    name: values.name, project: project.id, kind: input.kind === "cloud" ? "Cloud storage" : "Legal storage", position: input.position,
    ...(input.kind === "cloud" ? { remote: JSON.stringify(input.remote) } : { legalStorageFolder: input.folderId.toLowerCase() }), shared: true, connectionId: id.toLowerCase(),
  }) };
});

/** Stop sharing a folder with the project (editors). Gone already is fine. Once connections are records, its record is archived. */
export const DELETE = memberRoute<Params>("write", async (caller, _req, params) => {
  const project = await projectFor(caller, parseOrThrow(UuidSchema, params.id, "project id"), "editor");
  const id = parseOrThrow(UuidSchema, params.connectionId, "folder connection id");
  const before = await beforeConnectionRecords(caller.orgId, project.id, async () => {
    const now = new Date();
    const gone = await db.update(projectFolders).set({ deletedAt: now, updatedAt: now })
      .where(and(eq(projectFolders.projectId, project.id), eq(projectFolders.id, id), isNull(projectFolders.deletedAt))).returning({ id: projectFolders.id });
    if (gone.length > 0) await touchProject(project.id);
    return { ok: true };
  });
  if (!before) await writeOldConnection(caller, project.id, id.toLowerCase(), null);
  return { ok: true };
});
