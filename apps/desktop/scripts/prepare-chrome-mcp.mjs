import { execFileSync } from "node:child_process";
import { copyFile, cp, mkdir, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const desktop = fileURLToPath(new URL("../", import.meta.url));
const output = join(desktop, "resources", "chrome-mcp");
const require = createRequire(import.meta.url);
const mcp = require.resolve("@playwright/mcp");
const core = dirname(createRequire(mcp).resolve("playwright-core/package.json"));

// Playwright loads its protocol bundles and browser metadata relative to its
// package. Keep them together outside app.asar for the bundled Node runtime.
await rm(output, { recursive: true, force: true });
await mkdir(output, { recursive: true });
execFileSync("bun", ["build", "scripts/chrome-mcp.mjs", "--target=node", "--format=cjs",
  "--external=playwright-core", "--outfile", join(output, "index.cjs")], { cwd: desktop, stdio: "inherit" });
await cp(core, join(output, "node_modules", "playwright-core"), {
  recursive: true, filter: source => source !== join(core, "node_modules"),
});
await copyFile(join(dirname(mcp), "LICENSE"), join(output, "LICENSE-playwright-mcp"));
await copyFile(join(desktop, "node_modules/@modelcontextprotocol/sdk", "LICENSE"), join(output, "LICENSE-mcp-sdk"));
