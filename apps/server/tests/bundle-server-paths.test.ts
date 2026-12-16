import { expect, test } from "bun:test";
import { posix, win32 } from "node:path";
import { bundlePaths, packageName } from "../scripts/bundle-server-paths";

test("only bare specifiers name packages; entry points as absolute paths never do", () => {
  expect(packageName("zod")).toBe("zod");
  expect(packageName("zod/v4")).toBe("zod");
  expect(packageName("@opencode/client/sdk")).toBe("@opencode/client");
  for (const path of ["./a.js", "../a.js", "/home/ci/apps/server/dist/embedded.js", "D:\\a\\legalwork\\apps\\server\\dist\\embedded.js",
    "d:/a/legalwork/apps/server/dist/embedded.js", "\\\\server\\share\\dist\\embedded.js"])
    expect(packageName(path)).toBeUndefined();
});

test("bundle paths on Windows: separators, drive-letter case and other drives", () => {
  const paths = bundlePaths("D:\\a\\legalwork\\apps\\server\\dist", win32);
  expect(paths.out).toBe("D:\\a\\legalwork\\apps\\server\\dist\\bundle");
  expect(paths.inDist("D:\\a\\legalwork\\apps\\server\\dist\\agent-sandbox\\web-worker-code.js")).toBe("agent-sandbox/web-worker-code.js");
  expect(paths.inDist("d:/a/legalwork/apps/server/dist/core-skills.js")).toBe("core-skills.js");
  expect(paths.inDist("D:\\a\\legalwork\\apps\\server\\package.json")).toBeUndefined();
  expect(paths.inDist("C:\\other\\dist\\core-skills.js")).toBeUndefined();
  expect(paths.fromOut("D:\\a\\legalwork\\apps\\server\\dist\\core-skills.js")).toBe("../core-skills.js");
  expect(paths.fromOut("D:\\a\\legalwork\\apps\\server\\package.json")).toBe("../../package.json");
  expect(paths.same("d:/a/legalwork/apps/server/package.json", "D:\\a\\legalwork\\apps\\server\\package.json")).toBe(true);
  expect(paths.key("d:/a/legalwork/apps/server/dist/x.js")).toBe(paths.key("D:\\a\\legalwork\\apps\\server\\dist\\x.js"));
});

test("bundle paths on POSIX", () => {
  const paths = bundlePaths("/home/ci/apps/server/dist", posix);
  expect(paths.out).toBe("/home/ci/apps/server/dist/bundle");
  expect(paths.inDist("/home/ci/apps/server/dist/agent-sandbox/web-worker-code.js")).toBe("agent-sandbox/web-worker-code.js");
  expect(paths.inDist("/home/ci/apps/server/package.json")).toBeUndefined();
  expect(paths.fromOut("/home/ci/apps/server/dist/core-skills.js")).toBe("../core-skills.js");
  expect(paths.same("/home/ci/apps/server/package.json", "/home/ci/apps/server/dist/../package.json")).toBe(true);
  expect(paths.same("/home/ci/apps/server/Package.json", "/home/ci/apps/server/package.json")).toBe(false);
});
