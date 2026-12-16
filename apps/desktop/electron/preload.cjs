const { contextBridge, ipcRenderer, webUtils } = require("electron");

const NATIVE_DEEP_LINK_EVENT = "legalwork:deep-link-native";
const NATIVE_MENU_OPEN_SETTINGS_EVENT = "legalwork:native-menu:open-settings";
const NATIVE_MENU_OPEN_SESSION_WINDOW_EVENT = "legalwork:native-menu:open-session-window";
const NATIVE_MENU_TOGGLE_SIDEBAR_EVENT = "legalwork:native-menu:toggle-sidebar";
const NATIVE_MENU_CHECK_UPDATES_EVENT = "legalwork:native-menu:check-updates";
const NATIVE_MENU_ZOOM_EVENT = "legalwork:native-menu:zoom";
const NATIVE_MENU_SELECT_TAB_EVENT = "legalwork:native-menu:select-tab";
const DESKTOP_NOTIFICATION_CLICK_EVENT = "legalwork:desktop-notification-click";
const LAUNCHER_EVENT = "legalwork:launcher:event";
const NAVIGATE_EVENT = "legalwork:navigate";

function normalizePlatform(value) {
  if (value === "darwin" || value === "linux") return value;
  if (value === "win32") return "windows";
  return "linux";
}

function applyShellDocumentMarkers() {
  try {
    const root = document?.documentElement;
    if (!root) return false;

    root.dataset.legalworkShell = "electron";
    root.classList.add("legalwork-electron");
    if (process.platform === "darwin") {
      root.classList.add("legalwork-platform-mac");
    } else if (process.platform === "win32") {
      root.classList.add("legalwork-platform-windows");
      const overlay = typeof navigator === "undefined" ? null : navigator.windowControlsOverlay;
      if (overlay) {
        const syncOverlay = () => root.classList.toggle("legalwork-window-controls-hidden", !overlay.visible);
        syncOverlay();
        overlay.addEventListener("geometrychange", syncOverlay);
      }
    } else if (process.platform === "linux") {
      root.classList.add("legalwork-platform-linux");
    }
    return true;
  } catch {
    return false;
  }
}

function notifyMenuOverlayDismiss() {
  ipcRenderer.send("legalwork:menu-overlay:dismiss");
}

function installMenuOverlayDismissListeners() {
  try {
    const target = window;
    target.addEventListener("pointerdown", notifyMenuOverlayDismiss, { capture: true });
    target.addEventListener("wheel", notifyMenuOverlayDismiss, { capture: true, passive: true });
    target.addEventListener("keydown", notifyMenuOverlayDismiss, { capture: true });
    return true;
  } catch {
    return false;
  }
}

