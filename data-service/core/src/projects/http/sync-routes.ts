// Project sync, second version: many files per request (the protocol is
// LegalWork's docs `sync-v2-protocol.md`; the platform's docs/project-sync.md).
//
//   POST …/sync/plan    which of these files need content, with links for all of it
//   POST …/sync/commit  put and delete many files in one transaction
//
// The same tables, objects and revision rules as the first version
// (file-routes.ts, blob-*-route.ts), which stays as it is: machines of either
// version share a project. Only the number of requests changes — two per
// batch of files instead of about six per file.

import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";

import { db } from "../../db/client.ts";
import { projectFileRemovals, projectFiles } from "../../db/schema.ts";
import { enforceIntakeRateLimit, IntakeError, type IntakeErrorCode, intakeErrorResponse, intakeJson } from "../../http/errors.ts";
import { parseOrThrow, readIntakeJson } from "../../http/request.ts";
import { resolveIntakeCaller } from "../../host/index.ts";
import type { ProjectCaller, SyncResourceKind } from "../access.ts";
import {
  type BlobRef,
  type ChunkUpload,
  dropUnreferenced,
  missingFor,
  nextFileSeq,
  PLAN_LINK_SECONDS,
  planChunkUploads,
  plannedFor,
  PROJECT_CHUNK_BYTES,
  PROJECT_MAX_FILE_BYTES,
  promoteStagedChunks,
  recordRemovals,
} from "../storage.ts";
import { attachedFor, dropUnreviewedDocuments, isReviewPath, pathKey, type ProjectRow, reviewedFor, Sha256Schema, toScope } from "../wire.ts";
import { CommitSchema, lockProject, projectFor, reviewSourcesOf, sameSources, serializeFile } from "./file-routes.ts";
import { normalizeResourcePath, resourceCarries } from "./resource-files.ts";

type RouteParams = { params: Promise<{ id: string }> };

export const SYNC_PROTOCOL = 2;
/** Files per plan, operations per commit. */
export const SYNC_BATCH_MAX = 500;
/** Upload links per plan: signing each is a call to storage's signer on Google Cloud. */
export const SYNC_PLAN_MAX_LINKS = 1024;
/** A batch's body: 500 entries with long paths and review sources fit. */
export const SYNC_MAX_BODY_BYTES = 1024 * 1024;
/** PUTs a machine should run at once. Advice; storage throttles beyond it. */
const UPLOAD_CONCURRENCY = 8;

const LIMITS = {
  maxFiles: SYNC_BATCH_MAX,
  maxLinks: SYNC_PLAN_MAX_LINKS,
  maxBodyBytes: SYNC_MAX_BODY_BYTES,
  chunkBytes: PROJECT_CHUNK_BYTES,
  maxFileBytes: PROJECT_MAX_FILE_BYTES,
  uploadConcurrency: UPLOAD_CONCURRENCY,
};

type Rejected = { status: "rejected"; code: IntakeErrorCode; message: string };
const rejected = (code: IntakeErrorCode, message: string): Rejected => ({ status: "rejected", code, message });

/** Everything that decides whether a project carries a path, read once per batch. */
type Carrying = { project: ProjectRow; reviewed: ReadonlySet<string>; attached: ReadonlySet<string> };

async function carryingOf(project: ProjectRow): Promise<Carrying> {
  const scope = toScope(project.scope);
  return { project, reviewed: await reviewedFor(project.id, scope), attached: await attachedFor(project.id, scope) };
}

/** The stored path, or why this entry is refused (as the first version's 400 and 403). */
function checkPath(carrying: Carrying, raw: string): { path: string } | Rejected {
  const path = normalizeResourcePath(raw, carrying.project.kind === "wiki" ? "wiki" : "project");
  if (path === null) return rejected("invalid_request", "invalid path");
  if (!resourceCarries(carrying.project, path, carrying.reviewed, carrying.attached)) {
    return rejected("forbidden", "this project does not sync that kind of file");
  }
  return { path };
}

async function batchCaller(req: Request): Promise<ProjectCaller> {
  const caller = await resolveIntakeCaller(req);
  enforceIntakeRateLimit(`${caller.orgId}:${caller.userId}`, "batch");
  return caller;
}

async function readBatch<T>(req: Request, schema: z.ZodType<T>): Promise<T> {
  return parseOrThrow(schema, await readIntakeJson(req, SYNC_MAX_BODY_BYTES), "batch");
}

