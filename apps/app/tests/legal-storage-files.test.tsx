/** @jsxImportSource react */
import { describe, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import type { DmsTrashItem } from "@legalwork/types/legal-storage";
import { createLegalworkServerClient, type LegalworkTaskMember } from "../src/app/lib/legalwork-server";
import { LegalStorageTrash } from "../src/react-app/domains/files/legal-storage-trash";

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
    expect(html).toContain("From Legal storage › Acme › Contracts");
    expect(html).toContain("by Anna Weber");
    expect(html).toContain("From Legal storage ·");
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