contextBridge.exposeInMainWorld("__LEGALWORK_ELECTRON__", {
  invokeDesktop(command, ...args) {
    return ipcRenderer.invoke("legalwork:desktop", command, ...args);
  },
  files: {
    copyIntoProject(workspaceId, files, folder) {
      const paths = files.map((file) => webUtils.getPathForFile(file));
      if (paths.some((filePath) => !filePath)) return Promise.reject(new Error("Native files are required"));
      return ipcRenderer.invoke("legalwork:desktop", "workspaceCopyFiles", { workspaceId, paths, folder });
    },
  },
  /** Subscribe to content-free error signals relayed from the main process. */
  onAppError(callback) {
    const handler = (_event, data) => callback(data);
    ipcRenderer.on("legalwork:app-error", handler);
    return () => {
      ipcRenderer.removeListener("legalwork:app-error", handler);
    };
  },
  /** Whether the local server process stopped for good (the window then asks to restart LegalWork). */
  serverProcess: {
    status() {
      return ipcRenderer.invoke("legalwork:server-process:status");
    },
    onStatus(callback) {
      const channel = "legalwork:server-process:status";
      const handler = (_event, status) => callback(status);
      ipcRenderer.on(channel, handler);
      return () => ipcRenderer.removeListener(channel, handler);
    },
  },
  onSupportTicketConfirmation(callback) {
    const channel = "legalwork:support-ticket:confirmation";
    const handler = (_event, confirmation) => callback(confirmation);
    ipcRenderer.on(channel, handler);
    return () => ipcRenderer.removeListener(channel, handler);
  },
  shell: {
    openSupportPhone(phone) {
      return ipcRenderer.invoke("legalwork:shell:openSupportPhone", phone);
    },
    openExternal(url) {
      return ipcRenderer.invoke("legalwork:shell:openExternal", url);
    },
    relaunch() {
      return ipcRenderer.invoke("legalwork:shell:relaunch");
    },
  },
  system: {
    workdayDesktopStatus() { return ipcRenderer.invoke("legalwork:system:workdayDesktopStatus"); },
    requestWorkdayDesktopPermission() { return ipcRenderer.invoke("legalwork:system:requestWorkdayDesktopPermission"); },
    sampleWorkdayDesktopActivity() { return ipcRenderer.invoke("legalwork:system:sampleWorkdayDesktopActivity"); },
    keepRunningInBackground(keep) { return ipcRenderer.invoke("legalwork:window:keepRunningInBackground", keep === true); },
    getArchitectureInfo() {
      return ipcRenderer.invoke("legalwork:system:architecture");
    },
    getArchitectureDownload() {
      return ipcRenderer.invoke("legalwork:system:architecture-download");
    },
    getMicrophoneStatus() {
      return ipcRenderer.invoke("legalwork:system:microphoneStatus");
    },
    askMicrophoneAccess() {
      return ipcRenderer.invoke("legalwork:system:askMicrophoneAccess");
    },
  },
  migration: {
    readSnapshot() {
      return ipcRenderer.invoke("legalwork:migration:read");
    },
    ackSnapshot() {
      return ipcRenderer.invoke("legalwork:migration:ack");
    },
  },
  updater: {
    getPreferences(legacy) {
      return ipcRenderer.invoke("legalwork:updater:getPreferences", legacy);
    },
    setPreferences(patch) {
      return ipcRenderer.invoke("legalwork:updater:setPreferences", patch);
    },
    getChannel() {
      return ipcRenderer.invoke("legalwork:updater:getChannel");
    },
    setChannel(channel) {
      return ipcRenderer.invoke("legalwork:updater:setChannel", channel);
    },
    check(channel) {
      return ipcRenderer.invoke("legalwork:updater:check", channel);
    },
    download() {
      return ipcRenderer.invoke("legalwork:updater:download");
    },
    installAndRestart() {
      return ipcRenderer.invoke("legalwork:updater:installAndRestart");
    },
    /** Subscribe to incremental download progress from electron-updater. */
    onDownloadProgress(callback) {
      const handler = (_event, data) => callback(data);
      ipcRenderer.on("legalwork:updater:download-progress", handler);
      return () => {
        ipcRenderer.removeListener("legalwork:updater:download-progress", handler);
      };
    },
  },
  browser: {
    registerConnection(value) { return ipcRenderer.invoke("legalwork:browser:registerConnection", value); },
    attachSession(context) { return ipcRenderer.invoke("legalwork:browser:attachSession", context); },
    connection(tabId, context) { return ipcRenderer.invoke("legalwork:browser:connection", tabId, context); },
    show(bounds, tabId) { return ipcRenderer.invoke("legalwork:browser:show", bounds, tabId); },
    hide(tabId) { return ipcRenderer.invoke("legalwork:browser:hide", tabId); },
    openUrl(url, provider, context) { return ipcRenderer.invoke("legalwork:browser:openUrl", url, provider, context); },
    navigate(url, tabId) { return ipcRenderer.invoke("legalwork:browser:navigate", url, tabId); },
    back(tabId) { return ipcRenderer.invoke("legalwork:browser:back", tabId); },
    forward(tabId) { return ipcRenderer.invoke("legalwork:browser:forward", tabId); },
    reload(tabId) { return ipcRenderer.invoke("legalwork:browser:reload", tabId); },
    setBounds(bounds, tabId) { return ipcRenderer.invoke("legalwork:browser:bounds", bounds, tabId); },
    getState() { return ipcRenderer.invoke("legalwork:browser:state"); },
    createTab(url) { return ipcRenderer.invoke("legalwork:browser:createTab", url); },
    closeTab(tabId) { return ipcRenderer.invoke("legalwork:browser:closeTab", tabId); },
    dismissTab(tabId) { return ipcRenderer.invoke("legalwork:browser:dismissTab", tabId); },
    releaseSession(sessionId) { return ipcRenderer.invoke("legalwork:browser:releaseSession", sessionId); },
    previewTab(tabId) { return ipcRenderer.invoke("legalwork:browser:previewTab", tabId); },
    closeAllTabs() { return ipcRenderer.invoke("legalwork:browser:closeAllTabs"); },
    selectTab(tabId) { return ipcRenderer.invoke("legalwork:browser:selectTab", tabId); },
    reorderTabs(tabIds) { return ipcRenderer.invoke("legalwork:browser:reorderTabs", tabIds); },
    listTabs() { return ipcRenderer.invoke("legalwork:browser:listTabs"); },
    setProxy(proxy, context) { return ipcRenderer.invoke("legalwork:browser:setProxy", proxy, context); },
    getProxy() { return ipcRenderer.invoke("legalwork:browser:getProxy"); },
    showTabContextMenu(tabId, point) { return ipcRenderer.invoke("legalwork:browser:tabContextMenu", tabId, point); },
    destroy() { return ipcRenderer.invoke("legalwork:browser:destroy"); },
    onStateChange(callback) {
      const handler = (_event, state) => callback(state);
      ipcRenderer.on("legalwork:browser:state", handler);
      return () => ipcRenderer.removeListener("legalwork:browser:state", handler);
    },
    onPanelOpened(callback) {
      const handler = () => callback();
      ipcRenderer.on("legalwork:browser:panel-opened", handler);
      return () => ipcRenderer.removeListener("legalwork:browser:panel-opened", handler);
    },
    onPanelClosed(callback) {
      const handler = () => callback();
      ipcRenderer.on("legalwork:browser:panel-closed", handler);
      return () => ipcRenderer.removeListener("legalwork:browser:panel-closed", handler);
    },
  },
  audio: {
    /** Stream 16 kHz mono Float32 PCM to the local transcriber (fire-and-forget). */
    sendPcm(streamId, buffer, source) {
      ipcRenderer.send("legalwork:audio:pcm", streamId, buffer, source);
    },
    /** Send the live microphone meter independently of transcription batching. */
    sendDictationLevel(level) {
      ipcRenderer.send("legalwork:audio:dictation-level", level);
    },
    sendMeetingLevel(recordingId, level) {
      ipcRenderer.send("legalwork:audio:meeting-level", recordingId, level);
    },
    /** Append a MediaRecorder chunk to the recording file on disk. */
    sendMediaChunk(recordingId, chunk, source) {
      ipcRenderer.send("legalwork:audio:media-chunk", recordingId, chunk, source);
    },
    /** Stream an AI answer back to the call overlay. */
    sendAskAnswer(askId, text, done, error) {
      ipcRenderer.send("legalwork:audio:ask-answer", askId, text, done, error ?? null);
    },
    /** Subscribe to recorder events (transcript, model downloads, overlay asks). */
    onEvent(callback) {
      const handler = (_event, payload) => callback(payload);
      ipcRenderer.on("legalwork:audio:event", handler);
      return () => {
        ipcRenderer.removeListener("legalwork:audio:event", handler);
      };
    },
    /** PCM from the native per-app audio tap (macOS), mixed by the renderer. */
    onAppPcm(callback) {
      const handler = (_event, payload) => callback(payload);
      ipcRenderer.on("legalwork:audio:app-pcm", handler);
      return () => {
        ipcRenderer.removeListener("legalwork:audio:app-pcm", handler);
      };
    },
  },
  terminal: {
    create(options) { return ipcRenderer.invoke("legalwork:terminal:create", options); },
    write(terminalId, data) { return ipcRenderer.invoke("legalwork:terminal:write", terminalId, data); },
    resize(terminalId, cols, rows) { return ipcRenderer.invoke("legalwork:terminal:resize", terminalId, cols, rows); },
    kill(terminalId) { return ipcRenderer.invoke("legalwork:terminal:kill", terminalId); },
    onData(callback) {
      const handler = (_event, payload) => callback(payload);
      ipcRenderer.on("legalwork:terminal:data", handler);
      return () => ipcRenderer.removeListener("legalwork:terminal:data", handler);
    },
    onExit(callback) {
      const handler = (_event, payload) => callback(payload);
      ipcRenderer.on("legalwork:terminal:exit", handler);
      return () => ipcRenderer.removeListener("legalwork:terminal:exit", handler);
    },
  },
  meta: {
    initialDeepLinks: [],
    platform: normalizePlatform(process.platform),
    version: process.versions.electron,
  },
});

