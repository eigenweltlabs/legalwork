import { mock } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import * as os from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// Source tests need the generated skills and translations on a fresh checkout.
// The suite coordinator checks this once before starting isolated file workers.
// Direct bun invocations retain the fresh-checkout check.
if (process.env.LEGALWORK_TEST_PREPARED !== '1') {
  execFileSync("node", [fileURLToPath(new URL("../../scripts/gen-core-skills.mjs", import.meta.url)), "--check"]);
}

/**
 * Keeps every test off the real LegalWork profile. A server a test starts
 * without `configPath` falls back to ~/.config/legalwork: the installed app's
 * runtime DB and Eigenwelt sign-in, so its sync rounds ran against the firm
 * with the user's account and dropped their synced projects. Bun reads the
 * home folder once at startup, so homedir() is replaced rather than HOME.
 */
const home = mkdtempSync(join(os.tmpdir(), "legalwork-server-test-home-"));
// Native plugin fixtures live under the repo so normal dependency resolution
// applies. A clean checkout has no ignored scratch directory yet.
mkdirSync(new URL("../../.legalwork/scratch/", import.meta.url), { recursive: true });
const homedir = () => home;
mock.module("node:os", () => ({ ...os, homedir, default: { ...os, homedir } }));
// Child processes a test starts don't load this preload: the user's own home
// (sync apps' settings, which macOS may hold behind a privacy prompt) stays
// out of their reach too.
process.env.LEGALWORK_PLUGIN_DISCOVERY_HOME ??= home;

// Paths from the shell running the tests could point at the real profile too.
for (const name of [
  "LEGALWORK_SERVER_CONFIG",
  "LEGALWORK_RUNTIME_DB",
  "LEGALWORK_DATA_DIR",
  "LEGALWORK_PROJECTS_DIR",
  "LEGALWORK_BENCHMARKS_DB",
  "LEGALWORK_BENCHMARKS_DIR",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
]) {
  delete process.env[name];
}
