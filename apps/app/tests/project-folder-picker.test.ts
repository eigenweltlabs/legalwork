import { expect, test } from "bun:test";
import { computerFolder, folderNameFor, validFolderName } from "../src/react-app/domains/workspace/project-folder-picker";
import { folderPlace, heldDeletions, syncError } from "../src/react-app/domains/workspace/project-folder-connections";

test("a folder on this computer is named by its last part and placed in its parent", () => {
  expect(computerFolder("/Users/ben/Documents/Acme")).toEqual({ input: { kind: "local", path: "/Users/ben/Documents/Acme" }, kind: "local", name: "Acme", location: "/Users/ben/Documents" });
  expect(computerFolder("C:\\Matters\\Acme")).toMatchObject({ name: "Acme", location: "C:\\Matters" });
  expect(computerFolder("/")).toMatchObject({ name: "/", location: "/" });
});

test("a new folder named after the project takes only names every file system takes", () => {
  expect(folderNameFor("  Müller ./. Schmidt ")).toBe("Müller .-. Schmidt");
  expect(folderNameFor("Claim 2026.")).toBe("Claim 2026");
  expect(["Claim 2026", "Müller ./. Schmidt"].map(validFolderName)).toEqual([true, false]);
  expect(["", "..", "Claim.", "A:B"].map(validFolderName)).toEqual([false, false, false, false]);
  expect(validFolderName(folderNameFor("A/B: Merger?"))).toBe(true);
});

test("where a connected folder is reads from its place by kind and the folders it is in", () => {
  const folder = { id: crypto.randomUUID(), name: "Acme", shared: true, state: "ready" as const };
  expect(folderPlace({ ...folder, kind: "legal-storage", location: ["Clients", "Acme"] })).toBe("Legal storage › Clients");
  expect(folderPlace({ ...folder, kind: "local", location: ["Documents", "Acme"] })).toBe("On this computer › Documents");
  expect(folderPlace({ ...folder, kind: "cloud", location: ["Acme"] })).toBe("Connected storage");
});

test("a folder's sync problem and the deletions it holds back read only when the server says so", () => {
  const folder = { id: crypto.randomUUID(), kind: "legal-storage" as const, name: "Acme", shared: true, state: "syncing" as const, location: ["Acme"] };
  expect([syncError(folder), heldDeletions(folder)]).toEqual([undefined, 0]);
  expect([syncError({ ...folder, error: "Upload failed" }), heldDeletions({ ...folder, heldDeletions: 3 })]).toEqual(["Upload failed", 3]);
});
