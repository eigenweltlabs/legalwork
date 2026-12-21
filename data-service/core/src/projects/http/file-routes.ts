import { type SyncResourceKind, projectVisible, requireRole } from "../access.ts";
import { normalizeResourcePath, resourceCarries } from "./resource-files.ts";
import { and, asc, eq, gt } from "drizzle-orm";
import { z } from "zod";

import { db, type Tx } from "../../db/client.ts";
import { projectFileRemovals, projectFiles, projects } from "../../db/schema.ts";
import { dropUnreferenced, missingChunks, nextFileSeq, PROJECT_MAX_FILE_BYTES, recordRemovals } from "../storage.ts";
import type { ProjectCaller } from "../access.ts";
import {
  assertProjectSync,
  dropUnreviewedDocuments,
  isReviewPath,
  loadVisibleProject,
  normalizeProjectPath,
  pathKey,
  type ProjectRow,
  reviewedFor,
  attachedFor,
  Sha256Schema,
  toScope,
} from "../wire.ts";
import { enforceIntakeRateLimit, IntakeError, intakeErrorResponse, intakeJson } from "../../http/errors.ts";
import { type DataCaller, resolveIntakeCaller } from "../../host/index.ts";
import { parseOrThrow, readIntakeJson, UuidSchema } from "../../http/request.ts";


type RouteParams = { params: Promise<{ id: string }> };

const PAGE_SIZE = 1000;

type ProjectFileRow = typeof projectFiles.$inferSelect;

