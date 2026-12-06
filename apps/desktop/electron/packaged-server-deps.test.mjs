import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { findServerDepDrift } from "../scripts/check-server-deps.mjs";
import { findMissingServerImports } from "../scripts/check-packaged-server-imports.mjs";
import { findUnresolvedPackagedDependencies, knownUnresolved } from "../scripts/check-packaged-dependencies.mjs";

const require = createRequire(import.meta.url);
const builderRequire = createRequire(require.resolve("electron-builder"));
const libRequire = createRequire(builderRequire.resolve("app-builder-lib"));
const { createPackage, createPackageWithOptions } = libRequire("@electron/asar");

test("packaging catches a server import into an excluded plugin directory", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "legalwork-server-imports-"));
  const stage = path.join(root, "stage");
  const routes = path.join(stage, "server/dist/routes");
  const archive = path.join(root, "app.asar");
  try {
    await mkdir(routes, { recursive: true });
    await writeFile(path.join(routes, "sessions.js"), 'import { prompt } from "../opencode-plugins/recovery.js";\n');
    await createPackage(stage, archive);
    assert.deepEqual(findMissingServerImports(archive), [{ file: "server/dist/routes/sessions.js", specifier: "../opencode-plugins/recovery.js" }]);
    await mkdir(path.join(stage, "server/dist/reviews"));
    await writeFile(path.join(stage, "server/dist/reviews/recovery.js"), 'export const prompt = "Continue";\n');
    await writeFile(path.join(routes, "sessions.js"), 'import { prompt } from "../reviews/recovery.js";\n');
    const fixedArchive = path.join(root, "fixed.asar");
    await createPackage(stage, fixedArchive);
    assert.deepEqual(findMissingServerImports(fixedArchive), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// A missing mirror only surfaces after packaging -- the alpha/release workflows
// go straight from install to build:electron, so catch it here on every PR too.
test("desktop mirrors every server runtime dependency for the packaged asar", () => {
  const { missing, mismatched } = findServerDepDrift();
  assert.deepEqual(
    missing,
    [],
    `apps/desktop/package.json is missing server runtime deps: ${missing.join(", ")}`,
  );
  assert.deepEqual(mismatched, [], `Version ranges drifted from apps/server: ${mismatched.join(", ")}`);
});

// electron-builder only warns when its pnpm collector drops a module; the installed app then failed at run time
// (the updater could not load `debug`). The packaged startup check resolves every declared dependency in app.asar.
test("packaging catches a declared dependency that app.asar cannot resolve", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "legalwork-packaged-deps-"));
  const stage = path.join(root, "stage");
  const manifest = (directory, contents) => mkdir(path.join(stage, directory), { recursive: true })
    .then(() => writeFile(path.join(stage, directory, "package.json"), JSON.stringify(contents)));
  try {
    await manifest(".", { name: "@legalwork/desktop", dependencies: { "electron-updater": "6.8.3" }, devDependencies: { electron: "43" } });
    await manifest("node_modules/electron-updater", { name: "electron-updater", version: "6.8.3", dependencies: { "builder-util-runtime": "9.5.1" } });
    await manifest("node_modules/builder-util-runtime", { name: "builder-util-runtime", version: "9.5.1", dependencies: { debug: "^4", "sax": "^1" }, optionalDependencies: { fsevents: "*" } });
    // Nested and scoped packages resolve through their own and their parents' node_modules.
    await manifest("node_modules/builder-util-runtime/node_modules/sax", { name: "sax", version: "1.4.1", dependencies: { "@scope/helper": "1" } });
    await manifest("node_modules/@scope/helper", { name: "@scope/helper", version: "1.0.0" });
    const broken = path.join(root, "broken.asar");
    await createPackage(stage, broken);
    assert.deepEqual(findUnresolvedPackagedDependencies(broken),
      [{ package: "builder-util-runtime", version: "9.5.1", dependency: "debug", directory: "node_modules/builder-util-runtime" }]);
    // A dependency unpacked next to the archive (asarUnpack) counts as present.
    await manifest("node_modules/debug", { name: "debug", version: "4.4.3", dependencies: { ms: "^2" } });
    await manifest("node_modules/ms", { name: "ms", version: "2.1.3" });
    const fixed = path.join(root, "fixed.asar");
    await createPackageWithOptions(stage, fixed, { unpack: "**/node_modules/ms/**" });
    assert.deepEqual(findUnresolvedPackagedDependencies(fixed), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("every allowed unresolved dependency names a reason, and electron-builder lists only the desktop package", async () => {
  for (const [entry, reason] of knownUnresolved) {
    assert.match(entry, /^node_modules\/.+>.+$/);
    assert.ok(reason.length > 20, entry);
  }
  const config = await readFile(path.join(import.meta.dirname, "../electron-builder.yml"), "utf8");
  assert.match(config, /^beforePack: scripts\/electron-before-pack\.cjs$/m);
  const previous = process.env.pnpm_config_filter;
  try {
    await require("../scripts/electron-before-pack.cjs")();
    assert.equal(process.env.pnpm_config_filter, "@legalwork/desktop");
  } finally {
    if (previous === undefined) delete process.env.pnpm_config_filter; else process.env.pnpm_config_filter = previous;
  }
});
