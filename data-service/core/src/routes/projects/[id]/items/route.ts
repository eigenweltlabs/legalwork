// A project's notes and Tabular Reviews at the firm, one row each, synced by
// change number as its files are: `GET ?since=` answers what changed after
// it, deleted ones as tombstones. A write names the content it replaces by
// its sha256 (`ifSha256`); without one it only creates.

import { createHash } from "node:crypto";
import { and, asc, eq, gt, isNull, sql } from "drizzle-orm";
import { z } from "zod";

import { db, type Tx } from "../../../../db/client.ts";
import { projectItems, projects } from "../../../../db/schema.ts";
import { IntakeError, intakeJson } from "../../../../http/errors.ts";
import { parseOrThrow, readIntakeJson, UuidSchema } from "../../../../http/request.ts";
import { memberRoute } from "../../../../http/route.ts";
import { normalizeProjectPath, projectFor, Sha256Schema } from "../../../../projects/wire.ts";

export const dynamic = "force-dynamic";

const PAGE_SIZE = 500;
/** Reviews run well past the usual 64 KiB. */
const ITEMS_MAX_JSON_BYTES = 16 * 1024 * 1024;
const KindSchema = z.enum(["note", "review"]);
/** A review (`<uuid>.json`) or the snapshot of one of its earlier runs (`history/<uuid>-<uuid>.json`). */
const REVIEW_KEY = /^(?:[0-9a-f-]{36}|history\/[0-9a-f-]{36}-[0-9a-f-]{36})\.json$/;

type ItemRow = typeof projectItems.$inferSelect;

const toItem = (row: ItemRow) => ({
  kind: row.kind, key: row.key, body: row.body, sha256: row.sha256, seq: row.seq,
  updatedByUserId: row.updatedBy, updatedAt: row.updatedAt.toISOString(), deletedAt: row.deletedAt?.toISOString() ?? null,
});

/** A note by its file name (a relative path, no hidden part), a review by its path under reviews/. */
function itemKey(kind: "note" | "review", raw: string): string {
  const key = raw.normalize("NFC");
  if (kind === "review" ? REVIEW_KEY.test(key) : normalizeProjectPath(key) === key) return key;
  throw new IntakeError(400, "invalid_request", "invalid key");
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
  const project = await projectFor(caller, parseOrThrow(UuidSchema, id, "project id"), "viewer");
  const asked = parseOrThrow(z.coerce.number().int().min(0), new URL(req.url).searchParams.get("since") ?? "0", "since");
  const reset = asked > project.itemSeq;
  const since = reset ? 0 : asked;
  const rows = await db.select().from(projectItems)
    .where(and(eq(projectItems.projectId, project.id), gt(projectItems.seq, since), since === 0 ? isNull(projectItems.deletedAt) : undefined))
    .orderBy(asc(projectItems.seq)).limit(PAGE_SIZE + 1);
  const page = rows.slice(0, PAGE_SIZE);
  const more = rows.length > PAGE_SIZE;
  // Read with the project, before the items: a write in between shows up again next time, never not at all.
  const last = page.length > 0 ? page[page.length - 1].seq : since;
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
