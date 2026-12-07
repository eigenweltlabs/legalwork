import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { findServerDepDrift } from "../scripts/check-server-deps.mjs";
import { findMissingHostModules, findMissingServerImports } from "../scripts/check-packaged-server-imports.mjs";
import { HOST_MODULES } from "../../server/scripts/host-modules.mjs";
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

// The desktop imports these by path (meeting detection, Dictate anywhere paste, ...): a package
// without them fails silently into "unsupported".
test("packaging catches a server module the desktop loads by path, and koffi for the Windows API layer", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "legalwork-host-modules-"));
  const stage = path.join(root, "stage");
  const sourceExists = (/** @type {string} */ module) => ["embedded.js", "windows-native/index.js", "windows-native/meeting-activity.js"].includes(module);
  try {
    await mkdir(path.join(stage, "server/dist/bundle"), { recursive: true });
    await writeFile(path.join(stage, "server/dist/embedded.js"), 'export * from "./bundle/embedded.js";\n');
    await createPackage(stage, path.join(root, "a.asar"));
    assert.deepEqual(findMissingHostModules(path.join(root, "a.asar"), sourceExists), ["server/dist/windows-native/index.js", "server/dist/windows-native/meeting-activity.js"]);
    await mkdir(path.join(stage, "server/dist/windows-native"));
    for (const name of ["index.js", "meeting-activity.js"]) await writeFile(path.join(stage, "server/dist/windows-native", name), `export * from "../bundle/${name}";\n`);
    await createPackage(stage, path.join(root, "b.asar"));
    assert.deepEqual(findMissingHostModules(path.join(root, "b.asar"), sourceExists), ["node_modules/koffi/package.json"]);
    await mkdir(path.join(stage, "node_modules/koffi"), { recursive: true });
    await writeFile(path.join(stage, "node_modules/koffi/package.json"), "{}\n");
    await createPackage(stage, path.join(root, "c.asar"));
    assert.deepEqual(findMissingHostModules(path.join(root, "c.asar"), sourceExists), []);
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

// The desktop loads some server modules by path from the embedded server's dist folder. The server bundle
// ships only the modules listed in apps/server/scripts/host-modules.mjs; a load of any other module fails
// in the package (ERR_MODULE_NOT_FOUND), and the callers turn that into "unsupported" without a word.
const electronDir = path.dirname(fileURLToPath(import.meta.url));
const serverSrc = path.resolve(electronDir, "..", "..", "server", "src");

/**
 * Server modules (paths relative to dist) that `source` loads by path.
 * @param {string} source
 */
function serverModulesLoadedByPath(source) {
  const found = new Set();
  // windowsNativeModulePath() and windowsNativeModulePath("meeting-activity.js")
  for (const match of source.matchAll(/windowsNativeModulePath\(\s*(?:["']([^"']+)["'])?\s*\)/g))
    found.add(`windows-native/${match[1] ?? "index.js"}`);
  // path.join(<server dist directory>, "word-addin.js")
  for (const match of source.matchAll(/join\(\s*([^;()]*(?:\([^;()]*(?:\([^;()]*\))?[^;()]*\))?[^;()]*?)\s*,\s*["']([^"']+\.js)["']\s*\)/g))
    if (/locateEmbeddedServerPath|serverDistDirectory|\bdist\b|\bdirectory\b|\bdir\b/.test(match[1]) && !/__dirname/.test(match[1])) found.add(match[2]);
  // path.resolve(…, "server", "dist", "embedded.js")
  for (const match of source.matchAll(/["']dist["']\s*,\s*["']([^"']+\.js)["']/g)) found.add(match[1]);
  return found;
}

function electronSources(directory = electronDir) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" || entry.name === "vendor" ? [] : electronSources(file);
    return /\.(mjs|cjs|js)$/.test(entry.name) && !/\.test\.mjs$/.test(entry.name) ? [file] : [];
  });
}

test("the scanner finds the by-path load forms the desktop uses", () => {
  const found = serverModulesLoadedByPath(`
    loading ??= import(pathToFileURL(windowsNativeModulePath()).href);
    workerData: { moduleUrl: pathToFileURL(windowsNativeModulePath("meeting-activity.js")).href },
    const { X } = await import(pathToFileURL(path.join(path.dirname(locateEmbeddedServerPath()), "browser-passwords.js")).href);
    const { Y } = await import(pathToFileURL(path.join(directory, "file-storage/oauth/vault.js")).href);
    const { Z } = await import(pathToFileURL(path.join(lifecycle.serverDistDirectory, "host-process.js")).href);
    const modulePath = join(dist, "word-addin.js");
    const devPath = path.resolve(electronDir, "..", "..", "server", "dist", "embedded.js");
    preload: path.join(__dirname, "preload.js"),
    return path.join(destinationDirectory, "index.mjs");
  `);
  assert.deepEqual([...found].sort(), ["browser-passwords.js", "embedded.js", "file-storage/oauth/vault.js", "host-process.js",
    "windows-native/index.js", "windows-native/meeting-activity.js", "word-addin.js"]);
});

test("every server module the desktop loads by path is a bundle entry and exists in the server source", () => {
  /** @type {Map<string, string[]>} */
  const loads = new Map();
  for (const file of electronSources())
    for (const module of serverModulesLoadedByPath(readFileSync(file, "utf8")))
      loads.set(module, [...(loads.get(module) ?? []), path.relative(electronDir, file)]);
  // The scan must see the loads every branch has; otherwise it silently checks nothing.
  for (const module of ["embedded.js", "file-storage/oauth/vault.js", "browser-passwords.js", "support-ticket.js", "word-addin.js"])
    assert.ok(loads.has(module), `expected the desktop to load ${module} by path`);
  for (const [module, files] of loads) {
    assert.ok(HOST_MODULES.includes(module), `${files.join(", ")} load(s) server/dist/${module}: add it to apps/server/scripts/host-modules.mjs`);
    assert.ok(existsSync(path.join(serverSrc, module.replace(/\.js$/, ".ts"))), `${files.join(", ")} load(s) server/dist/${module}, which has no source`);
  }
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
