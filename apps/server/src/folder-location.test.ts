import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { folderLocation, parseDf, shareFromSource, shareFromUnc } from "./folder-location.js";
import { resolveWorkspaceFile } from "./project-storage-paths.js";

test("a mounted SMB share is named by server and share, not by its mount point", () => {
  const mounted = parseDf([
    "Filesystem                         512-blocks      Used Available Capacity  Mounted on",
    "//alice@fs01._smb._tcp.local/Treasury%20Dept  1953125000 878906250 1074218750    45%    /Volumes/Treasury Dept",
  ].join("\n"));
  expect(mounted).toEqual({ source: "//alice@fs01._smb._tcp.local/Treasury%20Dept", mount: "/Volumes/Treasury Dept" });
  expect(shareFromSource(mounted!.source)).toEqual({ server: "fs01", share: "treasury dept", path: "" });
  expect(shareFromSource("//FS01.firm.local/Mandate/Clients")).toEqual({ server: "fs01", share: "mandate", path: "Clients" });
  expect(shareFromSource("//10.0.0.5/Mandate")).toEqual({ server: "10.0.0.5", share: "mandate", path: "" });
});

test("NFS and WebDAV mounts are network shares; local disks are not", () => {
  expect(shareFromSource("nas:/export/Matters/")).toEqual({ server: "nas", share: "/export/matters", path: "" });
  expect(shareFromSource("https://dav.firm.example/remote.php/files")).toEqual({ server: "dav", share: "/remote.php/files", path: "" });
  expect(shareFromSource("/dev/disk3s5")).toBeNull();
  expect(shareFromSource("tmpfs")).toBeNull();
  expect(parseDf("Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/sda1 100 50 50 50% /")).toEqual({ source: "/dev/sda1", mount: "/" });
});

test("a drive an app serves from this computer is no network share", () => {
  expect(shareFromSource("http://127.0.0.1:8099/")).toBeNull();
  expect(shareFromSource("https://localhost:57437/DavWWWRoot")).toBeNull();
  expect(shareFromSource("//guest@localhost/Shared")).toBeNull();
  expect(shareFromUnc("\\\\localhost@SSL@57437\\DavWWWRoot\\Acme")).toBeNull();
  expect(shareFromUnc("\\\\127.0.0.1\\c$")).toBeNull();
  expect(shareFromSource("//fs01/Mandate")).toEqual({ server: "fs01", share: "mandate", path: "" });
});

test("UNC paths and mapped drives name the same share on every computer", () => {
  expect(shareFromUnc("\\\\fs01\\Treasury\\Clients\\Acme\\")).toEqual({ server: "fs01", share: "treasury", path: "Clients/Acme" });
  expect(shareFromUnc("\\\\fs01.firm.local\\Treasury")).toEqual({ server: "fs01", share: "treasury", path: "" });
  expect(shareFromUnc("\\\\?\\C:\\Users")).toBeNull();
  expect(shareFromUnc("")).toBeNull();
});

test("a folder on this computer is local", async () => {
  const folder = await mkdtemp(join(tmpdir(), "folder-location-"));
  try {
    expect(await folderLocation(folder)).toEqual({ kind: "local" });
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test("files in a connected folder are addressed by absolute path, never redirected to project support data", () => {
  const workspace = { path: "/data/projects/p1", contentPath: "/docs/Acme", folders: ["/Volumes/T/Acme"] };
  expect(resolveWorkspaceFile(workspace, "/Volumes/T/Acme/Contracts/nda.docx")).toEqual({
    path: "/Volumes/T/Acme/Contracts/nda.docx", root: "/Volumes/T/Acme", relativePath: "Contracts/nda.docx", reference: "/Volumes/T/Acme/Contracts/nda.docx",
  });
  expect(resolveWorkspaceFile(workspace, "/Volumes/T/Acme/.legalwork/notes.md").path).toBe("/Volumes/T/Acme/.legalwork/notes.md");
  expect(resolveWorkspaceFile(workspace, "/docs/Acme/Notes/a.md").reference).toBe("Notes/a.md");
  expect(() => resolveWorkspaceFile(workspace, "/Volumes/T/Other/x.docx")).toThrow();
  expect(() => resolveWorkspaceFile({ path: workspace.path, contentPath: workspace.contentPath }, "/Volumes/T/Acme/x.docx")).toThrow();
});
