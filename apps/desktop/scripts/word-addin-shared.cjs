const fs = require("node:fs");
const path = require("node:path");

// The Word add-in bundle is built from the same sources as the app renderer;
// most of its files (about 900, 32 MB) are byte-identical to app-dist files.
// Ship each of them once: remove the add-in copy and list it in this
// manifest, which the local server reads to serve those paths from app-dist
// (apps/server/src/word-addin.ts, WORD_ADDIN_SHARED_FILES_MANIFEST).
const SHARED_FILES_MANIFEST = "app-dist-shared.json";

function files(root, relative = "") {
  return fs.readdirSync(path.join(root, relative), { withFileTypes: true }).flatMap((entry) => {
    const child = relative ? `${relative}/${entry.name}` : entry.name;
    return entry.isDirectory() ? files(root, child) : entry.isFile() ? [child] : [];
  });
}

function sameBytes(left, right) {
  const a = fs.statSync(left), b = fs.statSync(right);
  return a.size === b.size && fs.readFileSync(left).equals(fs.readFileSync(right));
}

function removeEmptyDirectories(directory) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) removeEmptyDirectories(path.join(directory, entry.name));
  }
  if (fs.readdirSync(directory).length === 0) fs.rmdirSync(directory);
}

function shareWordAddinFiles(resources) {
  const addin = path.join(resources, "word-addin-dist");
  const app = path.join(resources, "app-dist");
  if (!fs.existsSync(path.join(addin, "taskpane.html")) || !fs.existsSync(app)) return { shared: 0, bytes: 0 };
  const shared = [];
  let bytes = 0;
  for (const file of files(addin)) {
    if (file === SHARED_FILES_MANIFEST || file === "taskpane.html") continue;
    const own = path.join(addin, file), twin = path.join(app, file);
    if (!fs.existsSync(twin) || !fs.statSync(twin).isFile() || !sameBytes(own, twin)) continue;
    bytes += fs.statSync(own).size;
    fs.rmSync(own);
    shared.push(file);
  }
  for (const entry of fs.readdirSync(addin, { withFileTypes: true })) {
    if (entry.isDirectory()) removeEmptyDirectories(path.join(addin, entry.name));
  }
  fs.writeFileSync(path.join(addin, SHARED_FILES_MANIFEST), `${JSON.stringify({ version: 1, files: shared.sort() })}\n`);
  return { shared: shared.length, bytes };
}

module.exports = { SHARED_FILES_MANIFEST, shareWordAddinFiles };
