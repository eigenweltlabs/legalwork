// The record query of a fixture's Back Office store, answered by the server's own code.
import { queryBackOfficeRecords, readableRecordsById } from "../../../server/src/back-office/record-query";
import type { BackOfficeStore } from "../../../server/src/back-office/store";
import type { BackOfficeActor, BackOfficeRecord } from "@legalwork/types/back-office";
import { BackOfficeRecordQuerySchema, type BackOfficeRecordPage } from "@legalwork/types/back-office-query";

/** POST /query and GET /record-page?ids= of `store` for `actor`; undefined for any other path. */
export function answerRecordQuery(store: BackOfficeStore, scope: string, actor: BackOfficeActor, path: string, body?: unknown) {
  if (path === "/query") return queryBackOfficeRecords(store, scope, actor, body);
  if (path.startsWith("/record-page?ids=")) {
    const ids = new URLSearchParams(path.slice("/record-page?".length)).get("ids")?.split(",") ?? [];
    return { directoryId: scope, permissions: actor, rows: readableRecordsById(store, scope, actor, ids).map(record => ({ record, digest: "0".repeat(64) })) };
  }
  return undefined;
}

/** POST /query over a fixed list of records: the type, the archive and `ids` only, in one page (fixtures without a store). */
export function answerFromRecords(records: BackOfficeRecord[], body: unknown): BackOfficeRecordPage {
  const query = BackOfficeRecordQuerySchema.parse(body);
  const matches = records.filter(record => record.objectId === query.objectId && Boolean(record.archivedAt) === query.archived
    && (!query.ids || query.ids.includes(record.id)));
  const linked = new Set(matches.flatMap(record => Object.values(record.values).flatMap(value => typeof value === "string" ? [value] : Array.isArray(value) ? value.filter(item => typeof item === "string") : [])));
  const links = records.filter(record => linked.has(record.id)).map(record => ({ id: record.id, objectId: record.objectId, title: String(record.values.name ?? "") }));
  return { records: matches, restricted: [], links, total: matches.length, nextCursor: null };
}
