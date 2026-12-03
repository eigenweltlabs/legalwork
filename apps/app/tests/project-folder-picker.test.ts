import { expect, test } from "bun:test";
import { computerFolder, folderNameFor, validFolderName } from "../src/react-app/domains/workspace/project-folder-picker";
import { legalStoragePath } from "../src/react-app/domains/workspace/project-folder-connections";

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

test("a Legal storage folder's path in the Files routes comes from where it is", () => {
  expect(legalStoragePath("Legal storage › Clients › Acme")).toBe("Clients/Acme");
  expect(legalStoragePath("Legal storage › Acme")).toBe("Acme");
});
