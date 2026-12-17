/** @jsxImportSource react */
import { describe, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import type { DmsActivityEntry, DmsTrashItem } from "@legalwork/types/legal-storage";
import { createLegalworkServerClient, type LegalworkTaskMember } from "../src/app/lib/legalwork-server";
import { LegalStorageTrash } from "../src/react-app/domains/files/legal-storage-trash";
import { activityText, FolderActivityList } from "../src/react-app/domains/files/folder-activity-dialog";

const client = createLegalworkServerClient({ baseUrl: "http://localhost:1" });
const members: LegalworkTaskMember[] = [{ userId: "u1", name: "Anna Weber", email: "anna@example.com", role: "member" }];

function cache(seed: (queries: QueryClient) => void) {
  const queries = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  queries.setQueryData(["task-members", "ws"], members);
  seed(queries);
  return queries;
}

describe("Legal storage trash", () => {
  test("lists what was deleted, where it was and who deleted it, each with Restore", () => {
    const items: DmsTrashItem[] = [
      { kind: "file", id: "f1", name: "Contract.docx", path: ["Acme", "Contracts"], deletedAt: "2026-12-03T10:00:00Z", deletedByUserId: "u1" },
      { kind: "folder", id: "d1", name: "Old drafts", path: [], deletedAt: "2026-12-02T10:00:00Z", deletedByUserId: "gone" },
    ];
    const html = renderToStaticMarkup(<QueryClientProvider client={cache((queries) => queries.setQueryData(["legal-storage-trash", "ws"], { items }))}>
      <LegalStorageTrash client={client} workspaceId="ws" onRestored={() => {}} />
    </QueryClientProvider>);
    expect(html).toContain("Contract.docx");
    expect(html).toContain("From LegalStorage › Acme › Contracts");
    expect(html).toContain("by Anna Weber");
    expect(html).toContain("From LegalStorage ·");
    expect(html.match(/Restore/g)?.length).toBe(2);
  });

  test("says when it is empty", () => {
    const html = renderToStaticMarkup(<QueryClientProvider client={cache((queries) => queries.setQueryData(["legal-storage-trash", "ws"], { items: [] }))}>
      <LegalStorageTrash client={client} workspaceId="ws" onRestored={() => {}} />
    </QueryClientProvider>);
    expect(html).toContain("Trash is empty");
  });
});

test("Legal storage versions: newest first, current marked, Restore asks and makes a new current version", () => {
  const result = Bun.spawnSync([process.execPath, fileURLToPath(new URL("./fixtures/legal-storage-versions.tsx", import.meta.url))], {
    cwd: fileURLToPath(new URL("..", import.meta.url)), stdout: "pipe", stderr: "pipe",
  });
  if (result.exitCode !== 0) throw new Error(new TextDecoder().decode(result.stderr));
  expect(new TextDecoder().decode(result.stdout)).toContain("Legal storage versions flow passed");
}, 30_000);

test("Files page: a file chosen with Upload is uploaded, in the dev app's StrictMode too", () => {
  const result = Bun.spawnSync([process.execPath, fileURLToPath(new URL("./fixtures/files-page-upload.tsx", import.meta.url))], {
    cwd: fileURLToPath(new URL("..", import.meta.url)), stdout: "pipe", stderr: "pipe",
  });
  if (result.exitCode !== 0) throw new Error(new TextDecoder().decode(result.stderr));
  expect(new TextDecoder().decode(result.stdout)).toContain("Files page upload flow passed");
}, 30_000);

test("Files suggests unconnected drives, skips empty suggestions and disconnects storage through either menu", () => {
  const result = Bun.spawnSync([process.execPath, fileURLToPath(new URL("./fixtures/files-add-storage.tsx", import.meta.url))], {
    cwd: fileURLToPath(new URL("..", import.meta.url)), stdout: "pipe", stderr: "pipe",
  });
  if (result.exitCode !== 0) throw new Error(new TextDecoder().decode(result.stderr));
  expect(new TextDecoder().decode(result.stdout)).toContain("Files add storage flow passed");
}, 30_000);

describe("Legal storage activity", () => {
  const entry = (id: string, action: string, fields: Partial<DmsActivityEntry> = {}): DmsActivityEntry => ({
    id, at: "2026-12-03T10:00:00Z", userId: "u1", action, folderId: "d1", fileId: null, revision: null, details: {}, item: "Court/Klage.docx", ...fields,
  });

  test("says who did what to which item, in plain words, with Load more", () => {
    const entries = [
      entry("3", "file.upload", { revision: 3 }),
      entry("2", "file.rename", { details: { from: "Entwurf.docx", to: "Klage.docx" } }),
      entry("1", "folder.delete", { userId: "gone", item: null, details: { name: "Alt" } }),
    ];
    const html = renderToStaticMarkup(<QueryClientProvider client={cache((queries) => queries.setQueryData(["legal-storage-activity", "ws", "Matters"], { pages: [{ entries, nextCursor: "1" }], pageParams: [undefined] }))}>
      <FolderActivityList client={client} workspaceId="ws" path="Matters" />
    </QueryClientProvider>);
    expect(html).toContain("Anna Weber uploaded “Court/Klage.docx” (version 3)");
    expect(html).toContain("Anna Weber renamed “Entwurf.docx” to “Klage.docx”");
    expect(html).toContain("Someone deleted the folder “Alt”");
    expect(html).toContain("Load more");
    expect(activityText(entry("4", "folder.link", { item: "Matters", details: { record: null } }), members)).toBe("Anna Weber removed the client or matter link from “Matters”");
    expect(activityText(entry("5", "file.revision.restore", { revision: 4, details: { from: 2 } }), members)).toBe("Anna Weber restored version 2 of “Court/Klage.docx” as version 4");
  });

  test("says when nothing happened yet", () => {
    const html = renderToStaticMarkup(<QueryClientProvider client={cache((queries) => queries.setQueryData(["legal-storage-activity", "ws", "Matters"], { pages: [{ entries: [], nextCursor: null }], pageParams: [undefined] }))}>
      <FolderActivityList client={client} workspaceId="ws" path="Matters" />
    </QueryClientProvider>);
    expect(html).toContain("Nothing has happened in this folder yet.");
  });
});
