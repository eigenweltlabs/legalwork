import assert from "node:assert/strict";
import { createRequire } from "node:module";
import path from "node:path";

const require = createRequire(import.meta.url);
const builderRequire = createRequire(require.resolve("electron-builder"));
const libRequire = createRequire(builderRequire.resolve("app-builder-lib"));
const { extractFile, listPackage } = libRequire("@electron/asar");

// Declared dependencies that are known not to resolve inside the package, each with the reason it is harmless.
// Anything else that does not resolve fails packaging: electron-builder only warns when its pnpm collector
// drops a module, and an installed app then fails at run time (the updater could not load `debug`).
export const knownUnresolved = new Map([
  // electron-builder keys a package printed first under an npm alias (string-width-cjs = string-width@4) by the
  // alias, so the plain name's stubs stay unresolved. Only command-line code needs these modules:
  ["node_modules/yargs>string-width", "yargs parses lighthouse's command line; the app imports lighthouse/core, which does not load yargs"],
  ["node_modules/cliui>string-width", "cliui formats yargs' help output (see yargs)"],
  ["node_modules/cliui>wrap-ansi", "cliui formats yargs' help output (see yargs)"],
  ["node_modules/wrap-ansi-cjs>string-width", "CommonJS alias used only by @isaacs/cliui's require() build"],
  ["node_modules/@isaacs/cliui>strip-ansi-cjs", "only @isaacs/cliui's require() build loads it; jackspeak imports the ES module build"],
]);

const packageJsonPattern = /^(?:.*\/)?node_modules\/(?:@[^/]+\/)?[^/]+\/package\.json$/;

/**
 * Resolves, the way Node does, every non-optional `dependencies` entry of the app's package.json and of every
 * package under node_modules. `files` are the archive's paths ("/"-separated, app.asar.unpacked included);
 * `read` returns a file's text.
 */
export function findUnresolvedDependencies(files, read) {
  const unresolved = [];
  for (const file of [...files].filter(file => file === "package.json" || packageJsonPattern.test(file)).sort()) {
    const manifest = JSON.parse(read(file));
    const optional = new Set(Object.keys(manifest.optionalDependencies ?? {}));
    const directory = path.posix.dirname(file);
    for (const name of Object.keys(manifest.dependencies ?? {}).filter(name => !optional.has(name))) {
      let found = false;
      for (let current = directory; !found; current = path.posix.dirname(current)) {
        if (path.posix.basename(current) !== "node_modules")
          found = files.has(path.posix.join(current === "." ? "" : current, "node_modules", name, "package.json"));
        if (current === ".") break;
      }
      if (!found) unresolved.push({ package: manifest.name ?? directory, version: manifest.version, dependency: name, directory });
    }
  }
  return unresolved;
}

export function findUnresolvedPackagedDependencies(archive) {
  const files = new Set(listPackage(archive).map(file => file.replaceAll("\\", "/").replace(/^\//, "")));
  // ASAR looks up entries using the host separator, including on Windows; unpacked entries are read from app.asar.unpacked.
  return findUnresolvedDependencies(files, file => extractFile(archive, file.split("/").join(path.sep)).toString("utf8"));
}

export function assertPackagedDependencies(archive) {
  const unexpected = findUnresolvedPackagedDependencies(archive).filter(item => !knownUnresolved.has(`${item.directory}>${item.dependency}`));
  assert.deepEqual(unexpected, [], `Packaged modules cannot resolve declared dependencies inside app.asar: ${JSON.stringify(unexpected)}`);
  console.log("PASS: every declared production dependency resolves inside app.asar");
}
