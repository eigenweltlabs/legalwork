import { expect, test } from "bun:test";
import type { StorageRoot } from "@legalwork/types/file-storage";
import { drivePlaceLabel, drivePlaceOf, projectFolderLabel, validFolderName } from "../src/react-app/domains/workspace/project-folder-browser";

const roots: StorageRoot[] = [
  { id: "firm", name: "LegalWork storage", kind: "firm", writable: true, localPath: "/data/Drive" },
  { id: "disk:t", name: "T:", kind: "disk", service: "Network drive", writable: true, localPath: "/Volumes/Kanzlei" },
  { id: "projects", name: "Only on this computer", kind: "projects", writable: true },
];

test("where the matters live is a folder on one of the drives here", () => {
  // Not answered yet, or LegalWork storage: its top folder.
  expect(drivePlaceOf(null, roots)).toEqual({ kind: "drive", rootId: "firm", rootName: "LegalWork storage", path: "", localPath: "/data/Drive" });
  expect(drivePlaceOf({ kind: "legalwork" }, roots)).toMatchObject({ rootId: "firm", path: "" });
  // A folder on a network drive: that drive, at the folder.
  expect(drivePlaceOf({ kind: "folder", path: "/Volumes/Kanzlei/Mandate" }, roots)).toEqual({ kind: "drive", rootId: "disk:t", rootName: "T:", path: "Mandate", localPath: "/Volumes/Kanzlei/Mandate" });
  expect(drivePlaceOf({ kind: "local" }, roots)).toEqual({ kind: "local" });
  // A folder on no drive found now has no place yet.
  expect(drivePlaceOf({ kind: "folder", path: "/Volumes/KanzleiArchiv" }, roots)).toBeNull();
});

test("a place reads as its path on the Files page", () => {
  expect(drivePlaceLabel({ kind: "drive", rootId: "firm", rootName: "LegalWork storage", path: "Clients/Northstar", localPath: "/data/Drive/Clients/Northstar" })).toBe("LegalWork storage › Clients › Northstar");
  expect(drivePlaceLabel({ kind: "local" })).toBe("Only on this computer");
});

test("a project's folder names it: a folder used as it is, or a new one", () => {
  const folder = { kind: "drive" as const, rootId: "firm", rootName: "LegalWork storage", path: "Clients/Northstar", localPath: "/data/Drive/Clients/Northstar" };
  expect(projectFolderLabel({ kind: "existing", folder, name: "Northstar" })).toBe("LegalWork storage › Clients › Northstar");
  expect(projectFolderLabel({ kind: "new", place: folder, name: "Claim" })).toBe("LegalWork storage › Clients › Northstar › Claim");
  expect(projectFolderLabel({ kind: "new", place: { kind: "local" }, name: "Claim" })).toBe("Only on this computer › Claim");
  expect(["Claim 2026", "Müller ./. Schmidt"].map(validFolderName)).toEqual([true, false]);
  expect(["", "..", "Claim.", "A:B"].map(validFolderName)).toEqual([false, false, false, false]);
});
