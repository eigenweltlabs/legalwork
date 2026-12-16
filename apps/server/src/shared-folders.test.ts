import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { remoteFolderSchema, type ProjectSharedFolder } from "@legalwork/types/workspace";
import { cloudPlace, cloudService, type CloudRoot } from "./cloud-folder.js";
import { certainPlace, FOLDER_MARKER, folderMarker, joinProjectRemote, locateSharedFolder, markSharedFolder, networkAddress, sameSharedFolder, sharedAddress, sharedFolderCandidates, sharedReference, splitProjectRemote, toRemoteFolder } from "./shared-folders.js";

function reference(location: Parameters<typeof sharedReference>[0], main: boolean): ProjectSharedFolder {
  const folder = sharedReference(location, main);
  if (!folder) throw new Error("No shared reference");
  return folder;
}

const acme = reference({ kind: "network", server: "fs01", share: "treasury", path: "Clients/Acme", volume: "T:" }, true);
const drive = reference({ kind: "cloud", service: "Google Drive", path: "Shared drives/Mandate/Acme" }, true);
const storage = { id: crypto.randomUUID(), connectionId: "team:box", connectionName: "Box", connectionFingerprint: "a".repeat(64), folder: { path: "Matter", name: "Matter" } };

test("one folder on a share is one reference on every computer, whatever it is mounted as", () => {
  const elsewhere = reference({ kind: "network", server: "FS01", share: "Treasury", path: "/clients/acme/", volume: "Treasury" }, false);
  expect(elsewhere.id).toBe(acme.id);
  expect(acme).toMatchObject({ kind: "network", main: true, name: "Acme", path: "Clients/Acme" });
  expect(sameSharedFolder(acme, elsewhere)).toBe(true);
  // An address on one computer may be the name on another; another share or folder is not the same.
  expect(sameSharedFolder(acme, { kind: "network", server: "10.0.0.5", share: "treasury", path: "Clients/Acme", volume: "T:" })).toBe(true);
  expect(sameSharedFolder(acme, { kind: "network", server: "fs02", share: "treasury", path: "Clients/Acme", volume: "T:" })).toBe(false);
  expect(sameSharedFolder(acme, { kind: "network", server: "fs01", share: "treasury", path: "Clients", volume: "T:" })).toBe(false);
});

test("a cloud folder is named by its service and the path inside it, never by the account's own folder", () => {
  expect(cloudService("GoogleDrive-anna@firm.example")).toBe("Google Drive");
  expect(cloudService("OneDrive-SharedLibraries-Firm")).toBe("SharePoint");
  expect(cloudService("OneDrive!S-1-5-21!Business1")).toBe("OneDrive");
  expect(cloudPlace("/Users/anna/Library/CloudStorage/GoogleDrive-anna@firm.example/Shared drives/Mandate/Acme",
    [{ service: "Google Drive", root: "/Users/anna/Library/CloudStorage/GoogleDrive-anna@firm.example" }], "darwin"))
    .toEqual({ service: "Google Drive", path: "Shared drives/Mandate/Acme" });
  expect(cloudPlace("G:\\Shared drives\\Mandate\\Acme", [{ service: "Google Drive", root: "G:\\" }], "win32")).toEqual({ service: "Google Drive", path: "Shared drives/Mandate/Acme" });
  expect(drive).toMatchObject({ kind: "cloud", service: "Google Drive", name: "Acme" });
  expect(sharedAddress(drive)).toBe("Google Drive › Shared drives/Mandate/Acme");
  // A whole sync folder names nothing a colleague can find again.
  expect(sharedReference({ kind: "cloud", service: "Dropbox", path: "" }, true)).toBeUndefined();
  expect(sharedReference({ kind: "cloud" }, true)).toBeUndefined();
  // Windows may start a SharePoint library's sync one level deeper than a Mac does.
  const library = reference({ kind: "cloud", service: "SharePoint", path: "Mandate - Documents/Acme" }, true);
  expect(sameSharedFolder(library, { kind: "cloud", service: "OneDrive", path: "Acme" })).toBe(true);
  expect(sameSharedFolder(library, { kind: "cloud", service: "OneDrive", path: "Other" })).toBe(false);
});

