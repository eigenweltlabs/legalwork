// A project's notes and Tabular Reviews at the firm, one row each, synced by
// change number as its files are: `GET ?since=` answers what changed after
// it, deleted ones as tombstones. A write names the content it replaces by
// its sha256 (`ifSha256`); without one it only creates. Once the firm's model has
// notes (template 12) they travel as Back Office records instead (refuseOldItemSync).

import { createHash } from "node:crypto";
import { and, asc, eq, gt, isNull, lte, sql } from "drizzle-orm";
import { z } from "zod";

import { db, type Tx } from "../../../../db/client.ts";
import { backOfficeModels, projectItems, projects } from "../../../../db/schema.ts";
import { BackOfficeModelSchema } from "../../../../contract/index.ts";
import { IntakeError, intakeJson } from "../../../../http/errors.ts";
import { parseOrThrow, readIntakeJson, UuidSchema } from "../../../../http/request.ts";
import { memberRoute } from "../../../../http/route.ts";
import { projectFor, Sha256Schema } from "../../../../projects/wire.ts";

export const dynamic = "force-dynamic";

const PAGE_SIZE = 500;
/** A page stops before its bodies pass this, after its first item. */
const PAGE_BYTES = 8 * 1024 * 1024;
/** Reviews run well past the usual 64 KiB. */
const ITEMS_MAX_JSON_BYTES = 16 * 1024 * 1024;
const KindSchema = z.enum(["note", "review"]);
/** A note: one Markdown file name. */
const NOTE_KEY = /^(?!\.)[^/\\\x00-\x1f\x7f]{1,252}\.md$/;
/** A review (`<uuid>.json`) or the snapshot of one of its earlier runs (`history/<uuid>-<uuid>.json`). */
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const REVIEW_KEY = new RegExp(`^(?:${UUID}|history/${UUID}-${UUID})\\.json$`);

type ItemRow = typeof projectItems.$inferSelect;

const toItem = (row: ItemRow) => ({
  kind: row.kind, key: row.key, body: row.body, sha256: row.sha256, seq: row.seq,
  updatedByUserId: row.updatedBy, updatedAt: row.updatedAt.toISOString(), deletedAt: row.deletedAt?.toISOString() ?? null,
});

/** A note by its file name, a review by its path under reviews/. */
function itemKey(kind: "note" | "review", raw: string): string {
  const key = raw.normalize("NFC");
  if ((kind === "review" ? REVIEW_KEY : NOTE_KEY).test(key)) return key;
  throw new IntakeError(400, "invalid_request", "invalid key");
}

/**
 * Once the firm's model has notes, notes and Tabular Reviews are records: LegalWork's old item sync is
 * answered `409 update_required`. Not 426: a LegalWork before records reads a status it does not know as
 * the firm unreachable and stops its whole project round; a 409 it shows as this project's sync problem,
 * keeping its files and what it agreed with the firm.
 */
async function refuseOldItemSync(orgId: string) {
  const [root] = await db.select({ model: backOfficeModels.model }).from(backOfficeModels).where(eq(backOfficeModels.orgId, orgId));
  if (root && BackOfficeModelSchema.parse(root.model).objects.some(object => object.id === "notes" && !object.archived))
    throw new IntakeError(409, "update_required", "Update LegalWork to keep syncing notes and Tabular Reviews.");
}

const conflict = (row: ItemRow | undefined) => new IntakeError(409, "conflict", "the item changed meanwhile", { item: row ? toItem(row) : null });

/** The item, under the project's row lock: every write takes it, so change numbers follow the order of commits. */
async function lockedItem(tx: Tx, projectId: string, kind: "note" | "review", key: string): Promise<ItemRow | undefined> {
  await tx.select({ id: projects.id }).from(projects).where(eq(projects.id, projectId)).for("update");
  const [row] = await tx.select().from(projectItems).where(and(eq(projectItems.projectId, projectId), eq(projectItems.kind, kind), eq(projectItems.key, key)));
  return row;
}

async function nextItemSeq(tx: Tx, projectId: string): Promise<number> {
  const [row] = await tx.update(projects).set({ itemSeq: sql`${projects.itemSeq} + 1`, updatedAt: new Date() })
    .where(eq(projects.id, projectId)).returning({ seq: projects.itemSeq });
  return row.seq;
}

/**
 * What changed after `since` (all live items without it), in change order, a
 * page at a time (`more`). A `since` the firm never reached lists all again (`reset`).
 */
