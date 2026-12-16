import { clearDesktopProfile } from "./reset-profile.mjs";
import { createShutdownGuard } from "./shutdown-guard.mjs";
import { execFileSync, spawn } from "node:child_process";
import { boundedShutdown } from "./bounded-shutdown.mjs";
import { createServer } from "node:http";
import { createReadStream, existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { Readable } from "node:stream";
import {
  chmod,
  cp,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parse as parseYaml } from "yaml";

import { app, autoUpdater, BaseWindow, BrowserWindow, WebContentsView, clipboard, desktopCapturer, dialog, globalShortcut, ipcMain as electronIpcMain, nativeImage, nativeTheme, net, Notification, powerMonitor, powerSaveBlocker, protocol, safeStorage, screen, session, shell, systemPreferences, utilityProcess } from "electron";
import { createActaportConnection, prepareActaportRuntime } from "./actaport.mjs";
import { notificationIcon, showNativeNotification } from "./desktop-notifications.mjs";
import { CommunicationNotifications } from "./communication-notifications.mjs";
import { configureRemoteDebugging } from "./remote-debugging.mjs";
import { configureFakeMediaForTests, installMediaPermissionHandlers } from "./media-permissions.mjs";
import { appendLoopbackFeatureFlags, disableLoopbackAudio, enableLoopbackAudio, isLoopbackCaptureArmed } from "./audio/loopback.mjs";
import { appendFeatures, isFeatureSwitch } from "./chromium-features.mjs";
import { captureAuthStatus, openCapturePermissionSettings, requestCapturePermission } from "./audio/capture-permissions.mjs";
import { DictationPermissions } from "./audio/dictation-permissions.mjs";
import { AppAudioTap } from "./audio/app-audio.mjs";
import { CallOverlay } from "./audio/call-overlay.mjs";
import { requestHudStopwatch } from "./audio/hud-stopwatch.mjs";
import { listenServerSyncEvents } from "./server-sync-events.mjs";
import { DictationHud } from "./audio/dictation-hud.mjs";
import { MeetingMonitor } from "./audio/meeting-monitor.mjs";
import { DictationMicrophones } from "./audio/dictation-microphones.mjs";
import { createWorkdayRecordingReporter } from "./workday-recordings.mjs";
import { RecorderService } from "./audio/recorder-service.mjs";
import { watchUserInput } from "./background-work.mjs";
import { requestRecorderServer } from "./audio/recorder-server-request.mjs";
import { SystemDictationService } from "./audio/system-dictation.mjs";
import { SystemKeyMonitor, resolveKeyMonitorPath } from "./audio/system-key-monitor.mjs";
import { PowerLifecycle, PowerSessions } from "./power-lifecycle.mjs";
import { createWorkdayDesktopCollector, desktopActivityOwner, macWorkdayAccessibility, readMacWorkdayForeground } from "./workday-desktop-activity.mjs";
import { createWindowsForegroundReader } from "./workday-windows-foreground.mjs";
import { AppTray } from "./tray.mjs";
import { createLauncherDraftStore } from "./launcher/draft-store.mjs";
import { LauncherService } from "./launcher/launcher-service.mjs";
import { LauncherWindow } from "./launcher/launcher-window.mjs";
import { LauncherOutputQueue } from "./launcher/output-queue.mjs";
import { OriginService, execHelper } from "./launcher/origin-service.mjs";
import { copyFilesToClipboard } from "./launcher/file-clipboard.mjs";
import { LauncherFileDrag } from "./launcher/file-drag.mjs";
import { ScreenCapture } from "./launcher/screen-capture.mjs";
import { RaycastPairing } from "./launcher/raycast-pairing.mjs";
import { pinWindowsProcessQoS } from "./windows-qos.mjs";
import { loadWindowsNative } from "./windows-native.mjs";
import { registerMigrationIpc } from "./migration.mjs";
import { createRuntimeManager, resolveLegalworkServerConfigPath } from "./runtime.mjs";
import { createServerProcessHost, serverProcessMode } from "./server-process-host.mjs";
import { NetworkWatch } from "./network-watch.mjs";
import { architectureInfo, findArchitectureDownload, normalizeRuntimeArch, resolveSystemArch as nativeSystemArch } from "./architecture.mjs";
import { createMcpOAuthCallbackBroker, watchMcpOAuthOwner } from "./mcp-oauth-callback.mjs";
import { createServerProcessStatus, SERVER_PROCESS_STATUS_EVENT } from "./server-process-host.mjs";
import { buildSupportBundleText, collectTechnicalSupportBundle, defaultSupportBundleFileName, readChatSupportLog } from "./support-bundle.mjs";
import { createSupportTicketConfirmations } from "./support-ticket.mjs";
import { installMainErrorLog, logWindowErrors } from "./main-error-log.mjs";
import {
  ELECTRON_UPDATER_FALLBACK_FEEDS,
  ELECTRON_UPDATER_FEEDS,
  registerUpdaterIpc,
} from "./updater.mjs";
import { createUiControlServer } from "./ui-control-server.mjs";
import { createOpenComputerUseIntegration } from "./open-computer-use.mjs";
import { assistantRecorderLibrary } from "./audio/assistant-recorder.mjs";
import { createApplicationMenu } from "./app-menu.mjs";
import { windowAppearanceOptions, windowsTitleBarOverlay } from "./window-chrome.mjs";
import { createStartupGate, keepStorageFlushed, rendererLoadedOrTimeout, startupMark } from "./startup-sequence.mjs";
import { createHttpRequests } from "./http-requests.mjs";
import { createEventStreams } from "./event-streams.mjs";
import { BROWSER_PRELOAD_CHANNELS, createBrowserPanel } from "./browser-panel.mjs";
import { resolveBrowserProject } from "./browser-project.mjs";
import { requireBrowserNetwork } from "./browser-network-policy.mjs";
import { createAppUrlMatcher, guardIpcMain, guardPreviewNavigation } from "./app-url.mjs";
import { createSafeOpen } from "./safe-open.mjs";
import { getApplicationsForFile } from "./file-applications.mjs";
import { composeAppleMailDraft, composeOutlookDraft } from "./mail-draft.mjs";
import { createWorkspaceStore } from "./workspace-store.mjs";
import { copyFilesIntoProject, resolveProjectFolder, dashboardFileImporter } from "./project-file-copy.mjs";
import { exportSkillFolder, readSkillArchive } from "./workspace-archive.mjs";
import { extractDescription } from "./skill-description.mjs";
import { parseSkillFrontmatter } from "./skill-frontmatter.mjs";
import { normalizeImportedSkill } from "./skill-import.mjs";
import { migrateInstalledWorkflows } from "./skill-migration.mjs";

const mcpOAuthCallbacks = createMcpOAuthCallbackBroker();
const openComputerUse = createOpenComputerUseIntegration({ getDataDir: () => app.getPath("userData") });
const mcpOAuthOwners = new WeakSet();
app.on("will-quit", () => mcpOAuthCallbacks.close());

// Privileged scheme for in-app recording playback. Must be registered before
// app "ready"; the handler is attached in whenReady. `stream` enables Range
// requests so <audio> can seek without loading the whole file into memory.
const RECORDING_AUDIO_SCHEME = "lw-recording";
protocol.registerSchemesAsPrivileged([
  {
    scheme: RECORDING_AUDIO_SCHEME,
    privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true },
  },
]);

// Live recordings are always webm, but imported files keep their original
// container (mp3, m4a, wav, …). Serve each with a matching Content-Type so the
// <audio> element can decode it — a webm type on an mp3 makes playback fail.
const RECORDING_AUDIO_MIME_BY_EXT = {
  ".webm": "audio/webm",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".mp4": "video/mp4",
  ".aac": "audio/aac",
  ".wav": "audio/wav",
  ".flac": "audio/flac",
  ".ogg": "audio/ogg",
  ".oga": "audio/ogg",
  ".opus": "audio/ogg",
  ".caf": "audio/x-caf",
  ".aif": "audio/aiff",
  ".aiff": "audio/aiff",
  ".mov": "video/quicktime",
  ".wma": "audio/x-ms-wma",
  ".3gp": "audio/3gpp",
};
function recordingAudioContentType(filePath) {
  return RECORDING_AUDIO_MIME_BY_EXT[path.extname(filePath).toLowerCase()] ?? "application/octet-stream";
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function actaportBundlePath(file) {
  return app.isPackaged ? path.join(process.resourcesPath, "actaport-mcp", file)
    : path.resolve(__dirname, "../../../packages/actaport-mcp/dist", file);
}
/** @type {ReturnType<typeof createActaportConnection> | undefined} */
let actaportConnection;
function getActaportConnection() {
  actaportConnection ??= createActaportConnection({ directory: app.getPath("userData"), safeStorage,
    loadVault: () => runtimeManager.credentialVault(),
    loadAuth: () => import(pathToFileURL(actaportBundlePath("auth.mjs")).href) });
  return actaportConnection;
}
function prepareActaportMcpRuntime() {
  return prepareActaportRuntime(path.dirname(actaportBundlePath("index.mjs")), path.join(app.getPath("userData"), "mcp", "actaport"));
}
app.on("will-quit", () => { void actaportConnection?.close(); });

// Where the app UI is served from: the dev server, or the built app folder.
const APP_START_URL = process.env.LEGALWORK_ELECTRON_START_URL?.trim() || process.env.ELECTRON_START_URL?.trim();
const APP_ROOT = app.isPackaged ? path.join(process.resourcesPath, "app-dist") : path.resolve(__dirname, "../../app/dist");
const isAppUrl = createAppUrlMatcher({ devServerUrl: APP_START_URL, appRoot: APP_ROOT });

// Browser preload events are validated by the owning panel; other desktop
// bridge channels remain restricted to LegalWork's own pages.
const ipcMain = guardIpcMain(electronIpcMain, {
  isTrustedUrl: isAppUrl,
  openChannels: BROWSER_PRELOAD_CHANNELS,
  onRejected: (channel, event) => console.warn(`[security] refused ${channel} from ${event?.senderFrame?.url ?? "an unknown page"}`),
});

/**
 * What an app window does with `window.open(url)`. Only LegalWork's own pages
 * may open as a window (they carry the desktop bridge); a local file goes to
 * its default app, and anything else to the safe external opener.
 * @param {string} url
 * @returns {import("electron").WindowOpenHandlerResponse}
 */
function openWindowDecision(url) {
  if (isAppUrl(url)) return { action: "allow" };
  if (String(url).startsWith("file://")) {
    try {
      void safeOpen.openPath(fileURLToPath(url));
    } catch {
      // Not a usable file URL (e.g. a host component) — nothing to open.
    }
    return { action: "deny" };
  }
  void safeOpen.openExternal(url);
  return { action: "deny" };
}

// Untrusted links may open only web/mail URLs. Files outside the document
// allowlist are revealed without launching their associated application.
const safeOpen = createSafeOpen({ shell });
const require = createRequire(import.meta.url);
const pty = require(["node", "pty"].join("-"));
const NATIVE_DEEP_LINK_EVENT = "legalwork:deep-link-native";
const APP_BUNDLE_IDENTIFIER = "com.eigenweltlabs.legalwork";
const DEV_APP_IDENTIFIER = "com.eigenweltlabs.legalwork.dev";
const isDevMode = process.env.LEGALWORK_DEV_MODE === "1" || (process.defaultApp && process.argv.includes("--legalwork-dev"));
const DESKTOP_PROTOCOL_SCHEME = isDevMode ? "legalwork-dev" : "legalwork";
const APP_NAME =
  process.env.LEGALWORK_ELECTRON_APP_NAME?.trim() ||
  (isDevMode ? "LegalWork - Dev" : "LegalWork");
const APP_IDENTIFIER =
  process.env.LEGALWORK_ELECTRON_APP_IDENTIFIER?.trim() ||
  (isDevMode ? DEV_APP_IDENTIFIER : APP_BUNDLE_IDENTIFIER);
// Our update feed mirrors GitHub's releases/latest/download file layout and
// redirects to the GitHub assets (see eigenwelt-website
// app/legalwork/update/[file]/route.ts). If it misbehaves, resolution falls
// back to GitHub directly so the arch-mismatch download flow never depends on
// our site being up. The URLs are defined once, in updater.mjs, so this flow
// and the self-updater can never point at different feeds.
const RELEASE_DOWNLOAD_BASE_URL = ELECTRON_UPDATER_FEEDS.stable;
const RELEASE_DOWNLOAD_FALLBACK_BASE_URL = ELECTRON_UPDATER_FALLBACK_FEEDS.stable;
const RELEASE_PAGE_URL = "https://github.com/eigenweltlabs/legalwork/releases/latest";

/** @returns {Promise<boolean>} */
function runChildProcess(executable, args, notInsertedCode = null) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { stdio: "ignore", windowsHide: true });
    const timeout = setTimeout(() => {
      child.kill();
      reject(new Error("Paste command timed out."));
    }, 10_000);
    child.once("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once("exit", (code) => {
      clearTimeout(timeout);
      if (code === 0) resolve(true);
      else if (notInsertedCode !== null && code === notInsertedCode) resolve(false);
      else reject(Object.assign(new Error(`Paste command exited with code ${code ?? "unknown"}.`), { exitCode: code }));
    });
  });
}

async function runSystemPasteCommand(platform) {
  if (platform === "darwin") {
    const helper = resolveKeyMonitorPath(app);
    if (existsSync(helper)) {
      try {
        return await runChildProcess(helper, ["--paste"], 4);
      } catch (error) {
        // An unresolved layout must not fall back to a different shortcut.
        if (error.exitCode === 3) throw error;
      }
    }
    return runChildProcess("/usr/bin/osascript", [
      "-e",
      'tell application "System Events" to keystroke "v" using command down',
    ]);
  }
  if (platform === "windows") {
    // SendInput through the Windows API: no PowerShell or C# compiler per paste.
    const native = await loadWindowsNative();
    if (!native) throw new Error("Windows keyboard input is unavailable.");
    if (!native.sendPasteShortcut()) throw new Error("Windows did not accept the paste keystroke.");
    return true;
  }
  return Promise.reject(new Error("Automatic paste is not available on this platform."));
}

function prepareSystemPasteCommand() {
  if (process.platform !== "darwin") return;
  const helper = resolveKeyMonitorPath(app);
  if (existsSync(helper)) void runChildProcess(helper, ["--prepare-paste"]).catch(() => {});
}

async function showSupportLogsProgressWindow(parent) {
  const dark = nativeTheme.shouldUseDarkColors;
  const background = dark ? "#0b0b0f" : "#ffffff";
  const foreground = dark ? "#f4f4f5" : "#18181b";
  const muted = dark ? "#a1a1aa" : "#71717a";
  const spinnerTrack = dark ? "rgba(244,244,245,.25)" : "rgba(24,24,27,.18)";
  const progressWindow = new BrowserWindow({
    width: 360,
    height: 180,
    title: "Collect Support Logs",
    show: false,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    modal: Boolean(parent),
    ...(parent ? { parent } : {}),
    backgroundColor: background,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  progressWindow.setMenu(null);
  await progressWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(`<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <style>
      html, body { height: 100%; margin: 0; background: ${background}; color: ${foreground}; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
      body { display: grid; place-items: center; }
      main { display: grid; gap: 10px; justify-items: center; padding: 24px; text-align: center; }
      .spinner { width: 24px; height: 24px; border: 2px solid ${spinnerTrack}; border-top-color: ${foreground}; border-radius: 50%; animation: spin .9s linear infinite; }
      .title { font-size: 15px; font-weight: 600; }
      .body { font-size: 13px; color: ${muted}; }
      @keyframes spin { to { transform: rotate(360deg); } }
    </style>
  </head>
  <body>
    <main>
      <div class="spinner" aria-hidden="true"></div>
      <div class="title">Collecting support logs</div>
      <div class="body">This can take a few seconds.</div>
    </main>
  </body>
</html>`)}`);
  progressWindow.show();
  return progressWindow;
}

// Collect the support-log bundle: ask the user where to save it (defaulting
// to the Desktop), write it there, and reveal it in the file manager so it
// can be attached to an email. Shared by the Help menu and the
// `supportBundleCollect` IPC command (boot error screen). Returns the saved
// path, or null when the user cancels the dialog. `runtimeManager` is created
// later at module scope; the click/IPC always happens after startup, so the
// late binding via closure is safe.
async function collectSupportLogsAndReveal(technical = false, days = 2) {
  let defaultDir;
  try {
    defaultDir = app.getPath("desktop");
  } catch {
    defaultDir = os.homedir();
  }
  const parent = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
  const options = {
    title: technical ? "Export Technical Diagnostics" : "Save Support Logs",
    defaultPath: path.join(defaultDir, technical ? defaultSupportBundleFileName().replace("support-", "diagnostics-").replace(/\.txt$/, ".json") : defaultSupportBundleFileName()),
    filters: technical ? [{ name: "JSON", extensions: ["json"] }] : [{ name: "Text", extensions: ["txt"] }],
  };
  const { canceled, filePath } = parent
    ? await dialog.showSaveDialog(parent, options)
    : await dialog.showSaveDialog(options);
  if (canceled || !filePath) return null;

  const progressWindow = await showSupportLogsProgressWindow(parent);
  try {
    if (technical) {
      const text = await collectDetailedSupportLogs(days);
      writeFileSync(filePath, text, { encoding: "utf8", mode: 0o600 });
      shell.showItemInFolder(filePath);
      return filePath;
    }
    // Give the progress window one paint before collecting diagnostics.
    await new Promise((resolve) => setTimeout(resolve, 80));
    writeFileSync(filePath, await collectSupportLogsText(), "utf8");
  } finally {
    if (!progressWindow.isDestroyed()) progressWindow.close();
  }

  shell.showItemInFolder(filePath);
  return filePath;
}

const applicationMenu = createApplicationMenu({
  appName: APP_NAME,
  getWindow: () => createMainWindow(),
  collectSupportLogs: () => {
    void collectSupportLogsAndReveal().catch((error) => {
      dialog.showErrorBox(
        "Collect Support Logs",
        `Could not write the support bundle: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
  },
});

const uiControlServer = createUiControlServer({
  getUserDataDir: () => app.getPath("userData"),
  appName: APP_NAME,
  appIdentifier: APP_IDENTIFIER,
  getWindow: () => createMainWindow(),
});

const terminalProcesses = new Map();
let nextTerminalId = 1;

function defaultTerminalShell() {
  if (process.platform === "win32") return process.env.COMSPEC || "powershell.exe";
  return process.env.SHELL || (process.platform === "darwin" ? "/bin/zsh" : "/bin/bash");
}

async function resolveTerminalCwd(cwd) {
  const fallback = os.homedir();
  if (typeof cwd !== "string" || !cwd.trim()) return fallback;
  const candidate = path.resolve(cwd);
  const info = await stat(candidate).catch(() => null);
  return info?.isDirectory() ? candidate : fallback;
}

function terminalForSender(event, terminalId) {
  const terminal = terminalProcesses.get(String(terminalId ?? ""));
  if (!terminal || terminal.webContentsId !== event.sender.id) return null;
  return terminal;
}

function killTerminal(terminalId) {
  const terminal = terminalProcesses.get(terminalId);
  if (!terminal) return;
  terminalProcesses.delete(terminalId);
  try { terminal.process.kill(); } catch { /* already gone */ }
}

function killTerminalsForWebContents(webContentsId) {
  for (const [terminalId, terminal] of terminalProcesses.entries()) {
    if (terminal.webContentsId === webContentsId) killTerminal(terminalId);
  }
}

