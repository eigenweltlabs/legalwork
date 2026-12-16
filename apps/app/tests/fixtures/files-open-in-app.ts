import { expect, mock } from "bun:test";
import type { StorageEntry, StorageRoot } from "@legalwork/types/file-storage";

const opened: string[] = [];
const toasts: { kind: string; message: string }[] = [];
const note = (kind: string) => (message: unknown) => { toasts.push({ kind, message: String(message) }); return kind; };
mock.module("@/app/lib/desktop", () => ({
  openDesktopPath: async (path: string) => { opened.push(path); },
  openDesktopUrl: async (url: string) => { opened.push(url); },
}));
mock.module("@/components/ui/sonner", () => ({
  toast: Object.assign(note("loading"), { success: note("success"), info: note("info"), error: note("error"), warning: note("warning"), dismiss: () => undefined }),
}));
const { openStorageFileInApp } = await import("../../src/react-app/domains/files/open-in-app");
const { t } = await import("../../src/i18n");

const synced: string[] = [];
const client = {
  openLegalStorageFileHere: async (_workspaceId: string, path: string) => {
    if (path.endsWith("Gone.txt")) throw new Error("File or folder not found in Legal storage.");
    synced.push(path);
    return { localPath: `/Legal storage/sync/${path}`, readOnly: path.includes("Viewing") };
  },
  checkoutStorageFile: async (_workspaceId: string, _id: string, path: string) => ({
    localPath: `.legalwork/storage-downloads/file-1/${path}`, absolutePath: `/project/.legalwork/storage-downloads/file-1/${path}`,
    contentType: "text/plain", version: "1", size: 1, updatedAt: 0, writable: true, localWritable: true,
  }),
};
const file = (path: string, extra: Partial<StorageEntry> = {}): StorageEntry => ({ path, name: path.split("/").at(-1) ?? path, kind: "file", size: 1, modifiedAt: null, ...extra });
const firm: StorageRoot = { id: "firm", name: "Legal storage", kind: "firm", writable: true };
const drive: StorageRoot = { id: "disk:nas", name: "NAS", kind: "disk", writable: true };
const cloud: StorageRoot = { id: "dav", name: "Team drive", kind: "webdav", writable: true };

// A Legal storage file opens from its synced folder, where saving makes a new version.
{
  await openStorageFileInApp(client, "ws", firm, file("Matters/Acme/Brief.docx"));
  expect(synced).toEqual(["Matters/Acme/Brief.docx"]);
  expect(opened.at(-1)).toBe("/Legal storage/sync/Matters/Acme/Brief.docx");
  expect(toasts.at(-1)).toEqual({ kind: "success", message: t("files.opened_synced", { name: "Brief.docx" }) });

  await openStorageFileInApp(client, "ws", firm, file("Viewing/Note.txt"));
  expect(toasts.at(-1)).toEqual({ kind: "info", message: t("files.opened_view_only", { name: "Note.txt" }) });

  const before = opened.length;
  await openStorageFileInApp(client, "ws", firm, file("Matters/Gone.txt"));
  expect(opened.length).toBe(before);
  expect(toasts.at(-1)).toEqual({ kind: "error", message: "File or folder not found in Legal storage." });
}

// Other files open where they are, at their web address, or as a copy by its full path.
{
  await openStorageFileInApp(client, "ws", drive, file("Akten/A.docx", { localPath: "/Volumes/NAS/Akten/A.docx" }));
  expect(opened.at(-1)).toBe("/Volumes/NAS/Akten/A.docx");
  await openStorageFileInApp(client, "ws", cloud, file("B.docx", { webUrl: "https://drive.example/B.docx" }));
  expect(opened.at(-1)).toBe("https://drive.example/B.docx");
  await openStorageFileInApp(client, "ws", cloud, file("C.txt"));
  expect(opened.at(-1)).toBe("/project/.legalwork/storage-downloads/file-1/C.txt");
  expect(toasts.at(-1)).toEqual({ kind: "info", message: t("files.opened_copy") });
  expect(synced).toEqual(["Matters/Acme/Brief.docx", "Viewing/Note.txt"]);
}
console.log("Open in app flow passed");
