import { type SyncResourceKind } from "../access.ts";
import { normalizeResourcePath, resourceCarries } from "./resource-files.ts";
import { and, eq } from "drizzle-orm";

import { db } from "../../db/client.ts";
import { projectFiles } from "../../db/schema.ts";
import { chunkDownloadLinks } from "../storage.ts";
import {
  assertProjectSync,
  loadVisibleProject,
  pathKey,
  reviewedFor,
  attachedFor,
  toScope,
} from "../wire.ts";
import { enforceIntakeRateLimit, IntakeError, intakeErrorResponse, intakeJson } from "../../http/errors.ts";
import { resolveIntakeCaller } from "../../host/index.ts";
import { parseOrThrow, UuidSchema } from "../../http/request.ts";


type RouteParams = { params: Promise<{ id: string }> };

/**
 * Where one document's bytes are: download links for its chunks, in order,
 * valid for a few minutes. The machine fetches them straight from storage,
 * joins them, and checks the result against `sha256`.
 */
async function handleGET(req: Request, { params }: RouteParams, kind: SyncResourceKind) {
  try {
    const caller = await resolveIntakeCaller(req);
    enforceIntakeRateLimit(`${caller.orgId}:${caller.userId}`, "transfer");
    if (kind === "project") await assertProjectSync(caller);
    const id = parseOrThrow(UuidSchema, (await params).id, `${kind} id`);
    const project = await loadVisibleProject(caller, id, kind);
    if (project === null) throw new IntakeError(404, "not_found", `no such ${kind}`);
    const raw = new URL(req.url).searchParams.get("path");
    const path = raw === null ? null : normalizeResourcePath(raw, project.kind);
    if (path === null) throw new IntakeError(400, "invalid_request", "invalid path");

    const [file] = await db
      .select()
      .from(projectFiles)
      .where(and(eq(projectFiles.projectId, project.id), eq(projectFiles.pathKey, pathKey(path))))
      .limit(1);
    const scope = toScope(project.scope);
    if (!file || !resourceCarries(project, file.path, await reviewedFor(project.id, scope), await attachedFor(project.id, scope))) {
      throw new IntakeError(404, "not_found", "no such file");
    }
    const chunks = await chunkDownloadLinks(project.id, file.sha256, file.size);
    if (chunks === null) throw new Error(`project ${project.id}: stored content of ${file.sha256} is incomplete`);
    return intakeJson({ sha256: file.sha256, size: file.size, chunks });
  } catch (err) {
    return intakeErrorResponse(err);
  }
}

export function createContentHandlers(kind: SyncResourceKind) {
  return {
    GET: (req: Request, params: RouteParams) => handleGET(req, params, kind),
  };
}