// --- Plan ----------------------------------------------------------------------------------

const PlanEntrySchema = z.object({
  path: z.string().max(2048),
  sha256: Sha256Schema,
  size: z.number().int().min(0),
  ifMatch: Sha256Schema.nullable(),
  /** Per chunk, the CRC32C storage could check (base64). Accepted for later; not used yet. */
  chunks: z.array(z.object({ crc32c: z.string().regex(/^[A-Za-z0-9+/]{6}==$/) })).max(Math.ceil(PROJECT_MAX_FILE_BYTES / PROJECT_CHUNK_BYTES)).optional(),
});
const PlanSchema = z.object({ files: z.array(z.unknown()).max(SYNC_BATCH_MAX) });

type PlanAnswer =
  | { path: string; status: "same" }
  | { path: string; status: "conflict"; current: ReturnType<typeof serializeFile> | null }
  | { path: string; status: "upload"; chunks: (ChunkUpload & { method: "PUT"; headers: Record<string, string> })[] }
  | { path: string; status: "later" }
  | ({ path: string } & Rejected);

/**
 * For each file: already there (`same`), someone else wrote first
 * (`conflict`), or `upload` with links for every chunk the project lacks —
 * none when it has the content already (a rename, a copy, a resumed
 * upload). Advisory: the commit decides. An empty list answers with the
 * protocol and its limits, so a machine learns whether this server has it.
 */
async function handlePlan(req: Request, { params }: RouteParams, kind: SyncResourceKind) {
  try {
    const caller = await batchCaller(req);
    const project = await projectFor(caller, (await params).id, kind);
    const { files } = await readBatch(req, PlanSchema);
    const carrying = await carryingOf(project);

    const answers: (PlanAnswer | null)[] = [];
    const entries: { at: number; path: string; key: string; entry: z.infer<typeof PlanEntrySchema> }[] = [];
    files.forEach((raw, at) => {
      const parsed = PlanEntrySchema.safeParse(raw);
      const path = typeof raw === "object" && raw !== null && "path" in raw && typeof raw.path === "string" ? raw.path : "";
      if (!parsed.success) return void answers.push({ path, ...rejected("invalid_request", "invalid file") });
      if (parsed.data.size > PROJECT_MAX_FILE_BYTES) return void answers.push({ path, ...rejected("too_large", "larger than a project syncs") });
      const checked = checkPath(carrying, parsed.data.path);
      if ("status" in checked) return void answers.push({ path, ...checked });
      answers.push(null);
      entries.push({ at, path: checked.path, key: pathKey(checked.path), entry: parsed.data });
    });

    const keys = [...new Set(entries.map((entry) => entry.key))];
    const current = new Map(
      (keys.length === 0
        ? []
        : await db.select().from(projectFiles).where(and(eq(projectFiles.projectId, project.id), inArray(projectFiles.pathKey, keys)))
      ).map((row) => [row.pathKey, row]),
    );

    const needContent: { at: number; path: string; blob: BlobRef }[] = [];
    for (const { at, path, key, entry } of entries) {
      const file = current.get(key);
      if (file?.sha256 === entry.sha256 && file.path === path) answers[at] = { path, status: "same" };
      else if ((file?.sha256 ?? null) !== entry.ifMatch && file?.sha256 !== entry.sha256) {
        answers[at] = { path, status: "conflict", current: file ? serializeFile(file) : null };
      } else needContent.push({ at, path, blob: { sha256: entry.sha256, size: entry.size } });
    }

    const plan = await planChunkUploads(project.id, needContent.map((each) => each.blob), SYNC_PLAN_MAX_LINKS);
    for (const { at, path, blob } of needContent) {
      const chunks = plannedFor(plan, blob);
      answers[at] = chunks === "later"
        ? { path, status: "later" }
        : { path, status: "upload", chunks: chunks.map((chunk) => ({ ...chunk, method: "PUT", headers: { "content-length": String(chunk.size) } })) };
    }

    return intakeJson({
      protocol: SYNC_PROTOCOL,
      seq: project.fileSeq,
      linkExpiresAt: new Date(Date.now() + PLAN_LINK_SECONDS * 1000).toISOString(),
      limits: LIMITS,
      files: answers,
    });
  } catch (err) {
    return intakeErrorResponse(err);
  }
}

// --- Commit --------------------------------------------------------------------------------