// Production Electron shares the same on-disk state folder as the Tauri shell
// so in-place migration is a no-op for almost every file. Dev mode uses the
// separate dev identifier so it can run beside the production app.
//
// Override via LEGALWORK_ELECTRON_USERDATA so dogfooders can isolate their
// Electron install from the real Tauri app.
app.setName(APP_NAME);
app.setAppUserModelId(APP_IDENTIFIER);
if (process.platform === "darwin") {
  app.setActivationPolicy("regular");
}
const userDataOverride = process.env.LEGALWORK_ELECTRON_USERDATA?.trim();
// Isolated test profiles must not take over the installed app's deep links.
if (!userDataOverride) {
  if (app.isPackaged || isDevMode && process.platform === "darwin") {
    app.setAsDefaultProtocolClient(DESKTOP_PROTOCOL_SCHEME);
  } else if (isDevMode && process.platform === "win32") {
    app.setAsDefaultProtocolClient(DESKTOP_PROTOCOL_SCHEME, process.execPath, [fileURLToPath(import.meta.url), "--legalwork-dev"]);
  }
}
if (userDataOverride) {
  app.setPath("userData", userDataOverride);
} else {
  app.setPath(
    "userData",
    path.join(app.getPath("appData"), APP_IDENTIFIER),
  );
}
// After setName/setPath: the logs folder derives from the app name (macOS)
// or userData (Windows/Linux).
installMainErrorLog(() => app.getPath("logs"));

// Resolve and cache the app icon (reused for BrowserWindow + mac dock).
// Packaged builds ship icons via electron-builder config, but for `dev:electron`
// the Electron default icon is shown without this.
function resolveAppIconPath({ dark = false } = {}) {
  // The painted mark sits on a white plate; `dark` swaps in the same flower on
  // an ink plate. Only the live dock icon can follow the system theme — the
  // Finder/Launchpad icon is baked into the packaged .icns and cannot.
  const name = dark ? "icon-dark.png" : "icon.png";
  const candidates = [
    // Dev: match Tauri's separate dev icon so the dev app is visibly distinct.
    ...(isDevMode
      ? [
          path.resolve(__dirname, `../resources/icons/dev/${name}`),
          ...(dark ? [] : [
            path.resolve(__dirname, "../resources/icons/dev/128x128@2x.png"),
            path.resolve(__dirname, "../resources/icons/dev/icon-dev.icns"),
          ]),
        ]
      : []),
    // Repo-relative path to the Electron resource icon set.
    path.resolve(__dirname, `../resources/icons/${name}`),
    // Packaged: electron-builder copies extraResources but we fall back to this
    // if custom packaging ever exposes the icon here.
    path.join(process.resourcesPath ?? "", "icons", name),
  ];
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return null;
}

