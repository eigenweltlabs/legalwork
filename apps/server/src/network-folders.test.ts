import { expect, test } from "bun:test";
import { remoteFolderSchema } from "@legalwork/types/workspace";
import { joinProjectRemote, networkAddress, networkFolderCandidates, networkReference, sameNetworkFolder, splitProjectRemote, toRemoteFolder } from "./network-folders.js";

const acme = networkReference({ kind: "network", server: "fs01", share: "treasury", path: "Clients/Acme", volume: "T:" }, true);
const storage = { id: crypto.randomUUID(), connectionId: "team:box", connectionName: "Box", connectionFingerprint: "a".repeat(64), folder: { path: "Matter", name: "Matter" } };

test("one folder on a share is one reference on every computer, whatever it is mounted as", () => {
  const elsewhere = networkReference({ kind: "network", server: "FS01", share: "Treasury", path: "/clients/acme/", volume: "Treasury" }, false);
  expect(elsewhere.id).toBe(acme.id);
  expect(acme).toMatchObject({ main: true, name: "Acme", path: "Clients/Acme" });
  expect(sameNetworkFolder(acme, elsewhere)).toBe(true);
  // An address on one computer may be the name on another; another share or folder is not the same.
  expect(sameNetworkFolder(acme, { server: "10.0.0.5", share: "treasury", path: "Clients/Acme" })).toBe(true);
  expect(sameNetworkFolder(acme, { server: "fs02", share: "treasury", path: "Clients/Acme" })).toBe(false);
  expect(sameNetworkFolder(acme, { server: "fs01", share: "treasury", path: "Clients" })).toBe(false);
});

test("references travel in the firm's folder list beside storage links and come apart again", () => {
  const wire = toRemoteFolder(acme);
  expect(remoteFolderSchema.parse(wire)).toEqual(wire);
  const joined = joinProjectRemote({ version: 1, folders: [storage], initialization: "ready" }, [acme]);
  expect(joined?.folders.map((folder) => folder.id)).toEqual([storage.id, acme.id]);
  expect(splitProjectRemote(joined!)).toEqual({ remote: { version: 1, folders: [storage], initialization: "ready" }, network: [acme] });
  // A project that never had any goes up as before; an emptied list goes up empty.
  expect(joinProjectRemote(undefined, undefined)).toBeUndefined();
  expect(joinProjectRemote(undefined, [])).toEqual({ version: 1, folders: [], initialization: "none" });
  expect(splitProjectRemote({ version: 1, folders: [{ ...wire, folder: { ...wire.folder, namespace: "network:broken" } }], initialization: "none" })).toEqual({ remote: { version: 1, folders: [], initialization: "none" }, network: [] });
});

test("another computer finds the folder under its own drive letter or mount point", () => {
  const treasury = { server: "fs01", share: "treasury", path: "" };
  expect(networkFolderCandidates(acme, [{ share: treasury, root: "/Volumes/Treasury" }, { share: { ...treasury, server: "fs02" }, root: "/Volumes/Other" }], "darwin")).toEqual(["/Volumes/Treasury/Clients/Acme"]);
  expect(networkFolderCandidates(acme, [{ share: { ...treasury, path: "clients" }, root: "/Volumes/Clients" }, { share: { ...treasury, path: "Archive" }, root: "/Volumes/Archive" }], "darwin")).toEqual(["/Volumes/Clients/Acme"]);
  expect(networkFolderCandidates(acme, [{ share: treasury, root: "T:\\" }], "win32")).toEqual(["T:\\Clients\\Acme", "\\\\fs01\\treasury\\Clients\\Acme"]);
  expect(networkAddress(acme, "win32")).toBe("\\\\fs01\\treasury\\Clients\\Acme");
  expect(networkAddress(acme, "darwin")).toBe("smb://fs01/treasury/Clients/Acme");
  expect(networkAddress({ server: "nas", share: "/export/matters", path: "Acme" }, "linux")).toBe("nas:/export/matters/Acme");
});