const PutSchema = CommitSchema.extend({ op: z.literal("put") });
const DeleteSchema = z.object({ op: z.literal("delete"), path: z.string().max(2048), ifMatch: Sha256Schema });
const OperationSchema = z.discriminatedUnion("op", [PutSchema, DeleteSchema]);
const CommitBatchSchema = z.object({ operations: z.array(z.unknown()).min(1).max(SYNC_BATCH_MAX) });

type FileWire = ReturnType<typeof serializeFile>;
type CommitResult =
  | { path: string; status: "committed" | "unchanged"; file: FileWire }
  | { path: string; status: "deleted" }
  | { path: string; status: "changed"; current: FileWire | null }
  | { path: string; status: "incomplete"; missing: number[] }
  | ({ path: string } & Rejected);

/** The value an upsert would have written, for its update. */
const sqlExcluded = (column: string) => sql.raw(`excluded.${column}`);

type Put = Omit<z.infer<typeof PutSchema>, "reviewSources"> & { at: number; key: string; reviewSources: string[] | null };
type Delete = z.infer<typeof DeleteSchema> & { at: number; key: string };

/**
 * Put and delete up to 500 files at once. Chunks the machine staged are
 * counted first (instead of one confirm per chunk); then one transaction
 * decides every operation by the first version's rules, writes the accepted
 * ones and numbers each change. Every operation has its own answer; one
 * refused never stops the others. Sent again (an answer lost), the same
 * batch answers `unchanged` and `deleted`: nothing is written twice.
 */
