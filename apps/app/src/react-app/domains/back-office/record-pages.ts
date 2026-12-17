// Records through the record query (POST /back-office/query, docs/back-office.md "Record query"):
// pages of one type, filtered, searched and sorted by the server, never the whole directory.
// Every key starts ["back-office", baseUrl, "records", <directory identity>], so the directory's
// invalidations (a save, a sync, sharing, apps) refresh them, and the names of linked records
// come from whatever pages are loaded (useLoadedRecords).
import { createContext, useContext, useEffect, useMemo, useState } from "react";
import { infiniteQueryOptions, keepPreviousData, queryOptions, useInfiniteQuery, useQuery, useQueryClient, type InfiniteData, type QueryClient } from "@tanstack/react-query";
import { z, BackOfficeRecordSchema, type BackOfficeRecord } from "@legalwork/types/back-office";
import { BackOfficeRecordPageSchema, type BackOfficeRecordPage, type BackOfficeRecordQueryInput } from "@legalwork/types/back-office-query";
import { LegalworkServerError, type LegalworkServerClient } from "@/app/lib/legalwork-server";
import type { BackOfficeDirectory } from "./api";

export type RecordSource = { client: Pick<LegalworkServerClient, "baseUrl" | "backOffice">; directory: BackOfficeDirectory };
export type RecordQueryInput = Omit<BackOfficeRecordQueryInput, "cursor">;
type Pages = InfiniteData<BackOfficeRecordPage, string | null>;

/** Where Back Office screens read records by query (the Back Office page); elsewhere, as before, from the loaded directory. */
export const RecordSourceContext = createContext<RecordSource | undefined>(undefined);
export const useRecordSource = () => useContext(RecordSourceContext);

const identity = (directory: BackOfficeDirectory) => JSON.stringify([directory.scope, directory.directoryId, directory.permissions.userId,
  directory.permissions.principalKey, directory.permissions.replicaId, directory.permissions.finance]);
export const recordsPrefix = (source: RecordSource) => ["back-office", source.client.baseUrl, "records", identity(source.directory)];

export async function queryRecords(source: RecordSource, input: BackOfficeRecordQueryInput, signal?: AbortSignal) {
  signal?.throwIfAborted();
  return BackOfficeRecordPageSchema.parse(await source.client.backOffice("/query", { method: "POST", body: input, team: source.directory.scope !== "local" }));
}
/** A cursor from before a model change: start again from the first page. */
export const isCursorRefused = (error: unknown) => error instanceof LegalworkServerError && error.code === "back_office_query_cursor";

export function recordPagesOptions(source: RecordSource, input: RecordQueryInput) {
  return infiniteQueryOptions({
    queryKey: [...recordsPrefix(source), "pages", input],
    queryFn: ({ pageParam, signal }) => queryRecords(source, { ...input, cursor: pageParam }, signal),
    initialPageParam: null as string | null,
    getNextPageParam: (page: BackOfficeRecordPage) => page.nextCursor,
  });
}

/** The next page; a refused cursor (the model changed) reads the query again from its first page. */
export async function nextRecordPage(cache: QueryClient, queryKey: readonly unknown[], query: { hasNextPage: boolean; isFetchingNextPage: boolean; fetchNextPage: () => Promise<{ error: unknown }> }) {
  if (!query.hasNextPage || query.isFetchingNextPage) return;
  const result = await query.fetchNextPage();
  if (isCursorRefused(result.error)) await cache.resetQueries({ queryKey, exact: true });
}

