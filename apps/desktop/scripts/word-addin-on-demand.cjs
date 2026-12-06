const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { SHARED_FILES_MANIFEST } = require("./word-addin-shared.cjs");

// The Word add-in's own files (after sharing what the renderer already ships,
// about 24 MB) are used only by people who install the Office add-in. When a
// hosting location is configured for the build (LEGALWORK_WORD_ADDIN_URL),
// the installer keeps only a download plan pinning the size and SHA-256 of
// each file; the local server fetches and checks them the first time Word
// opens the pane (apps/server/src/word-addin-download.ts). The files are
// moved to <outDir>/word-addin/<key>/ for upload to <URL>/<key>/. Without the
// variable the add-in ships as before.
const DOWNLOAD_FILE = "download.json";

function files(root, relative = "") {
  return fs.readdirSync(path.join(root, relative), { withFileTypes: true }).flatMap((entry) => {
    const child = relative ? `${relative}/${entry.name}` : entry.name;
    return entry.isDirectory() ? files(root, child) : entry.isFile() ? [child] : [];
  });
}

function deferWordAddin({ resources, outDir, baseUrl }) {
  if (!baseUrl) return null;
  const url = new URL(baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`);
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) throw new Error("LEGALWORK_WORD_ADDIN_URL must be https");
  const addin = path.join(resources, "word-addin-dist");
  if (!fs.existsSync(path.join(addin, "taskpane.html"))) throw new Error("Missing Word add-in bundle");
  const plan = {};
  for (const name of files(addin).sort()) {
    if (name === SHARED_FILES_MANIFEST || name === DOWNLOAD_FILE) continue;
    const content = fs.readFileSync(path.join(addin, name));
    plan[name] = { sha256: createHash("sha256").update(content).digest("hex"), bytes: content.length };
  }
  const key = createHash("sha256").update(JSON.stringify(plan)).digest("hex").slice(0, 16);
  const target = path.join(outDir, "word-addin", key);
  fs.rmSync(target, { recursive: true, force: true });
  for (const name of Object.keys(plan)) {
    const destination = path.join(target, ...name.split("/"));
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.renameSync(path.join(addin, ...name.split("/")), destination);
  }
  for (const entry of fs.readdirSync(addin, { withFileTypes: true })) {
    if (entry.isDirectory()) fs.rmSync(path.join(addin, entry.name), { recursive: true, force: true });
  }
  fs.writeFileSync(path.join(addin, DOWNLOAD_FILE), `${JSON.stringify({ version: 1, baseUrl: new URL(`${key}/`, url).href, files: plan })}\n`);
  return { key, directory: target, files: Object.keys(plan).length, bytes: Object.values(plan).reduce((sum, file) => sum + file.bytes, 0) };
}

module.exports = { deferWordAddin };