// The quick panel hands a route to the main window (expand into Home, open a result).
ipcRenderer.on(NAVIGATE_EVENT, (_event, route) => {
  if (typeof window === "undefined" || typeof route !== "string") return;
  window.dispatchEvent(new CustomEvent(NAVIGATE_EVENT, { detail: route }));
});

// Launcher invocations, visibility, origin and attention updates pushed by the main process.
ipcRenderer.on(LAUNCHER_EVENT, (_event, payload) => {
  if (typeof window === "undefined" || !payload || typeof payload !== "object") return;
  window.dispatchEvent(new CustomEvent(LAUNCHER_EVENT, { detail: payload }));
});

ipcRenderer.on(NATIVE_DEEP_LINK_EVENT, (_event, urls) => {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(NATIVE_DEEP_LINK_EVENT, { detail: urls }));
});

ipcRenderer.on(NATIVE_MENU_OPEN_SETTINGS_EVENT, () => {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new Event(NATIVE_MENU_OPEN_SETTINGS_EVENT));
});

ipcRenderer.on(NATIVE_MENU_OPEN_SESSION_WINDOW_EVENT, () => {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new Event(NATIVE_MENU_OPEN_SESSION_WINDOW_EVENT));
});

ipcRenderer.on(NATIVE_MENU_TOGGLE_SIDEBAR_EVENT, () => {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new Event(NATIVE_MENU_TOGGLE_SIDEBAR_EVENT));
});