const unused: RecordSource = { client: { baseUrl: "", backOffice: async () => null }, directory: {
  scope: "local", model: { templateVersion: 0, revision: 0, objects: [] }, views: [], permissions: { userId: "", model: false, edit: false, finance: false }, sync: { enabled: false, cursor: 0, pending: 0, error: null },
} };
/** Pages of a query, the next one on `loadMore` (the table and list when scrolled near the end). */
export function useRecordPages(source: RecordSource | undefined, input: RecordQueryInput, enabled = true) {
  const cache = useQueryClient();
  const options = recordPagesOptions(source ?? unused, input);
  const query = useInfiniteQuery({ ...options, enabled: Boolean(source) && enabled, placeholderData: keepPreviousData });
  const pages = query.data?.pages ?? [];
  const last = pages.at(-1);
  return {
    rows: useMemo(() => pages.flatMap(page => page.records), [query.data]),
    /** The records the rows link to, by title (linkRecord). */
    linked: useMemo(() => pages.flatMap(page => page.links.map(linkRecord)), [query.data]),
    total: last?.total ?? 0, groups: last?.groups, sums: last?.sums,
    /** Billing is read online and the firm cannot be reached: only the reader's own time entries, as this computer holds them. */
    billingOffline: pages.some(page => page.billingOffline),
    /** The firm answers but cannot show billing (rolled back): the same, with its own sentence. */
    billingUnavailable: pages.some(page => page.billingUnavailable),
    pending: query.isPending && Boolean(source) && enabled, error: query.error, fetchingMore: query.isFetchingNextPage, hasMore: query.hasNextPage,
    fetching: query.isFetching,
    loadMore: () => nextRecordPage(cache, options.queryKey, query),
    retry: () => query.hasNextPage && query.data ? nextRecordPage(cache, options.queryKey, query) : query.refetch(),
  };
}

/** The records a picker's search finds, with the titles they link to; `words`: every word matched (queryAllWords), else the search as one term. */
export function useSearchedRecords(source: RecordSource | undefined, input: RecordQueryInput, words = true) {
  const query = useQuery({
    queryKey: [...recordsPrefix(source ?? unused), "words", input, words],
    enabled: Boolean(source),
    placeholderData: keepPreviousData,
    queryFn: ({ signal }) => words ? queryAllWords(source ?? unused, input, signal) : queryRecords(source ?? unused, input, signal),
  });
  return {
    rows: useMemo(() => query.data?.records ?? [], [query.data]),
    linked: useMemo(() => query.data?.links.map(linkRecord) ?? [], [query.data]),
    pending: query.isPending && Boolean(source), placeholder: query.isPlaceholderData, error: query.error, retry: query.refetch,
  };
}

/** These records of a type (with their links), the first 1000. */
export function recordsByIdOptions(source: RecordSource | undefined, objectId: string | undefined, ids: readonly string[], archived = false) {
  const wanted = [...new Set(ids)].filter(id => z.string().uuid().safeParse(id).success).sort().slice(0, 1000);
  return queryOptions({
    queryKey: [...recordsPrefix(source ?? unused), "ids", { objectId, ids: wanted, archived }],
    enabled: Boolean(source && objectId && wanted.length),
    placeholderData: keepPreviousData,
    queryFn: ({ signal }) => allRecordPages(source ?? unused, { objectId: objectId ?? "", ids: wanted, archived, limit: 200 }, Infinity, signal),
  });
}
export const useRecordsById = (...args: Parameters<typeof recordsByIdOptions>) => useQuery(recordsByIdOptions(...args));

/** Every page of a query put together (at most `most` records): an export, a calendar's range. */
export async function allRecordPages(source: RecordSource, input: RecordQueryInput, most = Infinity, signal?: AbortSignal): Promise<BackOfficeRecordPage> {
  const all: BackOfficeRecordPage = { records: [], restricted: [], links: [], total: 0, nextCursor: null };
  let cursor: string | null = null;
  do {
    const page = await queryRecords(source, { ...input, limit: input.limit ?? 200, cursor }, signal);
    all.records.push(...page.records);
    all.restricted.push(...page.restricted);
    all.links.push(...page.links);
    all.total = page.total;
    cursor = page.nextCursor;
  } while (cursor && all.records.length < most);
  return all;
}

/**
 * A search of several words: the record query is asked for the longest word (its search is one term), and each
 * record must hold every word in its values or the titles of what it links to (a matter: its clients). When fewer
 * than a page match, further pages are read (at most 10), so a record is not missed because many share that word.
 */
