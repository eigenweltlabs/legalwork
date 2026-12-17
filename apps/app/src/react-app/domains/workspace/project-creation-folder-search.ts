import { useInfiniteQuery, useQueryClient, type InfiniteData } from "@tanstack/react-query";
import type { StorageEntry, StoragePage } from "@legalwork/types/file-storage";
import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { useDebounced } from "../back-office/record-pages";
import { folderCrumbs } from "../files/folder-plan";
import { folderKey } from "./project-creation-folders";
import { browserPlace, pickedAt, type PickedFolder, type Place, type useFolderPlaces } from "./project-folder-picker";

export const foldFolder = (value: string) => value.normalize("NFC").toLocaleLowerCase().replace(/\s+/g, "");
export function folderSource(place: Place, places: ReturnType<typeof useFolderPlaces>) {
  return { ...browserPlace(place, places.workspaceId), place };
}
export type FolderSource = ReturnType<typeof folderSource>;
export function entryFolder(source: FolderSource, entry: StorageEntry) {
  if (entry.kind !== "folder" || entry.limited || entry.permission === "limited" ||
    (source.place.kind === "legal-storage" && !entry.id)) return;
  return pickedAt(source.place, source, { folder: entry, info: entry });
}

type SearchJob = { source: FolderSource; path: string; cursor?: string };

// Cache folder metadata by location, independent of the text being typed. A page
// visits at most eight directories, in groups of three. Only "Show more" continues.
export function useInlineFolderSearch(client: LegalworkServerClient, scope: string, sources: FolderSource[], text: string,
  path: string, roots: { storageId: string; root: string }[]) {
  const cache = useQueryClient();
  const settled = useDebounced(text, 220);
  const jobs: SearchJob[] = sources.flatMap(source => {
    const paths = path ? [path] : ["", ...roots.filter(item => item.storageId === source.storageId).map(item => item.root)];
    return [...new Set(paths)].map(path => ({ source, path }));
  });
  const enabled = text.length >= 2 && settled === text && jobs.length > 0;
  const search = useInfiniteQuery({
    queryKey: ["project-subfolders", scope, jobs.map(({ source, path }) => [source.workspaceId, source.storageId, path])],
    enabled, initialPageParam: jobs, retry: false, staleTime: 30_000, gcTime: 60_000,
    queryFn: async ({ pageParam, signal }) => {
      const next = [...pageParam];
      const folders: PickedFolder[] = [];
      let partial = false;
      const start = Date.now();
      for (let budget = 8; budget > 0 && next.length && Date.now() - start < 2000;) {
        signal.throwIfAborted();
        const batch = next.splice(0, Math.min(budget, 3));
        budget -= batch.length;
        const results = await Promise.all(batch.map(async ({ source, path, cursor }) => {
          const { workspaceId, storageId } = source;
          const key = ["storage-children", workspaceId, storageId, path];
          const listing = cache.getQueryData<InfiniteData<StoragePage>>(key);
          const index = listing?.pageParams.indexOf(cursor) ?? -1;
          if (index >= 0 && !cache.getQueryState(key)?.isInvalidated) return listing?.pages[index];
          try { return await client.storageChildren(workspaceId, storageId, path, cursor); }
          catch { return undefined; }
        }));
        results.forEach((page, index) => {
          if (!page) { partial = true; return; }
          const { source, path, cursor } = batch[index];
          if (page.truncated || (page.nextCursor && page.nextCursor === cursor)) partial = true;
          else if (page.nextCursor) next.push({ source, path, cursor: page.nextCursor });
          for (const entry of page.entries) {
            if (entry.kind !== "folder") continue;
            const folder = entryFolder(source, entry);
            if (folder) folders.push(folder);
            const prefix = path ? path + "/" : "";
            if (!entry.path.startsWith(prefix) || !entry.path.slice(prefix.length) || entry.path.slice(prefix.length).includes("/")) continue;
            if (!jobs.some(job => job.source === source && job.path === entry.path)) next.push({ source, path: entry.path });
          }
        });
      }
      return { folders, next, partial };
    },
    getNextPageParam: page => page.next.length ? page.next : undefined,
  });
  const matches = new Map<string, PickedFolder>();
  const filter = foldFolder(text);
  // Previously visited folders are scoped to this workspace and storage. No local
  // history of confidential paths is written to the renderer's persistent storage.
  const recent: { folder: PickedFolder; time: number }[] = [];
  for (const source of sources) {
    const queries = cache.getQueryCache().findAll({ queryKey: ["storage-children", source.workspaceId, source.storageId] });
    for (const query of queries) {
      const parent = query.queryKey[3];
      if (typeof parent !== "string" || query.state.isInvalidated || (path && parent !== path && !parent.startsWith(path + "/"))) continue;
      const pages = cache.getQueryData<InfiniteData<StoragePage>>(query.queryKey)?.pages;
      if (!pages) continue;
      if (!text && parent) {
        const info = pages[0]?.folder;
        const crumb = folderCrumbs(parent).at(-1);
        if (!crumb || info?.limited || info?.permission === "limited" || (source.place.kind === "legal-storage" && !info?.folderId)) continue;
        const folder = pickedAt(source.place, source, { folder: { ...crumb, id: info?.folderId }, info });
        recent.push({ folder, time: query.state.dataUpdatedAt });
      }
      if (text) for (const page of pages) for (const entry of page.entries) {
        if (!foldFolder(entry.name).includes(filter)) continue;
        const folder = entryFolder(source, entry);
        if (folder) matches.set(folderKey(folder), folder);
      }
    }
  }
  if (text) for (const page of search.data?.pages ?? []) for (const folder of page.folders) {
    if (foldFolder(folder.name).includes(filter)) matches.set(folderKey(folder), folder);
  }
  return {
    folders: [...matches.values()], recent: recent.sort((a, b) => b.time - a.time).map(item => item.folder),
    loading: search.isFetching || (jobs.length > 0 && text.length >= 2 && text !== settled),
    more: search.hasNextPage ? () => void search.fetchNextPage() : undefined,
    partial: search.isError || search.data?.pages.some(page => page.partial), retry: () => void search.refetch(),
  };
}
