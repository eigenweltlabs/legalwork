import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";

import { db } from "../../../../../db/client.ts";
import { projectFolders } from "../../../../../db/schema.ts";
import { IntakeError } from "../../../../../http/errors.ts";
import { parseOrThrow, readIntakeJson, UuidSchema } from "../../../../../http/request.ts";
import { memberRoute } from "../../../../../http/route.ts";
import { RemoteFolderSchema } from "../../../../../projects/remote-config.ts";
import { projectFor, toConnection, touchProject } from "../../../../../projects/wire.ts";

export const dynamic = "force-dynamic";

const common = { position: z.number().int().min(0).max(1000), name: z.string().trim().min(1).max(255) };
const PutSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("legal-storage"), ...common, folderId: UuidSchema }).strict(),
  z.object({ kind: z.literal("cloud"), ...common, remote: RemoteFolderSchema }).strict(),
]);

type Params = { id: string; connectionId: string };

/** Share a folder with the project, or change where it is in the list (editors). */
export const PUT = memberRoute<Params>("write", async (caller, req, params) => {
  const project = await projectFor(caller, parseOrThrow(UuidSchema, params.id, "project id"), "editor");
  const id = parseOrThrow(UuidSchema, params.connectionId, "folder connection id");
  const input = parseOrThrow(PutSchema, await readIntakeJson(req), "folder connection");
  if (input.kind === "cloud" && input.remote.organizationId && input.remote.organizationId !== caller.orgId)
    throw new IntakeError(400, "invalid_request", "folder connections must belong to this firm");
  const values = {
    position: input.position, kind: input.kind, name: input.name,
    folderId: input.kind === "legal-storage" ? input.folderId : null, remote: input.kind === "cloud" ? input.remote : null,
    updatedAt: new Date(), deletedAt: null,
  };
  const [row] = await db.insert(projectFolders).values({ projectId: project.id, id, orgId: caller.orgId, addedBy: caller.userId, ...values })
    .onConflictDoUpdate({ target: [projectFolders.projectId, projectFolders.id], set: values }).returning();
  await touchProject(project.id);
  return { folder: toConnection(row) };
});

/** Stop sharing a folder with the project (editors). Gone already is fine. */
export const DELETE = memberRoute<Params>("write", async (caller, _req, params) => {
  const project = await projectFor(caller, parseOrThrow(UuidSchema, params.id, "project id"), "editor");
  const id = parseOrThrow(UuidSchema, params.connectionId, "folder connection id");
  const now = new Date();
  const gone = await db.update(projectFolders).set({ deletedAt: now, updatedAt: now })
    .where(and(eq(projectFolders.projectId, project.id), eq(projectFolders.id, id), isNull(projectFolders.deletedAt))).returning({ id: projectFolders.id });
  if (gone.length > 0) await touchProject(project.id);
  return { ok: true };
});
