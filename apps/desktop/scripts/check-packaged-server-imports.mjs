import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import path from "node:path";
import { HOST_MODULES } from "../../server/scripts/host-modules.mjs";

const require = createRequire(import.meta.url);
const builderRequire = createRequire(require.resolve("electron-builder"));
const libRequire = createRequire(builderRequire.resolve("app-builder-lib"));
const { extractFile, listPackage } = libRequire("@electron/asar");
const serverRequire = createRequire(new URL("../../server/package.json", import.meta.url));
const { preProcessFile } = serverRequire("typescript");

export function findMissingServerImports(archive) {
  const files = new Set(listPackage(archive).map(file => file.replaceAll("\\", "/").replace(/^\//, "")));
  const missing = [];
  for (const file of files) {
    if (!file.startsWith("server/dist/") || file.startsWith("server/dist/opencode-plugins/") || !file.endsWith(".js") || file.endsWith(".test.js")) continue;
    // ASAR looks up entries using the host separator, including on Windows.
    const source = extractFile(archive, file.split("/").join(path.sep)).toString("utf8");
    for (const { fileName: specifier } of preProcessFile(source, true, true).importedFiles) {
      if (!specifier.startsWith(".")) continue;
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(file), specifier));
      if (!files.has(target)) missing.push({ file, specifier });
    }
  }
  return missing;
}

const serverSrc = new URL("../../server/src/", import.meta.url);

// Server modules the desktop loads by path (host-modules.mjs) that are not inside the archive, and the
// npm packages they need that would not resolve from there (koffi for the Windows API layer, from
// app.asar/node_modules; its native file is unpacked). `sourceExists` limits the list to this branch.
export function findMissingHostModules(archive, sourceExists = (module) => existsSync(new URL(module.replace(/\.js$/, ".ts"), serverSrc))) {
  const files = new Set(listPackage(archive).map(file => file.replaceAll("\\", "/").replace(/^\//, "")));
  const missing = HOST_MODULES.filter(module => sourceExists(module) && !files.has(`server/dist/${module}`)).map(module => `server/dist/${module}`);
  if (files.has("server/dist/windows-native/index.js") && !files.has("node_modules/koffi/package.json")) missing.push("node_modules/koffi/package.json");
  return missing;
}

export function assertPackagedServerImports(archive) {
  const missing = findMissingServerImports(archive);
  assert.deepEqual(missing, [], `Packaged server imports missing files: ${JSON.stringify(missing)}`);
  console.log("PASS: packaged server relative imports exist inside app.asar");
  const hostModules = findMissingHostModules(archive);
  assert.deepEqual(hostModules, [], `Server modules the desktop loads by path are missing from app.asar: ${JSON.stringify(hostModules)}`);
  console.log("PASS: server modules the desktop loads by path exist inside app.asar");
}
