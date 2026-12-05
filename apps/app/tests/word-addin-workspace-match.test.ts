import { describe, expect, test } from "bun:test";

import { comparablePath, matchWorkspaceForDocument } from "../src/word-addin/workspace-match";

const workspaces = [
  { id: "acme", path: "/Users/jo/Matters/Acme" },
  { id: "acme-nda", path: "/Users/jo/Matters/Acme/NDA" },
  { id: "beta", path: "/Users/jo/Matters/Beta" },
  { id: "remote", path: "" },
];

describe("matchWorkspaceForDocument", () => {
  test("matches a document inside a workspace folder", () => {
    const m = matchWorkspaceForDocument("/Users/jo/Matters/Beta/deal.docx", workspaces);
    expect(m?.id).toBe("beta");
  });

  test("picks the deepest (most specific) nested workspace", () => {
    const m = matchWorkspaceForDocument("/Users/jo/Matters/Acme/NDA/nda-v3.docx", workspaces);
    expect(m?.id).toBe("acme-nda");
  });

  test("falls back to the parent workspace when not in the nested one", () => {
    const m = matchWorkspaceForDocument("/Users/jo/Matters/Acme/term-sheet.xlsx", workspaces);
    expect(m?.id).toBe("acme");
  });

  test("is case-insensitive (mac/windows filesystems)", () => {
    const m = matchWorkspaceForDocument("/users/JO/matters/beta/Deal.docx", workspaces);
    expect(m?.id).toBe("beta");
  });

  test("returns null for a document outside every workspace", () => {
    expect(matchWorkspaceForDocument("/Users/jo/Desktop/scratch.docx", workspaces)).toBeNull();
  });

  test("does not match on a partial folder-name prefix", () => {
    // "/Users/jo/Matters/AcmeCorp" must NOT match the "Acme" workspace.
    expect(matchWorkspaceForDocument("/Users/jo/Matters/AcmeCorp/x.docx", workspaces)).toBeNull();
  });

  test("returns null for unsaved / cloud / empty inputs", () => {
    expect(matchWorkspaceForDocument(null, workspaces)).toBeNull();
    expect(matchWorkspaceForDocument("", workspaces)).toBeNull();
    expect(matchWorkspaceForDocument("https://contoso.sharepoint.com/x.docx", workspaces)).toBeNull();
  });

  test("ignores workspaces without a local path", () => {
    const m = matchWorkspaceForDocument("/somewhere/else.docx", [{ id: "remote", path: "" }]);
    expect(m).toBeNull();
  });
});

describe("Windows paths", () => {
  const project = { id: "matter", path: "C:\\Users\\Anna\\Matters\\Acme" };
  const share = { id: "share", path: "\\\\fileserver\\Legal\\Beta" };
  const cases: Array<[label: string, docPath: string, workspace: { id: string; path: string }, expected: string | null]> = [
    ["backslashes, as Word reports them", "C:\\Users\\Anna\\Matters\\Acme\\NDA.docx", project, "matter"],
    ["forward slashes", "C:/Users/Anna/Matters/Acme/NDA.docx", project, "matter"],
    ["lower-case drive letter and folder case", "c:\\users\\anna\\MATTERS\\acme\\NDA.docx", project, "matter"],
    ["mixed separators", "C:\\Users/Anna\\Matters/Acme\\sub\\NDA.docx", project, "matter"],
    ["repeated separators", "C:\\\\Users\\Anna\\\\Matters\\Acme\\NDA.docx", project, "matter"],
    ["workspace stored with a trailing separator", "C:\\Users\\Anna\\Matters\\Acme\\NDA.docx", { id: "matter", path: "C:\\Users\\Anna\\Matters\\Acme\\" }, "matter"],
    ["long-path prefix on the document", "\\\\?\\C:\\Users\\Anna\\Matters\\Acme\\NDA.docx", project, "matter"],
    ["long-path prefix on the workspace", "C:\\Users\\Anna\\Matters\\Acme\\NDA.docx", { id: "matter", path: "\\\\?\\C:\\Users\\Anna\\Matters\\Acme" }, "matter"],
    ["UNC share", "\\\\fileserver\\Legal\\Beta\\deal.docx", share, "share"],
    ["UNC share with forward slashes and other case", "//FileServer/legal/beta/deal.docx", share, "share"],
    ["UNC long-path prefix", "\\\\?\\UNC\\fileserver\\Legal\\Beta\\deal.docx", share, "share"],
    ["sibling folder with the same prefix", "C:\\Users\\Anna\\Matters\\AcmeCorp\\NDA.docx", project, null],
    ["other drive", "D:\\Users\\Anna\\Matters\\Acme\\NDA.docx", project, null],
    ["UNC path does not match a local folder", "\\\\Users\\Anna\\Matters\\Acme\\NDA.docx", { id: "matter", path: "\\Users\\Anna\\Matters\\Acme" }, null],
  ];
  for (const [label, docPath, workspace, expected] of cases) {
    test(label, () => {
      expect(matchWorkspaceForDocument(docPath, [workspace])?.id ?? null).toBe(expected);
    });
  }

  test("comparablePath keeps a drive root and the UNC marker", () => {
    expect(comparablePath("C:\\")).toBe("c:");
    expect(comparablePath("\\\\server\\share\\")).toBe("//server/share");
    expect(comparablePath("/Users/jo/Matters/")).toBe("/users/jo/matters");
  });
});