export async function queryAllWords(source: RecordSource, input: RecordQueryInput, signal?: AbortSignal): Promise<BackOfficeRecordPage> {
  const words = (input.query ?? "").trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  const term = words.reduce((longest, word) => word.length > longest.length ? word : longest, "");
  if (words.length < 2) return queryRecords(source, { ...input, query: term }, signal);
  const all: BackOfficeRecordPage = { records: [], restricted: [], links: [], total: 0, nextCursor: null };
  const limit = input.limit ?? 50;
  let cursor: string | null = null, matched = 0;
  for (let page = 0; page < 10; page++) {
    const next = await queryRecords(source, { ...input, query: term, cursor }, signal);
    all.records.push(...next.records);
    all.restricted.push(...next.restricted);
    all.links.push(...next.links);
    all.total = next.total;
    const titles = new Map(all.links.map(link => [link.id, link.title]));
    matched += next.records.filter(record => {
      const text = Object.values(record.values).flatMap(value => typeof value === "string" ? [value, titles.get(value) ?? ""]
        : Array.isArray(value) ? value.flatMap(item => typeof item === "string" ? [item, titles.get(item) ?? ""] : []) : []).join(" ").toLocaleLowerCase();
      return words.every(word => text.includes(word));
    }).length;
    cursor = next.nextCursor;
    if (!cursor || matched >= limit) break;
  }
  return all;
}

const RecordPanelSchema = z.object({ rows: z.array(z.object({ record: BackOfficeRecordSchema })), unavailable: z.array(z.string()).optional(), billingUnavailable: z.boolean().optional() });
/**
 * One record by id, with the titles of what it links to. `objectId`: its type, if known
 * (else found by id, of the active records). Looked up in the active records, then the archive.
 */
export function useRecord(source: RecordSource | undefined, id: string | null, objectId?: string) {
  return useQuery({
    queryKey: [...recordsPrefix(source ?? unused), "record", id, objectId],
    enabled: Boolean(source && id),
    placeholderData: keepPreviousData,
    queryFn: async ({ signal }): Promise<BackOfficeRecordPage> => {
      const read = source ?? unused, uuid = z.string().uuid().safeParse(id);
      const empty: BackOfficeRecordPage = { records: [], restricted: [], links: [], total: 0, nextCursor: null };
      if (!uuid.success) return empty;
      if (objectId) for (const archived of [false, true]) {
        const page = await queryRecords(read, { objectId, ids: [uuid.data], archived, limit: 1 }, signal).catch(error => {
          if (error instanceof LegalworkServerError && [400, 403].includes(error.status)) return empty;
          throw error;
        });
        if (page.records.length) return page;
      }
      const panel = RecordPanelSchema.parse(await read.client.backOffice(`/record-page?ids=${uuid.data}${objectId ? `&objectId=${encodeURIComponent(objectId)}` : ""}`, { team: read.directory.scope !== "local" }));
      // A billing record the firm could not be asked for: the panel says why (billing-errors.ts).
      if (!panel.rows.length && panel.unavailable?.includes(uuid.data))
        throw new LegalworkServerError(503, panel.billingUnavailable ? "back_office_billing_unavailable" : "back_office_billing_offline", "");
      const found = panel.rows[0]?.record;
      return found && found.objectId !== objectId ? queryRecords(read, { objectId: found.objectId, ids: [uuid.data], limit: 1 }, signal) : empty;
    },
  });
}

/**
 * Records by id (what tasks, deadlines and a history link to), a hundred at a time: of their type where it is known
 * (`{ id, objectId }`, a relation field's target: a type that is not billing is never asked of the firm), else of any.
 */
export function useLinkedRecords(client: Pick<LegalworkServerClient, "baseUrl" | "backOffice">, state: BackOfficeDirectory | undefined, ids: readonly (string | { id: string; objectId: string })[]) {
  const byType = new Map<string, Set<string>>();
  for (const each of ids) {
    const [id, type] = typeof each === "string" ? [each, ""] : [each.id, each.objectId];
    byType.set(type, (byType.get(type) ?? new Set()).add(id));
  }
  const groups: [string, string[]][] = [...byType].map(([type, set]) => [type, [...set].sort()]);
  groups.sort(([a], [b]) => a.localeCompare(b));
  return useQuery({
    queryKey: ["native-directory", client.baseUrl, state?.directoryId, state?.permissions.userId, state?.permissions.replicaId, "names", groups],
    enabled: Boolean(state) && groups.length > 0,
    meta: { liveBackOffice: true },
    queryFn: async () => (await Promise.all(groups.flatMap(([type, linkedIds]) => Array.from({ length: Math.ceil(linkedIds.length / 100) }, (_, index) =>
      client.backOffice(`/record-page?ids=${linkedIds.slice(index * 100, index * 100 + 100).join(",")}${type ? `&objectId=${encodeURIComponent(type)}` : ""}`)
        .then(page => RecordPanelSchema.parse(page).rows.map(row => row.record)))))).flat(),
  });
}
type Cached = Pages | BackOfficeRecordPage;
const pagesOf = (data: Cached | undefined) => !data ? [] : "pages" in data ? data.pages : [data];

