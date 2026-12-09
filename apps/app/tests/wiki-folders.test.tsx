/** @jsxImportSource react */
import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createLegalworkServerClient } from "../src/app/lib/legalwork-server";
import { WikiFoldersSection, wikiFolderOf } from "../src/react-app/domains/wiki/wiki-folders";

const client = createLegalworkServerClient({ baseUrl: "http://localhost:1", token: "synthetic", hostToken: "synthetic-host" });

test("a folder picked for a wiki is kept here by its path, else in its storage by the path there", () => {
  expect(wikiFolderOf({ input: { kind: "local", path: "/Volumes/Daten/Quellen" }, kind: "local", name: "Quellen", location: "Daten" }))
    .toEqual({ kind: "local", name: "Quellen", path: "/Volumes/Daten/Quellen" });
  expect(wikiFolderOf({ input: { kind: "cloud", connectionId: "team:abc", path: "Mandate/Acme" }, kind: "cloud", name: "Acme", location: "Mandate" }))
    .toEqual({ kind: "storage", name: "Acme", rootId: "team:abc", path: "Mandate/Acme" });
  expect(wikiFolderOf({ input: { kind: "legal-storage", folderId: "f1" }, kind: "legal-storage", name: "Urteile", location: "LegalStorage", storagePath: "Wissen/Urteile" }))
    .toEqual({ kind: "storage", name: "Urteile", rootId: "firm", path: "Wissen/Urteile" });
});

test("the wiki's Agent access lists its folders and where they are", () => {
  const queryClient = new QueryClient();
  queryClient.setQueryData(["files-roots", client.baseUrl, "wiki"], { roots: [{ id: "team:abc", name: "Kanzlei-Ablage", kind: "webdav", writable: true }] });
  const html = renderToStaticMarkup(<QueryClientProvider client={queryClient}><WikiFoldersSection client={client} workspaceId="wiki" onChange={() => {}} folders={[
    { id: "1", kind: "local", name: "Quellen", path: "/Volumes/Daten/Quellen" },
    { id: "2", kind: "storage", name: "Urteile", rootId: "firm", path: "Wissen/Urteile" },
    { id: "3", kind: "storage", name: "Acme", rootId: "team:abc", path: "Mandate/Acme" },
  ]} /></QueryClientProvider>);
  expect(html).toContain("/Volumes/Daten/Quellen");
  expect(html).toContain("LegalStorage › Wissen › Urteile");
  expect(html).toContain("Kanzlei-Ablage › Mandate › Acme");
  expect(html).toContain("Remove Urteile");
  queryClient.clear();
});