export function serializeFile(row: ProjectFileRow) {
  return {
    path: row.path,
    sha256: row.sha256,
    size: row.size,
    contentType: row.contentType,
    updatedByUserId: row.updatedByUserId,
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** The project, visible to the caller — and the path, within what it syncs. */
export async function projectFor(caller: DataCaller, rawId: string, kind: SyncResourceKind): Promise<ProjectRow> {
  if (kind === "project") await assertProjectSync(caller);
  const id = parseOrThrow(UuidSchema, rawId, `${kind} id`);
  const project = await loadVisibleProject(caller, id, kind);
  if (project === null) throw new IntakeError(404, "not_found", `no such ${kind}`);
  return project;
}

async function pathIn(project: ProjectRow, raw: unknown): Promise<string> {
  const path = typeof raw === "string" ? normalizeResourcePath(raw, project.kind) : null;
  if (path === null) throw new IntakeError(400, "invalid_request", "invalid path");
  const scope = toScope(project.scope);
  if (!resourceCarries(project, path, await reviewedFor(project.id, scope), await attachedFor(project.id, scope))) {
    throw new IntakeError(403, "forbidden", "this project does not sync that kind of file");
  }
  return path;
}

/**
 * Every document of the project as it stands now, by path, a page at a time,
 * with `seq`: the number of the project's last file change. A machine keeps
 * the listing, and after that only asks what changed since (`?since=`): the
 * documents written since, and those removed (`removed`), in the order they
 * changed, a page at a time (`more`). `reset` asks for the whole listing
 * again: what the project carries changed since then.
 */
async function handleGET(req: Request, { params }: RouteParams, kind: SyncResourceKind) {
  try {
    const caller = await resolveIntakeCaller(req);
    enforceIntakeRateLimit(`${caller.orgId}:${caller.userId}`, "transfer");
    const project = await projectFor(caller, (await params).id, kind);
    const search = new URL(req.url).searchParams;
    const scope = toScope(project.scope);
    const reviewed = await reviewedFor(project.id, scope), attached = await attachedFor(project.id, scope);
    const since = search.get("since");
    if (since !== null) {
      const from = parseOrThrow(z.coerce.number().int().min(0), since, "since");
      return intakeJson(await changesSince(project, from, (path) => resourceCarries(project, path, reviewed, attached)));
    }
    const cursor = search.get("cursor");
    const rows = await db
      .select()
      .from(projectFiles)
      .where(and(eq(projectFiles.projectId, project.id), cursor ? gt(projectFiles.pathKey, cursor) : undefined))
      .orderBy(asc(projectFiles.pathKey))
      .limit(PAGE_SIZE + 1);
    const page = rows.slice(0, PAGE_SIZE);
    return intakeJson({
      files: page.filter((row) => resourceCarries(project, row.path, reviewed, attached)).map(serializeFile),
      nextCursor: rows.length > PAGE_SIZE ? (page[page.length - 1]?.pathKey ?? null) : null,
      // Read with the project, before the files: a write in between shows up again next time, never not at all.
      seq: project.fileSeq,
    });
  } catch (err) {
    return intakeErrorResponse(err);
  }
}

async function changesSince(project: ProjectRow, from: number, carries: (path: string) => boolean) {
  if (from < project.listingResetSeq || from > project.fileSeq) {
    return { reset: true, files: [], removed: [], seq: project.fileSeq, more: false };
  }
  const [written, removed] = await Promise.all([
    db
      .select()
      .from(projectFiles)
      .where(and(eq(projectFiles.projectId, project.id), gt(projectFiles.seq, from)))
      .orderBy(asc(projectFiles.seq))
      .limit(PAGE_SIZE + 1),
    db
      .select()
      .from(projectFileRemovals)
      .where(and(eq(projectFileRemovals.projectId, project.id), gt(projectFileRemovals.seq, from)))
      .orderBy(asc(projectFileRemovals.seq))
      .limit(PAGE_SIZE + 1),
  ]);
  // Every change has its own number: a page may end anywhere between two.
  const changes = [
    ...written.map((file) => ({ seq: file.seq, file, removed: null })),
    ...removed.map((row) => ({ seq: row.seq, file: null, removed: row.path })),
  ].sort((a, b) => a.seq - b.seq);
  const page = changes.slice(0, PAGE_SIZE);
  const more = changes.length > PAGE_SIZE;
  return {
    reset: false,
    files: page.flatMap((change) => (change.file && carries(change.file.path) ? [serializeFile(change.file)] : [])),
    removed: page.flatMap((change) => (change.removed !== null && carries(change.removed) ? [{ path: change.removed }] : [])),
    seq: more ? (page[page.length - 1]?.seq ?? from) : Math.max(project.fileSeq, page[page.length - 1]?.seq ?? from),
    more,
  };
}

/** The project's row, locked: every write of its files takes it first, so their numbers follow the order of commits. */
export async function lockProject(tx: Tx, projectId: string, caller: ProjectCaller, kind: SyncResourceKind): Promise<ProjectRow> {
  await tx.select({ id: projects.id }).from(projects).where(eq(projects.id, projectId)).for("update");
  // A separate statement after the lock sees any audience/scope change that
  // committed while this request was queued. This applies to projects too.
  const [visible] = await tx.select().from(projects).where(and(eq(projects.id, projectId), projectVisible(caller, kind)));
  if (!visible) throw new IntakeError(404, "not_found", `no such ${kind}`);
  // Viewers read; only editors and managers write.
  await requireRole(caller, projectId, "editor", `this ${kind}`);
  return visible;
}

/** With only reviews carrying documents, a review naming others changes what the project carries. */
export function sameSources(a: string[] | null, b: string[] | null): boolean {
  return JSON.stringify([...(a ?? [])].sort()) === JSON.stringify([...(b ?? [])].sort());
}

/** As many documents as one review holds (LegalWork's limit). */
const REVIEW_MAX_DOCUMENTS = 100;

export const CommitSchema = z.object({
  path: z.string().max(2048),
  sha256: Sha256Schema,
  size: z.number().int().min(0).max(PROJECT_MAX_FILE_BYTES),
  contentType: z.string().min(1).max(255),
  /**
   * The version this write replaces: its sha256, or null for "there is no
   * such file yet". Anything else there now means someone else wrote first,
   * and the write is refused as a conflict for the machine to settle.
   */
  ifMatch: Sha256Schema.nullable(),
  /** A Tabular Review names the documents it reviews: with only reviews shared, the project carries those. */
  reviewSources: z.array(z.string().max(2048)).max(REVIEW_MAX_DOCUMENTS).optional(),
});

/** A review's documents as path keys; paths that could name no document are left out. */
export function reviewSourcesOf(path: string, sources: string[] | undefined): string[] | null {
  if (!isReviewPath(path)) return null;
  return [...new Set((sources ?? []).flatMap((source) => {
    const normalized = normalizeProjectPath(source);
    return normalized === null ? [] : [pathKey(normalized)];
  }))];
}

/**
 * Put one document in place, from chunks uploaded and confirmed before
 * (…/blobs/:sha). Chunks still missing are named in the refusal, so an
 * interrupted upload resumes where it stopped. The same write again (a retry
 * whose answer was lost) is recognised by its content and accepted.
 */
async function handlePOST(req: Request, { params }: RouteParams, kind: SyncResourceKind) {
  try {
    const caller = await resolveIntakeCaller(req);
    enforceIntakeRateLimit(`${caller.orgId}:${caller.userId}`, "transfer");
    let project = await projectFor(caller, (await params).id, kind);
    const body = parseOrThrow(CommitSchema, await readIntakeJson(req), "file");
    const path = await pathIn(project, body.path);
    const key = pathKey(path);
    const reviewSources = kind === "project" ? reviewSourcesOf(path, body.reviewSources) : null;

    const missing = await missingChunks(project.id, body.sha256, body.size);
    if (missing.length > 0) {
      throw new IntakeError(409, "conflict", "upload the missing chunks first", { reason: "incomplete", missing });
    }

    const replaced = await db.transaction(async (tx) => {
      project = await lockProject(tx, project.id, caller, kind);
      await pathIn(project, path);
      const scope = toScope(project.scope);
      const [current] = await tx
        .select()
        .from(projectFiles)
        .where(and(eq(projectFiles.projectId, project.id), eq(projectFiles.pathKey, key)))
        .for("update");
      if (current?.sha256 === body.sha256 && current.path === path) return { file: current, previous: null, same: true };
      const expected = current?.sha256 ?? null;
      if (expected !== body.ifMatch && current?.sha256 !== body.sha256) {
        throw new IntakeError(409, "conflict", "the file changed since it was read", {
          reason: "changed",
          current: current ? serializeFile(current) : null,
        });
      }
      const now = new Date();
      const carriesOthers = reviewSources !== null && scope.reviews && !scope.documents && !sameSources(reviewSources, current?.reviewSources ?? null);
      const seq = await nextFileSeq(tx, project.id, 1, carriesOthers);
      const values = {
        path,
        sha256: body.sha256,
        size: body.size,
        contentType: body.contentType,
        updatedByUserId: caller.userId,
        updatedAt: now,
        reviewSources,
        seq,
      };
      const [file] = current
        ? await tx
            .update(projectFiles)
            .set(values)
            .where(and(eq(projectFiles.projectId, project.id), eq(projectFiles.pathKey, key)))
            .returning()
        : await tx
            .insert(projectFiles)
            .values({ projectId: project.id, pathKey: key, ...values })
            .returning();
      // Written again: no longer gone.
      await tx.delete(projectFileRemovals).where(and(eq(projectFileRemovals.projectId, project.id), eq(projectFileRemovals.pathKey, key)));
      return { file, previous: current?.sha256 ?? null, same: false };
    });

    await dropUnreferenced(project.id, replaced.previous === null ? [] : [replaced.previous]);
    // A review now reviewing other documents: those it dropped leave with it, unless shared otherwise.
    if (reviewSources !== null && !replaced.same) await dropUnreviewedDocuments(project.id, toScope(project.scope));
    return intakeJson({ file: serializeFile(replaced.file) });
  } catch (err) {
    return intakeErrorResponse(err);
  }
}

/**
 * Remove one document — only the version the machine last saw (`ifMatch`):
 * a colleague's newer edit must never be deleted by an older delete.
 * Already gone is fine: a retried delete must not fail.
 */
async function handleDELETE(req: Request, { params }: RouteParams, kind: SyncResourceKind) {
  try {
    const caller = await resolveIntakeCaller(req);
    enforceIntakeRateLimit(`${caller.orgId}:${caller.userId}`, "transfer");
    let project = await projectFor(caller, (await params).id, kind);
    const search = new URL(req.url).searchParams;
    const path = await pathIn(project, search.get("path"));
    const ifMatch = parseOrThrow(Sha256Schema, search.get("ifMatch"), "ifMatch");

    const removed = await db.transaction(async (tx) => {
      project = await lockProject(tx, project.id, caller, kind);
      await pathIn(project, path);
      const scope = toScope(project.scope);
      const [current] = await tx
        .select()
        .from(projectFiles)
        .where(and(eq(projectFiles.projectId, project.id), eq(projectFiles.pathKey, pathKey(path))))
        .for("update");
      if (!current) return null;
      if (current.sha256 !== ifMatch) {
        throw new IntakeError(409, "conflict", "the file changed since it was read", {
          reason: "changed",
          current: serializeFile(current),
        });
      }
      await tx
        .delete(projectFiles)
        .where(and(eq(projectFiles.projectId, project.id), eq(projectFiles.pathKey, current.pathKey)));
      const carriesOthers = scope.reviews && !scope.documents && (current.reviewSources?.length ?? 0) > 0;
      await recordRemovals(tx, project.id, [current], await nextFileSeq(tx, project.id, 1, carriesOthers));
      return current.sha256;
    });
    if (removed !== null) await dropUnreferenced(project.id, [removed]);
    if (removed !== null && isReviewPath(path)) await dropUnreviewedDocuments(project.id, toScope(project.scope));
    return intakeJson({ ok: true });
  } catch (err) {
    return intakeErrorResponse(err);
  }
}

export function createFilesHandlers(kind: SyncResourceKind) {
  return {
    GET: (req: Request, params: RouteParams) => handleGET(req, params, kind),
    POST: (req: Request, params: RouteParams) => handlePOST(req, params, kind),
    DELETE: (req: Request, params: RouteParams) => handleDELETE(req, params, kind),
  };
}
