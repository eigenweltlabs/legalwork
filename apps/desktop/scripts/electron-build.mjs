import { spawnSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { engineBuildMode } from "../../../packages/opencode-release/prepare.mjs";
import { verifyPortableAssets } from "../../../scripts/ci/portable-assets.mjs";
import timing from "../../../scripts/ci/timing.cjs";
import { performance } from "node:perf_hooks";
import { prepareElectronNativeModules } from './electron-native-cache.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const desktopRoot = resolve(__dirname, "..");
const repoRoot = resolve(desktopRoot, "../..");
const electronSidecarDir = resolve(desktopRoot, "resources", "sidecars");
const electronRoot = resolve(desktopRoot, "electron");
const packagedServerRoot = resolve(desktopRoot, "server");

const pnpmCmd = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
const nodeCmd = process.execPath;
const engineMode = engineBuildMode(process.argv.slice(2));

function needsShell(command) {
  return process.platform === "win32" && /\.(cmd|bat)$/i.test(command);
}

function run(command, args, cwd, env) {
  const started = performance.now();
  const result = spawnSync(command, args, {
    cwd,
    stdio: "inherit",
    shell: needsShell(command),
    env: env ? { ...process.env, ...env } : process.env,
  });
  timing.recordSpan(`desktop:${args.join(' ')}`, started, { status: result.status });
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}

run(nodeCmd, [resolve(__dirname, "build-browser-controller.mjs")], desktopRoot);
run(nodeCmd, [resolve(repoRoot, "scripts/sandbox/verify-runtime.mjs")], desktopRoot);
run(nodeCmd, [resolve(__dirname, "prepare-node-runtime.mjs")], desktopRoot);
run(nodeCmd, [resolve(__dirname, "prepare-actaport-mcp.mjs")], desktopRoot);
run(nodeCmd, [resolve(__dirname, "prepare-opencode-sdk.mjs")], desktopRoot);
run(nodeCmd, [resolve(__dirname, "prepare-windows-arm64-speech.mjs")], desktopRoot);
if (!existsSync(resolve(desktopRoot, "node_modules/@ricky0123/vad-web/dist/silero_vad_legacy.onnx"))) {
  throw new Error("Bundled dictation speech detector missing; install desktop dev dependencies before packaging.");
}
run(nodeCmd, [resolve(__dirname, "prepare-sidecar.mjs"), "--engine-mode", engineMode, "--force", "--outdir", electronSidecarDir], desktopRoot);
run(nodeCmd, [resolve(__dirname, "build-key-monitor.mjs")], desktopRoot);
run(nodeCmd, [resolve(__dirname, "build-windows-launcher.mjs")], desktopRoot);
run(nodeCmd, [resolve(__dirname, "build-notifications.mjs")], desktopRoot);
// Build the server TS → JS so Electron can import it in-process
run(pnpmCmd, ["--filter", "legalwork-server", "build"], repoRoot);
// LEGALWORK_ELECTRON_BUILD tells Vite to emit relative asset paths so
// index.html resolves /assets/* correctly when loaded via file:// from
// inside the packaged .app bundle.
if (process.env.LEGALWORK_PREBUILT_UI === '1') verifyPortableAssets();
else {
run(pnpmCmd, ["--filter", "@legalwork/app", "build"], repoRoot, {
  LEGALWORK_ELECTRON_BUILD: "1",
});
// Office task pane bundle — electron-builder.yml ships apps/app/dist-word-addin
// as Resources/word-addin-dist. The dir is gitignored, and electron-builder
// silently skips a missing extraResources source, so build it here and fail
// loudly if the entry point is absent (the packaged add-in would otherwise
// 503 with word_addin_bundle_missing).
run(pnpmCmd, ["--filter", "@legalwork/app", "build:word-addin"], repoRoot);
}
const wordAddinDistDir = resolve(repoRoot, "apps", "app", "dist-word-addin");
if (!existsSync(resolve(wordAddinDistDir, "taskpane.html"))) {
  console.error(`Word add-in bundle missing after build: ${wordAddinDistDir}/taskpane.html`);
  process.exit(1);
}
// Copy constants.json next to server dist so the packaged asar can resolve it.
// Also patch the compiled import path so it works from both dev and packaged layouts.
const serverDistDir = resolve(repoRoot, "apps", "server", "dist");
const constantsSrc = resolve(repoRoot, "constants.json");
copyFileSync(constantsSrc, resolve(serverDistDir, "constants.json"));
// Every compiled module importing the repo-root constants.json needs the
// same rewrite (server.js: opencodeVersion).
for (const jsFile of ["server.js"]) {
  const jsPath = resolve(serverDistDir, jsFile);
  const jsSrc = readFileSync(jsPath, "utf8");
  const patched = jsSrc.replace(
    /from\s+["']\.\.\/\.\.\/\.\.\/constants\.json["']/,
    'from "./constants.json"',
  );
  if (patched !== jsSrc) {
    writeFileSync(jsPath, patched, "utf8");
  }
}
rmSync(packagedServerRoot, { recursive: true, force: true });
// The server build bundles its modules (apps/server/scripts/bundle-server.ts) and lists the files the
// package needs; the individual modules the bundle replaces stay out. The plugin bundles and
// constants.json are copied as before.
const serverPackageFiles = resolve(serverDistDir, "bundle", "package-files.json");
// Only when this build's embedded.js is the bundle's re-export (a stale list from another branch is ignored).
if (existsSync(serverPackageFiles) && readFileSync(resolve(serverDistDir, "embedded.js"), "utf8").startsWith("// Re-exports the bundled server")) {
  for (const file of [...JSON.parse(readFileSync(serverPackageFiles, "utf8")), "constants.json"]) {
    mkdirSync(dirname(resolve(packagedServerRoot, "dist", file)), { recursive: true });
    copyFileSync(resolve(serverDistDir, file), resolve(packagedServerRoot, "dist", file));
  }
  cpSync(resolve(serverDistDir, "opencode-plugins"), resolve(packagedServerRoot, "dist", "opencode-plugins"), { recursive: true });
} else {
  cpSync(serverDistDir, resolve(packagedServerRoot, "dist"), { recursive: true });
}
copyFileSync(resolve(repoRoot, "apps", "server", "package.json"), resolve(packagedServerRoot, "package.json"));
for (const fileName of readdirSync(electronRoot).filter((name) => /\.(mjs|cjs)$/.test(name)).sort()) {
  run(nodeCmd, ["--check", resolve(electronRoot, fileName)], repoRoot);
}
run(nodeCmd, [resolve(__dirname, "check-electron-bridge.mjs")], repoRoot);
run(nodeCmd, [resolve(__dirname, "check-server-deps.mjs")], repoRoot);
run(nodeCmd, [resolve(repoRoot, "apps/server/scripts/check-plugin-bundles.mjs"), resolve(packagedServerRoot, "dist/opencode-plugins")], repoRoot);
// pnpm installs for host Node; packaging needs the Electron native ABI.
// Respect cross-architecture release builds (for example x64 on an arm64 Mac).
const targetTriple = process.env.CARGO_CFG_TARGET_TRIPLE ?? process.env.TARGET;
const nativeArch = targetTriple?.startsWith("aarch64-") ? "arm64"
  : targetTriple?.startsWith("x86_64-") ? "x64" : process.arch;
prepareElectronNativeModules(nativeArch, () => run(pnpmCmd, ["exec", "electron-builder", "install-app-deps", `--arch=${nativeArch}`], desktopRoot));

process.stdout.write(
  `${JSON.stringify(
    {
      ok: true,
      renderer: "apps/app/dist",
      wordAddin: "apps/app/dist-word-addin",
      electronMain: "apps/desktop/electron/main.mjs",
      electronPreload: "apps/desktop/electron/preload.cjs",
    },
    null,
    2,
  )}\n`,
);
