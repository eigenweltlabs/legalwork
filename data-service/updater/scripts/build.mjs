#!/usr/bin/env node
// Bundles the updater into dist/main.js. RELEASE_BUILD=1 (the release
// workflow) makes a released updater: it trusts only the release keys built
// into it, whatever its environment names (src/release.ts).
import { build } from "esbuild";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
await build({
  entryPoints: [path.join(root, "src/main.ts")],
  outfile: path.join(root, "dist/main.js"),
  bundle: true,
  platform: "node",
  target: "node24",
  format: "esm",
  sourcemap: true,
  define: { RELEASE_BUILD: process.env.RELEASE_BUILD === "1" ? "true" : "false" },
  banner: { js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);" },
  logLevel: "warning",
});
