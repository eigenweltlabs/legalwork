const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");

// The protected runtime (QEMU and the guest image, 339 MB on Windows) is used
// by agent commands with the sandbox on and by calendar deadline
// calculations. When a hosting location is configured for the build
// (LEGALWORK_SANDBOX_RUNTIME_URL), the installer ships only the runtime's
// manifest, which pins the SHA-256 of every file, plus a download plan; the
// server fetches and verifies the files on first use
// (apps/server/src/agent-sandbox/runtime-download.ts). The files are moved to
// <outDir>/sandbox-runtime/<key>/ for upload to <URL>/<key>/, where <key> is
// the manifest's own hash, so each release's signed files keep their own
// address. Without the variable the runtime ships as before.
const RUNTIME_DOWNLOAD_FILE = "download.json";

function deferSandboxRuntime({ resources, outDir, baseUrl }) {
  if (!baseUrl) return null;
  const url = new URL(baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`);
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) throw new Error("LEGALWORK_SANDBOX_RUNTIME_URL must be https");
  const directory = path.join(resources, "agent-sandbox");
  const raw = fs.readFileSync(path.join(directory, "manifest.json"));
  const manifest = JSON.parse(raw.toString("utf8"));
  const key = createHash("sha256").update(raw).digest("hex").slice(0, 16);
  const target = path.join(outDir, "sandbox-runtime", key);
  fs.rmSync(target, { recursive: true, force: true });
  fs.mkdirSync(target, { recursive: true });
  const bytes = {};
  for (const [name, sha256] of Object.entries(manifest.files)) {
    if (!/^[a-zA-Z0-9_.+-]+$/.test(name)) throw new Error("Invalid sandbox resource name");
    const source = path.join(directory, name);
    const content = fs.readFileSync(source);
    if (createHash("sha256").update(content).digest("hex") !== sha256) throw new Error(`Sandbox resource does not match its manifest: ${name}`);
    fs.writeFileSync(path.join(target, name), content);
    fs.rmSync(source);
    bytes[name] = content.length;
  }
  const remaining = fs.readdirSync(directory).filter((name) => name !== "manifest.json");
  if (remaining.length) throw new Error(`Unexpected sandbox resources outside the manifest: ${remaining.join(", ")}`);
  fs.writeFileSync(path.join(directory, RUNTIME_DOWNLOAD_FILE), `${JSON.stringify({ version: 1, baseUrl: new URL(`${key}/`, url).href, bytes }, null, 2)}\n`);
  return { key, directory: target, files: Object.keys(bytes).length, bytes: Object.values(bytes).reduce((sum, size) => sum + size, 0) };
}

module.exports = { RUNTIME_DOWNLOAD_FILE, deferSandboxRuntime };