ipcRenderer.on(NATIVE_MENU_CHECK_UPDATES_EVENT, () => {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new Event(NATIVE_MENU_CHECK_UPDATES_EVENT));
});

ipcRenderer.on(NATIVE_MENU_ZOOM_EVENT, (_event, action) => {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(NATIVE_MENU_ZOOM_EVENT, { detail: action }));
});

ipcRenderer.on(NATIVE_MENU_SELECT_TAB_EVENT, (_event, number) => {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(NATIVE_MENU_SELECT_TAB_EVENT, { detail: number }));
});

// A system notification the page asked for was clicked (see
// desktopNotificationShow); the window is already in front.
ipcRenderer.on(DESKTOP_NOTIFICATION_CLICK_EVENT, (_event, payload) => {
  if (typeof window === "undefined") return;
  const id = typeof payload?.id === "string" ? payload.id : "";
  if (!id) return;
  window.dispatchEvent(new CustomEvent(DESKTOP_NOTIFICATION_CLICK_EVENT, { detail: { id } }));
});

if (!applyShellDocumentMarkers() && typeof document !== "undefined") {
  document.addEventListener("DOMContentLoaded", applyShellDocumentMarkers, { once: true });
}

if (!installMenuOverlayDismissListeners() && typeof document !== "undefined") {
  document.addEventListener("DOMContentLoaded", installMenuOverlayDismissListeners, { once: true });
}