function isMacRunningUnderRosetta() {
  if (process.platform !== "darwin" || process.arch !== "x64") return false;
  try {
    return execFileSync("/usr/sbin/sysctl", ["-in", "sysctl.proc_translated"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim() === "1";
  } catch {
    return false;
  }
}

function resolveSystemArch() {
  return nativeSystemArch({
    platform: process.platform,
    appArch: process.arch,
    machine: typeof os.machine === "function" ? os.machine() : os.arch(),
    env: process.env,
    translated: app.runningUnderARM64Translation || isMacRunningUnderRosetta(),
  });
}

function resolveArchitectureInfo() {
  return architectureInfo({
    platform: process.platform,
    appArch: normalizeRuntimeArch(process.arch),
    systemArch: resolveSystemArch(),
    version: app.getVersion(),
    releaseUrl: RELEASE_PAGE_URL,
  });
}

const APP_ICON_PATH = resolveAppIconPath();
const APP_ICON_IMAGE = APP_ICON_PATH ? nativeImage.createFromPath(APP_ICON_PATH) : null;
const APP_ICON_DARK_PATH = resolveAppIconPath({ dark: true });
const APP_ICON_DARK_IMAGE = APP_ICON_DARK_PATH ? nativeImage.createFromPath(APP_ICON_DARK_PATH) : null;

// macOS only: the dock icon is the one surface we can repaint at runtime, so
// the ink-plate variant is used while the system is in dark mode. Falls back
// to the light plate whenever the dark asset is missing.
// The dock icon tracks the *system* appearance, not the in-app theme. They are
// not the same thing: setting an in-app appearance assigns nativeTheme
// .themeSource, which pins shouldUseDarkColors to that choice and hides the OS
// setting. Reading AppleInterfaceStyle out of NSUserDefaults is unaffected by
// that override, so it still reports what macOS itself is doing.
function systemPrefersDarkAppearance() {
  if (process.platform !== "darwin") return nativeTheme.shouldUseDarkColors;
  try {
    return systemPreferences.getUserDefault("AppleInterfaceStyle", "string") === "Dark";
  } catch {
    return nativeTheme.shouldUseDarkColors;
  }
}

function applyDockIcon() {
  if (process.platform !== "darwin" || !app.dock) return;
  const preferred = systemPrefersDarkAppearance() ? APP_ICON_DARK_IMAGE : APP_ICON_IMAGE;
  const image = preferred && !preferred.isEmpty() ? preferred : APP_ICON_IMAGE;
  if (image && !image.isEmpty()) app.dock.setIcon(image);
}

if (process.platform === "darwin") {
  try {
    systemPreferences.subscribeNotification(
      "AppleInterfaceThemeChangedNotification",
      () => applyDockIcon(),
    );
  } catch {
    // Falls back to the in-app theme signal below if the subscription fails.
  }
}
nativeTheme.on("updated", applyDockIcon);

// Windows are throttled while hidden (backgroundThrottling). Chromium's native
// occlusion tracking can report a maximised, foreground window as hidden and
// stop painting it (seen on a Windows Server VM's console session); a minimised
// window is reported hidden without it. Only minimising hides the window here:
// a window that is visible but covered by another one is not throttled.
if (process.platform === "win32") appendFeatures(app, "disable-features", ["CalculateNativeWinOcclusion"]);

startupMark("main-module-loaded");

// Apply extra Chromium flags from ELECTRON_EXTRA_LAUNCH_ARGS.
// Used in headless environments to pass e.g. --disable-gpu.
const extraLaunchArgs = (process.env.ELECTRON_EXTRA_LAUNCH_ARGS ?? "").trim();
if (extraLaunchArgs) {
  for (const arg of extraLaunchArgs.split(/\s+/)) {
    const cleaned = arg.replace(/^--/, "");
    if (!cleaned) continue;
    const eqIdx = cleaned.indexOf("=");
    if (eqIdx > 0 && isFeatureSwitch(cleaned.slice(0, eqIdx))) {
      appendFeatures(app, cleaned.slice(0, eqIdx) === "enable-features" ? "enable-features" : "disable-features", cleaned.slice(eqIdx + 1).split(","));
    } else if (eqIdx > 0) {
      app.commandLine.appendSwitch(cleaned);
    }
  }
}
// Browser automation uses the per-tab broker, not Chromium's global listener.
configureRemoteDebugging(app);
configureFakeMediaForTests(app, envFlagEnabled("LEGALWORK_ELECTRON_FAKE_MEDIA"));
// System-audio loopback (Recorder tab) needs Chromium feature flags on
// macOS/Linux before app-ready; Windows WASAPI loopback works out of the box.
appendLoopbackFeatureFlags(app);
// Hosted cloud removed: the desktop shell seeds an empty Den base URL so the
// bootstrap config never points at a remote control plane. Set a self-hosted
// Den URL here (and VITE_DEN_BASE_URL at build time) to opt cloud back in.
const DEFAULT_DEN_BASE_URL = "";
const DEFAULT_LOCAL_BASE_URL = "http://127.0.0.1:4096";
const FORCE_DESKTOP_REQUIRE_SIGNIN = envFlagEnabled("LEGALWORK_FORCE_SIGNIN");
const DEFAULT_DESKTOP_REQUIRE_SIGNIN = FORCE_DESKTOP_REQUIRE_SIGNIN;

function envFlagEnabled(name) {
  const value = process.env[name]?.trim().toLowerCase();
  return value === "1" || value === "true" || value === "yes" || value === "on";
}

const IDLE_ENGINE_INFO = Object.freeze({
  running: false,
  runtime: "direct",
  baseUrl: null,
  projectDir: null,
  hostname: null,
  port: null,
  opencodeUsername: null,
  opencodePassword: null,
  opencodeBinPath: null,
  opencodeBinSource: null,
  pid: null,
  lastStdout: null,
  lastStderr: null,
});

const IDLE_LEGALWORK_SERVER_INFO = Object.freeze({
  running: false,
  remoteAccessEnabled: false,
  host: null,
  port: null,
  baseUrl: null,
  connectUrl: null,
  mdnsUrl: null,
  lanUrl: null,
  clientToken: null,
  ownerToken: null,
  hostToken: null,
  managedOpencodeBinPath: null,
  managedOpencodeBinSource: null,
  pid: null,
  lastStdout: null,
  lastStderr: null,
});

const IDLE_ROUTER_INFO = Object.freeze({
  running: false,
  version: null,
  workspacePath: null,
  opencodeUrl: null,
  healthPort: null,
  pid: null,
  lastStdout: null,
  lastStderr: null,
});

let mainWindow = null;
const secondaryWindows = new Set();
const eventStreams = createEventStreams();
const httpRequests = createHttpRequests();
const pendingDeepLinks = [];
// Tells every app window when the server process stopped for good (the supervisor gave up restarting it),
// so the window asks for a restart of LegalWork instead of failing silently. A window opened later reads
// the same status on mount (legalwork:server-process:status). In-process mode has no supervisor: never stopped.
const serverProcessStatus = createServerProcessStatus((status) => {
  for (const window of [mainWindow, ...secondaryWindows]) {
    if (window && !window.isDestroyed()) window.webContents.send(SERVER_PROCESS_STATUS_EVENT, status);
  }
});

// Relay a content-free error signal to the renderer, which turns it into an
// `app_error` analytics event (only when the user has analytics enabled).
function relayAppError(source, error, service, exitCode = null) {
  try {
    const name =
      error instanceof Error
        ? error.name || "Error"
        : error && typeof error === "object" && "name" in error
          ? String(error.name)
          : "Error";
    if (mainWindow?.webContents && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("legalwork:app-error", {
        source,
        error_name: name,
        service,
        exit_code: typeof exitCode === "number" ? exitCode : null,
      });
    }
  } catch {
    // Never let error reporting throw.
  }
}
// `uncaughtExceptionMonitor` reports without suppressing Electron's default
// crash behavior (unlike `uncaughtException`).
process.on("uncaughtExceptionMonitor", (error) => {
  console.error("[main] Uncaught exception:", error);
  relayAppError("main_uncaught", error, "server");
});
process.on("unhandledRejection", (reason) => {
  console.error("[main] Unhandled rejection:", reason);
  relayAppError("main_unhandledrejection", reason, "server");
});

const browserPanel = createBrowserPanel({
  nativeImage,
  app, BaseWindow, WebContentsView, clipboard, session,
  loadBrowserPasswords: () => runtimeManager.browserPasswords(),
  resolveEngine: () => runtimeManager.engineInfo(),
  resolveLegalworkServer: () => runtimeManager.legalworkServerInfo(),
  authorizeBrowserAutomation: async (context) => requireBrowserNetwork(context, await runtimeManager.legalworkServerInfo()),
  resolveDownloadDirectory: async (context, windowUrl) => resolveBrowserProject(
    context, await workspaceStore.readWorkspaceState(), await runtimeManager.legalworkServerInfo(), windowUrl,
  ),
  resolveEngineDirectory: async (context, windowUrl) => resolveBrowserProject(
    context, await workspaceStore.readWorkspaceState(), await runtimeManager.legalworkServerInfo(), windowUrl, "engine",
  ),
  getWindow: () => mainWindow,
  getWindowForEvent: (event) => BrowserWindow.fromWebContents(event?.sender) ?? null,
  isAllowedAppNavigation: (url) => isAppUrl(url) || url === SHUTDOWN_SCREEN_URL,
  safeOpen,
});

const workspaceStore = createWorkspaceStore({
  app,
  defaultDenBaseUrl: DEFAULT_DEN_BASE_URL,
  defaultRequireSignin: DEFAULT_DESKTOP_REQUIRE_SIGNIN,
  forceRequireSignin: FORCE_DESKTOP_REQUIRE_SIGNIN,
});

// ── Local audio recording + transcription (Recorder tab) ──────────────────
const appAudioTap = new AppAudioTap({
  app,
  getTargetWebContents: () => (mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents : null),
});

// Refcounted 'prevent-app-suspension' blocker, held only while real work is
// in flight (recording, import, dictation transcribe+paste) — never while
// merely armed for the hotkey.
const powerSessions = new PowerSessions({ powerSaveBlocker });

// Keys, clicks and scrolls in the app's windows hold heavy background work back (background-work.mjs).
watchUserInput(app);

const workdayRecordings = createWorkdayRecordingReporter({
  directory: path.join(app.getPath("userData"), "workday-recording-outbox"),
  serverInfo: () => runtimeManager.legalworkServerInfo(),
});

/** @type {RecorderService | null} */
let recorderServiceInstance = null;
function recorderService() {
  if (!recorderServiceInstance) {
    recorderServiceInstance = new RecorderService({
      workdayRecordings,
      userDataDir: app.getPath("userData"),
      appAudioAvailable: () => appAudioTap.isAvailable(),
      powerSessions,
      pinProcessQoS: pinWindowsProcessQoS,
      resolveCloudConnection: (model) => recorderServerRequest("/transcription/connection", { model }),
      generateMeetingNotes: (input, signal) => recorderServerRequest("/transcription/summary", input, AbortSignal.any([signal, AbortSignal.timeout(100_000)])),
    });
    if (mainWindow && !mainWindow.isDestroyed()) {
      recorderServiceInstance.subscribe(mainWindow.webContents);
    }
  }
  return recorderServiceInstance;
}

async function recorderServerRequest(route, body, signal = AbortSignal.timeout(10_000)) {
  return requestRecorderServer(await runtimeManager.legalworkServerInfo(), route, body, signal);
}

const callOverlay = new CallOverlay({
  getMainWindow: () => mainWindow,
  onCreated: (window) => recorderService().subscribe(window.webContents),
  onVisibilityChange: (visible) => recorderService().broadcast({ type: "overlay-visibility", visible }),
});

const dictationHud = new DictationHud({
  stopwatchRequest: async (action, profileId, includeMatters) =>
    requestHudStopwatch(await runtimeManager.legalworkServerInfo(), action, profileId, includeMatters),
  watchServer: (onPoke, onLive) => listenServerSyncEvents(() => runtimeManager.legalworkServerInfo(), onPoke, { onLive }),
  onStart: () => systemDictation.toggleHandsFree(),
  onSetup: () => {
    void createMainWindow().then(window => {
      window.show(); window.focus();
      return window.webContents.executeJavaScript("window.location.hash = '/settings/recorder?tab=dictation'");
    }).catch(error => console.warn("[dictation-setup]", error.message));
  },
  onStop: () => recorderService().broadcast({ type: "system-dictation-stop" }),
  onCancel: () => systemDictation.cancel(),
  onMeetingStart: () => {
    if (["starting", "listening", "transcribing", "inserting"].includes(systemDictation.runtimeState)) return;
    meetingMonitor.requestStart();
  },
  onMeetingStop: () => recorderService().broadcast({ type: "meeting-recording-stop" }),
  onMeetingDismiss: () => {
    if (meetingMonitor.status().state === "error") meetingMonitor.setRecording({ state: "idle", error: null });
    else meetingMonitor.dismiss();
  },
  onMeetingOpen: () => { void openMeetingRecorder(); },
  onMicrophoneMenu: () => {
    void dictationMicrophones.refresh().then(state => dictationHud.showMicrophoneMenu(state, selection => {
      void dictationMicrophones.select(selection).catch(error => console.warn("[dictation-microphone]", error.message));
    })).catch(error => console.warn("[dictation-microphone]", error.message));
  },
  onAssistant: () => { void launcherService.toggle("hud"); },
});
let recorderRendererReady = false;
let pendingMeetingStart = null;
let pendingMeetingOpen = false;
// Assigned once the launcher service exists; meeting and dictation changes reach the panel through it.
let notifyLauncherVoice = () => {};
const meetingMonitor = new MeetingMonitor({
  app,
  onChange: status => {
    recorderService().broadcast({ type: "meeting-status", status });
    notifyLauncherVoice();
    void dictationHud.setMeeting(status).catch(error => console.warn("[meeting-hud]", error));
    syncBackgroundPresence();
  },
  onStart: title => {
    if (!recorderRendererReady) pendingMeetingStart = { title };
    else recorderService().broadcast({ type: "meeting-recording-start", title });
  },
});

async function openMeetingRecorder() {
  const window = await createMainWindow();
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
  if (!recorderRendererReady) pendingMeetingOpen = true;
  else recorderService().broadcast({ type: "meeting-recording-open" });
}
const systemKeyMonitor = new SystemKeyMonitor({ app, platform: process.platform });
const dictationPermissions = new DictationPermissions({
  app,
  systemPreferences,
  shell,
  captureAuthStatus,
  platform: process.platform,
});
const dictationMicrophones = new DictationMicrophones({
  userDataDir: app.getPath("userData"),
  nativeInputs: () => dictationPermissions.microphoneInputs(),
  onChange: status => {
    recorderService().broadcast({ type: "system-dictation-microphones", status });
    dictationHud.setMicrophone(status.activeName);
  },
});

/**
 * A monitor started under a stale/denied Input Monitoring grant keeps its
 * dead tap until respawned. Restart it the moment the grant becomes usable
 * (or when dictation is on but the monitor never came up), so hold-to-talk
 * and shortcut capture heal without an app restart.
 */
async function healDictationMonitor(readiness) {
  const becameUsable = dictationPermissions.inputMonitoringBecameUsable(readiness);
  const status = systemDictation.status();
  // With dictation enabled, supportsHold reflects whether the monitor is live.
  if (
    status.enabled
    && readiness.inputMonitoring === "granted"
    && (becameUsable || !status.supportsHold)
  ) {
    await systemDictation.refreshAfterResume();
  }
  return readiness;
}
const systemDictation = new SystemDictationService({
  userDataDir: app.getPath("userData"),
  platform: process.platform,
  globalShortcut,
  clipboard,
  systemPreferences,
  shell,
  runPasteCommand: runSystemPasteCommand,
  preparePaste: prepareSystemPasteCommand,
  keyMonitor: systemKeyMonitor,
  onToggle: () => recorderService().broadcast({ type: "system-dictation-toggle" }),
  onPress: () => recorderService().broadcast({ type: "system-dictation-press" }),
  onRelease: () => recorderService().broadcast({ type: "system-dictation-release" }),
  onCancel: (reason) => {
    const recorder = recorderService();
    recorder.broadcast({ type: "system-dictation-cancel", reason });
    // Reset and release native work even if the dev renderer is reloading.
    for (const [id, recording] of recorder.activeRecordings) {
      if (recording.meta.ephemeral) void recorder.cancelRecording(id).catch(() => {});
    }
  },
  onStatus: (status) => {
    recorderService().broadcast({ type: "system-dictation-status", status });
    syncBackgroundPresence();
  },
  onState: (state, message, locale) => {
    if (state !== "listening") dictationMicrophones.setActive(null);
    void dictationHud.setState(state === "cancelled" ? "idle" : state, message, locale).catch((error) => console.warn("[dictation-hud]", error));
  },
});

// ── Global Assistant launcher (quick panel, shortcuts, origin, capture) ────
const launcherWindow = new LauncherWindow({
  appRoot: APP_ROOT, startUrl: APP_START_URL, preloadPath: path.join(__dirname, "preload.cjs"), icon: APP_ICON_IMAGE, userDataDir: app.getPath("userData"),
  focusedDisplay: () => {
    const focused = BrowserWindow.getFocusedWindow();
    if (focused && focused !== launcherWindow.window) return screen.getDisplayMatching(focused.getBounds()).id;
    return launcherWindow.isVisible() ? launcherWindow.displayId : dictationHud.focusedDisplayId ?? null;
  },
  onVisibility: state => { launcherService.onVisibility(state.visible); syncBackgroundPresence(); },
  // While the panel has the keyboard, Escape works its layers; dictation's global Escape waits.
  onFocusChange: focused => { if (focused) systemDictation.suspendEscape(); else systemDictation.resumeEscape(); },
  onExpand: route => {
    // Only the main renderer listens for launcher navigation. Detached windows still supply the project context.
    void createMainWindow().then(win => {
      if (win.isDestroyed()) return;
      if (win.isMinimized()) win.restore();
      win.show(); win.focus();
      if (process.platform === "darwin") app.focus({ steal: true });
      const send = () => win.webContents.send("legalwork:navigate", route);
      if (win.webContents.isLoading()) win.webContents.once("did-finish-load", send); else send();
    });
  },
});
const launcherFileDrag = new LauncherFileDrag({ icon: file => app.getFileIcon(file, { size: "normal" }) });
const originService = new OriginService({
  helperPath: resolveKeyMonitorPath(app), exec: execHelper, clipboard,
  windowsHelperPath: path.join(app.isPackaged ? process.resourcesPath : path.join(__dirname, "../resources"), "helpers/LegalWorkLauncherOrigin.exe"),
  pasteText: text => systemDictation.pasteText(text),
});
const screenCapture = new ScreenCapture({ hiddenWhile: work => launcherWindow.hiddenWhile(work) });
const launcherOutputs = new LauncherOutputQueue({
  path: path.join(app.getPath("userData"), "launcher-outputs.json"),
  copy: text => clipboard.writeText(text),
  insert: async (id, text) => { launcherWindow.hide(); return originService.insert(id, text); },
  read: async task => {
    const info = assertLegalworkServerReady(await runtimeManager.legalworkServerInfo());
    const response = await fetch(`${info.baseUrl}/assistant/submissions/${encodeURIComponent(task.requestId)}/output`, {
      headers: { Authorization: `Bearer ${info.ownerToken || info.clientToken}`, ...(info.hostToken ? { "X-LegalWork-Host-Token": info.hostToken } : {}) },
      redirect: "error", signal: AbortSignal.timeout(15_000),
    });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`Assistant output is temporarily unavailable (${response.status}).`);
    return response.json();
  },
});
const raycastPairing = new RaycastPairing({ userDataDir: app.getPath("userData"), scheme: DESKTOP_PROTOCOL_SCHEME, serverInfo: () => runtimeManager.legalworkServerInfo() });
/** @type {WeakMap<import("electron").WebContents, import("@legalwork/types/launcher").LauncherWorkspaceContext>} */
const launcherWorkspaceContexts = new WeakMap();
const launcherService = new LauncherService({
  workspaceContext: () => { const window = BrowserWindow.getFocusedWindow(); return window ? launcherWorkspaceContexts.get(window.webContents) ?? null : null; },
  app, globalShortcut, userDataDir: app.getPath("userData"), window: launcherWindow, origin: originService, capture: screenCapture, pairing: raycastPairing,
  dictation: () => ({ ...systemDictation.status(), runtimeState: systemDictation.runtimeState }),
  meeting: () => meetingMonitor.status(),
  companion: state => { void dictationHud.setCompanion(state).catch(error => console.warn("[launcher-companion]", error)); },
  onPresenceChanged: () => syncBackgroundPresence(),
  dictate: () => recorderService().broadcast({ type: "system-dictation-toggle" }),
  record: () => { void openMeetingRecorder(); },
  // A recording started by another window's composer is a live microphone owner the panel must not compete with.
  composerRecording: () => [...recorderService().activeRecordings.keys()].some(id => recordingSenders.get(id) !== undefined && recordingSenders.get(id) !== launcherWindow.webContents()?.id),
});
/** Which renderer started each recording. @type {Map<string, number>} */
const recordingSenders = new Map();
notifyLauncherVoice = () => launcherService.notifyVoice();

// ── Background presence (tray + close-to-hide) ────────────────────────────
//
// Dictation users keep the app closed/hidden ~100% of the time, but the
// hotkey pipeline lives in the main window's renderer: capture (getUserMedia
// + AudioWorklet) runs there. So while "Dictate anywhere" is on (or a
// recording is still running), closing the window hides it instead of
// destroying it, and a tray icon keeps the app reachable.

let appIsQuitting = false;
let shutdownApproved = false;
// Native update installation closes windows before app's before-quit event.
// Mark the quit intent now so close-to-hide cannot block the installation.
autoUpdater.on("before-quit-for-update", () => { appIsQuitting = true; shutdownApproved = true; });
let windowsCloseHintShown = false;
const shutdownGuard = createShutdownGuard({ getWindows: () => [mainWindow, ...secondaryWindows], isQuitting: () => appIsQuitting });
// --hidden comes from the login-item registration (Windows args); macOS
// login-item launches are detected via wasOpenedAtLogin in whenReady.
let startHiddenPending = process.argv.includes("--hidden");

const appTray = new AppTray({
  appName: APP_NAME,
  icon: APP_ICON_IMAGE,
  onOpen: () => {
    void createMainWindow().then((win) => {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
    });
  },
  onQuit: () => {
    app.quit();
  },
});

function trayShortcutLabel(status) {
  if (!status.registered) return null;
  const parts = String(status.accelerator ?? "").split("+").filter(Boolean);
  if (parts.length === 0) return null;
  const labels = status.platform === "darwin"
    ? { CommandOrControl: "Cmd", Command: "Cmd", Super: "Cmd", Control: "Ctrl", Alt: "Option", Shift: "Shift", Fn: "Fn" }
    : { CommandOrControl: "Ctrl", Command: "Ctrl", Control: "Ctrl", Super: "Win", Alt: "Alt", Shift: "Shift", Fn: "Fn" };
  return parts.map((part) => labels[part] ?? part).join("+");
}

function keepAliveOnClose() {
  if (systemDictation.status().enabled || dictationHud.stopwatchState?.startedAt) return true;
  // The launcher's own background presence keeps the shortcut and tray entry alive after the window closes.
  if (launcherService.backgroundPresence()) return true;
  const meeting = meetingMonitor.status();
  if (meeting.detectionEnabled && meeting.detectionSupported) return true;
  // A call recording behind a closed window must finalize, not vanish.
  return (recorderServiceInstance?.activeRecordings.size ?? 0) > 0
    || (recorderServiceInstance?.backgroundRecordings.size ?? 0) > 0;
}

function syncBackgroundPresence() {
  if (!app.isReady() || appIsQuitting) return;
  const status = systemDictation.status();
  // A minimized window also reports !isVisible() on Windows, but that is not
  // background presence — only an explicit close-to-hide (hidden AND not
  // minimized) warrants a keepalive tray.
  const windowHidden = mainWindow !== null
    && !mainWindow.isDestroyed()
    && !mainWindow.isVisible()
    && !mainWindow.isMinimized();
  void dictationHud.setStatus(status).catch((error) => console.warn("[dictation-hud]", error));
  if (status.enabled || windowHidden || launcherService.backgroundPresence()) {
    // While the window is hidden the tray must exist even if dictation was
    // just disabled — on Windows it is the only way back into the app.
    const launcherSettings = launcherService.settings.get();
    const invoke = action => { void launcherService.invoke({ id: `tray_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`, action, source: "tray" }); };
    appTray.ensure({
      dictationEnabled: status.enabled,
      shortcutLabel: trayShortcutLabel(status),
      launcher: { shortcutLabel: trayShortcutLabel({ registered: launcherService.registry.isRegistered("launcher.open"), accelerator: launcherSettings.shortcut, platform: status.platform }), onOpen: () => invoke("open"), onFiles: () => invoke("files"), onAsk: () => invoke("ask"), onWork: () => invoke("work") },
    });
  } else {
    appTray.destroy();
  }
}

// ── System notifications (task announcements) ─────────────────────────────
//
// The renderer decides what to announce; the main process shows it, so a
// click can bring back a hidden or minimized window. A notification is kept
// referenced until it is clicked or dismissed — one that is garbage-collected
// loses its click. The click reaches the page as an event with the id; a page
// that is still loading (the window was re-created) only gets the window.
const DESKTOP_NOTIFICATION_CLICK_EVENT = "legalwork:desktop-notification-click";
const MAX_LIVE_NOTIFICATIONS = 50;
const liveNotifications = new Map();
const communicationNotifications = new CommunicationNotifications({
  load: () => createRequire(import.meta.url)(app.isPackaged
    ? path.join(process.resourcesPath, "helpers/LegalWorkNotifications.node")
    : fileURLToPath(new URL("../resources/helpers/LegalWorkNotifications.node", import.meta.url))),
  onClick: openNotificationTarget,
});

function openNotificationTarget(id) {
  void createMainWindow().then(win => {
    if (win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    if (process.platform === "darwin") app.focus({ steal: true });
    if (!win.webContents.isLoading()) win.webContents.send(DESKTOP_NOTIFICATION_CLICK_EVENT, { id });
  });
}

async function showDesktopNotification(input) {
  if (!Notification.isSupported()) return false;
  if (input?.backgroundOnly && BrowserWindow.getFocusedWindow()) return false;
  const id = String(input?.id ?? "").trim().slice(0, 200);
  const title = String(input?.title ?? "").trim().slice(0, 200);
  if (!id || !title) return false;
  const body = String(input?.body ?? "").slice(0, 500);
  const icon = notificationIcon(input?.iconDataUrl, nativeImage);
  if (process.platform === "darwin" && icon && input?.conversationId) {
    const result = await communicationNotifications.show({ id, title, body,
      conversationId: String(input.conversationId).slice(0, 200), avatarBase64: icon.toPNG().toString("base64") });
    if (result !== null) return result;
  }
  const notification = new Notification({ title, body, icon });
  const forget = () => {
    if (liveNotifications.get(id) === notification) liveNotifications.delete(id);
  };
  notification.on("click", () => {
    forget();
    openNotificationTarget(id);
  });
  notification.on("close", forget);
  liveNotifications.set(id, notification);
  while (liveNotifications.size > MAX_LIVE_NOTIFICATIONS) {
    const oldest = liveNotifications.keys().next().value;
    liveNotifications.delete(oldest);
  }
  return showNativeNotification(notification, { onFailure: forget });
}

function normalizePlatform(value) {
  if (value === "darwin" || value === "linux") return value;
  if (value === "win32") return "windows";
  return "linux";
}

function forwardedDeepLinks(argv) {
  return argv
    .slice(1)
    .map((entry) => entry.trim())
    .filter(
      (entry) =>
        entry.startsWith("legalwork://") ||
        entry.startsWith("legalwork-dev://") ||
        entry.startsWith("https://") ||
        entry.startsWith("http://"),
    );
}

function queueDeepLinks(urls) {
  const nextUrls = urls.filter(Boolean);
  if (nextUrls.length === 0) return;
  pendingDeepLinks.push(...nextUrls);
  if (mainWindow?.webContents) {
    mainWindow.webContents.send(NATIVE_DEEP_LINK_EVENT, nextUrls);
  }
}

function flushPendingDeepLinks() {
  if (!mainWindow?.webContents || pendingDeepLinks.length === 0) return;
  const urls = pendingDeepLinks.splice(0, pendingDeepLinks.length);
  mainWindow.webContents.send(NATIVE_DEEP_LINK_EVENT, urls);
}

const launcherDraftStore = createLauncherDraftStore(() => app.getPath("userData"));

function configHomePath() {
  if (process.env.XDG_CONFIG_HOME?.trim()) {
    return process.env.XDG_CONFIG_HOME.trim();
  }
  return path.join(os.homedir(), ".config");
}

let preparedOpencodeConfigRoot = null;

function globalOpencodeRoot() {
  return preparedOpencodeConfigRoot ?? path.join(configHomePath(), "opencode");
}

function execResult(ok, stdout = "", stderr = "", status = ok ? 0 : 1) {
  return { ok, status, stdout, stderr };
}

async function pathExists(targetPath) {
  try {
    await stat(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function isDirectory(targetPath) {
  try {
    return (await stat(targetPath)).isDirectory();
  } catch {
    return false;
  }
}

function sanitizeCommandName(raw) {
  const trimmed = String(raw ?? "").trim().replace(/^\/+/, "");
  if (!trimmed) return null;
  const safe = Array.from(trimmed)
    .filter((char) => /[A-Za-z0-9_-]/.test(char))
    .join("");
  return safe || null;
}

function escapeYamlScalar(value) {
  return JSON.stringify(String(value ?? ""));
}

function serializeCommandFrontmatter(command) {
  const template = String(command?.template ?? "").trim();
  if (!template) {
    throw new Error("command.template is required");
  }

  let output = "---\n";
  if (typeof command?.description === "string" && command.description.trim()) {
    output += `description: ${escapeYamlScalar(command.description.trim())}\n`;
  }
  if (typeof command?.agent === "string" && command.agent.trim()) {
    output += `agent: ${escapeYamlScalar(command.agent.trim())}\n`;
  }
  if (typeof command?.model === "string" && command.model.trim()) {
    output += `model: ${escapeYamlScalar(command.model.trim())}\n`;
  }
  if (command?.subtask === true) {
    output += "subtask: true\n";
  }
  output += `---\n\n${template}\n`;
  return output;
}

function validateSkillName(raw) {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(trimmed)) {
    throw new Error("skill name must be kebab-case");
  }
  return trimmed;
}

// Same 200-char cap as the server's validateSkillName. Rather than fail an
// over-long import, coerce the name into a valid, <=200-char kebab-case slug by
// dropping whole trailing words — so a too-long workflow still lands (and stays
// meaningful) instead of being rejected. Returns null only when nothing valid remains.
const MAX_SKILL_NAME_LENGTH = 200;
function fitSkillName(raw) {
  const cleaned = String(raw ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!cleaned) return null;
  if (cleaned.length <= MAX_SKILL_NAME_LENGTH) return cleaned;
  const words = cleaned.split("-");
  let candidate = words[0].slice(0, MAX_SKILL_NAME_LENGTH);
  for (let i = 1; i < words.length; i += 1) {
    const next = `${candidate}-${words[i]}`;
    if (next.length > MAX_SKILL_NAME_LENGTH) break;
    candidate = next;
  }
  return candidate.replace(/-+$/g, "") || null;
}

async function collectSupportLogsText() {
  const network = {
    systemProxyForGithub: await session.defaultSession.resolveProxy("https://api.github.com")
      .catch((error) => `unknown (${error.message})`),
    proxyEnv: Object.fromEntries(Object.entries(process.env)
      .filter(([name]) => /^(https?|all|no)_proxy$/i.test(name))
      .map(([name, value]) => [name, String(value).replace(/\/\/[^/@]*@/, "//<redacted>@")])),
  };
  return buildSupportBundleText({ app, runtimeManager, network });
}

/** @param {number} days @param {AbortSignal} [signal] */
async function collectDetailedSupportLogs(days, signal) {
  return collectTechnicalSupportBundle({ app, runtimeManager, serverInfo: await runtimeManager.legalworkServerInfo(), days, signal });
}

const supportTicketConfirmations = createSupportTicketConfirmations();

// Read once: the runtime manager and the start sequence in whenReady must agree on it.
const serverProcessHostMode = serverProcessMode({ userDataDirectory: app.getPath("userData") });
const runtimeManager = createRuntimeManager({
  app,
  // Chromium networking follows the system/PAC proxy and enterprise certificates.
  modelDownloadFetch: (url, init) => session.defaultSession.fetch(url, { ...init, credentials: "omit" }),
  // Host approvals are system UI: a card in the quick panel while it is open, otherwise a dialog on the main window.
  getApprovalWindow: () => mainWindow,
  presentApproval: (request, signal) => launcherService.presentApproval(request, signal),
  onLegalworkServerReady: () => raycastPairing.refresh().catch(error => console.warn("[launcher] Could not refresh Raycast pairing", error.message)),
  desktopSupport: {
    confirm: (signal) => {
      const focused = BrowserWindow.getFocusedWindow()?.webContents;
      const contents = focused && isAppUrl(focused.getURL()) ? focused : mainWindow?.webContents;
      if (!contents || contents.isDestroyed() || !isAppUrl(contents.getURL())) return Promise.resolve("cancel");
      return supportTicketConfirmations.request(contents, signal);
    },
    collectLogs: collectDetailedSupportLogs,
    readChatLog: (sessionId) => readChatSupportLog(app, sessionId),
  },
  desktopRoot: path.resolve(__dirname, ".."),
  listLocalWorkspacePaths: () => workspaceStore.listLocalWorkspacePaths(),
  recorder: {
    library: assistantRecorderLibrary({
      service: recorderService,
      trashItem: (file) => shell.trashItem(file),
      control: async (input) => {
        if (!mainWindow || mainWindow.isDestroyed()) throw new Error("Open LegalWork to control recording.");
        return mainWindow.webContents.executeJavaScript(`(async () => {
          if (!window.__legalworkRecorder) return { ok: false, error: "Recorder is not ready yet." };
          return window.__legalworkRecorder(${JSON.stringify(input)});
        })()`);
      },
    }),
    listRecordings: () => recorderService().listRecordings(),
    readRecording: async (id) => {
      if (!/^[a-zA-Z0-9_-]+$/.test(id)) return null;
      const detail = await recorderService().getRecording(id);
      return detail && !detail.meta.ephemeral ? detail : null;
    },
    listProjectRecordings: async (projectId) => (await recorderService().listRecordings())
      .filter((recording) => recording.projectIds?.includes(projectId))
      .map(({ id, title, durationMs, status, segmentCount }) => ({ id, title, durationMs, status, segmentCount })),
    readProjectRecording: async (projectId, id) => {
      if (!/^[a-zA-Z0-9_-]+$/.test(id)) return null;
      const linked = (await recorderService().listRecordings()).some((recording) => recording.id === id && recording.projectIds?.includes(projectId));
      if (!linked) return null;
      const detail = await recorderService().getRecording(id);
      return detail ? { segments: detail.segments } : null;
    },
    shareProjectRecordings: (projectId, folder, known, by) => recorderService().shareProjectRecordings(projectId, folder, known, by),
    exportProjectRecording: async (projectId, id, projectRoot) => {
      if (!/^[a-zA-Z0-9_-]+$/.test(id)) return false;
      const linked = (await recorderService().listRecordings()).some((recording) => recording.id === id && recording.projectIds?.includes(projectId));
      return linked && (await recorderService().exportToProject(id, projectRoot)) !== null;
    },
    status: (workspacePath) => recorderService().liveTranscriptStatus(workspacePath),
    setLiveTranscript: (enabled, workspacePath) => recorderService().setLiveTranscript(enabled, workspacePath),
  },
  // The agent runtime (orchestrator / opencode) runs as a child process; relay
  // an unexpected exit as a content-free `sidecar_exit` app_error. Intentional
  // stops/restarts are filtered out inside the runtime manager.
  onSidecarExit: (detail) => relayAppError("sidecar_exit", { name: "Error" }, "sidecar", detail?.exitCode ?? null),
  // The server runs in its own process unless LEGALWORK_SERVER_PROCESS=in-process (server-process-host.mjs).
  serverProcess: serverProcessHostMode === "utility" ? createServerProcessHost({
    fork: (modulePath) => {
      const child = utilityProcess.fork(modulePath, [], {
        serviceName: "legalwork-server",
        // Model downloads follow the window's network settings (proxy, enterprise certificates).
        session: session.defaultSession,
        // "inherit" does not reach a redirected stdout on Windows; keep the access log where it was.
        stdio: "pipe",
        // Development only: an inspector for the server process, under the same gate as the window's
        // remote debugging (configureRemoteDebugging never enables it in packaged builds).
        ...(app.commandLine.hasSwitch("remote-debugging-port") && /^\d{4,5}$/.test(process.env.LEGALWORK_SERVER_PROCESS_INSPECT ?? "")
          ? { execArgv: [`--inspect=127.0.0.1:${process.env.LEGALWORK_SERVER_PROCESS_INSPECT}`] } : {}),
      });
      child.stdout?.pipe(process.stdout);
      child.stderr?.pipe(process.stderr);
      return child;
    },
    entryPath: path.join(__dirname, "server-process.mjs"),
    // Resolved at the first start: the logs path is not available before the app is ready.
    logsDirectory: () => app.getPath("logs"),
    onStateChange: serverProcessStatus.onStateChange,
  }) : null,
});

let runtimeDisposedForQuit = false;
let runtimeDisposeInProgress = false;
let runtimeBootstrapPromise = null;

// The only non-app page the main window may show (allowed by name in the
// navigation guard).
const SHUTDOWN_SCREEN_URL = `data:text/html;charset=utf-8,${encodeURIComponent(`<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <style>
      html, body { height: 100%; margin: 0; background: #0b0b0f; color: #f4f4f5; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
      body { display: grid; place-items: center; }
      main { display: grid; gap: 10px; justify-items: center; }
      .spinner { width: 22px; height: 22px; border: 2px solid rgba(244,244,245,.25); border-top-color: #f4f4f5; border-radius: 50%; animation: spin .9s linear infinite; }
      .title { font-size: 15px; font-weight: 600; }
      .body { font-size: 13px; color: #a1a1aa; }
      @keyframes spin { to { transform: rotate(360deg); } }
    </style>
  </head>
  <body>
    <main>
      <div class="spinner" aria-hidden="true"></div>
      <div class="title">Stopping LegalWork services</div>
      <div class="body">Closing local workers and background services...</div>
    </main>
  </body>
</html>`)}`;

function showShutdownScreen() {
  const win = mainWindow;
  if (!win || win.isDestroyed()) return;
  try {
    win.show();
    win.webContents.loadURL(SHUTDOWN_SCREEN_URL);
  } catch {
    // Ignore renderer teardown races during quit.
  }
}

async function disposeRuntimeBeforeQuit() {
  if (runtimeDisposedForQuit || runtimeDisposeInProgress) return;
  runtimeDisposeInProgress = true;
  try {
    await runtimeManager.dispose().catch(() => undefined);
    runtimeDisposedForQuit = true;
  } finally {
    runtimeDisposeInProgress = false;
  }
}

function assertLegalworkServerReady(info) {
  if (!info?.running) {
    throw new Error("LegalWork server did not stay running after startup.");
  }
  if (!info.baseUrl) {
    throw new Error("LegalWork server did not report a base URL after startup.");
  }
  if (!info.ownerToken && !info.clientToken) {
    throw new Error("LegalWork server did not report an access token after startup.");
  }
  return info;
}

// Turn a runtime boot failure into a rich, token-free result the renderer can
// log and (partly) display. We also drop the same payload into a log file so a
// failing machine can be diagnosed by sending one file — the on-screen message
// alone is a generic catch-all that hides the real cause.
async function describeRuntimeBootFailure(error) {
  const message = error instanceof Error ? error.message : String(error);
  let diagnostics = null;
  try {
    diagnostics = await runtimeManager.collectRuntimeDiagnostics();
  } catch {
    /* diagnostics are best-effort */
  }

  console.error(
    "[runtime] boot failed:",
    error instanceof Error ? error.stack || message : message,
  );
  if (diagnostics) {
    console.error("[runtime] diagnostics:", JSON.stringify(diagnostics, null, 2));
  }

  let logPath = null;
  try {
    const logsDir = app.getPath("logs");
    mkdirSync(logsDir, { recursive: true });
    logPath = path.join(logsDir, "runtime-boot-failure.log");
    const dump = [
      `LegalWork runtime boot failure`,
      `error: ${message}`,
      error instanceof Error && error.stack ? `stack:\n${error.stack}` : null,
      `diagnostics:\n${JSON.stringify(diagnostics, null, 2)}`,
      "",
    ]
      .filter(Boolean)
      .join("\n");
    writeFileSync(logPath, dump, "utf8");
  } catch {
    logPath = null;
  }

  return { ok: false, error: message, diagnostics, logPath };
}

async function bootRuntimeForSelectedWorkspace() {
  const list = await workspaceStore.readWorkspaceState();
  const selectedId = list.selectedId || list.activeId || list.workspaces[0]?.id || "";
  const workspace = selectedId
    ? list.workspaces.find((entry) => entry?.id === selectedId)
    : list.workspaces[0];
  const workspaceRoot = String(workspace?.path ?? "").trim();
  if (!workspaceRoot || workspace?.workspaceType === "remote") {
    return { ok: true, skipped: true, reason: "no-local-workspace" };
  }

  const workspacePaths = [];
  for (const entry of list.workspaces) {
    if (entry?.workspaceType === "remote") continue;
    const workspacePath = String(entry?.path ?? "").trim();
    if (workspacePath && !workspacePaths.includes(workspacePath)) workspacePaths.push(workspacePath);
  }
  if (!workspacePaths.includes(workspaceRoot)) workspacePaths.unshift(workspaceRoot);

  let bootWorkspace = workspace;
  let bootWorkspaceRoot = workspaceRoot;
  let engine;
  try {
    engine = await runtimeManager.engineStart(workspaceRoot, {
      runtime: "direct",
      workspacePaths,
    });
  } catch (error) {
    const fallback = list.workspaces.find((entry) => {
      const candidatePath = String(entry?.path ?? "").trim();
      return entry?.workspaceType !== "remote" && candidatePath && candidatePath !== workspaceRoot;
    });
    const fallbackRoot = String(fallback?.path ?? "").trim();
    if (!fallback || !fallbackRoot) throw error;
    console.warn("[runtime] selected workspace failed during boot; trying fallback workspace", {
      selectedWorkspaceId: workspace?.id ?? null,
      fallbackWorkspaceId: fallback.id ?? null,
      error: error instanceof Error ? error.message : String(error),
    });
    const fallbackWorkspacePaths = [
      fallbackRoot,
      ...workspacePaths.filter((entry) => entry !== fallbackRoot && entry !== workspaceRoot),
    ];
    engine = await runtimeManager.engineStart(fallbackRoot, {
      runtime: "direct",
      workspacePaths: fallbackWorkspacePaths,
    });
    bootWorkspace = fallback;
    bootWorkspaceRoot = fallbackRoot;
    await workspaceStore.writeWorkspaceState({
      ...list,
      selectedId: String(fallback.id ?? ""),
      watchedId: String(fallback.id ?? ""),
    }).catch(() => undefined);
  }
  const reconciled = await workspaceStore.readWorkspaceState();
  bootWorkspace = reconciled.workspaces.find(entry => entry.id === bootWorkspace.id) || bootWorkspace;
  bootWorkspaceRoot = bootWorkspace.path;
  await runtimeManager.orchestratorWorkspaceActivate({
    workspacePath: bootWorkspaceRoot,
    name: bootWorkspace.name ?? bootWorkspace.displayName ?? null,
  }).catch(() => undefined);
  const legalworkServer = assertLegalworkServerReady(await runtimeManager.legalworkServerInfo());
  return { ok: true, skipped: false, engine, legalworkServer, workspaceId: bootWorkspace.id ?? null };
}

function ensureRuntimeBootstrap() {
  if (!runtimeBootstrapPromise) {
    runtimeBootstrapPromise = bootRuntimeForSelectedWorkspace().catch(describeRuntimeBootFailure);
  }
  return runtimeBootstrapPromise;
}

// Ordered config file candidates for a scope; the first existing one is used.
// New project configs default to the hidden .opencode/ location (the engine
// reads both) so the workspace folder stays free of app-created files — must
// agree with opencodeConfigPath in apps/server/src/workspace-files.ts.
function opencodeConfigCandidates(scope, projectDir) {
  if (scope === "project") {
    if (!String(projectDir ?? "").trim()) {
      throw new Error("projectDir is required");
    }
    return {
      candidates: [
        path.join(projectDir, "opencode.jsonc"),
        path.join(projectDir, "opencode.json"),
        path.join(projectDir, ".opencode", "opencode.jsonc"),
        path.join(projectDir, ".opencode", "opencode.json"),
      ],
      fallback: path.join(projectDir, ".opencode", "opencode.jsonc"),
    };
  }
  if (scope === "global") {
    const root = globalOpencodeRoot();
    const jsoncPath = path.join(root, "opencode.jsonc");
    return { candidates: [jsoncPath, path.join(root, "opencode.json")], fallback: jsoncPath };
  }
  throw new Error("scope must be 'project' or 'global'");
}

async function chooseOpencodeConfigPath(scope, projectDir) {
  const { candidates, fallback } = opencodeConfigCandidates(scope, projectDir);
  for (const candidate of candidates) {
    if (await pathExists(candidate)) return candidate;
  }
  return fallback;
}

async function readOpencodeConfig(scope, projectDir) {
  const chosenPath = await chooseOpencodeConfigPath(scope, projectDir);
  const exists = await pathExists(chosenPath);
  return {
    path: chosenPath,
    exists,
    content: exists ? await readFile(chosenPath, "utf8") : null,
  };
}

async function writeOpencodeConfig(scope, projectDir, content) {
  const targetPath = await chooseOpencodeConfigPath(scope, projectDir);
  await mkdir(path.dirname(targetPath), { recursive: true });
  await writeFile(targetPath, content, "utf8");
  return execResult(true, `Wrote ${targetPath}`);
}

function resolveCommandsDir(scope, projectDir) {
  if (scope === "workspace") {
    if (!String(projectDir ?? "").trim()) {
      throw new Error("projectDir is required");
    }
    return path.join(projectDir, ".opencode", "commands");
  }
  if (scope === "global") {
    return path.join(globalOpencodeRoot(), "commands");
  }
  throw new Error("scope must be 'workspace' or 'global'");
}

async function listCommandNames(scope, projectDir) {
  const commandsDir = resolveCommandsDir(scope, projectDir);
  if (!(await isDirectory(commandsDir))) {
    return [];
  }
  const entries = await readdir(commandsDir, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .map((entry) => entry.name.replace(/\.md$/, ""))
    .sort();
}

async function writeCommandFile(scope, projectDir, command) {
  const safeName = sanitizeCommandName(command?.name);
  if (!safeName) {
    throw new Error("command.name is required");
  }
  const commandsDir = resolveCommandsDir(scope, projectDir);
  await mkdir(commandsDir, { recursive: true });
  const filePath = path.join(commandsDir, `${safeName}.md`);
  await writeFile(filePath, serializeCommandFrontmatter({ ...command, name: safeName }), "utf8");
  return execResult(true, `Wrote ${filePath}`);
}

async function deleteCommandFile(scope, projectDir, name) {
  const safeName = sanitizeCommandName(name);
  if (!safeName) {
    throw new Error("name is required");
  }
  const commandsDir = resolveCommandsDir(scope, projectDir);
  const filePath = path.join(commandsDir, `${safeName}.md`);
  if (await pathExists(filePath)) {
    await rm(filePath, { force: true });
  }
  return execResult(true, `Deleted ${filePath}`);
}

async function collectProjectSkillRoots(projectDir) {
  const roots = [];
  if (!String(projectDir ?? "").trim()) return roots;
  let current = path.resolve(projectDir);

  while (true) {
    const opencodeSkills = path.join(current, ".opencode", "skills");
    const legacySkills = path.join(current, ".opencode", "skill");
    const claudeSkills = path.join(current, ".claude", "skills");

    if (await isDirectory(opencodeSkills)) roots.push(opencodeSkills);
    if (await isDirectory(legacySkills)) roots.push(legacySkills);
    if (await isDirectory(claudeSkills)) roots.push(claudeSkills);

    if (await pathExists(path.join(current, ".git"))) {
      break;
    }

    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }

  return roots;
}

async function collectGlobalSkillRoots() {
  const roots = [];
  const candidates = [
    path.join(globalOpencodeRoot(), "skills"),
    path.join(os.homedir(), ".claude", "skills"),
    path.join(os.homedir(), ".agents", "skills"),
    path.join(os.homedir(), ".agent", "skills"),
  ];

  for (const candidate of candidates) {
    if (await isDirectory(candidate)) {
      roots.push(candidate);
    }
  }

  return roots;
}

async function collectSkillRoots(projectDir) {
  const roots = [...(await collectProjectSkillRoots(projectDir)), ...(await collectGlobalSkillRoots())];
  return roots.filter((value, index) => roots.indexOf(value) === index);
}

async function findSkillDirsInRoot(root) {
  const found = [];
  if (!(await isDirectory(root))) return found;

  const entries = await readdir(root, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const direct = path.join(root, entry.name);
    if (await pathExists(path.join(direct, "SKILL.md"))) {
      found.push(direct);
      continue;
    }

    const nestedEntries = await readdir(direct, { withFileTypes: true }).catch((error) => {
      console.warn("[skills] Could not read skill folder:", direct, error);
      return [];
    });
    for (const nested of nestedEntries) {
      if (!nested.isDirectory()) continue;
      const nestedDir = path.join(direct, nested.name);
      if (await pathExists(path.join(nestedDir, "SKILL.md"))) {
        found.push(nestedDir);
      }
    }
  }

  return found;
}

function extractFrontmatterValue(raw, keys) {
  const match = raw.match(/^---\n([\s\S]*?)\n---/);
  if (!match) return null;
  for (const line of match[1].split(/\r?\n/)) {
    const separator = line.indexOf(":");
    if (separator <= 0) continue;
    const key = line.slice(0, separator).trim().toLowerCase();
    if (!keys.includes(key)) continue;
    const value = line.slice(separator + 1).trim().replace(/^['"]|['"]$/g, "");
    if (value) return value;
  }
  return null;
}

function extractTrigger(raw) {
  return extractFrontmatterValue(raw, ["trigger", "when"]);
}

async function listLocalSkills(projectDir) {
  // Empty projectDir → global skills only (workspace-independent). With a projectDir,
  // includes both project and global roots (collectSkillRoots handles the empty case).
  const seen = new Set();
  const out = [];
  const skipped = [];
  for (const root of await collectSkillRoots(projectDir)) {
    for (const skillDir of await findSkillDirsInRoot(root)) {
      const name = path.basename(skillDir);
      if (seen.has(name)) continue;
      const skillPath = path.join(skillDir, "SKILL.md");
      let raw = "";
      let description = "";
      try {
        raw = await readFile(skillPath, "utf8");
        if (!/^---\r?\n[\s\S]*?\r?\n---/.test(raw)) throw new Error("Missing YAML frontmatter");
        const parsed = parseSkillFrontmatter(raw);
        const data = parsed.data;
        if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("Invalid skill frontmatter");
        const declaredName = typeof data.name === "string" ? data.name : name;
        description = typeof data.description === "string" ? data.description : "";
        if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(declaredName) || declaredName.length > 200) {
          throw new Error("Skill name must be kebab-case (1-200 chars)");
        }
        if (!description || description.length > 1024) throw new Error("Description must be 1-1024 characters");
      } catch (error) {
        const reason = error instanceof Error ? error.message.split("\n")[0] : "Could not read or parse SKILL.md";
        console.warn("[skills] Skipped unreadable or malformed skill:", skillPath, error);
        skipped.push({ path: skillPath, reason });
        continue;
      }
      seen.add(name);
      out.push({
        name,
        path: skillDir,
        description,
        trigger: extractTrigger(raw) ?? undefined,
        // Saved corrections belong in Workflows, including older unprefixed packages.
        kind: await pathExists(path.join(skillDir, "legalwork-extension.json")) ? "workflow" : extractFrontmatterValue(raw, ["kind"]) ?? undefined,
        workflowType: extractFrontmatterValue(raw, ["workflow_type", "workflow-type", "workflowtype"]) ?? undefined,
      });
    }
  }
  return { items: out.sort((a, b) => a.name.localeCompare(b.name)), skipped };
}

async function findSkillFile(projectDir, name) {
  const safeName = validateSkillName(name);
  for (const root of await collectSkillRoots(projectDir)) {
    const direct = path.join(root, safeName, "SKILL.md");
    if (await pathExists(direct)) return direct;

    const entries = await readdir(root, { withFileTypes: true }).catch((error) => {
      console.warn("[skills] Could not read skill folder:", root, error);
      return [];
    });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const nested = path.join(root, entry.name, safeName, "SKILL.md");
      if (await pathExists(nested)) return nested;
    }
  }
  return null;
}

async function ensureProjectSkillRoot(projectDir) {
  if (!String(projectDir ?? "").trim()) {
    throw new Error("projectDir is required");
  }
  const opencodeRoot = path.join(projectDir, ".opencode");
  const legacy = path.join(opencodeRoot, "skill");
  const modern = path.join(opencodeRoot, "skills");
  if ((await isDirectory(legacy)) && !(await pathExists(modern))) {
    await rename(legacy, modern);
  }
  await mkdir(modern, { recursive: true });
  return modern;
}

// Global skills live in the shared opencode config dir, so they load for every
// workspace automatically (opencode reads its global config for all projects).
async function ensureGlobalSkillRoot() {
  const modern = path.join(globalOpencodeRoot(), "skills");
  await mkdir(modern, { recursive: true });
  return modern;
}

function engineDoctor(options = {}) {
  return runtimeManager.engineDoctor(options);
}

function activeWindowFromEvent(event) {
  return BrowserWindow.fromWebContents(event.sender) ?? mainWindow ?? undefined;
}

function macosVibrancyForCurrentTheme() {
  return nativeTheme.shouldUseDarkColors ? "under-window" : "sidebar";
}

let nativeAppearanceMode = "system";

function applyNativeTheme(mode, appearance) {
  nativeAppearanceMode = appearance ?? mode;
  nativeTheme.themeSource = mode;
  updateWindowChrome();
  return true;
}

function updateWindowChrome() {
  for (const window of [mainWindow, ...secondaryWindows]) {
    if (!window || window.isDestroyed()) continue;
    if (process.platform === "darwin") {
      window.setVibrancy(macosVibrancyForCurrentTheme());
      window.setBackgroundColor("#00000001");
    } else if (process.platform === "win32") {
      window.setTitleBarOverlay(windowsTitleBarOverlay(nativeTheme.shouldUseDarkColors, nativeAppearanceMode === "blackout"));
    }
  }
}

nativeTheme.on("updated", updateWindowChrome);

function sessionWindowRoute(workspaceId, sessionId) {
  return `/workspace/${encodeURIComponent(workspaceId)}/session/${encodeURIComponent(sessionId)}?detached=1`;
}

function detachedWindowTitle(value) {
  const title = String(value ?? "").trim();
  return title ? title.slice(0, 180) : APP_NAME;
}

async function openDetachedSessionWindow(event, input = {}) {
  const workspaceId = String(input?.workspaceId ?? "").trim();
  const sessionId = String(input?.sessionId ?? "").trim();
  if (!workspaceId || !sessionId) {
    throw new Error("A workspace and chat session are required to open a new window.");
  }

  return openAppWindow(event, sessionWindowRoute(workspaceId, sessionId), input.title);
}

async function openDetachedProjectWindow(event, input) {
  const workspaceId = String(input?.workspaceId ?? "").trim();
  const page = input?.page;
  if (!workspaceId || !["home", "calendar", "reviews", "tasks", "files", "workspace"].includes(page)) {
    throw new Error("A workspace and valid project page are required to open a new window.");
  }
  const path = page === "workspace" ? "session" : page === "home" || page === "files" ? "project" : page;
  const seed = typeof input.seed === "string" && /^[\w-]{1,80}$/.test(input.seed) ? `&seed=${encodeURIComponent(input.seed)}` : "";
  const route = `/workspace/${encodeURIComponent(workspaceId)}/${path}?detached=1${page === "workspace" ? "&view=workspace" : ""}${page === "files" ? "&panel=files" : ""}${seed}`;
  return openAppWindow(event, route, input.title);
}

async function openAppWindow(event, route, title = "") {
  const preloadPath = path.join(__dirname, "preload.cjs");

  const sessionWindow = new BrowserWindow({
    width: 1180,
    height: 820,
    minWidth: 640,
    minHeight: 480,
    title: detachedWindowTitle(title),
    show: false,
    ...windowAppearanceOptions(process.platform, nativeTheme.shouldUseDarkColors, nativeAppearanceMode === "blackout"),
    ...(APP_ICON_IMAGE && !APP_ICON_IMAGE.isEmpty() ? { icon: APP_ICON_IMAGE } : {}),
    webPreferences: {
      backgroundThrottling: true,
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      plugins: true,
    },
  });
  shutdownGuard.protect(sessionWindow);
  secondaryWindows.add(sessionWindow);
  applicationMenu.applyVisibility(sessionWindow);
  recorderServiceInstance?.subscribe(sessionWindow.webContents);
  logWindowErrors(sessionWindow.webContents);

  sessionWindow.on("page-title-updated", (pageTitleEvent, pageTitle) => {
    pageTitleEvent.preventDefault();
    sessionWindow.setTitle(detachedWindowTitle(pageTitle || title));
  });
  sessionWindow.once("ready-to-show", () => {
    sessionWindow.show();
    sessionWindow.focus();
  });
  sessionWindow.on("closed", () => {
    secondaryWindows.delete(sessionWindow);
  });

  guardPreviewNavigation(sessionWindow.webContents, { isAppUrl });
  sessionWindow.webContents.setWindowOpenHandler(({ url }) => openWindowDecision(url));
  sessionWindow.webContents.on("will-navigate", (navigationEvent, url) => {
    if (browserPanel.isMainWindowAllowedNavigation(url)) return;
    navigationEvent.preventDefault();
    browserPanel.routeBlockedMainWindowNavigation(url, sessionWindow);
  });
  sessionWindow.webContents.on("did-start-navigation", (_navigationEvent, url, isInPlace, isMainFrame) => {
    if (!isMainFrame || isInPlace || browserPanel.isMainWindowAllowedNavigation(url)) return;
    const contents = sessionWindow.webContents;
    // Stopping during event dispatch can crash Chromium (#231).
    setImmediate(() => {
      if (contents.isDestroyed()) return;
      try {
        contents.stop();
      } catch {
        // Best effort; routing below still preserves the detached chat.
      }
    });
    browserPanel.routeBlockedMainWindowNavigation(url, sessionWindow);
  });

  const sourceUrl = event.sender.getURL();
  const appDocumentUrl = sourceUrl.split("#", 1)[0];
  await sessionWindow.loadURL(`${appDocumentUrl}#${route}`);
  return true;
}

// Desktop IPC command registry. Every command invokable from the renderer's
// desktopBridge Proxy (apps/app/src/app/lib/desktop.ts) has exactly one
// entry here; handlers receive the ipcMain event followed by the renderer
// arguments. The @type below asserts this registry against the shared
// DesktopCommandMap contract (packages/types/src/desktop-ipc.ts): a missing,
// extra, or renamed command fails `pnpm --filter @legalwork/desktop
// typecheck:electron`.
/** @type {import("@legalwork/types/desktop-ipc").DesktopCommandHandlers<import("electron").IpcMainInvokeEvent>} */
const desktopCommandHandlers = {
  "composeAppleMailDraft": async (_event, draft) => composeAppleMailDraft(draft),
  "composeOutlookDraft": async (_event, draft) => composeOutlookDraft(draft),
  "__streamOpen": (event, id, url, headers) => eventStreams.open(event.sender, id, url, headers),
  "__streamRead": (event, id) => eventStreams.read(event.sender, id),
  "__streamCancel": async (event, id) => eventStreams.cancel(event.sender, id),
  "openAppWindow": async (event, input) => {
    if (!["home", "scheduled", "calendar", "projects", "workflows", "tasks", "recorder", "wikis", "evals"].includes(input?.page)) {
      throw new Error("A valid app page is required to open a new window.");
    }
    return openAppWindow(event, `/${input.page}?detached=1`);
  },
  "openSessionWindow": async (event, ...args) => {
      return openDetachedSessionWindow(event, args[0] ?? {});
  },
  "openProjectWindow": async (event, input) => openDetachedProjectWindow(event, input),
  "workspaceBootstrap": async (event, ...args) => {
      return workspaceStore.readWorkspaceState();
  },
  "workspaceSetSelected": async (event, ...args) => {
      return workspaceStore.setSelectedWorkspace(typeof args[0] === "string" ? args[0] : "");
  },
  "workspaceSetRuntimeActive": async (event, ...args) => {
      return workspaceStore.setRuntimeActiveWorkspace(typeof args[0] === "string" && args[0].trim() ? args[0] : null);
  },
  "workspaceCreate": async (event, ...args) => {
      const server = assertLegalworkServerReady(await runtimeManager.legalworkServerInfo());
      const input = args[0] ?? {};
      const response = await fetch(`${server.baseUrl.replace(/\/+$/, "")}/workspaces`, {
        method: "POST", headers: { Authorization: `Bearer ${server.ownerToken || server.clientToken}`, "Content-Type": "application/json" }, body: JSON.stringify(input),
      });
      if (!response.ok) throw new Error(await response.text());
      const result = await response.json();
      return workspaceStore.setSelectedWorkspace(result.workspace.id);
  },
  "workspaceCopyFiles": async (event, ...args) => {
      const input = args[0];
      const state = await workspaceStore.readWorkspaceState();
      const server = await runtimeManager.legalworkServerInfo();
      const root = await resolveProjectFolder(input.workspaceId, state.workspaces, server);
      return copyFilesIntoProject(root, input.paths, undefined, input.folder, dashboardFileImporter(server, input.workspaceId));
  },
  "workspaceUpdateDisplayName": async (event, ...args) => {
      return workspaceStore.updateWorkspaceDisplayName(args[0] ?? {});
  },
  "workspaceForget": async (event, ...args) => {
      return workspaceStore.forgetWorkspace(String(args[0] ?? "").trim());
  },
  "workspaceAddAuthorizedRoot": async (event, ...args) => {
      return workspaceStore.addAuthorizedRoot(args[0] ?? {});
  },
  "workspaceLegalworkRead": async (event, ...args) => {
      return workspaceStore.readWorkspaceLegalworkConfig(String(args[0]?.workspacePath ?? "").trim());
  },
  "workspaceLegalworkWrite": async (event, ...args) => {
      return workspaceStore.writeWorkspaceLegalworkConfig(
        String(args[0]?.workspacePath ?? "").trim(),
        args[0]?.config ?? workspaceStore.defaultWorkspaceLegalworkConfig(""),
      );
  },
  "workspaceExportConfig": async (event, ...args) => {
      return workspaceStore.exportConfig(args[0] ?? {});
  },
  "workspaceImportConfig": async (event, ...args) => {
      const input = args[0] ?? {};
      const imported = await workspaceStore.importConfig(input);
      const selected = imported.workspaces.find(entry => entry.id === imported.selectedId);
      if (!selected) throw new Error("Imported project was not registered.");
      const server = assertLegalworkServerReady(await runtimeManager.legalworkServerInfo());
      const response = await fetch(`${server.baseUrl.replace(/\/+$/, "")}/workspaces/local`, {
        method: "POST", headers: { Authorization: `Bearer ${server.ownerToken || server.clientToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ folderPath: selected.path, name: selected.name, preset: selected.preset }),
      });
      if (!response.ok) throw new Error(await response.text());
      const result = await response.json();
      if (result.workspace.id !== selected.id) await workspaceStore.forgetWorkspace(selected.id);
      return workspaceStore.setSelectedWorkspace(result.workspace.id);
  },
  "opencodeCommandList": async (event, ...args) => {
      return listCommandNames(String(args[0]?.scope ?? "").trim(), String(args[0]?.projectDir ?? "").trim());
  },
  "opencodeCommandWrite": async (event, ...args) => {
      return writeCommandFile(
        String(args[0]?.scope ?? "").trim(),
        String(args[0]?.projectDir ?? "").trim(),
        args[0]?.command ?? {},
      );
  },
  "opencodeCommandDelete": async (event, ...args) => {
      return deleteCommandFile(
        String(args[0]?.scope ?? "").trim(),
        String(args[0]?.projectDir ?? "").trim(),
        String(args[0]?.name ?? "").trim(),
      );
  },
  "engineStart": async (event, ...args) => {
      const projectDir = String(args[0] ?? "").trim();
      const options = args[1] ?? {};
      return runtimeManager.engineStart(projectDir, options);
  },
  "prepareFreshRuntime": async (event, ...args) => {
      return runtimeManager.prepareFreshRuntime();
  },
  "runtimeBootstrap": async (event, ...args) => {
      return ensureRuntimeBootstrap();
  },
  "supportBundleCollect": async (event, ...args) => {
      const bundlePath = await collectSupportLogsAndReveal();
      return { path: bundlePath };
  },
  "startupRequestsAccount": async (event) => {
    if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame || !isAppUrl(event.senderFrame.url)) return null;
    return runtimeManager.startupRequestsAccount();
  },
  "startupSupport": async (event, includeContact) => {
    if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame || !isAppUrl(event.sender.getURL()))
      throw new Error("Startup support is available only in the LegalWork window.");
    return runtimeManager.startupSupport(includeContact === true);
  },
  "supportTicketConfirmationGet": async (event) => {
    if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame || !isAppUrl(event.senderFrame.url)) return null;
    return supportTicketConfirmations.read(event.sender);
  },
  "supportTicketConfirmationReply": async (event, id, choice) => {
    if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame || !isAppUrl(event.senderFrame.url)) return false;
    return supportTicketConfirmations.reply(event.sender, id, choice);
  },
  "technicalSupportBundleCollect": async (event, ...args) => ({ path: await collectSupportLogsAndReveal(true, args[0]?.days) }),
  "runtimeStatus": async (event, ...args) => {
      return runtimeManager.runtimeStatus();
  },
  "engineStop": async (event, ...args) => {
      return runtimeManager.engineStop();
  },
  "engineRestart": async (event, ...args) => {
      return runtimeManager.engineRestart(args[0] ?? {});
  },
  "engineInfo": async (event, ...args) => {
      return runtimeManager.engineInfo();
  },
  "engineDoctor": async (event, ...args) => {
      return engineDoctor(args[0]);
  },
  "engineInstall": async (event, ...args) => {
      return runtimeManager.engineInstall();
  },
  "orchestratorStatus": async (event, ...args) => {
      return runtimeManager.orchestratorStatus();
  },
  "orchestratorWorkspaceActivate": async (event, ...args) => {
      return runtimeManager.orchestratorWorkspaceActivate(args[0] ?? {});
  },
  "orchestratorInstanceDispose": async (event, ...args) => {
      return runtimeManager.orchestratorInstanceDispose(String(args[0] ?? "").trim());
  },
  "appBuildInfo": async (event, ...args) => {
      return {
        version: app.getVersion(),
        gitSha: process.env.LEGALWORK_GIT_SHA ?? null,
        buildEpoch: process.env.LEGALWORK_BUILD_EPOCH ?? null,
        legalworkDevMode: process.env.LEGALWORK_DEV_MODE === "1",
      };
  },
  "getUiControlBridgeInfo": async (event, ...args) => {
      try {
        const raw = await readFile(path.join(app.getPath("userData"), "legalwork-ui-control.json"), "utf8");
        return JSON.parse(raw);
      } catch {
        return null;
      }
  },
  "getLegalworkUiMcpCommand": async (event, ...args) => {
      if (process.env.LEGALWORK_DEV_MODE === "1") {
        return ["node", path.resolve(__dirname, "../../..", "packages/legalwork-ui-mcp/index.mjs")];
      }
      return ["npx", "-y", "legalwork-ui-mcp"];
  },
  "getActaportMcpCommand": async (event, ...args) => {
      // The worker's PATH already contains LegalWork's bundled Node runtime.
      return ["node", await prepareActaportMcpRuntime()];
  },
  "getActaportMcpEnvironment": async (event, ...args) => {
      return getActaportConnection().environment();
  },
  "actaportStatus": async (event, ...args) => {
      return getActaportConnection().status();
  },
  "actaportConnect": async (event, ...args) => {
      return getActaportConnection().connect(args[0]);
  },
  "actaportTest": async (event, ...args) => {
      return getActaportConnection().test();
  },
  "actaportSetWriteAccess": async (event, ...args) => {
      return getActaportConnection().setWriteAccess(args[0]);
  },
  "actaportSetToolsets": async (event, ...args) => {
      return getActaportConnection().setToolsets(args[0]);
  },
  "actaportDisconnect": async (event, ...args) => {
      return getActaportConnection().disconnect();
  },
  "getOpenComputerUseMcpConfig": async (event, ...args) => openComputerUse.mcpConfig(),
  "checkOpenComputerUse": async (event, ...args) => openComputerUse.status(),
  "openOpenComputerUsePermissionSetup": async (event, ...args) => openComputerUse.openPermissionSetup(),
  "listRunningApps": async (event, ...args) => openComputerUse.listRunningApps(),
  "getLegalworkUiMcpEnvironment": async (event, ...args) => {
      return {
        LEGALWORK_UI_CONTROL_DISCOVERY: path.join(app.getPath("userData"), "legalwork-ui-control.json"),
      };
  },
  "getDesktopBootstrapConfig": async (event, ...args) => {
      return workspaceStore.getDesktopBootstrapConfig();
  },
  "debugDesktopBootstrapConfig": async (event, ...args) => {
      return workspaceStore.debugDesktopBootstrapConfig();
  },
  "setDesktopBootstrapConfig": async (event, ...args) => {
      return workspaceStore.setDesktopBootstrapConfig(args[0] ?? {});
  },
  "nukeLegalworkAndOpencodeConfigAndExit": async (event, ...args) => {
      const state = await workspaceStore.readWorkspaceState();
      await runtimeManager.dispose();
      await clearDesktopProfile(app.getPath("userData"), [process.env.LEGALWORK_PROJECT_DATA_DIR,
        ...state.workspaces.flatMap(workspace => [workspace.path, workspace.contentPath])]);
      app.exit(0);
      return undefined;
  },
  "legalworkServerInfo": async (event, ...args) => {
      return runtimeManager.legalworkServerInfo();
  },
  "legalworkServerRestart": async (event, ...args) => {
      return runtimeManager.legalworkServerRestart(args[0] ?? {});
  },
  "officeAddinStatus": async () => {
      return runtimeManager.officeAddinStatus();
  },
  "officeAddinInstall": async (event, ...args) => {
      return runtimeManager.officeAddinInstall(args[0]);
  },
  "officeAddinUninstall": async (event, ...args) => {
      return runtimeManager.officeAddinUninstall(args[0]);
  },
  "officeAddinOpenApp": async (event, ...args) => {
      return runtimeManager.officeAddinOpenApp(args[0]);
  },
  "pickDirectory": async (event, ...args) => {
      const options = args[0] ?? {};
      /** @type {import("electron").OpenDialogOptions["properties"]} */
      const properties = options.multiple
        ? ["openDirectory", "createDirectory", "multiSelections"]
        : ["openDirectory", "createDirectory"];
      const result = await dialog.showOpenDialog(activeWindowFromEvent(event), {
        title: options.title,
        defaultPath: options.defaultPath,
        properties,
      });
      if (result.canceled) return null;
      return options.multiple ? result.filePaths : (result.filePaths[0] ?? null);
  },
  "pickFile": async (event, ...args) => {
      const options = args[0] ?? {};
      /** @type {import("electron").OpenDialogOptions["properties"]} */
      const properties = options.multiple ? ["openFile", "multiSelections"] : ["openFile"];
      const result = await dialog.showOpenDialog(activeWindowFromEvent(event), {
        title: options.title,
        defaultPath: options.defaultPath,
        filters: options.filters,
        properties,
      });
      if (result.canceled) return null;
      return options.multiple ? result.filePaths : (result.filePaths[0] ?? null);
  },
  "saveFile": async (event, ...args) => {
      const options = args[0] ?? {};
      const result = await dialog.showSaveDialog(activeWindowFromEvent(event), {
        title: options.title,
        defaultPath: options.defaultPath,
        filters: options.filters,
      });
      return result.canceled ? null : (result.filePath ?? null);
  },
  "importSkill": async (event, ...args) => {
      const projectDir = String(args[0] ?? "").trim();
      const sourceDir = String(args[1] ?? "").trim();
      const overwrite = args[2]?.overwrite === true;
      const targetName = String(args[2]?.targetName ?? "").trim();
      if (!sourceDir) {
        throw new Error("sourceDir is required");
      }
      // Empty projectDir → global skills dir (skills are global on desktop), same
      // convention as installSkillTemplate so the import shows in the list. A whole
      // folder is copied recursively (cp below), so sibling/supporting files come too.
      const skillRoot = projectDir ? await ensureProjectSkillRoot(projectDir) : await ensureGlobalSkillRoot();
      const name = validateSkillName(targetName || path.basename(sourceDir));
      const destination = path.join(skillRoot, name);
      if (await pathExists(destination)) {
        if (!overwrite) {
          return execResult(false, "", `Skill already exists at ${destination}`);
        }
      }
      const content = normalizeImportedSkill(await readFile(path.join(sourceDir, "SKILL.md"), "utf8"), name);
      if (overwrite) {
        await rm(destination, { recursive: true, force: true });
      }
      try {
        await cp(sourceDir, destination, { recursive: true });
        await rm(path.join(destination, "SKILL.md"), { force: true });
        await writeFile(path.join(destination, "SKILL.md"), content, "utf8");
      } catch (error) {
        await rm(destination, { recursive: true, force: true });
        throw error;
      }
      return execResult(true, `Imported skill to ${destination}`);
  },
  "installSkillTemplate": async (event, ...args) => {
      const projectDir = String(args[0] ?? "").trim();
      const name = validateSkillName(args[1]);
      const content = String(args[2] ?? "");
      const overwrite = args[3]?.overwrite === true;
      const skillRoot = projectDir ? await ensureProjectSkillRoot(projectDir) : await ensureGlobalSkillRoot();
      const destination = path.join(skillRoot, name);
      if (await pathExists(destination)) {
        if (!overwrite) {
          return execResult(false, "", `Skill already exists at ${destination}`);
        }
        await rm(destination, { recursive: true, force: true });
      }
      await mkdir(destination, { recursive: true });
      await writeFile(path.join(destination, "SKILL.md"), content, "utf8");
      return execResult(true, `Installed skill to ${destination}`);
  },
  // Write a multi-file skill folder (SKILL.md + supporting files) in one shot.
  // Files carry base64 content + an exec bit, so binary and executable assets
  // survive. Empty projectDir → global skills dir.
  "installSkillFiles": async (event, ...args) => {
      const projectDir = String(args[0] ?? "").trim();
      const name = validateSkillName(args[1]);
      const files = Array.isArray(args[2]) ? args[2] : [];
      const overwrite = args[3]?.overwrite === true;
      const skillRoot = projectDir ? await ensureProjectSkillRoot(projectDir) : await ensureGlobalSkillRoot();
      const destination = path.join(skillRoot, name);
      if (await pathExists(destination)) {
        if (!overwrite) {
          return execResult(false, "", `Skill already exists at ${destination}`);
        }
        await rm(destination, { recursive: true, force: true });
      }
      await mkdir(destination, { recursive: true });
      const destRoot = path.resolve(destination);
      let written = 0;
      for (const file of files) {
        const rel = String(file?.path ?? "").replace(/\\/g, "/").replace(/^\/+/, "");
        if (!rel || rel.split("/").includes("..")) continue; // never escape the skill dir
        const dest = path.join(destination, rel);
        if (!path.resolve(dest).startsWith(destRoot + path.sep)) continue;
        await mkdir(path.dirname(dest), { recursive: true });
        await writeFile(dest, Buffer.from(String(file?.contentBase64 ?? ""), "base64"));
        if (file?.executable) {
          try { await chmod(dest, 0o755); } catch { /* best-effort exec bit */ }
        }
        written += 1;
      }
      return execResult(true, `Installed skill ${name} (${written} file${written === 1 ? "" : "s"})`);
  },
  "listLocalSkills": async (event, ...args) => {
      return listLocalSkills(String(args[0] ?? "").trim());
  },
  "importSkillsFromFolder": async (event, ...args) => {
      const sourceDir = String(args[0] ?? "").trim();
      const imported = [];
      const skipped = [];
      const failed = [];
      if (!sourceDir || !(await isDirectory(sourceDir))) {
        return { imported, skipped, failed };
      }
      const root = await ensureGlobalSkillRoot();
      const entries = await readdir(sourceDir, { withFileTypes: true }).catch((error) => {
        console.warn("[skills] Could not read import folder:", sourceDir, error);
        return [];
      });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const name = entry.name;
        const from = path.join(sourceDir, name);
        if (!(await pathExists(path.join(from, "SKILL.md")))) continue;
        try {
          // Coerce an over-long folder name, then make SKILL.md loadable under it.
          const targetName = fitSkillName(name);
          if (!targetName) throw new Error("skill name is empty or has no usable characters");
          const destination = path.join(root, targetName);
          if (await pathExists(destination)) {
            skipped.push(targetName);
            continue;
          }
          const content = normalizeImportedSkill(await readFile(path.join(from, "SKILL.md"), "utf8"), targetName);
          try {
            await cp(from, destination, { recursive: true });
            await rm(path.join(destination, "SKILL.md"), { force: true });
            await writeFile(path.join(destination, "SKILL.md"), content, "utf8");
          } catch (error) {
            await rm(destination, { recursive: true, force: true });
            throw error;
          }
          imported.push(targetName);
        } catch (error) {
          console.warn("[skills] Folder import failed:", from, error);
          failed.push({ name, error: error?.message ?? String(error) });
        }
      }
      // Staging is disposable once everything landed; keep it around for
      // inspection when any folder failed to import.
      if (failed.length === 0) {
        await rm(sourceDir, { recursive: true, force: true }).catch(() => {});
      }
      return { imported, skipped, failed };
  },
  "importSkillZip": async (event, ...args) => {
      const projectDir = String(args[0] ?? "").trim();
      const archivePath = String(args[1] ?? "").trim();
      const overwrite = args[2]?.overwrite === true;
      const asWorkflow = args[2]?.asWorkflow === true;
      if (!archivePath) {
        throw new Error("archivePath is required");
      }
      const archive = await readSkillArchive(archivePath);
      // Folder name inside the zip wins; a root-level SKILL.md falls back to the
      // zip's own file name. Slugified so hand-named zips still validate.
      const rawName = archive.folderName ?? path.basename(archivePath).replace(/\.zip$/i, "");
      const slug = rawName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
      let name = validateSkillName(fitSkillName(slug));
      if (asWorkflow && !name.startsWith("workflow-")) {
        name = validateSkillName(fitSkillName(`workflow-assistant-${name}`));
      }
      const skillRoot = projectDir ? await ensureProjectSkillRoot(projectDir) : await ensureGlobalSkillRoot();
      const destination = path.join(skillRoot, name);
      if (await pathExists(destination)) {
        if (!overwrite) {
          return execResult(false, "", `Skill already exists at ${destination}`);
        }
      }
      const sourceSkill = archive.files.find((file) => file.rel.replace(/\\/g, "/") === "SKILL.md");
      if (!sourceSkill) throw new Error("Archive has no SKILL.md");
      const content = normalizeImportedSkill(sourceSkill.data.toString("utf8"), name);
      if (overwrite) {
        await rm(destination, { recursive: true, force: true });
      }
      let written = 0;
      try {
        await mkdir(destination, { recursive: true });
        const destRoot = path.resolve(destination);
        for (const file of archive.files) {
          const rel = file.rel.replace(/\\/g, "/").replace(/^\/+/, "");
          if (!rel || rel.split("/").includes("..")) continue; // never escape the skill dir
          const dest = path.join(destination, rel);
          if (!path.resolve(dest).startsWith(destRoot + path.sep)) continue;
          await mkdir(path.dirname(dest), { recursive: true });
          const data = rel === "SKILL.md" ? Buffer.from(content, "utf8") : file.data;
          await writeFile(dest, data);
          written += 1;
        }
      } catch (error) {
        await rm(destination, { recursive: true, force: true });
        throw error;
      }
      return execResult(true, `Imported ${name} (${written} file${written === 1 ? "" : "s"})`);
  },
  "exportSkillZip": async (event, ...args) => {
      const projectDir = String(args[0] ?? "").trim();
      const name = validateSkillName(args[1]);
      const outputPath = String(args[2] ?? "").trim();
      if (!outputPath) {
        throw new Error("outputPath is required");
      }
      // Resolve via the same lookup the skill list/editor uses, so anything
      // visible in the UI (global or project, flat or nested) is exportable.
      const skillPath = await findSkillFile(projectDir, name);
      if (!skillPath) {
        return execResult(false, "", `Skill not found: ${name}`);
      }
      const result = await exportSkillFolder({
        skillDir: path.dirname(skillPath),
        skillName: name,
        outputPath,
      });
      return execResult(
        true,
        `Exported ${result.fileCount} file${result.fileCount === 1 ? "" : "s"} to ${result.outputPath}`,
      );
  },
  "readLocalSkill": async (event, ...args) => {
      const projectDir = String(args[0] ?? "").trim();
      const skillPath = await findSkillFile(projectDir, args[1]);
      if (!skillPath) {
        throw new Error("Skill not found");
      }
      return { path: skillPath, content: await readFile(skillPath, "utf8") };
  },
  "writeLocalSkill": async (event, ...args) => {
      const projectDir = String(args[0] ?? "").trim();
      const skillPath = await findSkillFile(projectDir, args[1]);
      if (!skillPath) {
        return execResult(false, "", "Skill not found");
      }
      const content = String(args[2] ?? "");
      const next = content.endsWith("\n") ? content : `${content}\n`;
      await writeFile(skillPath, next, "utf8");
      return execResult(true, `Saved skill ${path.basename(path.dirname(skillPath))}`);
  },
  "uninstallSkill": async (event, ...args) => {
      const projectDir = String(args[0] ?? "").trim();
      const skillPath = await findSkillFile(projectDir, args[1]);
      if (!skillPath) {
        return execResult(false, "", "Skill not found in .opencode/skills or .claude/skills");
      }
      await rm(path.dirname(skillPath), { recursive: true, force: true });
      return execResult(true, `Removed skill ${args[1]}`);
  },
  // One-time lift of per-workspace skills + MCP servers into the global config, so
  // existing integrations become available in every workspace. Idempotent: never
  // clobbers a global entry that already exists.
  "migrateExtensionsToGlobal": async (event, ...args) => {
      const projectDirs = Array.isArray(args[0]) && args[0].length
        ? [...new Set(args[0].map((dir) => String(dir ?? "").trim()).filter(Boolean))]
        : [...new Set((await workspaceStore.listLocalWorkspacePaths()).map((dir) => String(dir ?? "").trim()).filter(Boolean))];
      const result = { skillsCopied: 0, mcpMerged: 0, errors: [] };

      // Skills: copy each workspace's project skill dirs into the global skills dir.
      const globalSkillRoot = await ensureGlobalSkillRoot();
      for (const projectDir of projectDirs) {
        try {
          for (const root of await collectProjectSkillRoots(projectDir)) {
            for (const skillDir of await findSkillDirsInRoot(root)) {
              const name = path.basename(skillDir);
              const dest = path.join(globalSkillRoot, name);
              if (await pathExists(path.join(dest, "SKILL.md"))) continue;
              await cp(skillDir, dest, { recursive: true });
              result.skillsCopied += 1;
            }
          }
        } catch (error) {
          result.errors.push(`skills:${projectDir}: ${error?.message ?? error}`);
        }
      }

      // MCP: merge each workspace's project `opencode.json` mcp into the global config.
      let globalObj = /** @type {Record<string, any>} */ ({});
      let globalParsed = true;
      try {
        const globalFile = await readOpencodeConfig("global", "");
        if (globalFile.exists && globalFile.content?.trim()) {
          globalObj = JSON.parse(globalFile.content);
        }
      } catch (error) {
        globalParsed = false;
        result.errors.push(`global-config-unparseable (skipped MCP merge): ${error?.message ?? error}`);
      }
      if (globalParsed) {
        if (!globalObj || typeof globalObj !== "object") globalObj = {};
        if (!globalObj.mcp || typeof globalObj.mcp !== "object") globalObj.mcp = {};
        for (const projectDir of projectDirs) {
          try {
            const projectFile = await readOpencodeConfig("project", projectDir);
            if (!projectFile.exists || !projectFile.content?.trim()) continue;
            const projectObj = JSON.parse(projectFile.content);
            if (projectObj?.mcp && typeof projectObj.mcp === "object") {
              for (const [key, value] of Object.entries(projectObj.mcp)) {
                if (!(key in globalObj.mcp)) {
                  globalObj.mcp[key] = value;
                  result.mcpMerged += 1;
                }
              }
            }
          } catch (error) {
            result.errors.push(`mcp:${projectDir}: ${error?.message ?? error}`);
          }
        }
        if (result.mcpMerged > 0) {
          globalObj["$schema"] = globalObj["$schema"] || "https://opencode.ai/config.json";
          await writeOpencodeConfig("global", "", `${JSON.stringify(globalObj, null, 2)}\n`);
        }
      }
      return result;
  },
  "updaterEnvironment": async (event, ...args) => {
      const executablePath = app.isPackaged ? app.getPath("exe") : process.execPath;
      return {
        supported: true,
        reason: null,
        executablePath,
        appBundlePath:
          process.platform === "darwin"
            ? path.resolve(executablePath, "../../..")
            : path.dirname(executablePath),
      };
  },
  "readOpencodeConfig": async (event, ...args) => {
      return readOpencodeConfig(String(args[0] ?? "").trim(), String(args[1] ?? "").trim());
  },
  "writeOpencodeConfig": async (event, ...args) => {
      return writeOpencodeConfig(
        String(args[0] ?? "").trim(),
        String(args[1] ?? "").trim(),
        String(args[2] ?? ""),
      );
  },
  "resetLegalworkState": async (event, ...args) => {
      return workspaceStore.resetLegalworkState();
  },
  "resetOpencodeCache": async (event, ...args) => {
      return { removed: [], missing: [], errors: [] };
  },
  "opencodeMcpAuth": async (event, ...args) => {
      return runtimeManager.opencodeMcpAuth(String(args[0] ?? "").trim(), String(args[1] ?? "").trim());
  },
  "mcpOAuthListen": async (event, options = {}) => {
      const owner = event.sender.id;
      if (!mcpOAuthOwners.has(event.sender)) {
        mcpOAuthOwners.add(event.sender);
        watchMcpOAuthOwner(event.sender, mcpOAuthCallbacks);
      }
      const listener = await mcpOAuthCallbacks.listen(options, owner);
      if (event.sender.isDestroyed()) {
        mcpOAuthCallbacks.cancel(listener.listenerId, owner);
        throw new Error("Sign-in cancelled.");
      }
      return listener;
  },
  "mcpOAuthWait": async (event, options) => {
      return mcpOAuthCallbacks.wait(options, event.sender.id);
  },
  "mcpOAuthCancel": async (event, listenerId) => {
      mcpOAuthCallbacks.cancel(listenerId, event.sender.id);
  },
  "setWindowDecorations": async (event, ...args) => {
      return undefined;
  },
  "audioRecorderBootstrap": async (event, ...args) => {
      const cloud = await recorderServerRequest("/transcription/settings").catch(() => ({ models: [], error: "Cloud transcription availability could not be checked." }));
      return { ...recorderService().bootstrap(), cloud };
  },
  "audioCapturePermissions": async (event, ...args) => {
      return captureAuthStatus(app);
  },
  "audioCapturePermissionsRequest": async (event, ...args) => {
      const kind = args[0] === "systemAudio" ? "systemAudio" : "microphone";
      return requestCapturePermission(app, kind);
  },
  "audioCaptureOpenSettings": async (event, ...args) => {
      const kind = args[0] === "systemAudio" ? "systemAudio" : "microphone";
      return openCapturePermissionSettings(kind);
  },
  "audioModelsScanExisting": async (event, ...args) => {
      return recorderService().modelManager.scanExistingModels();
  },
  "audioModelImport": async (event, ...args) => {
      return recorderService().modelManager.importFromFolder(
        String(args[0] ?? ""),
        typeof args[1] === "string" && args[1] ? args[1] : null,
      );
  },
  "audioTapListApps": async (event, ...args) => {
      // Icons are rendered by the native helper; app.getFileIcon crashes
      // the main process on macOS 15.6 / Electron 35.
      return appAudioTap.listApps();
  },
  "audioTapStart": async (event, ...args) => {
      const pids = Array.isArray(args[0]) ? args[0].map((pid) => Number(pid)).filter(Number.isFinite) : [];
      return appAudioTap.start(pids);
  },
  "audioTapStop": async (event, ...args) => {
      appAudioTap.stop();
      return undefined;
  },
  "audioModelDownload": async (event, ...args) => {
      return recorderService().downloadModel(String(args[0] ?? ""));
  },
  "audioModelDownloadCancel": async (event, ...args) => {
      return recorderService().cancelModelDownload(String(args[0] ?? ""));
  },
  "audioModelDelete": async (event, ...args) => {
      return recorderService().deleteModel(String(args[0] ?? ""));
  },
  "audioDiarizationDownload": async (event, ...args) => {
      return recorderService().downloadDiarization();
  },
  "audioDiarizationStatus": async (event, ...args) => {
      return recorderService().diarizationState();
  },
  "audioTranscriberStart": async (event, ...args) => {
      const input = args[0] ?? {};
      return recorderService().startTranscriber({
        modelId: String(input.modelId ?? ""),
        language: typeof input.language === "string" ? input.language : "auto",
      });
  },
  "audioTranscriberStop": async (event, ...args) => {
      return recorderService().stopTranscriber();
  },
  "audioRecordingStart": async (event, ...args) => {
      const meta = await recorderService().startRecording(args[0] ?? {});
      recordingSenders.set(meta.id, event.sender.id);
      notifyLauncherVoice();
      if (!meta.ephemeral) meetingMonitor.setRecording({ state: "starting", recordingId: meta.id, startedAt: null, error: null });
      return meta;
  },
  "audioRecordingStop": async (event, ...args) => {
      queueMicrotask(() => notifyLauncherVoice());
      const id = String(args[0] ?? "");
      const meeting = meetingMonitor.status().recordingId === id;
      if (meeting) meetingMonitor.setRecording({ state: "saving", error: null });
      try {
        const meta = await recorderService().stopRecording(id);
        if (meeting) meetingMonitor.setRecording({ state: "idle", error: null });
        return meta;
      } catch (error) {
        if (meeting) meetingMonitor.setRecording({ state: "error", error: error.message });
        throw error;
      } finally {
        // A recording that ended behind a hidden window may have been the
        // only reason for the tray keepalive.
        syncBackgroundPresence();
      }
  },
  "audioRecordingCancel": async (event, ...args) => {
      queueMicrotask(() => notifyLauncherVoice());
      try {
        return await recorderService().cancelRecording(String(args[0] ?? ""));
      } finally {
        if (meetingMonitor.status().recordingId === args[0]) meetingMonitor.setRecording({ state: "idle", error: null });
        syncBackgroundPresence();
      }
  },
  "audioRecordingsList": async (event, ...args) => {
      return recorderService().listRecordings();
  },
  "audioRecordingGet": async (event, ...args) => {
      return recorderService().getRecording(String(args[0] ?? ""));
  },
  "audioRecordingEditTranscript": async (event, ...args) => {
      return recorderService().editTranscript(String(args[0] ?? ""), args[1]);
  },
  "audioRecordingSummarize": async (event, ...args) => {
      return recorderService().summarizeRecording(String(args[0] ?? ""), args[1]);
  },
  "audioRecordingDelete": async (event, ...args) => {
      return recorderService().deleteRecording(String(args[0] ?? ""));
  },
  "audioRecordingRename": async (event, ...args) => {
      return recorderService().renameRecording(String(args[0] ?? ""), String(args[1] ?? ""));
  },
  "audioRecordingSetProject": async (event, ...args) => {
      return recorderService().setRecordingProject(String(args[0] ?? ""), String(args[1] ?? ""), args[2] === true);
  },
  "audioRecordingRetain": async (event, ...args) => {
      return recorderService().retainRecording(String(args[0] ?? ""));
  },
  "audioLiveTranscriptStart": async (event, ...args) => {
      return recorderService().startLiveTranscript(String(args[0] ?? ""));
  },
  "audioLiveTranscriptStop": async (event, ...args) => {
      return recorderService().stopLiveTranscript();
  },
  "audioImportStart": async (event, ...args) => {
      return recorderService().importFileStart(args[0] ?? {});
  },
  "audioImportSource": async (event, ...args) => {
      const buffer = args[1] instanceof ArrayBuffer ? args[1] : new ArrayBuffer(0);
      return recorderService().importFileSource(String(args[0] ?? ""), buffer);
  },
  "audioImportFinish": async (event, ...args) => {
      return recorderService().importFileFinish(String(args[0] ?? ""), Number(args[1]) || 0);
  },
  "audioImportStop": async (event, ...args) => {
      return recorderService().stopImport(String(args[0] ?? ""));
  },
  "audioTranscriptionResume": async (event, ...args) => {
      return recorderService().resumeTranscription(String(args[0] ?? ""));
  },
  "audioRecordingAudioRead": async (event, ...args) => {
      return recorderService().readRecordingAudio(String(args[0] ?? ""));
  },
  "audioRecordingSaveToWorkspace": async (event, ...args) => {
      return recorderService().saveToWorkspace(String(args[0] ?? ""), String(args[1] ?? ""));
  },
  "audioLoopbackEnable": async (event, ...args) => {
      enableLoopbackAudio(session, desktopCapturer);
      return undefined;
  },
  "audioLoopbackDisable": async (event, ...args) => {
      disableLoopbackAudio(session);
      return undefined;
  },
  "audioOverlaySetVisible": async (event, ...args) => {
      return callOverlay.setVisible(Boolean(args[0]));
  },
  "audioOverlayGetVisible": async (event, ...args) => {
      return { visible: callOverlay.isVisible() };
  },
  "audioSystemDictationGet": async (event, ...args) => {
      return systemDictation.status();
  },
  "audioMiniBarSetEnabled": async (event, ...args) => {
      return systemDictation.setMiniBarEnabled(args[0]);
  },
  "audioSystemDictationSetAppearance": async (event, ...args) => {
      return systemDictation.setAppearance(args[0]);
  },
  "audioSystemDictationSetEnabled": async (event, ...args) => {
      try {
        return await systemDictation.setEnabled(Boolean(args[0]));
      } finally {
        syncBackgroundPresence();
      }
  },
  "audioSystemDictationSetShortcut": async (event, ...args) => {
      try {
        return await systemDictation.setShortcut(String(args[0] ?? ""));
      } finally {
        // The tray menu shows the shortcut.
        syncBackgroundPresence();
      }
  },
  "audioSystemDictationSetShortcutCapture": async (event, ...args) => {
      try {
        return await systemDictation.setShortcutCapture(Boolean(args[0]));
      } finally {
        syncBackgroundPresence();
      }
  },
  "audioSystemDictationOpenSettings": async (event, ...args) => {
      return systemDictation.openSettings();
  },
  "audioMeetingGet": async (event) => {
      // The store subscribes before this handshake. A click during app
      // startup waits here instead of losing its event and sticking at Start.
      if (event.sender === mainWindow?.webContents) {
        recorderRendererReady = true;
        if (pendingMeetingStart) {
          const { title } = pendingMeetingStart;
          pendingMeetingStart = null;
          recorderService().broadcast({ type: "meeting-recording-start", title });
        }
        if (pendingMeetingOpen) {
          pendingMeetingOpen = false;
          recorderService().broadcast({ type: "meeting-recording-open" });
        }
      }
      return meetingMonitor.status();
  },
  "audioMeetingDetectionSet": async (event, enabled) => meetingMonitor.setDetection(Boolean(enabled)),
  "audioMeetingSetState": async (event, state, recordingId, error) => {
      if (state === "starting") return meetingMonitor.setRecording({ state, recordingId: null, startedAt: null, error: null });
      if (state === "recording" || state === "saving") {
        const recording = recorderService().activeRecordings.get(recordingId);
        if (!recording || recording.meta.ephemeral) throw new Error("No meeting recording is active.");
        return meetingMonitor.setRecording({ state, recordingId, startedAt: meetingMonitor.status().startedAt ?? Date.now(), error: null });
      }
      if (state === "idle" || state === "error") {
        return meetingMonitor.setRecording({ state, error: state === "error" ? String(error ?? "") : null });
      }
      return meetingMonitor.status();
  },
  "audioMeetingOpen": async (event) => openMeetingRecorder(),
  "audioSystemDictationSetState": async (event, ...args) => {
      const state = ["idle", "starting", "listening", "transcribing", "inserting", "success", "copied", "cancelled", "error"].includes(args[0])
        ? args[0]
        : "idle";
      const status = systemDictation.setRuntimeState(state, String(args[1] ?? ""), args[2] === "de" ? "de" : "en");
      notifyLauncherVoice();
      return status;
  },
  "audioSystemDictationReadiness": async (event, ...args) => {
      return healDictationMonitor(await dictationPermissions.readiness());
  },
  "audioSystemDictationMicrophonesGet": async (event, ...args) => {
      return dictationMicrophones.refresh();
  },
  "audioSystemDictationMicrophonesUpdate": async (event, ...args) => {
      return dictationMicrophones.update(Array.isArray(args[0]) ? args[0] : [], typeof args[1] === "string" ? args[1] : null);
  },
  "audioSystemDictationMicrophoneSelect": async (event, ...args) => {
      return dictationMicrophones.select(String(args[0]));
  },
  "audioSystemDictationMicrophoneActive": async (event, ...args) => {
      if (["starting", "listening"].includes(dictationHud.state) && typeof args[0] === "string") dictationMicrophones.setActive(args[0].slice(0, 160));
  },
  "audioSystemDictationRequestPermission": async (event, ...args) => {
      const kind = ["microphone", "inputMonitoring", "accessibility", "automation"].includes(args[0])
        ? args[0]
        : "microphone";
      return healDictationMonitor(await dictationPermissions.request(kind));
  },
  "audioSystemDictationRepairPermission": async (event, ...args) => {
      const kind = ["inputMonitoring", "accessibility", "automation"].includes(args[0])
        ? args[0]
        : "inputMonitoring";
      return healDictationMonitor(await dictationPermissions.repair(kind));
  },
  "audioSystemDictationPaste": async (event, ...args) => {
      // The recording's own power session ends at stop; the decode tail and
      // paste still need suspension protection (the sherpa decode has no
      // audio-stream exemption from idle sleep).
      powerSessions.acquire("dictation-paste");
      try {
        return await systemDictation.pasteText(String(args[0] ?? ""));
      } finally {
        powerSessions.release("dictation-paste");
      }
  },
  "launcherStatus": async (event, ...args) => {
      return launcherService.status();
  },
  "launcherSettingsSet": async (event, ...args) => {
      return launcherService.updateSettings(args[0] && typeof args[0] === "object" ? args[0] : {});
  },
  "launcherWindowControl": async (event, ...args) => {
      if (args[0] === "context") {
        if (args[1]?.context) launcherWorkspaceContexts.set(event.sender, args[1].context);
        else launcherWorkspaceContexts.delete(event.sender);
        return launcherWindow.state();
      }
      return launcherService.windowControl(/** @type {"show" | "hide" | "pin" | "unpin" | "expand" | "resize" | "state"} */ (String(args[0] ?? "state")), args[1] && typeof args[1] === "object" ? args[1] : undefined);
  },
  "launcherOriginGet": async (event, ...args) => {
      return originService.current();
  },
  "launcherOriginSelection": async (event, ...args) => {
      return originService.selection(String(args[0] ?? ""), args[1] === true);
  },
  "launcherOriginInsert": async (event, ...args) => {
      // Insertion is a fresh user action: hide the panel first so focus can return to the destination.
      launcherWindow.hide();
      return originService.insert(String(args[0] ?? ""), String(args[1] ?? ""));
  },
  "launcherClipboardRead": async (event, ...args) => {
      return { text: clipboard.readText(), capturedAt: Date.now() };
  },
  "launcherClipboardWrite": async (event, text) => {
      if (typeof text !== "string") throw new TypeError("Clipboard text must be a string.");
      clipboard.writeText(text);
  },
  "launcherClipboardCopyFiles": async (event, serverUrl, paths) => {
      const info = assertLegalworkServerReady(await runtimeManager.legalworkServerInfo());
      if (new URL(serverUrl).href.replace(/\/$/, "") !== new URL(info.baseUrl).href.replace(/\/$/, "")) throw new Error("Only files on this desktop can be copied to the clipboard.");
      await copyFilesToClipboard(paths, clipboard);
  },
  "launcherFilesPrepareDrag": async (event, serverUrl, paths) => {
      const info = assertLegalworkServerReady(await runtimeManager.legalworkServerInfo());
      if (new URL(serverUrl).href.replace(/\/$/, "") !== new URL(info.baseUrl).href.replace(/\/$/, "")) throw new Error("Only files on this desktop can be dragged out.");
      return launcherFileDrag.prepare(event.sender.id, paths);
  },
  "launcherFilesStartDrag": async (event, tokens) => {
      launcherFileDrag.start(event.sender, tokens);
  },
  "launcherCaptureWindow": async (event, ...args) => {
      return screenCapture.captureWindow();
  },
  "launcherCaptureRegion": async (event, ...args) => {
      return screenCapture.captureRegion();
  },
  "launcherOutputRemember": async (event, serverUrl, intent) => {
      const info = assertLegalworkServerReady(await runtimeManager.legalworkServerInfo());
      if (new URL(serverUrl).href.replace(/\/$/, "") !== new URL(info.baseUrl).href.replace(/\/$/, "")) throw new Error("Automatic output is available on this desktop's local Assistant. Use Ask for a remote server.");
      await launcherOutputs.remember(intent);
  },
  "launcherOutputList": async (event) => launcherOutputs.list(),
  "launcherOutputCancel": async (event, requestId) => launcherOutputs.cancel(requestId),
  "launcherDraftsRead": async (event, ...args) => {
      return launcherDraftStore.read(args[0]);
  },
  "launcherDraftsWrite": async (event, ...args) => {
      return launcherDraftStore.write(args[0], args[1], args[2]);
  },
  "launcherInvocationsDrain": async (event, ...args) => {
      return launcherService.drain();
  },
  "launcherAttentionSet": async (event, ...args) => {
      launcherService.setAttention(args[0] && typeof args[0] === "object" ? args[0] : { count: 0, recording: false });
  },
  "launcherApprovalReply": async (event, ...args) => {
      return launcherService.replyApproval(String(args[0] ?? ""), String(args[1] ?? "deny"));
  },
  "launcherVoice": async (event, ...args) => {
      return launcherService.voiceAction(String(args[0] ?? ""));
  },
  "launcherRaycastPairing": async (event, ...args) => {
      const action = String(args[0] ?? "status");
      if (action === "enable") return raycastPairing.enable();
      if (action === "disable") return raycastPairing.disable();
      return raycastPairing.status();
  },
  "desktopLoginItemGet": async (event, ...args) => {
      try {
        const settings = app.getLoginItemSettings();
        return {
          openAtLogin: settings.openAtLogin === true,
          requiresApproval: settings.status === "requires-approval",
        };
      } catch {
        return { openAtLogin: false, requiresApproval: false };
      }
  },
  "desktopLoginItemSet": async (event, ...args) => {
      const openAtLogin = Boolean(args[0]);
      try {
        app.setLoginItemSettings({
          openAtLogin,
          // Windows: boot into the tray. macOS login items launch normally;
          // whenReady detects wasOpenedAtLogin instead.
          ...(process.platform === "win32" ? { args: openAtLogin ? ["--hidden"] : [] } : {}),
        });
      } catch {
        // Fall through to reporting the actual state below.
      }
      try {
        const settings = app.getLoginItemSettings();
        return {
          openAtLogin: settings.openAtLogin === true,
          requiresApproval: settings.status === "requires-approval",
        };
      } catch {
        return { openAtLogin, requiresApproval: false };
      }
  },
  "desktopNotificationShow": async (event, ...args) => {
      try {
        return showDesktopNotification(args[0]);
      } catch {
        return false;
      }
  },
  "desktopBadgeSet": async (event, ...args) => {
      const input = args[0] ?? {};
      const count = Math.max(0, Math.min(9999, Math.floor(Number(input.count) || 0)));
      try {
        if (process.platform === "win32") {
          // No count on Windows: a small image over the taskbar icon instead.
          const win = BrowserWindow.fromWebContents(event.sender) ?? mainWindow;
          if (!win || win.isDestroyed()) return false;
          const dataUrl = typeof input.overlayDataUrl === "string" && input.overlayDataUrl.startsWith("data:image/png;base64,")
            ? input.overlayDataUrl
            : null;
          const image = count > 0 && dataUrl ? nativeImage.createFromDataURL(dataUrl) : null;
          win.setOverlayIcon(image && !image.isEmpty() ? image : null, count > 0 ? String(input.description ?? "").slice(0, 200) : "");
          return true;
        }
        return app.setBadgeCount(count);
      } catch {
        return false;
      }
  },
  "windowSetStealth": async (event, ...args) => {
      const enabled = Boolean(args[0]);
      if (!mainWindow || mainWindow.isDestroyed()) return false;
      // While a local recording runs, exclude the window from screen shares /
      // recordings (invisible in Zoom/Teams/QuickTime). This is the only thing
      // stealth does now — no theme/backdrop change; the renderer shows a small
      // topbar "Recording locally" cue so the user knows it's on.
      mainWindow.setContentProtection(enabled);
      return true;
  },
  "__openPath": async (event, ...args) => {
      const target = String(args[0] ?? "").trim();
      if (!target) return "Path is required.";
      return safeOpen.openPath(target);
  },
  "__revealItemInDir": async (event, ...args) => {
      const target = String(args[0] ?? "").trim();
      if (!target) return undefined;
      safeOpen.showItemInFolder(target);
      return undefined;
  },
  "__getFileIcon": async (event, ...args) => {
      const target = String(args[0] ?? "").trim();
      if (!target) return null;
      const requestedSize = args[1];
      /** @type {"small" | "normal" | "large"} */
      let validSize = "normal";
      if (requestedSize === "small" || requestedSize === "normal" || requestedSize === "large") {
        validSize = requestedSize;
      }
      try {
        const image = await app.getFileIcon(target, { size: validSize });
        return image.isEmpty() ? null : image.toDataURL();
      } catch {
        return null;
      }
  },
  "__getApplicationsForFile": async (event, ...args) => {
      const target = String(args[0] ?? "").trim();
      if (!target) return [];
      const applications = await getApplicationsForFile(target);
      return Promise.all(applications.map(async ({ name, appPath }) => {
        let icon = null;
        try {
          const image = await app.getFileIcon(appPath, { size: "small" });
          icon = image.isEmpty() ? null : image.toDataURL();
        } catch {}
        return { name, appPath, icon };
      }));
  },
  "__openWithApp": async (event, ...args) => {
      const target = String(args[0] ?? "").trim();
      const appPath = String(args[1] ?? "").trim();
      if (!target || !appPath) return "Target and app path are required.";
      const platform = process.platform;
      try {
        if (platform === "darwin") {
          execFileSync("open", ["-a", appPath, target]);
        } else if (platform === "linux") {
          await new Promise((resolve, reject) => {
            const child = spawn("gio", ["launch", appPath, target], { stdio: "ignore" });
            child.once("error", reject);
            child.once("exit", (code) => {
              if (code === 0) resolve(undefined);
              else reject(new Error("Could not open file with this application."));
            });
          });
        } else {
          return `Open with app is not supported on ${platform}`;
        }
      } catch (err) {
        return String(err?.message ?? err);
      }
  },
  "__fetch": async (event, url, init) => httpRequests.fetch(event.sender, url, init),
  "__fetchCancel": async (event, id) => httpRequests.cancel(event.sender, id),
  "__homeDir": async (event, ...args) => {
      return os.homedir();
  },
  "__joinPath": async (event, ...args) => {
      return path.join(...args.map((value) => String(value ?? "")));
  },
  "__setZoomFactor": async (event, ...args) => {
      const factor = Number(args[0]);
      const window = activeWindowFromEvent(event);
      if (!window || !Number.isFinite(factor) || factor <= 0) {
        return false;
      }
      window.webContents.setZoomFactor(factor);
      return true;
  },
  "__setNativeTheme": async (event, ...args) => {
      return applyNativeTheme(String(args[0]), args[1]);
  },
  "__setApplicationMenuVisible": async (event, ...args) => {
      return applicationMenu.setVisible(args[0]);
  },
  "__showApplicationMenu": async (event, ...args) => {
      return applicationMenu.popup(activeWindowFromEvent(event), args[0], args[1]);
  },
};

// The window is created before main-process initialization has finished;
// desktop commands wait for it so they see the same state as before.
const mainInitialized = createStartupGate();

async function handleDesktopInvoke(event, command, ...args) {
  await mainInitialized.opened;
  const handler = desktopCommandHandlers[command];
  if (!handler) {
    throw new Error(`Electron desktop bridge method is not implemented yet: ${command}`);
  }
  const result = await handler(event, ...args);
  // Electron logs a handler that throws; a failure returned as { ok: false }
  // with a reason (e.g. "Skill already exists") would otherwise leave no trace
  // in main.log. Status results such as missing permissions carry no reason.
  if (result?.ok === false && (result.stderr || result.error)) console.warn(`[desktop] ${command} failed:`, result);
  return result;
}


/** @param {{ showAtOnce?: boolean }} [options] Show the window on creation in the
 * title bar's colour (Windows start-up) instead of after the renderer's first frame. */
async function createMainWindow(options = {}) {
  if (mainWindow) return mainWindow;

  const preloadPath = path.join(__dirname, "preload.cjs");

  mainWindow = new BrowserWindow({
    width: 1180,
    height: 820,
    title: APP_NAME,
    show: options.showAtOnce === true,
    ...(options.showAtOnce ? { backgroundColor: windowsTitleBarOverlay(nativeTheme.shouldUseDarkColors, false).color } : {}),
    ...windowAppearanceOptions(process.platform, nativeTheme.shouldUseDarkColors, nativeAppearanceMode === "blackout"),
    ...(APP_ICON_IMAGE && !APP_ICON_IMAGE.isEmpty() ? { icon: APP_ICON_IMAGE } : {}),
    webPreferences: {
      // A hidden or minimised window is throttled and its page learns it is
      // hidden, so screens stop their reads. While the page has work that must
      // go on in the background (a chat runs, a recording, desktop activity
      // capture) it asks to keep running (legalwork:window:keepRunningInBackground).
      backgroundThrottling: true,
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // Enable Chromium's built-in PDF viewer (PDFium) so the in-app artifact
      // panel can render PDFs inline in an iframe.
      plugins: true,
    },
  });
  applicationMenu.applyVisibility(mainWindow);
  if (recorderServiceInstance) {
    recorderServiceInstance.subscribe(mainWindow.webContents);
  }

  if (isDevMode) {
    mainWindow.on("page-title-updated", (event) => {
      event.preventDefault();
      mainWindow?.setTitle(APP_NAME);
    });
    mainWindow.setTitle(APP_NAME);
  }

  mainWindow.once("ready-to-show", () => {
    startupMark("window-ready-to-show");
    if (isDevMode) {
      mainWindow?.setTitle(APP_NAME);
    }
    // Login-item launches boot into the background: the renderer loads (and
    // arms the dictation pipeline) without a window appearing. Only honored
    // while dictation keeps a tray around — a hidden window with no tray
    // would be unreachable.
    if (startHiddenPending && systemDictation.status().enabled) {
      startHiddenPending = false;
      syncBackgroundPresence();
      return;
    }
    startHiddenPending = false;
    mainWindow?.show();
    flushPendingDeepLinks();
  });

  // While dictation is armed (or a recording is finishing), closing the
  // window would kill the renderer that hosts the capture pipeline — hide it
  // instead. Quit and update installation close for real via the quit flag.
  shutdownGuard.protect(mainWindow);
  mainWindow.on("close", (event) => {
    if (event.defaultPrevented) return;
    if (appIsQuitting || !keepAliveOnClose()) return;
    const status = systemDictation.status();
    appTray.ensure({
      dictationEnabled: status.enabled,
      shortcutLabel: trayShortcutLabel(status),
    });
    // A hidden window leaves no taskbar entry on Windows; if the tray could
    // not be created, a real close beats stranding the user.
    if (process.platform === "win32" && !appTray.isActive()) return;
    event.preventDefault();
    mainWindow?.hide();
    if (process.platform === "win32" && !windowsCloseHintShown) {
      windowsCloseHintShown = true;
      appTray.displayCloseHint();
    }
  });

  mainWindow.on("show", () => {
    syncBackgroundPresence();
  });

  mainWindow.on("closed", () => {
    browserPanel.destroy(mainWindow);
    mainWindow = null;
  });

  logWindowErrors(mainWindow.webContents);

  // A crashed renderer takes the dictation capture pipeline with it; reload
  // so the hotkey keeps working. Repeated crashes stop the loop.
  let rendererReloads = 0;
  mainWindow.webContents.on("render-process-gone", (_event, details) => {
    if (details.reason === "clean-exit" || details.reason === "killed") return;
    recorderRendererReady = false;
    pendingMeetingStart = null;
    pendingMeetingOpen = false;
    // The dead renderer owned every active recording's capture; finalize or
    // cancel them so their power blocker and the close-to-hide latch release
    // instead of pinning the machine awake until quit.
    void recorderServiceInstance?.abandonActiveRecordings().finally(() => {
      meetingMonitor.setRecording({ state: "idle", error: null });
      syncBackgroundPresence();
    });
    if (rendererReloads >= 3) return;
    rendererReloads += 1;
    setTimeout(() => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.reload();
    }, 1_000);
  });

  guardPreviewNavigation(mainWindow.webContents, { isAppUrl });
  mainWindow.webContents.setWindowOpenHandler(({ url }) => openWindowDecision(url));

  mainWindow.webContents.on("will-navigate", (event, url) => {
    if (browserPanel.isMainWindowAllowedNavigation(url)) return;
    event.preventDefault();
    browserPanel.routeBlockedMainWindowNavigation(url);
  });

  // `will-navigate` does NOT fire for CDP `Page.navigate` (it behaves like
  // loadURL), so agent automation that picks the wrong CDP target — the app
  // window itself is the first page target when no browser tab exists — used
  // to replace the entire workspace UI with the website, with no way back
  // (#2000). Catch those at `did-start-navigation`, cancel the load, and
  // reroute the URL into a built-in browser tab instead.
  mainWindow.webContents.on("did-start-navigation", (_event, url, isInPlace, isMainFrame) => {
    if (!isMainFrame || isInPlace) return;
    if (browserPanel.isMainWindowAllowedNavigation(url)) return;
    const contents = mainWindow?.webContents;
    // Stopping during event dispatch can crash Chromium (#231).
    setImmediate(() => {
      if (!contents || contents.isDestroyed()) return;
      try {
        contents.stop();
      } catch {
        // Best effort; routing below still gives the user a way back.
      }
    });
    browserPanel.routeBlockedMainWindowNavigation(url);
  });

  if (APP_START_URL) {
    await mainWindow.loadURL(APP_START_URL);
  } else {
    await mainWindow.loadFile(path.join(APP_ROOT, "index.html"));
  }

  return mainWindow;
}

ipcMain.handle("legalwork:desktop", handleDesktopInvoke);
ipcMain.handle("legalwork:shell:openSupportPhone", async (event, phone) => {
  if (event.senderFrame !== event.sender.mainFrame || typeof phone !== "string" || !/^\+[1-9]\d{6,14}$/.test(phone))
    throw new Error("Invalid support phone number.");
  await shell.openExternal(`tel:${phone}`);
});
ipcMain.handle("legalwork:shell:openExternal", async (_event, url) => {
  if (typeof url === "string" && url.trim().length > 0) {
    await safeOpen.openExternal(url);
  }
});
ipcMain.handle("legalwork:shell:relaunch", async () => {
  if (!await shutdownGuard.confirm("restart")) return;
  shutdownApproved = true;
  app.relaunch();
  app.quit();
});
ipcMain.handle("legalwork:server-process:status", async () => serverProcessStatus.status());
ipcMain.handle("legalwork:system:architecture", async () => resolveArchitectureInfo());
ipcMain.handle("legalwork:system:architecture-download", async () => findArchitectureDownload({
  platform: process.platform,
  arch: resolveSystemArch(),
  feeds: [RELEASE_DOWNLOAD_BASE_URL, RELEASE_DOWNLOAD_FALLBACK_BASE_URL],
}));
const foregroundExecutable = process.platform === "darwin" ? resolveKeyMonitorPath(app)
  : path.win32.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
const windowsForeground = process.platform === "win32" ? createWindowsForegroundReader(foregroundExecutable) : undefined;
app.on("will-quit", () => windowsForeground?.close());
const workdayDesktop = createWorkdayDesktopCollector({
  platform: process.platform,
  available: () => existsSync(foregroundExecutable),
  trusted: () => systemPreferences.isTrustedAccessibilityClient(false),
  helperTrusted: () => macWorkdayAccessibility(foregroundExecutable),
  requestPermission: async () => {
    if (systemPreferences.isTrustedAccessibilityClient(false)) {
      if (await macWorkdayAccessibility(foregroundExecutable, true)) return;
    } else if (systemPreferences.isTrustedAccessibilityClient(true)) {
      if (await macWorkdayAccessibility(foregroundExecutable)) return;
    }
    await shell.openExternal("x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility");
  },
  owner: async () => desktopActivityOwner(await runtimeManager.legalworkServerInfo()),
  power: powerMonitor,
  readForeground: withDocument => windowsForeground ? windowsForeground.read() : readMacWorkdayForeground(foregroundExecutable, withDocument),
});
function requireWorkdayMainFrame(event) {
  if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame || !isAppUrl(event.sender.getURL()))
    throw new Error("Open Timekeeping in the desktop app.");
}
for (const [channel, method] of Object.entries({
  workdayDesktopStatus: workdayDesktop.status, requestWorkdayDesktopPermission: workdayDesktop.requestPermission,
  sampleWorkdayDesktopActivity: workdayDesktop.sample,
})) ipcMain.handle("legalwork:system:" + channel, event => { requireWorkdayMainFrame(event); return method(); });
// A window whose page has background work (a running chat, a recording,
// desktop activity capture) is not throttled while hidden; otherwise it is,
// and the page pauses its reads until it is shown again.
ipcMain.handle("legalwork:window:keepRunningInBackground", (event, keep) => {
  if (typeof keep !== "boolean" || !event.senderFrame || event.senderFrame !== event.sender.mainFrame || !isAppUrl(event.sender.getURL())) return false;
  event.sender.setBackgroundThrottling(!keep);
  return true;
});
ipcMain.handle("legalwork:system:microphoneStatus", async () => {
  if (process.platform !== "darwin") return { platform: process.platform, status: "not-mac" };
  return { platform: process.platform, status: systemPreferences.getMediaAccessStatus("microphone") };
});
ipcMain.handle("legalwork:system:askMicrophoneAccess", async () => {
  if (process.platform !== "darwin") return { platform: process.platform, granted: true, status: "not-mac" };
  const before = systemPreferences.getMediaAccessStatus("microphone");
  const granted = await systemPreferences.askForMediaAccess("microphone");
  const after = systemPreferences.getMediaAccessStatus("microphone");
  return { platform: process.platform, before, after, granted };
});

// ── Terminal IPC ────────────────────────────────────────────────────────
ipcMain.handle("legalwork:terminal:create", async (event, options = {}) => {
  const cwd = await resolveTerminalCwd(options?.cwd);
  const cols = Number.isFinite(options?.cols) ? Math.max(20, Math.floor(options.cols)) : 80;
  const rows = Number.isFinite(options?.rows) ? Math.max(5, Math.floor(options.rows)) : 24;
  const terminalId = `term_${nextTerminalId++}`;
  const shellPath = defaultTerminalShell();
  const child = pty.spawn(shellPath, [], {
    name: "xterm-256color",
    cols,
    rows,
    cwd,
    env: {
      ...process.env,
      TERM: "xterm-256color",
      COLORTERM: "truecolor",
      LEGALWORK_TERMINAL: "1",
    },
  });

  terminalProcesses.set(terminalId, { process: child, webContentsId: event.sender.id });
  event.sender.once("destroyed", () => killTerminalsForWebContents(event.sender.id));
  child.onData((data) => {
    if (event.sender.isDestroyed()) return;
    event.sender.send("legalwork:terminal:data", { terminalId, data });
  });
  child.onExit(({ exitCode, signal }) => {
    terminalProcesses.delete(terminalId);
    if (event.sender.isDestroyed()) return;
    event.sender.send("legalwork:terminal:exit", { terminalId, exitCode, signal });
  });

  return { terminalId };
});
ipcMain.handle("legalwork:terminal:write", (event, terminalId, data) => {
  const terminal = terminalForSender(event, terminalId);
  if (!terminal || typeof data !== "string") return;
  terminal.process.write(data);
});
ipcMain.handle("legalwork:terminal:resize", (event, terminalId, cols, rows) => {
  const terminal = terminalForSender(event, terminalId);
  if (!terminal || !Number.isFinite(cols) || !Number.isFinite(rows)) return;
  terminal.process.resize(Math.max(20, Math.floor(cols)), Math.max(5, Math.floor(rows)));
});
ipcMain.handle("legalwork:terminal:kill", (event, terminalId) => {
  const terminal = terminalForSender(event, terminalId);
  if (!terminal) return;
  killTerminal(String(terminalId));
});

browserPanel.registerIpc(ipcMain);

// ── Recorder streaming channels ────────────────────────────────────────────
// High-frequency payloads use fire-and-forget send() instead of the typed
// invoke bridge: 16 kHz mono Float32 PCM for live transcription and
// MediaRecorder chunks for the audio file on disk.
ipcMain.on("legalwork:audio:pcm", (_event, streamId, buffer, source) => {
  if (typeof streamId !== "string" || !(buffer instanceof ArrayBuffer)) return;
  recorderService().feedPcm(streamId, buffer, source);
});
ipcMain.on("legalwork:audio:dictation-level", (event, level) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) return;
  dictationHud.feedLevel(level);
});
ipcMain.on("legalwork:audio:meeting-level", (event, recordingId, level) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) return;
  if (meetingMonitor.status().recordingId !== recordingId) return;
  dictationHud.feedLevel(level);
});
ipcMain.on("legalwork:audio:media-chunk", (_event, recordingId, chunk, source) => {
  if (typeof recordingId !== "string" || !(chunk instanceof ArrayBuffer)) return;
  recorderService().appendMediaChunk(recordingId, chunk, source);
});
// Overlay ↔ main-window relays. The overlay window has no session client of
// its own; questions go to the main window's AI and answers stream back.
ipcMain.on("legalwork:audio:overlay-ask", (_event, askId, question) => {
  recorderService().broadcast({
    type: "overlay-ask",
    askId: String(askId ?? ""),
    question: String(question ?? ""),
  });
});
ipcMain.on("legalwork:audio:overlay-suggest", (_event, askId) => {
  recorderService().broadcast({ type: "overlay-suggest", askId: String(askId ?? "") });
});
ipcMain.on("legalwork:audio:ask-answer", (_event, askId, text, done, error) => {
  recorderService().broadcast({
    type: "ask-answer",
    askId: String(askId ?? ""),
    text: String(text ?? ""),
    done: Boolean(done),
    error: typeof error === "string" && error ? error : null,
  });
});
ipcMain.on("legalwork:audio:overlay-hide", () => {
  void callOverlay.setVisible(false);
});

registerMigrationIpc({ app, ipcMain });
const { ensureAutoUpdater } = registerUpdaterIpc({ app, ipcMain, getMainWindow: () => mainWindow, beforeRestart: () => shutdownGuard.confirm("restart"),
  platformReleases: () => runtimeManager.desktopReleaseChannels() });

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("before-quit", (event) => {
    if (!shutdownApproved) {
      event.preventDefault();
      void shutdownGuard.confirm("close").then(approved => {
        if (!approved) return;
        shutdownApproved = true;
        app.quit();
      });
      return;
    }
    // Lets the window 'close' handler distinguish quit from close-to-hide.
    appIsQuitting = true;
    if (runtimeDisposedForQuit) return;
    event.preventDefault();
    if (runtimeDisposeInProgress) return;
    showShutdownScreen();
    recorderServiceInstance?.dispose();
    appAudioTap.stop();
    callOverlay.destroy();
    systemDictation.dispose();
    launcherService.dispose();
    dictationHud.destroy();
    meetingMonitor.dispose();
    appTray.destroy();
    powerSessions.releaseAll();
    void boundedShutdown(() => launcherOutputs.dispose().then(() => Promise.all([disposeRuntimeBeforeQuit(), uiControlServer.stop()])), () => {
      console.warn("[shutdown] Graceful shutdown exceeded 10 seconds; terminating owned workers.");
      try { runtimeManager.forceStopOwnedChildren(); }
      finally { app.exit(1); }
    }).finally(() => app.quit());
  });

  app.on("second-instance", async (_event, argv) => {
    // Assistant links reach the quick panel; everything else brings the main window back.
    const links = forwardedDeepLinks(argv);
    const remaining = await launcherService.handleDeepLinks(links);
    if (links.length && !remaining.length) return;
    const win = await createMainWindow();
    if (win.isMinimized()) {
      win.restore();
    }
    win.show();
    win.focus();
    queueDeepLinks(remaining);
  });

  app.on("open-url", async (event, url) => {
    event.preventDefault();
    const remaining = await launcherService.handleDeepLinks([url]);
    if (!remaining.length) return;
    await createMainWindow();
    queueDeepLinks(remaining);
  });

  app.whenReady().then(async () => {
    startupMark("app-ready");
    void workdayRecordings.flush();
    setInterval(() => { void workdayRecordings.flush(); }, 60_000).unref();
    // Serve recording audio to <audio> elements. The element loads this URL
    // natively (no async JS between the click and play()), so first-play works
    // within the user gesture, and Range requests stream the file for seeking.
    protocol.handle(RECORDING_AUDIO_SCHEME, async (request) => {
      try {
        const url = new URL(request.url);
        const id = decodeURIComponent(url.pathname.replace(/^\/+/, "")) || decodeURIComponent(url.hostname);
        const filePath = recorderService().recordingAudioFilePath(id);
        if (!filePath) return new Response(null, { status: 404 });
        // Serve with byte-range support so <audio> can seek. Without a 206 +
        // Accept-Ranges the media element treats the source as non-seekable.
        const size = statSync(filePath).size;
        const baseHeaders = {
          "Content-Type": recordingAudioContentType(filePath),
          "Accept-Ranges": "bytes",
          "Cache-Control": "no-store",
        };
        const rangeMatch = /bytes=(\d*)-(\d*)/.exec(request.headers.get("Range") ?? "");
        if (rangeMatch) {
          let start = rangeMatch[1] ? Number.parseInt(rangeMatch[1], 10) : 0;
          let end = rangeMatch[2] ? Number.parseInt(rangeMatch[2], 10) : size - 1;
          if (!Number.isFinite(start) || start < 0) start = 0;
          if (!Number.isFinite(end) || end >= size) end = size - 1;
          if (start > end) {
            return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${size}` } });
          }
          // Node's web ReadableStream is structurally a valid Response body but
          // nominally differs from the DOM type tsc sees here — cast past it.
          return new Response(/** @type {any} */ (Readable.toWeb(createReadStream(filePath, { start, end }))), {
            status: 206,
            headers: {
              ...baseHeaders,
              "Content-Range": `bytes ${start}-${end}/${size}`,
              "Content-Length": String(end - start + 1),
            },
          });
        }
        return new Response(/** @type {any} */ (Readable.toWeb(createReadStream(filePath))), {
          status: 200,
          headers: { ...baseHeaders, "Content-Length": String(size) },
        });
      } catch {
        return new Response(null, { status: 404 });
      }
    });
    if (process.platform === "darwin" && app.dock) {
      await app.dock.show();
      applyDockIcon();
    }
    // Keep the main process (which delivers the globalShortcut chord and the
    // hotkey→capture IPC) at Windows HighQoS so a hidden/occluded window
    // can't get it EcoQoS-throttled into laggy hotkey response.
    pinWindowsProcessQoS([process.pid]);
    installMediaPermissionHandlers(session, () => mainWindow, { isLoopbackCaptureArmed });
    applicationMenu.install();
    startupMark("main-ready");

    // Window first: the renderer loads its bundle and paints while the rest of
    // start-up runs. A launch into the background (login item) keeps the old order.
    if (process.platform === "darwin" && !startHiddenPending) {
      try {
        startHiddenPending = app.getLoginItemSettings().wasOpenedAtLogin === true;
      } catch {
        // Login-item status is a convenience; never block startup on it.
      }
    }
    // On Windows the window is shown on creation, in the colour of its title bar,
    // instead of after the renderer's first frame; the renderer paints into it.
    // The saved start view (renderer localStorage) must survive an app that is ended from outside.
    const flushStorage = keepStorageFlushed(session.defaultSession, 30_000);
    app.on("before-quit", flushStorage);
    const earlyWindow = startHiddenPending ? null : createMainWindow({ showAtOnce: process.platform === "win32" });
    if (earlyWindow) startupMark("window-created");
    await prepareActaportMcpRuntime().catch(() => console.warn("Actaport MCP bundle unavailable. Rebuild LegalWork to enable Actaport."));
    // Recreate the private token bridge before workspace engines reconnect saved MCP entries.
    await getActaportConnection().environment();
    // In-process mode: importing the embedded server freezes this process for
    // seconds. With the window already open, start it once the renderer has run
    // its bundle (or after 3 s), so the first paint does not wait on that freeze.
    // The renderer's own runtimeBootstrap request starts it earlier when it comes
    // first. Server-process mode: the import runs in its own process and cannot
    // freeze this one, so the server starts at once, in parallel with the window.
    const serverStartSignal = serverProcessHostMode === "utility" ? Promise.resolve("server-process")
      : mainWindow ? rendererLoadedOrTimeout(mainWindow.webContents, 3_000) : Promise.resolve("no-window");
    await runtimeManager.prepareFreshRuntime().catch(() => undefined);

    // Use Tauri's existing workspace state file as canonical so rollback and
    // Electron see the same workspace list. Import the short-lived
    // Electron-only filename only when the shared file is missing.
    await workspaceStore.migrateLegacyElectronWorkspaceStateIfNeeded();

    let installedWorkflowRoot = path.join(globalOpencodeRoot(), "skills");
    try {
      const prepared = await runtimeManager.prepareOpencodeConfig();
      if (prepared) {
        preparedOpencodeConfigRoot = prepared.target;
        installedWorkflowRoot = path.join(prepared.target, "skills");
        if (prepared.result && (prepared.result.copied || prepared.result.merged)) {
          console.info(`[skills] Migrated ${prepared.result.copied} Windows config file(s) and ${prepared.result.merged} setting(s)`);
        }
        for (const conflict of prepared.result?.conflicts.slice(0, 10) ?? []) {
          console.warn(`[skills] Kept existing OpenCode config; legacy AppData copy remains at ${conflict}`);
        }
        if ((prepared.result?.conflicts.length ?? 0) > 10) {
          console.warn(`[skills] ${prepared.result.conflicts.length - 10} more config conflicts are recorded in the migration report`);
        }
        if (prepared.result?.skipped.length) {
          console.info(`[skills] Left ${prepared.result.skipped.length} OpenCode database file(s) in the old AppData location`);
        }
        for (const failure of prepared.result?.failed.slice(0, 10) ?? []) {
          console.warn(`[skills] Could not migrate ${failure.path}: ${failure.reason}`);
        }
        if ((prepared.result?.failed.length ?? 0) > 10) {
          console.warn(`[skills] ${prepared.result.failed.length - 10} more config files could not be migrated`);
        }
      }
    } catch (error) {
      console.warn("[skills] Could not migrate the Windows OpenCode config", error);
    }

    // Repair workflows imported by older builds before OpenCode discovers its
    // global skill library. Leave files we cannot safely normalize untouched.
    try {
      const result = await migrateInstalledWorkflows(installedWorkflowRoot);
      if (result.migrated) console.info(`[skills] Repaired ${result.migrated} installed workflow(s)`);
      for (const failure of result.failed) {
        console.warn(`[skills] Could not repair ${failure.file}: ${failure.reason}`);
      }
    } catch (error) {
      console.warn("[skills] Could not scan installed workflows for repair", error);
    }

    // Remove the analytics identity file persisted by earlier builds (the
    // identity is now in-memory only).
    try {
      const configPath = resolveLegalworkServerConfigPath(process.env);
      await rm(path.join(path.dirname(configPath), "legalwork-analytics-identity.json"), { force: true });
    } catch {
      // Best-effort cleanup only.
    }
    await uiControlServer.start().catch((error) => {
      console.warn("[ui-control] failed to start", error);
    });
    await launcherService.initialize().catch((error) => console.warn("[launcher] initialize failed", error));
    void serverStartSignal.then((reason) => {
      startupMark(`server-start:${runtimeBootstrapPromise ? "renderer-request" : reason}`);
      return ensureRuntimeBootstrap();
    }).then(() => {
      startupMark("runtime-ready");
      flushStorage();
    });

    await launcherOutputs.initialize().catch(error => console.warn("[assistant-output]", error.message));
    queueDeepLinks(await launcherService.handleDeepLinks(forwardedDeepLinks(process.argv)));
    await systemDictation.initialize();
    // The first meeting probe starts a PowerShell helper (up to 8 s on a busy
    // machine). The window does not need its answer; its status arrives through onChange.
    void meetingMonitor.initialize().catch((error) => console.warn("[meeting-monitor] initialize failed", error));
    syncBackgroundPresence();

    // Suspend/resume/lock sequencing: stop work immediately on suspend (the
    // renderer finalizes call recordings and cancels dictation — a paste
    // into whatever is focused after wake would be wrong), then health-check
    // the parts that verifiably die across sleep: the native key monitor and
    // the transcription worker. The Electron chord registration is OS-held
    // and is only re-applied when the OS reports it lost.
    const powerLifecycle = new PowerLifecycle({
      powerMonitor,
      onSuspend: () => {
        meetingMonitor.reset();
        pendingMeetingStart = null;
        if (meetingMonitor.status().state === "starting" && !meetingMonitor.status().recordingId) {
          meetingMonitor.setRecording({ state: "idle", error: null });
        }
        recorderService().broadcast({ type: "power-suspend" });
      },
      onResume: async () => {
        launcherService.refreshAfterResume();
        void meetingMonitor.poll();
        await systemDictation.refreshAfterResume();
        await recorderService().ensureTranscriberAfterWake();
      },
      onLockScreen: () => {
        // No paste target exists behind the lock screen; call recordings
        // legitimately continue (locking during a call is normal).
        recorderService().broadcast({ type: "system-dictation-cancel" });
      },
      onUnlockScreen: async () => {
        launcherService.refreshAfterResume();
        // The secure desktop swallows key-ups (Win+L is pressed to get
        // there) — rebuild key state even without a sleep in between.
        await systemDictation.refreshAfterResume();
      },
    });
    powerLifecycle.start();
    new NetworkWatch({
      isOnline: () => net.isOnline(),
      powerMonitor,
      onBack: () => runtimeManager.networkMayBeBack(),
    }).start();
    mainInitialized.open();
    startupMark("main-initialized");

    const win = await (earlyWindow ?? createMainWindow());
    win.webContents.on("did-finish-load", () => {
      flushPendingDeepLinks();
    });

    // Initialize the packaged updater after the window is up so the user sees
    // a working app first. Renderer-owned checks pass the selected release
    // channel explicitly, avoiding stale stable-feed results for alpha users.
    void ensureAutoUpdater();
  });

  app.on("activate", async () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      await createMainWindow();
      return;
    }
    const win = await createMainWindow();
    win.show();
    win.focus();
  });

  // Only reachable when the window really closed — with dictation enabled
  // (or a recording running) the 'close' handler hides instead.
  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") {
      app.quit();
    }
  });
}