export const GET = memberRoute<{ id: string }>("transfer", async (caller, req, { id }) => {
  await refuseOldItemSync(caller.orgId);
  const project = await projectFor(caller, parseOrThrow(UuidSchema, id, "project id"), "viewer");
  const asked = parseOrThrow(z.coerce.number().int().min(0), new URL(req.url).searchParams.get("since") ?? "0", "since");
  const reset = asked > project.itemSeq;
  const since = reset ? 0 : asked;
  const changed = and(eq(projectItems.projectId, project.id), gt(projectItems.seq, since), since === 0 ? isNull(projectItems.deletedAt) : undefined);
  const sizes = await db.select({ seq: projectItems.seq, bytes: sql<number>`coalesce(octet_length(${projectItems.body}), 0)` })
    .from(projectItems).where(changed).orderBy(asc(projectItems.seq)).limit(PAGE_SIZE + 1);
  let count = 0;
  for (let bytes = 0; count < Math.min(sizes.length, PAGE_SIZE); count++) {
    bytes += Number(sizes[count].bytes);
    if (count > 0 && bytes > PAGE_BYTES) break;
  }
  const more = sizes.length > count;
  // Read with the project, before the items: a write in between shows up again next time, never not at all.
  const last = count > 0 ? sizes[count - 1].seq : since;
  const page = count === 0 ? [] : await db.select().from(projectItems).where(and(changed, lte(projectItems.seq, last))).orderBy(asc(projectItems.seq));
  return { items: page.map(toItem), seq: more ? last : Math.max(project.itemSeq, last), more, ...(reset ? { reset } : {}) };
});

const PutSchema = z.object({
  kind: KindSchema,
  key: z.string().min(1).max(1024),
  body: z.string().max(ITEMS_MAX_JSON_BYTES),
  ifSha256: Sha256Schema.optional(),
}).strict();

/** Write an item (editors). The same body again changes nothing. */
export const PUT = memberRoute<{ id: string }>("transfer", async (caller, req, { id }) => {
  await refuseOldItemSync(caller.orgId);
  const project = await projectFor(caller, parseOrThrow(UuidSchema, id, "project id"), "editor");
  const input = parseOrThrow(PutSchema, await readIntakeJson(req, ITEMS_MAX_JSON_BYTES), "item");
  const key = itemKey(input.kind, input.key);
  const sha256 = createHash("sha256").update(input.body).digest("hex");
  const { created, item } = await db.transaction(async (tx) => {
    const current = await lockedItem(tx, project.id, input.kind, key);
    const live = current?.deletedAt === null ? current : undefined;
    if (live && live.sha256 === sha256) return { created: false, item: live };
    if (input.ifSha256 !== live?.sha256) throw conflict(current);
    const values = { body: input.body, sha256, seq: await nextItemSeq(tx, project.id), updatedBy: caller.userId, updatedAt: new Date(), deletedAt: null };
    const [written] = await tx.insert(projectItems).values({ projectId: project.id, orgId: caller.orgId, kind: input.kind, key, ...values })
      .onConflictDoUpdate({ target: [projectItems.projectId, projectItems.kind, projectItems.key], set: values }).returning();
    return { created: live === undefined, item: written };
  });
  return intakeJson({ item: toItem(item) }, created ? 201 : 200);
});

/** Delete an item (editors), leaving a tombstone; `ifSha256` only while that is its content. Gone already is fine. */
export const DELETE = memberRoute<{ id: string }>("transfer", async (caller, req, { id }) => {
  await refuseOldItemSync(caller.orgId);
  const project = await projectFor(caller, parseOrThrow(UuidSchema, id, "project id"), "editor");
  const search = new URL(req.url).searchParams;
  const kind = parseOrThrow(KindSchema, search.get("kind"), "kind");
  const key = itemKey(kind, search.get("key") ?? "");
  const ifSha256 = search.get("ifSha256");
  const expected = ifSha256 === null ? undefined : parseOrThrow(Sha256Schema, ifSha256, "hash");
  await db.transaction(async (tx) => {
    const current = await lockedItem(tx, project.id, kind, key);
    if (!current || current.deletedAt !== null) return;
    if (expected !== undefined && expected !== current.sha256) throw conflict(current);
    const now = new Date();
    await tx.update(projectItems).set({ body: null, sha256: null, seq: await nextItemSeq(tx, project.id), updatedBy: caller.userId, updatedAt: now, deletedAt: now })
      .where(and(eq(projectItems.projectId, project.id), eq(projectItems.kind, kind), eq(projectItems.key, key)));
  });
  return { ok: true };
});
