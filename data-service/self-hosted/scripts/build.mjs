#!/usr/bin/env node
// Bundles the data service into dist/main.js: this service, its core
// (@teameigenweltlabs/data-service-core) with this service as its host, and their
// dependencies. The build fails if anything of Eigenwelt's control plane
// would be bundled: its packages are not this service's to run.
import { build } from "esbuild";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");

const result = await build({
  entryPoints: [path.join(root, "src/main.ts")],
  outfile: path.join(root, "dist/main.js"),
  bundle: true,
  platform: "node",
  target: "node24",
  format: "esm",
  sourcemap: true,
  metafile: true,
  // pg's optional native binding is never used.
  external: ["pg-native"],
  // Bundled CommonJS packages still call require() for Node's own modules.
  banner: { js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);" },
  logLevel: "warning",
});

const forbidden = Object.keys(result.metafile.inputs).filter((input) => /node_modules\/(@clerk|stripe|@nangohq|next|svix)\//.test(input));
if (forbidden.length) {
  console.error(`The data service would bundle control-plane packages:\n${forbidden.join("\n")}`);
  process.exit(1);
}
console.log(`built dist/main.js (${Object.keys(result.metafile.inputs).length} inputs)`);