/**
 * After a save: the record changes in every loaded page that holds it (removed from those of
 * the other archive state), before the pages are read again. A record no page holds yet comes
 * with that read.
 */
export function patchRecordPages(cache: QueryClient, baseUrl: string, record: BackOfficeRecord) {
  for (const query of cache.getQueryCache().findAll({ queryKey: ["back-office", baseUrl, "records"] })) {
    // A query's archive state; a record read by id is in either.
    const input = z.object({ archived: z.boolean().default(false) }).safeParse(query.queryKey[5]);
    const archived = input.success ? input.data.archived : Boolean(record.archivedAt);
    const patch = (page: BackOfficeRecordPage): BackOfficeRecordPage => {
      const at = page.records.findIndex(row => row.id === record.id);
      if (at < 0 || page.records[at].revision > record.revision) return page;
      const records = [...page.records];
      if (Boolean(record.archivedAt) !== archived) records.splice(at, 1);
      else records[at] = record;
      return { ...page, records };
    };
    cache.setQueryData<Cached>(query.queryKey, data => !data ? data : "pages" in data ? { ...data, pages: data.pages.map(patch) } : patch(data));
  }
}

/** A record as a link names it: enough to show and open it, never to edit it. */
export const linkRecord = (link: BackOfficeRecordPage["links"][number]): BackOfficeRecord => ({
  id: link.id, objectId: link.objectId, values: { name: link.title }, revision: 0, schemaRevision: 0, ownerId: "", members: [], access: "org",
  createdAt: "", updatedAt: "", archivedAt: link.archived ? "archived" : null, sourceId: undefined,
});
/** A page's records and, by title, the records they link to. */
export const pageRecords = (page: BackOfficeRecordPage | undefined) => page ? [...page.records, ...page.links.map(linkRecord)] : [];
/** What the loaded pages hold: their records, the records they link to (by title) and the ids the reader may not read. */
export function loadedRecords(cache: QueryClient, source: RecordSource) {
  const rows = new Map<string, BackOfficeRecord>(), links = new Map<string, BackOfficeRecord>(), restricted = new Set<string>(), unavailable = new Set<string>();
  for (const [, data] of cache.getQueriesData<Cached>({ queryKey: recordsPrefix(source) })) for (const page of pagesOf(data)) {
    for (const record of page.records) if ((rows.get(record.id)?.revision ?? -1) < record.revision) rows.set(record.id, record);
    for (const link of page.links) links.set(link.id, linkRecord(link));
    for (const id of page.restricted) restricted.add(id);
    for (const id of page.unavailable ?? []) unavailable.add(id);
  }
  for (const id of rows.keys()) { links.delete(id); restricted.delete(id); }
  // A record read after all (a row or a link's title) is not unavailable.
  for (const id of [...rows.keys(), ...links.keys()]) unavailable.delete(id);
  return { rows, records: [...rows.values(), ...links.values()], restricted: [...restricted], unavailable: [...unavailable] };
}
export function useLoadedRecords(source: RecordSource | undefined) {
  const cache = useQueryClient();
  const [version, setVersion] = useState(0);
  const prefix = JSON.stringify(source ? recordsPrefix(source) : null);
  useEffect(() => cache.getQueryCache().subscribe(event => {
    if ((event.type === "updated" && event.action.type === "success" || event.type === "removed") && JSON.stringify(event.query.queryKey.slice(0, 4)) === prefix)
      setVersion(current => current + 1);
  }), [cache, prefix]);
  return useMemo(() => source ? loadedRecords(cache, source) : { rows: new Map<string, BackOfficeRecord>(), records: [], restricted: [], unavailable: [] }, [cache, prefix, version]);
}

/** A value that follows `value` once it has stayed for `delay` ms (search as you type). */
export function useDebounced<T>(value: T, delay = 250) {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), delay);
    return () => clearTimeout(timer);
  }, [value, delay]);
  return settled;
}