test("only a firm-wide place is taken as the same folder without asking", () => {
  expect(certainPlace(acme)).toBe(true);
  expect(certainPlace(drive)).toBe(true);
  expect(certainPlace(reference({ kind: "cloud", service: "SharePoint", path: "Mandate - Documents/Acme" }, true))).toBe(true);
  expect(certainPlace(reference({ kind: "cloud", service: "Google Drive", path: "My Drive/Acme" }, true))).toBe(false);
  expect(certainPlace(reference({ kind: "cloud", service: "OneDrive", path: "Acme" }, true))).toBe(false);
});

test("references travel in the firm's folder list beside storage links and come apart again", () => {
  for (const folder of [acme, drive]) expect(remoteFolderSchema.parse(toRemoteFolder(folder))).toEqual(toRemoteFolder(folder));
  const joined = joinProjectRemote({ version: 1, folders: [storage], initialization: "ready" }, [acme, drive]);
  expect(joined?.folders.map((folder) => folder.id)).toEqual([storage.id, acme.id, drive.id]);
  expect(splitProjectRemote(joined!)).toEqual({ remote: { version: 1, folders: [storage], initialization: "ready" }, shared: [acme, drive] });
  // A project that never had any goes up as before; an emptied list goes up empty.
  expect(joinProjectRemote(undefined, undefined)).toBeUndefined();
  expect(joinProjectRemote(undefined, [])).toEqual({ version: 1, folders: [], initialization: "none" });
  const wire = toRemoteFolder(acme);
  expect(splitProjectRemote({ version: 1, folders: [{ ...wire, folder: { ...wire.folder, namespace: "shared:broken" } }], initialization: "none" })).toEqual({ remote: { version: 1, folders: [], initialization: "none" }, shared: [] });
});

test("another computer finds the folder under its own drive letter, mount point or sync folder", () => {
  const treasury = { server: "fs01", share: "treasury", path: "" };
  const none = { mounts: [], clouds: [] };
  expect(sharedFolderCandidates(acme, { ...none, mounts: [{ share: treasury, root: "/Volumes/Treasury" }, { share: { ...treasury, server: "fs02" }, root: "/Volumes/Other" }] }, "darwin")).toEqual(["/Volumes/Treasury/Clients/Acme"]);
  expect(sharedFolderCandidates(acme, { ...none, mounts: [{ share: { ...treasury, path: "clients" }, root: "/Volumes/Clients" }, { share: { ...treasury, path: "Archive" }, root: "/Volumes/Archive" }] }, "darwin")).toEqual(["/Volumes/Clients/Acme"]);
  expect(sharedFolderCandidates(acme, { ...none, mounts: [{ share: treasury, root: "T:\\" }] }, "win32")).toEqual(["T:\\Clients\\Acme", "\\\\fs01\\treasury\\Clients\\Acme"]);
  expect(sharedFolderCandidates(drive, { ...none, clouds: [{ service: "Google Drive", root: "/Users/ben/Library/CloudStorage/GoogleDrive-ben@firm.example" }] }, "darwin"))
    .toEqual(["/Users/ben/Library/CloudStorage/GoogleDrive-ben@firm.example/Shared drives/Mandate/Acme"]);
  const library = reference({ kind: "cloud", service: "SharePoint", path: "Mandate - Documents/Acme" }, true);
  expect(sharedFolderCandidates(library, { ...none, clouds: [{ service: "OneDrive", root: "C:\\Users\\ben\\Firm\\Mandate - Documents" }] }, "win32"))
    .toEqual(["C:\\Users\\ben\\Firm\\Mandate - Documents\\Mandate - Documents\\Acme", "C:\\Users\\ben\\Firm\\Mandate - Documents\\Acme"]);
  // A tresor synced on one computer is the same tresor on another's Tresorit Drive.
  const drives = [{ service: "Tresorit", root: "T:\\" }, { service: "Tresorit", root: "\\\\tresoritdrive_ab12.drive.tresorit.com\\Tresorit Drive(AB-12)" }];
  const tresor = reference({ kind: "cloud", ...cloudPlace("/Users/anna/Tresorit/Mandate/Acme", [{ service: "Tresorit", root: "/Users/anna/Tresorit" }], "darwin") }, true);
  expect(sharedFolderCandidates(tresor, { ...none, clouds: drives }, "win32")).toContain("T:\\Mandate\\Acme");
  expect(cloudPlace("\\\\tresoritdrive_ab12.drive.tresorit.com\\tresorit drive(ab-12)\\Mandate\\Acme", drives, "win32")).toEqual({ service: "Tresorit", path: "Mandate/Acme" });
  // A tresor synced to a folder of its own choice is still that tresor, and holds only its own folders.
  const elsewhere: CloudRoot[] = [...drives, { service: "Tresorit", root: "D:\\Akten\\Mandate", partial: true, path: "Mandate" }];
  expect(cloudPlace("D:\\Akten\\Mandate\\Acme", elsewhere, "win32")).toEqual({ service: "Tresorit", path: "Mandate/Acme" });
  expect(sharedFolderCandidates(tresor, { ...none, clouds: elsewhere }, "win32")).toEqual(["T:\\Mandate\\Acme", "\\\\tresoritdrive_ab12.drive.tresorit.com\\Tresorit Drive(AB-12)\\Mandate\\Acme", "D:\\Akten\\Mandate\\Acme"]);
  expect(sharedFolderCandidates(reference({ kind: "cloud", service: "Tresorit", path: "Archiv/Acme" }, true), { ...none, clouds: elsewhere.slice(2) }, "win32")).toEqual([]);
  const place = { server: "fs01", share: "treasury", path: "Clients/Acme" };
  expect(networkAddress(place, "win32")).toBe("\\\\fs01\\treasury\\Clients\\Acme");
  expect(networkAddress(place, "darwin")).toBe("smb://fs01/treasury/Clients/Acme");
  expect(networkAddress({ server: "nas", share: "/export/matters", path: "Acme" }, "linux")).toBe("nas:/export/matters/Acme");
});