async function handleCommit(req: Request, { params }: RouteParams, kind: SyncResourceKind) {
  try {
    const caller = await batchCaller(req);
    let project = await projectFor(caller, (await params).id, kind);
    const { operations } = await readBatch(req, CommitBatchSchema);
    let carrying = await carryingOf(project);

    const results: CommitResult[] = [];
    const seen = new Set<string>();
    const puts: Put[] = [];
    const deletes: Delete[] = [];
    operations.forEach((raw, at) => {
      const parsed = OperationSchema.safeParse(raw);
      const rawPath = typeof raw === "object" && raw !== null && "path" in raw && typeof raw.path === "string" ? raw.path : "";
      if (!parsed.success) return void results.push({ path: rawPath, ...rejected("invalid_request", "invalid operation") });
      const checked = checkPath(carrying, parsed.data.path);
      if ("status" in checked) return void results.push({ path: rawPath, ...checked });
      const key = pathKey(checked.path);
      if (seen.has(key)) return void results.push({ path: checked.path, ...rejected("duplicate", "this path is named twice in the batch") });
      seen.add(key);
      // Placeholder until decided below.
      results.push({ path: checked.path, ...rejected("invalid_request", "not decided") });
      if (parsed.data.op === "put") {
        const reviewSources = kind === "project" ? reviewSourcesOf(checked.path, parsed.data.reviewSources) : null;
        puts.push({ ...parsed.data, path: checked.path, at, key, reviewSources });
      } else deletes.push({ ...parsed.data, path: checked.path, at, key });
    });

    // What the machine staged since its plan counts now, all files at once.
    const missing = await promoteStagedChunks(project.id, puts.map((put) => ({ sha256: put.sha256, size: put.size })));
    const ready = puts.filter((put) => {
      const lacking = missingFor(missing, put);
      if (lacking.length > 0) results[put.at] = { path: put.path, status: "incomplete", missing: lacking };
      return lacking.length === 0;
    });

    const outcome = await db.transaction(async (tx) => {
      project = await lockProject(tx, project.id, caller, kind);
      // What the project carries may have changed while this request waited for the lock.
      carrying = await carryingOf(project);
      const scope = toScope(project.scope);
      const stillCarried = <T extends { at: number; path: string }>(ops: T[]) =>
        ops.filter((op) => {
          const checked = checkPath(carrying, op.path);
          if ("status" in checked) results[op.at] = { path: op.path, ...checked };
          return !("status" in checked);
        });
      const writable = stillCarried(ready), removable = stillCarried(deletes);
      const keys = [...writable, ...removable].map((op) => op.key);
      const current = new Map(
        (keys.length === 0
          ? []
          : await tx
              .select()
              .from(projectFiles)
              .where(and(eq(projectFiles.projectId, project.id), inArray(projectFiles.pathKey, keys)))
              .for("update")
        ).map((row) => [row.pathKey, row]),
      );

      let resetListing = false;
      const gone: (typeof projectFiles.$inferSelect)[] = [];
      for (const op of removable) {
        const file = current.get(op.key);
        if (!file) results[op.at] = { path: op.path, status: "deleted" };
        else if (file.sha256 !== op.ifMatch) results[op.at] = { path: op.path, status: "changed", current: serializeFile(file) };
        else {
          gone.push(file);
          results[op.at] = { path: op.path, status: "deleted" };
          if (scope.reviews && !scope.documents && (file.reviewSources?.length ?? 0) > 0) resetListing = true;
        }
      }
      const writes: Put[] = [];
      for (const op of writable) {
        const file = current.get(op.key);
        if (file?.sha256 === op.sha256 && file.path === op.path) results[op.at] = { path: op.path, status: "unchanged", file: serializeFile(file) };
        else if ((file?.sha256 ?? null) !== op.ifMatch && file?.sha256 !== op.sha256) {
          results[op.at] = { path: op.path, status: "changed", current: file ? serializeFile(file) : null };
        } else {
          writes.push(op);
          if (op.reviewSources !== null && scope.reviews && !scope.documents && !sameSources(op.reviewSources, file?.reviewSources ?? null)) resetListing = true;
        }
      }

      const changes = gone.length + writes.length;
      if (changes === 0) return { seq: project.fileSeq, previous: [] as string[], reviews: false };
      const last = await nextFileSeq(tx, project.id, changes, resetListing);
      const first = last - changes + 1;
      if (gone.length > 0) {
        await tx.delete(projectFiles).where(and(eq(projectFiles.projectId, project.id), inArray(projectFiles.pathKey, gone.map((file) => file.pathKey))));
        await recordRemovals(tx, project.id, gone, first + gone.length - 1);
      }
      if (writes.length > 0) {
        const now = new Date();
        const rows = await tx
          .insert(projectFiles)
          .values(writes.map((op, index) => ({
            projectId: project.id,
            pathKey: op.key,
            path: op.path,
            sha256: op.sha256,
            size: op.size,
            contentType: op.contentType,
            updatedByUserId: caller.userId,
            updatedAt: now,
            reviewSources: op.reviewSources,
            seq: first + gone.length + index,
          })))
          .onConflictDoUpdate({
            target: [projectFiles.projectId, projectFiles.pathKey],
            set: {
              path: sqlExcluded("path"),
              sha256: sqlExcluded("sha256"),
              size: sqlExcluded("size"),
              contentType: sqlExcluded("content_type"),
              updatedByUserId: sqlExcluded("updated_by_user_id"),
              updatedAt: sqlExcluded("updated_at"),
              reviewSources: sqlExcluded("review_sources"),
              seq: sqlExcluded("seq"),
            },
          })
          .returning();
        const byKey = new Map(rows.map((row) => [row.pathKey, row]));
        for (const op of writes) {
          const row = byKey.get(op.key);
          if (!row) throw new Error("a committed file was not written");
          results[op.at] = { path: op.path, status: "committed", file: serializeFile(row) };
        }
        // Written again: no longer gone.
        await tx
          .delete(projectFileRemovals)
          .where(and(eq(projectFileRemovals.projectId, project.id), inArray(projectFileRemovals.pathKey, writes.map((op) => op.key))));
      }
      const previous = [
        ...gone.map((file) => file.sha256),
        ...writes.flatMap((op) => {
          const file = current.get(op.key);
          return file && file.sha256 !== op.sha256 ? [file.sha256] : [];
        }),
      ];
      const reviews = [...gone.map((file) => file.path), ...writes.map((op) => op.path)].some(isReviewPath);
      return { seq: last, previous: [...new Set(previous)], reviews };
    });

    if (outcome.seq !== project.fileSeq || outcome.previous.length > 0) await dropUnreferenced(project.id, outcome.previous);
    // A review now reviewing other documents, or gone: those it dropped leave with it, unless shared otherwise.
    if (kind === "project" && outcome.reviews) await dropUnreviewedDocuments(project.id, toScope(project.scope));
    return intakeJson({ protocol: SYNC_PROTOCOL, seq: outcome.seq, results });
  } catch (err) {
    return intakeErrorResponse(err);
  }
}

export function createSyncHandlers(kind: SyncResourceKind) {
  return {
    plan: (req: Request, params: RouteParams) => handlePlan(req, params, kind),
    commit: (req: Request, params: RouteParams) => handleCommit(req, params, kind),
  };
}
