import type { StorageRoot } from "@legalwork/types/file-storage";

/** Presentation only: operations must retain the original provider identity path. */
export function storageDisplayPath(root: Pick<StorageRoot, "provider">, path: string) {
  if (!["google-drive", "onedrive", "onedrive-personal", "sharepoint-files"].includes(root.provider ?? "")) return path;
  return path.split("/").map(segment => segment.replace(/^~lw~[A-Za-z0-9_-]+~/, "")).join("/");
}

/** A linked folder's path as people read it; its reference names the provider ("google-drive:…"). */
export function linkedFolderDisplayPath(folder: { path: string; namespace?: string }) {
  return storageDisplayPath({ provider: folder.namespace?.split(":")[0] }, folder.path);
}