test("a folder is found only in the same service; Google Drive's top folder in any language; a personal place only offered", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "legalwork-shared-folders-")));
  try {
    const google = join(root, "GoogleDrive-ben@firm.example"), dropbox = join(root, "Dropbox");
    const clouds = [{ service: "Google Drive", root: google }, { service: "Dropbox", root: dropbox }];
    const places = { mounts: [], clouds };
    // Ben's Drive for desktop is in German; Dropbox has a folder at the same path.
    const shared = join(google, "Geteilte Ablagen", "Mandate", "Acme"), mine = join(google, "Meine Ablage", "Mandate", "Acme");
    await mkdir(join(dropbox, "Shared drives", "Mandate", "Acme"), { recursive: true });
    await mkdir(mine, { recursive: true });
    // Only his own My Drive has such a folder: it may be someone else's, so it is only offered.
    expect(await locateSharedFolder(drive, places)).toEqual({ maybe: mine });
    await mkdir(shared, { recursive: true });
    expect(await locateSharedFolder(drive, places)).toEqual({ at: shared });
    expect(sameSharedFolder(drive, { kind: "cloud", service: "Google Drive", path: "Geteilte Ablagen/Mandate/Acme" })).toBe(true);
    // Another service is never the same folder, whatever its path.
    expect(sameSharedFolder(drive, { kind: "cloud", service: "Dropbox", path: "Shared drives/Mandate/Acme" })).toBe(false);
    expect(await locateSharedFolder(drive, { mounts: [], clouds: [clouds[1]] })).toEqual({});
    const tresor = reference({ kind: "cloud", service: "Tresorit", path: "Mandate/Acme" }, true);
    expect(await locateSharedFolder(tresor, places)).toEqual({});
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a marked folder is surely the shared one, even in a personal place or under another name; marking adds, never doubles", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "legalwork-shared-folders-")));
  try {
    const nextcloud = join(root, "Nextcloud-ben");
    const places = { mounts: [], clouds: [{ service: "Nextcloud", root: nextcloud }] };
    const acmeHere = reference({ kind: "cloud", service: "Nextcloud", path: "Mandate/Acme" }, true);
    const here = join(nextcloud, "Mandate", "Acme"), alone = join(nextcloud, "Acme");
    await mkdir(here, { recursive: true });
    await mkdir(alone, { recursive: true });
    expect(await locateSharedFolder(acmeHere, places)).toEqual({ maybe: here });
    // The one shared on its own at the top of Ben's Nextcloud carries the marker: that one, for sure.
    await markSharedFolder(alone, acmeHere.id);
    expect(await locateSharedFolder(acmeHere, places)).toEqual({ at: alone });
    await markSharedFolder(alone, acmeHere.id);
    await markSharedFolder(alone, "another-connection");
    expect(await folderMarker(alone)).toEqual([acmeHere.id, "another-connection"]);
    expect(JSON.parse(await readFile(join(alone, FOLDER_MARKER), "utf8")).about).toContain("LegalWork");
    expect(await folderMarker(here)).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

