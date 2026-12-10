// Embedded browser panel: tab state, BrowserView lifecycle, menu overlay,
// proxy configuration, and browser IPC registrations. Extracted from
// main.mjs as a factory so the main process only owns window creation.
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createBrowserAutomationBroker } from "./browser-automation-broker.mjs";
import { createNativeBrowserHost } from "./browser-native-host.mjs";
import { createBrowserCaptureQueue } from "./browser-capture-queue.mjs";
import { installBrowserPreview } from "./browser-preview.mjs";
import { createBrowserPasswordActions } from "./browser-passwords.mjs";
import { prepareBrowserAutofill } from "./browser-autofill.mjs";
import { installBrowserDownloads } from "./browser-downloads.mjs";
import { createBrowserIdleSessions } from "./browser-idle.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BROWSER_SESSION_PARTITION = "persist:legalwork-browser";
const BROWSER_DEFAULT_URL = "about:blank";
// URL a user-initiated new tab (the "+" button / opening the browser panel)
// lands on. The agent's programmatic path keeps BROWSER_DEFAULT_URL.
const BROWSER_NEW_TAB_URL = "https://www.google.com";
const MENU_OVERLAY_HTML = "overlay.html";
const MENU_OVERLAY_WIDTH = 196;
const MENU_OVERLAY_HEIGHT = 176;
const MENU_OVERLAY_READY_TIMEOUT_MS = 2000;
export const BROWSER_PRELOAD_CHANNELS = ["legalwork:menu-overlay:dismiss", "legalwork:autofill:suggest", "legalwork:autofill:dismiss"];

// Cookies and proxy settings belong to the app; tabs, bounds and selection
// belong to one app window. A detached window must never adopt another's tabs.
let browserTabCounter = 0;
export function createBrowserPanel(options) {
  const { app, getWindow, getWindowForEvent, nativeImage } = options;
  const authorizeBrowserAutomation = context => nativeHost?.authorize(context) ?? options.authorizeBrowserAutomation(context);
  const capture = createBrowserCaptureQueue();
  const captured = (contents, image, valid = () => true) => setImmediate(() => {
    if (contents.isDestroyed() || !valid()) return;
    try {
      const bitmap = Buffer.isBuffer(image) ? nativeImage.createFromBuffer(image)
        : typeof image === "string" ? nativeImage.createFromDataURL(image) : image;
      if (bitmap.isEmpty()) return;
      const preview = bitmap.resize({ width: 480 }).toDataURL();
      for (const { panel } of panels.values()) panel.updatePreview(contents, preview);
    } catch { /* A decorative preview must never interrupt native input. */ }
  });
  const automationBroker = createBrowserAutomationBroker({ authorize: authorizeBrowserAutomation, capture, captured });
  const proxyState = { current: null };
  const panels = new Map();
  let autofillPreload;
  const nativeHost = options.resolveEngine ? createNativeBrowserHost({ ...options, capture, partition: BROWSER_SESSION_PARTITION,
    prepareCapture: (owner, contents) => panelFor(owner).panel.prepareCapture(contents), captured,
    captureActive: (owner, contents) => panelFor(owner).panel.captureActive(contents),
    adoptPage: (owner, page, context, directory, popup) => panelFor(owner).panel.adoptNativePage(page, context, directory, popup),
    activity: (owner, context) => panelFor(owner).panel.activity(context.sessionId),
    sessionError: (owner, context, error) => owner.webContents.send("legalwork:browser:error", { sessionId: context.sessionId, error }),
  }) : null;
  app.once("will-quit", () => { destroy(); void automationBroker.close(); void nativeHost?.dispose(); });
  app.on("login", (event, _webContents, _details, authInfo, callback) => {
    if (!authInfo?.isProxy || !proxyState.current?.username) return;
    event.preventDefault();
    callback(proxyState.current.username, proxyState.current.password);
  });

  function panelFor(owner) {
    if (!owner || owner.isDestroyed()) throw new Error("Browser window is unavailable.");
    if (options.loadBrowserPasswords && !autofillPreload) {
      autofillPreload = options.session.fromPartition(BROWSER_SESSION_PARTITION).registerPreloadScript({
        type: "frame", filePath: path.join(__dirname, "browser-autofill-preload.cjs"),
      });
    }
    let entry = panels.get(owner);
    if (entry) return entry;
    const handlers = new Map(), listeners = new Map();
    const panel = createWindowBrowserPanel({ ...options, getWindow: () => owner, authorizeBrowserAutomation, automationBroker, proxyState, nativeHost, capture, captured });
    panel.registerIpc({ handle: (name, handler) => handlers.set(name, handler), on: (name, listener) => listeners.set(name, listener) });
    const closed = () => destroy(owner);
    entry = { panel, handlers, listeners, closed };
    panels.set(owner, entry);
    owner.once("closed", closed);
    return entry;
  }

  function destroy(owner) {
    void nativeHost?.destroy(owner);
    for (const [host, entry] of panels) {
      if (owner && host !== owner) continue;
      host.removeListener("closed", entry.closed);
      entry.panel.destroy();
      panels.delete(host);
    }
  }

  function registerIpc(ipcMain) {
    // Register the existing IPC contract once, resolving the owning window at
    // invocation time. The definition has no views or window lifecycle hooks.
    const definition = createWindowBrowserPanel({ ...options, authorizeBrowserAutomation, automationBroker, proxyState, nativeHost, capture });
    definition.registerIpc({
      handle: (channel) => ipcMain.handle(channel, (event, ...args) => {
        const entry = panelFor(getWindowForEvent ? getWindowForEvent(event) : getWindow?.());
        return entry.handlers.get(channel)(event, ...args);
      }),
      on: (channel) => ipcMain.on(channel, (event, ...args) => {
        // Menu overlays have their own webContents. Each owner validates the
        // sender against its overlay before accepting an action.
        for (const entry of panels.values()) entry.listeners.get(channel)?.(event, ...args);
      }),
    });
  }

  return {
    destroy,
    registerIpc,
    isMainWindowAllowedNavigation: url => !url || url === "about:blank" || options.isAllowedAppNavigation(url),
    routeBlockedMainWindowNavigation: (url, owner = getWindow?.()) => panelFor(owner).panel.routeBlockedMainWindowNavigation(url),
  };
}

function createWindowBrowserPanel({ app, BaseWindow, WebContentsView, clipboard, session, getWindow, isAllowedAppNavigation, safeOpen, resolveDownloadDirectory, authorizeBrowserAutomation, automationBroker, proxyState, nativeHost, capture, captured, loadBrowserPasswords }) {
  const browserTabs = new Map();
  let browserTabOrder = [];
  let activeBrowserTabId = null;
  let browserViewVisible = false;
  // Last browser panel bounds reported by the renderer, in renderer CSS pixels.
  // Converted to window device-independent pixels at every setBounds call.
  let lastBrowserBounds = null;
  const paneBounds = new Map();
  let menuOverlayView = null;
  let menuOverlayRequest = null;
  let menuOverlayReady = false;
  let menuOverlayReadyResolvers = [];
  let menuOverlayShowSerial = 0;
  let removeDownloadHandler = null;
  const capturingViews = new Set();
  const idle = createBrowserIdleSessions((sessionId, valid) => {
    for (const tab of browserTabs.values()) {
      if (tab.taskSessionId !== sessionId || !tab.background) continue;
      if (tab.nativePage) {
        void nativeHost.suspend(window(), tab.nativeContext, tab.tabId,
          () => valid() && browserTabs.get(tab.tabId) === tab && tab.background)
          .catch(error => console.warn("[browser] idle page cleanup failed", error));
      } else if (valid()) closeBrowserTab(tab.tabId);
    }
  });

  function ensureDownloadHandler() {
    removeDownloadHandler ??= installBrowserDownloads(session.fromPartition(BROWSER_SESSION_PARTITION),
      (contents) => [...browserTabs.values()].find((tab) => !tab.nativePage && tab.view.webContents === contents));
  }

  function window() { return getWindow?.() ?? null; }

  function resolveTabDownloadDirectory(context = {}) {
    return resolveDownloadDirectory(context, window()?.webContents.getURL?.() ?? "");
  }

  function resetMenuOverlayReady({ resolvePending = false } = {}) {
    menuOverlayReady = false;
    if (resolvePending) {
      const resolvers = menuOverlayReadyResolvers.splice(0);
      for (const resolve of resolvers) resolve(false);
    }
  }

  function markMenuOverlayReady(view) {
    if (!view || view.webContents.isDestroyed()) return;
    menuOverlayReady = true;
    const resolvers = menuOverlayReadyResolvers.splice(0);
    for (const resolve of resolvers) resolve(true);
  }

  function waitForMenuOverlayReady(view) {
    if (menuOverlayReady) return Promise.resolve(true);
    return new Promise((resolve) => {
      let timer = null;
      const done = (ready) => {
        if (timer) clearTimeout(timer);
        menuOverlayReadyResolvers = menuOverlayReadyResolvers.filter((candidate) => candidate !== done);
        resolve(ready);
      };
      timer = setTimeout(() => done(false), MENU_OVERLAY_READY_TIMEOUT_MS);
      menuOverlayReadyResolvers.push(done);
      if (!view || view.webContents.isDestroyed()) done(false);
    });
  }

  /** Send an IPC message to the main renderer, guarding against disposed frames. */
  function sendToRenderer(channel, payload) {
    const mainWindow = window();
    if (!mainWindow || mainWindow.isDestroyed() || mainWindow.webContents.isDestroyed()) return;
    try { mainWindow.webContents.send(channel, payload); } catch { /* window closing */ }
  }

  function createBrowserTabId() {
    browserTabCounter += 1;
    return `tab_${Date.now().toString(36)}_${browserTabCounter.toString(36)}`;
  }

  function normalizeBrowserUrl(url, fallback = BROWSER_DEFAULT_URL) {
    const target = typeof url === "string" && url.trim() ? url.trim() : fallback;
    if (!target || target === "about:blank") return "about:blank";
    return /^https?:\/\//i.test(target) ? target : `https://${target}`;
  }

  // App windows carry the desktop bridge, so they may only show LegalWork's
  // own pages. Everything else is blocked (web links open in a browser tab).
  function isMainWindowAllowedNavigation(url) {
    return !url || url === "about:blank" || isAllowedAppNavigation(url);
  }

  function routeBlockedMainWindowNavigation(url) {
    if (!/^https?:\/\//i.test(String(url ?? ""))) return;
    // A link clicked by the user does not grant an agent an automation handle.
    void resolveTabDownloadDirectory().then(downloadDirectory => createBrowserTab(normalizeBrowserUrl(url), { downloadDirectory })).catch((error) => {
      console.warn("[browser] failed to route blocked main-window navigation", error);
    });
  }

  async function openBrowserUrlForAutomation(rawUrl, provider = "auto", context = {}) {
    await authorizeBrowserAutomation(context);
    const requestedProvider = String(provider || "auto").trim().toLowerCase();
    if (requestedProvider && requestedProvider !== "auto" && requestedProvider !== "builtin") {
      throw new Error(`Browser provider is not available yet: ${requestedProvider}`);
    }
    const url = normalizeBrowserUrl(rawUrl);
    if (nativeHost) {
      const { result } = await nativeHost.open(window(), url, context);
      const tab = getBrowserTab(result.value.id);
      if (!tab) throw new Error("The native browser did not publish its new tab.");
      return browserConnection(tab, context);
    }
    const downloadDirectory = await resolveTabDownloadDirectory(context);
    const tab = createBrowserTab("about:blank", { select: false, downloadDirectory, taskSessionId: context.sessionId, workspaceId: context.workspaceId });
    let connection;
    try {
      connection = await automationBroker.grant(tab.view.webContents, () => tab.downloads, context, () => {
        idle.touch(tab.taskSessionId);
        if (!tab.dismissed) return;
        tab.dismissed = false;
        sendBrowserState();
      }, () => prepareBrowserCapture(tab));
    } catch (error) {
      closeBrowserTab(tab.tabId);
      throw error;
    }
    tab.connection = connection;
    // Electron's loadURL promise can settle on an earlier navigation's load.
    // Finish the initial blank page before awaiting the requested destination.
    await tab.initialLoad;
    const browserSession = session.fromPartition(BROWSER_SESSION_PARTITION);
    let downloadStarted;
    const download = new Promise((resolve) => { downloadStarted = resolve; });
    const onDownload = (_event, _item, contents) => {
      if (contents === tab.view.webContents) downloadStarted();
    };
    browserSession.on("will-download", onDownload);
    let downloadTimer;
    try {
      await authorizeBrowserAutomation(context);
      await tab.view.webContents.loadURL(url);
    } catch (error) {
      // Chromium can reject navigation before announcing a direct file download.
      if (!["ERR_ABORTED", "ERR_FAILED"].includes(error.code)) throw error;
      if (tab.downloads.length === 0) {
        await Promise.race([download, new Promise((resolve) => {
          downloadTimer = setTimeout(resolve, 5000);
        })]);
      }
      if (tab.downloads.length === 0) throw error;
    } finally {
      clearTimeout(downloadTimer);
      browserSession.removeListener("will-download", onDownload);
    }
    const snapshot = await automationBroker.snapshot(tab.view.webContents).catch((error) => ({ error: error.message }));
    return {
      provider: "builtin",
      ...connection,
      tab_id: tab.tabId,
      url,
      download_directory: downloadDirectory ? path.join(downloadDirectory, "Downloads") : null,
      downloads: tab.downloads,
      snapshot,
    };
  }

  function passwordActions(tab) {
    return tab.nativePage && !tab.nativeContext.remote && loadBrowserPasswords
      ? createBrowserPasswordActions(tab.nativePage, loadBrowserPasswords) : undefined;
  }

  async function browserConnection(tab, context) {
    if (!tab || (tab.nativeSessionId || tab.taskSessionId) !== context.sessionId || tab.workspaceId !== context.workspaceId || tab.nativeContext?.connectionId !== context.connectionId)
      throw new Error("This browser tab does not belong to the calling project and chat.");
    await authorizeBrowserAutomation(context);
    tab.connection ??= await automationBroker.grant(tab.view.webContents, () => tab.downloads, context, () => {
      idle.touch(tab.taskSessionId); tab.dismissed = false; sendBrowserState();
    }, () => prepareBrowserCapture(tab), passwordActions(tab));
    const browser_url = tab.nativePage ? await nativeHost.extensionConnection(window(), tab.nativeContext, tab.tabId, tab.connection.browser_url) : tab.connection.browser_url;
    const snapshot = tab.nativePage
      ? (await tab.nativePage.execute({ action: { type: "snapshot", tabID: tab.tabId }, files: [] }, new AbortController().signal)).value
      : await automationBroker.snapshot(tab.view.webContents);
    return { provider: "builtin", ...tab.connection, browser_url, tab_id: tab.tabId, url: tab.view.webContents.getURL(),
      download_directory: tab.nativeContext?.remote ? null : tab.downloadDirectory ? path.join(tab.downloadDirectory, "Downloads") : null,
      downloads: tab.nativeContext?.remote ? tab.downloads.map(file => ({ ...file, path: null, relativePath: null, transferRequired: file.state === "completed" })) : tab.downloads, snapshot };
  }

  function adoptNativePage(page, context, downloadDirectory, popup) {
    const tab = createBrowserTab("about:blank", { select: false, downloadDirectory, taskSessionId: context.sessionId, workspaceId: context.workspaceId, nativePage: page });
    tab.nativeSessionId = context.sessionId;
    tab.nativeContext = context;
    Object.defineProperty(tab, "downloads", { get: () => page.localFiles().map(file => ({ id: file.id, name: file.name,
      state: file.state === "pending" ? "progressing" : file.state, receivedBytes: file.bytes, totalBytes: file.bytes,
      path: file.path, relativePath: path.relative(downloadDirectory, file.path).split(path.sep).join("/"),
      error: file.state === "failed" ? "Download failed; inspect the page before retrying." : null })) });
    const opener = popup && getBrowserTab(popup.openerTabId);
    if (opener && !popup.background && !opener.background && browserViewVisible && window().contentView.children.includes(opener.view)) {
      // Only a popup from a pane the user opened may join that pane's tabs.
      sendToRenderer("legalwork:browser:state", { ...browserStatePayload(), focusedTabId: tab.tabId, openerTabId: opener.tabId });
    }
    return tab;
  }

  function prepareBrowserCapture(tab) {
    const owner = window();
    if (!owner || owner.isDestroyed()) throw new Error("Browser window is unavailable.");
    const temporary = !owner.contentView.children.includes(tab.view);
    capturingViews.add(tab.view);
    let captureWindow;
    if (temporary) {
      // Windows needs an onscreen compositor; opacity keeps its pixels off the UI.
      if (process.platform === "win32") {
        captureWindow = new BaseWindow({ parent: owner, show: false, frame: false,
          focusable: false, skipTaskbar: true, opacity: 0, width: 1200, height: 800 });
        captureWindow.contentView.addChildView(tab.view);
        tab.view.setBounds({ x: 0, y: 0, width: 1200, height: 800 });
        captureWindow.showInactive();
      } else {
        owner.contentView.addChildView(tab.view, 0);
        tab.view.setBounds({ x: -1200, y: 0, width: 1200, height: 800 });
      }
    }
    tab.view.setVisible?.(true);
    let restored = false;
    return () => {
      if (restored) return;
      restored = true;
      capturingViews.delete(tab.view);
      if (captureWindow && !captureWindow.isDestroyed()) {
        captureWindow.contentView.removeChildView(tab.view);
        captureWindow.destroy();
      }
      if (tab.view.webContents.isDestroyed() || owner.isDestroyed()) return;
      if (temporary || !browserViewVisible || tab.background) detachBrowserView(tab.view);
      attachActiveBrowserView();
    };
  }

  function getBrowserTab(tabId = activeBrowserTabId) {
    return tabId ? browserTabs.get(tabId) ?? null : null;
  }

  function getActiveBrowserView() {
    return getBrowserTab()?.view ?? null;
  }

  function getActiveWebContents() {
    return getActiveBrowserView()?.webContents ?? null;
  }

  function getBrowserTabLabel(title, url) {
    if (title) {
      return title;
    }

    if (url && url !== "about:blank") {
      return url;
    }

    return "New tab";
  }

  function browserTabToPanelTab(tabId, tab) {
    const webContents = tab.view.webContents;
    const url = webContents.getURL();
    const title = webContents.getTitle();
    const isLoading = webContents.isLoading();

    return {
      id: tabId,
      background: tab.background,
      taskSessionId: tab.taskSessionId || undefined,
      workspaceId: tab.workspaceId,
      dismissed: tab.dismissed,
      type: "browser",
      label: getBrowserTabLabel(title, url),
      url,
      favicon: tab.favicon ?? null,
      preview: tab.preview ?? null,
      status: isLoading ? "loading" : "ready",
      canGoBack: (webContents.navigationHistory ?? webContents).canGoBack(),
      canGoForward: (webContents.navigationHistory ?? webContents).canGoForward(),
    };
  }

  function listBrowserTabs() {
    return browserTabOrder
      .map((tabId) => {
        const tab = browserTabs.get(tabId);
        if (!tab || tab.view.webContents.isDestroyed()) return null;
        return browserTabToPanelTab(tabId, tab);
      })
      .filter(Boolean);
  }

  function browserStatePayload() {
    return {
      activeTabId: activeBrowserTabId,
      tabs: listBrowserTabs(),
    };
  }

  function browserTabUrl(tab) {
    const url = tab?.view?.webContents?.getURL?.();
    return typeof url === "string" && url && url !== "about:blank" ? url : null;
  }

  function isHttpUrl(url) {
    try {
      const parsed = new URL(url);
      return parsed.protocol === "http:" || parsed.protocol === "https:";
    } catch {
      return false;
    }
  }

  function normalizeMenuOverlayPoint(point) {
    if (!point || typeof point !== "object") {
      return { x: 0, y: 0 };
    }
    const x = Number(point.x);
    const y = Number(point.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      return { x: 0, y: 0 };
    }
    return { x: Math.round(x), y: Math.round(y) };
  }

  function menuOverlayBounds(point) {
    const [contentWidth, contentHeight] = window()?.getContentSize?.() ?? [MENU_OVERLAY_WIDTH, MENU_OVERLAY_HEIGHT];
    return {
      x: Math.min(Math.max(point.x, 0), Math.max(contentWidth - MENU_OVERLAY_WIDTH - 4, 0)),
      y: Math.min(Math.max(point.y, 0), Math.max(contentHeight - MENU_OVERLAY_HEIGHT - 4, 0)),
      width: MENU_OVERLAY_WIDTH,
      height: MENU_OVERLAY_HEIGHT,
    };
  }

  async function showBrowserAutofill(event, details) {
    const tab = [...browserTabs.values()].find(value => value.view.webContents === event.sender);
    if (!tab) return;
    hideMenuOverlay();
    const serial = menuOverlayShowSerial;
    const visible = () => Boolean(window()?.isFocused() && browserViewVisible && window()?.contentView.children.includes(tab.view));
    try {
      const suggestion = await prepareBrowserAutofill(tab, event, details, loadBrowserPasswords, visible);
      if (!suggestion || serial !== menuOverlayShowSerial) return;
      const pane = tab.view.getBounds(), zoom = tab.view.webContents.getZoomFactor();
      const rect = suggestion.rect;
      if (rect.x < 0 || rect.y < 0 || rect.x * zoom >= pane.width || (rect.y + rect.height) * zoom > pane.height) return;
      const width = Math.min(320, pane.width), height = Math.min(360, 44 + suggestion.items.length * 60, pane.height);
      const bottom = (rect.y + rect.height) * zoom;
      const bounds = { x: pane.x + Math.min(rect.x * zoom, pane.width - width),
        y: pane.y + Math.max(0, bottom + height <= pane.height ? bottom : rect.y * zoom - height), width, height };
      const view = await ensureMenuOverlayView();
      if (serial !== menuOverlayShowSerial || !suggestion.current()) return;
      const request = { id: `autofill:${tab.tabId}:${serial}`, source: "autofill", tabId: tab.tabId, items: suggestion.items, fill: suggestion.fill };
      menuOverlayRequest = request;
      view.setBounds(Object.fromEntries(Object.entries(bounds).map(([key, value]) => [key, Math.round(value)])));
      view.setVisible?.(true);
      bringMenuOverlayToTop(view);
      if (!await waitForMenuOverlayReady(view) || menuOverlayRequest !== request || !suggestion.current()) { if (menuOverlayRequest === request) hideMenuOverlay(); return; }
      view.webContents.send("legalwork:menu-overlay:show", { id: request.id, source: request.source, items: request.items });
    } catch { if (serial === menuOverlayShowSerial) hideMenuOverlay(); }
  }

  function menuOverlayUrl() {
    const currentUrl = window()?.webContents?.getURL?.();
    if (currentUrl && /^https?:\/\//i.test(currentUrl)) {
      return new URL(MENU_OVERLAY_HTML, currentUrl).toString();
    }
    return null;
  }

  async function loadMenuOverlayRenderer(view) {
    const devUrl = menuOverlayUrl();
    if (devUrl) {
      await view.webContents.loadURL(devUrl);
      return;
    }

    const packagedOverlayPath = path.join(process.resourcesPath, "app-dist", MENU_OVERLAY_HTML);
    const devOverlayPath = path.resolve(__dirname, "../../app/dist", MENU_OVERLAY_HTML);
    await view.webContents.loadFile(app.isPackaged ? packagedOverlayPath : devOverlayPath);
  }

  async function ensureMenuOverlayView() {
    if (menuOverlayView && !menuOverlayView.webContents.isDestroyed()) {
      return menuOverlayView;
    }

    const view = new WebContentsView({
      webPreferences: {
        // Keep the bridge isolated and node-free for the React overlay document.
        backgroundThrottling: false,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        preload: path.join(__dirname, "menu-overlay-preload.cjs"),
      },
    });
    view.setBackgroundColor?.("#00000000");
    view.setVisible?.(false);
    view.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    view.webContents.on("will-navigate", event => event.preventDefault());
    view.webContents.on("did-start-navigation", (_event, _url, isInPlace, isMainFrame) => {
      if (isMainFrame && !isInPlace) resetMenuOverlayReady();
    });
    view.webContents.once("destroyed", () => {
      if (menuOverlayView === view) {
        menuOverlayView = null;
        menuOverlayRequest = null;
        resetMenuOverlayReady({ resolvePending: true });
      }
    });

    menuOverlayView = view;
    resetMenuOverlayReady({ resolvePending: true });
    await loadMenuOverlayRenderer(view);
    return view;
  }

  function hideMenuOverlay() {
    const view = menuOverlayView;
    const mainWindow = window();
    menuOverlayShowSerial += 1;
    menuOverlayRequest = null;
    if (!view || !mainWindow) return;
    view.setVisible?.(false);
    try {
      if (mainWindow.contentView.children.includes(view)) {
        mainWindow.contentView.removeChildView(view);
        view.setVisible?.(false);
      }
    } catch {
      // already removed
    }
  }

  function bringMenuOverlayToTop(view) {
    const mainWindow = window();
    if (!mainWindow) return;
    try {
      if (mainWindow.contentView.children.includes(view)) {
        mainWindow.contentView.removeChildView(view);
      }
    } catch {
      // already removed
    }
    mainWindow.contentView.addChildView(view);
  }

  function tabMenuRequest(tab, point) {
    const url = browserTabUrl(tab);
    return {
      id: `tab-menu:${tab.tabId}:${Date.now()}`,
      source: "tab",
      tabId: tab.tabId,
      url,
      bounds: menuOverlayBounds(normalizeMenuOverlayPoint(point)),
      items: [
        { id: "copy-url", label: "Copy URL", iconName: "copy", disabled: !url },
        { id: "open-external", label: "Open in Browser", iconName: "external", disabled: !(url && isHttpUrl(url)) },
        { id: "close-tab", label: "Close Tab", iconName: "close", separatorBefore: true },
        { id: "close-all-tabs", label: "Close All Tabs", iconName: "close" },
      ],
    };
  }

  async function showBrowserTabContextMenu(tabId, point) {
    const tab = getBrowserTab(String(tabId ?? ""));
    if (!window() || !tab || tab.view.webContents.isDestroyed()) return;

    const showSerial = menuOverlayShowSerial + 1;
    menuOverlayShowSerial = showSerial;
    const request = tabMenuRequest(tab, point ? scaleRendererPoint(point) : point);
    const view = await ensureMenuOverlayView();
    if (showSerial !== menuOverlayShowSerial || menuOverlayView !== view) return;
    menuOverlayRequest = request;
    view.setBounds(request.bounds);
    view.setVisible?.(true);
    bringMenuOverlayToTop(view);
    const ready = await waitForMenuOverlayReady(view);
    if (showSerial !== menuOverlayShowSerial || menuOverlayRequest !== request || menuOverlayView !== view) return;
    if (!ready) {
      console.warn("[menu-overlay] renderer did not signal readiness before show");
    }
    view.webContents.send("legalwork:menu-overlay:show", {
      id: request.id,
      source: request.source,
      items: request.items,
    });
    view.webContents.focus();
  }

  function handleMenuOverlayChoice(payload) {
    if (!payload || payload.requestId !== menuOverlayRequest?.id) return;
    const request = menuOverlayRequest;
    const tab = getBrowserTab(request.tabId);
    hideMenuOverlay();

    if (request.source === "autofill") {
      void request.fill(payload.itemId).then(filled => { if (filled && !tab.view.webContents.isDestroyed()) tab.view.webContents.focus(); }).catch(() => {});
      return;
    }

    switch (payload.itemId) {
      case "copy-url":
        if (request.url) clipboard.writeText(request.url);
        break;
      case "open-external":
        if (request.url && isHttpUrl(request.url)) void safeOpen.openExternal(request.url);
        break;
      case "close-tab":
        if (tab) closeUserBrowserTab(tab);
        break;
      case "close-all-tabs":
        closeAllBrowserTabs();
        break;
    }
  }

  function resolveBrowserProxyInput(input) {
    const raw = String(input ?? "").trim();
    const envMatch = raw.match(/^env:([A-Za-z0-9_]+)$/i);
    if (!envMatch) return raw;
    const key = `LEGALWORK_BROWSER_PROXY_${envMatch[1].toUpperCase()}`;
    const value = String(process.env[key] ?? "").trim();
    if (!value) throw new Error(`No proxy configured: set the ${key} environment variable to a proxy URL.`);
    return value;
  }

  function parseBrowserProxyInput(input) {
    const raw = resolveBrowserProxyInput(input);
    if (!raw) return null;
    const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`;
    let url;
    try {
      url = new URL(withScheme);
    } catch {
      throw new Error(`Invalid proxy URL: ${raw}`);
    }
    if (!url.hostname || !url.port) {
      throw new Error("Proxy must include host and port, e.g. http://user:pass@host:8080 or socks5://host:1080.");
    }
    const scheme = url.protocol.replace(/:$/, "").toLowerCase();
    return {
      rules: `${scheme}://${url.hostname}:${url.port}`,
      username: decodeURIComponent(url.username),
      password: decodeURIComponent(url.password),
    };
  }

  function browserProxyState() {
    return {
      proxy: proxyState.current
        ? { rules: proxyState.current.rules, authenticated: Boolean(proxyState.current.username) }
        : null,
    };
  }

  async function setBrowserProxy(proxyInput) {
    const browserSession = session.fromPartition(BROWSER_SESSION_PARTITION);
    const parsed = parseBrowserProxyInput(proxyInput);
    if (parsed) {
      await browserSession.setProxy({ proxyRules: parsed.rules, proxyBypassRules: "<local>" });
    } else {
      await browserSession.setProxy({ mode: "system" });
    }
    proxyState.current = parsed;
    // Drop keep-alive connections so existing tabs cannot bypass the new proxy.
    await browserSession.closeAllConnections();
    return browserProxyState();
  }

  function createBrowserTab(url = "about:blank", { select = true, downloadDirectory = null, taskSessionId = "", workspaceId = "", nativePage = null } = {}) {
    ensureDownloadHandler();
    const tabId = nativePage?.state().id ?? createBrowserTabId();
    const view = nativePage?.view ?? new WebContentsView({
      webPreferences: {
        backgroundThrottling: false,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        preload: path.join(__dirname, "browser-content-preload.cjs"),
        partition: BROWSER_SESSION_PARTITION,
      },
    });
    // Load about:blank immediately to preempt persistent-session restore.
    // Cookies live on the session object, not the document — they survive this.
    const initialLoad = nativePage?.ready ?? view.webContents.loadURL("about:blank");
    view.setBounds({ x: 0, y: 0, width: 1200, height: 800 });
    const tab = { tabId, view, background: !select, taskSessionId, workspaceId, taskActive: Boolean(taskSessionId) && idle.isActive(taskSessionId), dismissed: false, favicon: null, downloadDirectory, downloads: [], initialLoad, nativePage, autofillGeneration: 0 };
    if (taskSessionId) idle.active(taskSessionId, tab.taskActive);
    browserTabs.set(tabId, tab);
    if (!browserTabOrder.includes(tabId)) browserTabOrder.push(tabId);
    tab.previewRefresh = installBrowserPreview(view.webContents, {
      enabled: () => Boolean(tab.taskSessionId && !tab.dismissed && (tab.nativePage || tab.connection)),
      busy: () => capture.isBusy(view.webContents),
      capture: signal => tab.nativePage ? nativeHost.preview(view.webContents, signal)
        : automationBroker.preview(view.webContents, () => prepareBrowserCapture(tab), signal),
      publish: (image, valid) => captured(view.webContents, image, valid),
    });
    view.webContents.on("did-start-navigation", () => {
      tab.autofillGeneration++;
      if (menuOverlayRequest?.tabId === tabId) hideMenuOverlay();
    });
    view.webContents.on("before-input-event", (event, input) => {
      idle.touch(tab.taskSessionId);
      if (menuOverlayRequest?.source !== "autofill" || menuOverlayRequest.tabId !== tabId || input.type !== "keyDown") return;
      if (input.key === "ArrowDown") {
        event.preventDefault();
        menuOverlayView.webContents.focus();
        menuOverlayView.webContents.send("legalwork:menu-overlay:focus");
      } else if (["Escape", "Tab"].includes(input.key)) hideMenuOverlay();
    });
    view.webContents.on("input-event", (_event, input) => {
      if (!["mouseMove", "mouseEnter", "mouseLeave"].includes(input.type)) idle.touch(tab.taskSessionId);
    });
    // A web page asking for a new window. It cannot open one here, and the
    // safe opener decides whether the OS ever sees the link.
    if (!nativePage) view.webContents.setWindowOpenHandler(({ url: targetUrl }) => {
      void safeOpen.openExternal(targetUrl);
      return { action: "deny" };
    });
    // Navigation is data work. Only explicit user selection may attach a tab
    // to the visible pane; a redirect or an agent's CDP call must not do so.
    view.webContents.on("focus", () => {
      if (!browserViewVisible || !window()?.contentView.children.includes(view)) return;
      activeBrowserTabId = tabId;
      sendToRenderer("legalwork:browser:state", { ...browserStatePayload(), focusedTabId: tabId });
    });
    view.webContents.on("did-navigate", () => sendBrowserState());
    view.webContents.on("did-navigate-in-page", () => sendBrowserState());
    view.webContents.on("page-title-updated", () => sendBrowserState());
    view.webContents.on("page-favicon-updated", (_event, favicons) => {
      tab.favicon = Array.isArray(favicons) ? favicons[0] ?? null : null;
      sendBrowserState();
    });
    view.webContents.on("did-start-loading", () => sendBrowserState());
    view.webContents.on("did-stop-loading", () => sendBrowserState());
    view.webContents.once("destroyed", () => {
      tab.previewRefresh.dispose();
      if (browserTabs.get(tabId) !== tab) return;
      if (menuOverlayRequest?.tabId === tabId) hideMenuOverlay();
      browserTabs.delete(tabId);
      paneBounds.delete(tabId);
      browserTabOrder = browserTabOrder.filter((id) => id !== tabId);
      if (activeBrowserTabId === tabId) activeBrowserTabId = browserTabOrder.find(id => !browserTabs.get(id)?.background) ?? null;
      sendBrowserState();
    });
    if (select) {
      selectBrowserTab(tabId);
    } else {
      sendBrowserState();
    }
    const finalUrl = normalizeBrowserUrl(url, "about:blank");
    if (!nativePage && finalUrl !== "about:blank") {
      view.webContents.loadURL(finalUrl);
    }
    return tab;
  }

  function detachBrowserView(view) {
    const mainWindow = window();
    if (!mainWindow || !view || capturingViews.has(view)) return;
    if (menuOverlayRequest?.tabId === [...browserTabs.values()].find(tab => tab.view === view)?.tabId) hideMenuOverlay();
    try {
      if (mainWindow.contentView.children.includes(view)) {
        mainWindow.contentView.removeChildView(view);
      }
    } catch {
      // already removed
    }
    syncCornerMasks();
  }

  // The renderer reports bounds in CSS pixels, which Electron scales by the main
  // window's zoom factor. Read the factor from the webContents at apply time so
  // the conversion is always correct, no matter how the zoom was changed
  // (shortcuts, native menu, or Chromium's persisted per-origin zoom).
  function mainWindowZoomFactor() {
    try {
      const factor = window()?.webContents.getZoomFactor();
      return typeof factor === "number" && factor > 0 ? factor : 1;
    } catch {
      return 1;
    }
  }

  function scaleRendererBounds(bounds) {
    const zoom = mainWindowZoomFactor();
    // Round edges (not width/height) so the far edge has no sub-pixel seam.
    const x = Math.round(bounds.x * zoom);
    const y = Math.round(bounds.y * zoom);
    return {
      x,
      y,
      width: Math.round((bounds.x + bounds.width) * zoom) - x,
      height: Math.round((bounds.y + bounds.height) * zoom) - y,
    };
  }

  function placeView(view, bounds) {
    view.setBounds(scaleRendererBounds(bounds));
    syncCornerMasks();
  }

  // A page view is a plain rectangle over the window. Where it reaches the rounded
  // bottom corners of the workspace, a small transparent view on top draws the
  // corner (fill outside the curve, border along it); the page itself is untouched.
  const cornerMasks = new Map();
  const CORNER_COLOR = /^[#a-z0-9(),.%\s-]{1,120}$/i;

  function cornerMaskHtml(side, radius, fill, stroke, flatBottom, line) {
    return `<!doctype html><html><body style="margin:0;overflow:hidden;background:transparent">`
      + `<div style="position:absolute;${side}:0;bottom:0;width:${radius * 2}px;height:${radius * 2}px;box-sizing:border-box;`
      + `border:${line}px solid ${stroke};border-radius:${radius}px;box-shadow:0 0 0 ${radius}px ${fill}"></div>`
      // Beside the sidebar the window's bottom line runs on under the curve, as the page draws it.
      + (flatBottom ? `<div style="position:absolute;left:0;right:0;bottom:0;height:${line}px;background:linear-gradient(${stroke},${stroke}),${fill}"></div>` : "")
      + `</body></html>`;
  }

  function wantedCorners() {
    const wanted = new Map();
    if (!browserViewVisible) return wanted;
    const visible = paneBounds.size ? [...paneBounds.entries()] : activeBrowserTabId && lastBrowserBounds ? [[activeBrowserTabId, lastBrowserBounds]] : [];
    for (const [tabId, bounds] of visible) {
      const view = getBrowserTab(tabId)?.view;
      if (!view || capturingViews.has(view) || !window()?.contentView.children.includes(view)) continue;
      for (const corner of Array.isArray(bounds.corners) ? bounds.corners : []) {
        if ((corner?.side !== "left" && corner?.side !== "right") || ![corner.x, corner.y, corner.radius].every(Number.isFinite) || corner.radius <= 0) continue;
        if (!CORNER_COLOR.test(String(corner.fill)) || !CORNER_COLOR.test(String(corner.stroke))) continue;
        wanted.set(corner.side, corner);
      }
    }
    return wanted;
  }

  function syncCornerMasks() {
    const mainWindow = window();
    if (!mainWindow) return;
    const wanted = wantedCorners();
    for (const side of ["left", "right"]) {
      const corner = wanted.get(side);
      let mask = cornerMasks.get(side);
      if (!corner) {
        if (mask && mainWindow.contentView.children.includes(mask.view)) mainWindow.contentView.removeChildView(mask.view);
        continue;
      }
      if (!mask || mask.view.webContents.isDestroyed()) {
        const view = new WebContentsView({ webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, javascript: false } });
        view.setBackgroundColor?.("#00000000");
        mask = { view, html: "" };
        cornerMasks.set(side, mask);
      }
      const box = scaleRendererBounds({ x: corner.x, y: corner.y, width: corner.radius, height: corner.radius });
      const line = Math.max(1, Math.round(mainWindowZoomFactor()));
      const html = cornerMaskHtml(side, box.width, corner.fill, corner.stroke, corner.flatBottom === true, line);
      if (mask.html !== html) {
        mask.html = html;
        void mask.view.webContents.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`).catch(() => {});
      }
      mask.view.setBounds(box);
      // Adding a child that is already present raises it above the page views.
      mainWindow.contentView.addChildView(mask.view);
    }
  }

  function scaleRendererPoint(point) {
    const zoom = mainWindowZoomFactor();
    return { x: Math.round(point.x * zoom), y: Math.round(point.y * zoom) };
  }

  function attachActiveBrowserView() {
    const mainWindow = window();
    if (!mainWindow || !browserViewVisible) return;
    for (const [id, tab] of browserTabs) {
      if (capturingViews.has(tab.view)) continue;
      const bounds = paneBounds.size ? paneBounds.get(id) : id === activeBrowserTabId ? lastBrowserBounds : null;
      if (!bounds || bounds.width <= 0 || bounds.height <= 0) { detachBrowserView(tab.view); continue; }
      if (!mainWindow.contentView.children.includes(tab.view)) mainWindow.contentView.addChildView(tab.view);
      placeView(tab.view, bounds);
      tab.view.setVisible?.(true);
    }
  }

  function selectBrowserTab(tabId) {
    if (!browserTabs.has(tabId)) throw new Error(`Unknown browser tab: ${tabId}`);
    hideMenuOverlay();
    browserTabs.get(tabId).background = false;
    idle.touch(browserTabs.get(tabId).taskSessionId);
    const previousView = getActiveBrowserView();
    activeBrowserTabId = tabId;
    if (previousView && previousView !== getActiveBrowserView() && ![...paneBounds.keys()].some(id => browserTabs.get(id)?.view === previousView)) {
      detachBrowserView(previousView);
    }
    attachActiveBrowserView();
    sendBrowserState();
    return getBrowserTab(tabId);
  }

  function returnBrowserTabToBackground(tab) {
    detachBrowserView(tab.view);
    paneBounds.delete(tab.tabId);
    tab.background = true;
    tab.dismissed = false;
    idle.touch(tab.taskSessionId);
    if (activeBrowserTabId === tab.tabId) activeBrowserTabId = browserTabOrder.find(id => !browserTabs.get(id)?.background) ?? null;
    sendBrowserState();
    return tab.tabId;
  }

  function closeUserBrowserTab(tab) {
    return tab.taskSessionId ? returnBrowserTabToBackground(tab) : closeBrowserTab(tab.tabId);
  }

  function closeBrowserTab(tabId = activeBrowserTabId) {
    const tab = getBrowserTab(tabId);
    if (!tab) return null;
    tab.previewRefresh.dispose();
    capture.close(tab.view.webContents);
    if (menuOverlayRequest?.tabId === tabId) hideMenuOverlay();
    const closingIndex = browserTabOrder.indexOf(tabId);
    const wasActive = activeBrowserTabId === tabId;
    detachBrowserView(tab.view);
    browserTabs.delete(tabId);
    paneBounds.delete(tabId);
    browserTabOrder = browserTabOrder.filter((id) => id !== tabId);
    if (wasActive) {
      const visibleTabs = browserTabOrder.filter(id => !browserTabs.get(id)?.background);
      const nextTabId = visibleTabs[Math.min(closingIndex, visibleTabs.length - 1)] ?? null;
      activeBrowserTabId = nextTabId;
      if (nextTabId) {
        attachActiveBrowserView();
      } else {
        hideBrowserView();
        sendToRenderer("legalwork:browser:panel-closed");
      }
    }
    if (tab.nativePage) {
      nativeHost.releaseExtension(window(), tab.nativeContext, tabId);
      void nativeHost.command(window(), tab.nativeContext, { type: "tabs.close", tabID: tabId }).catch(error => console.warn("[browser] native tab close failed", error));
    }
    else { try { tab.view.webContents.close(); } catch { /* already destroyed */ } }
    sendBrowserState();
    return tabId;
  }

  function closeAllBrowserTabs() {
    const closedTabIds = browserTabOrder.filter(id => !browserTabs.get(id)?.background);
    hideMenuOverlay();
    for (const id of closedTabIds) closeUserBrowserTab(browserTabs.get(id));
    return closedTabIds;
  }

  function reorderBrowserTabs(tabIds) {
    const nextOrder = Array.isArray(tabIds) ? tabIds.map(String) : [];
    if (new Set(nextOrder).size !== nextOrder.length) {
      throw new Error("Tab order must not contain duplicate tabs.");
    }
    const current = new Set(browserTabOrder);
    if (nextOrder.some((tabId) => !current.has(tabId))) {
      throw new Error("Tab order contains an unknown tab.");
    }
    // A renderer reorders one strip, not every pane and project in the app.
    const moved = new Set(nextOrder);
    let index = 0;
    browserTabOrder = browserTabOrder.map(id => moved.has(id) ? nextOrder[index++] : id);
    sendBrowserState();
    return listBrowserTabs();
  }

  function sendBrowserState() {
    sendToRenderer("legalwork:browser:state", browserStatePayload());
  }

  /**
   * Attach the browser view to the main window.
   * @param {object} bounds — { x, y, width, height }
   * @param {object} [opts]
   * @param {boolean} [opts.preloadDefault=false] - load default URL if the view has no URL
   * @param {boolean} [opts.ensureTab=false] - create a blank tab if needed
   */
  function attachBrowserView(bounds, { preloadDefault = false, ensureTab = false } = {}) {
    if (!window()) return;
    lastBrowserBounds = bounds;
    browserViewVisible = true;
    if (ensureTab && !activeBrowserTabId) createBrowserTab("about:blank");
    const view = getActiveBrowserView();
    attachActiveBrowserView();
    if (bounds.width > 0 && bounds.height > 0) {
      if (view) placeView(view, bounds);
    }
    const url = view?.webContents.getURL();
    if (preloadDefault && (!url || url === "about:blank")) {
      view?.webContents.loadURL(BROWSER_DEFAULT_URL);
    }
    sendBrowserState();
  }

  function hideBrowserView(tabId) {
    if (tabId) {
      paneBounds.delete(tabId);
      const tab = getBrowserTab(tabId);
      if (tab) detachBrowserView(tab.view);
      if (!paneBounds.size) browserViewVisible = false;
      return;
    }
    paneBounds.clear();
    hideMenuOverlay();
    browserViewVisible = false;
    if (!window()) return;
    for (const tab of browserTabs.values()) {
      detachBrowserView(tab.view);
    }
  }

  function destroyBrowserView() {
    idle.dispose();
    removeDownloadHandler?.();
    removeDownloadHandler = null;
    hideBrowserView();
    const overlayView = menuOverlayView;
    menuOverlayView = null;
    menuOverlayRequest = null;
    try { overlayView?.webContents.close(); } catch { /* already destroyed */ }
    for (const mask of cornerMasks.values()) {
      try { mask.view.webContents.close(); } catch { /* already destroyed */ }
    }
    cornerMasks.clear();
    for (const tab of browserTabs.values()) {
      tab.previewRefresh.dispose();
      capture.close(tab.view.webContents);
      try { tab.view.webContents.close(); } catch { /* already destroyed */ }
    }
    browserTabs.clear();
    browserTabOrder = [];
    activeBrowserTabId = null;
    lastBrowserBounds = null;
    sendBrowserState();
  }

  function validBounds(bounds) {
    return bounds && [bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isFinite) && bounds.width > 0 && bounds.height > 0;
  }

  function registerIpc(ipcMain) {
    ipcMain.on("legalwork:autofill:suggest", (event, details) => { void showBrowserAutofill(event, details); });
    ipcMain.on("legalwork:autofill:dismiss", event => {
      if (event.senderFrame === event.sender.mainFrame && [...browserTabs.values()].some(tab => tab.view.webContents === event.sender) && (!menuOverlayRequest || menuOverlayRequest.source === "autofill")) hideMenuOverlay();
    });
    ipcMain.handle("legalwork:browser:registerConnection", (event, value) => {
      if (!nativeHost || event.sender !== window()?.webContents || event.senderFrame && event.senderFrame !== event.sender.mainFrame || !isAllowedAppNavigation(event.sender.getURL())) throw new Error("Only the trusted LegalWork app can register its selected server.");
      return nativeHost.registerConnection(window(), value);
    });
    ipcMain.handle("legalwork:browser:attachSession", async (_event, context) => {
      if (!nativeHost) throw new Error("Native browser integration is unavailable.");
      // Merely reopening a chat must not mark its finished task as running.
      idle.active(context.sessionId, context.taskActive === true);
      for (const tab of browserTabs.values()) {
        if (tab.taskSessionId === context.sessionId && tab.workspaceId === context.workspaceId && tab.nativeContext?.connectionId === context.connectionId) tab.taskActive = context.taskActive === true;
      }
      await nativeHost.attach(window(), context);
      return { attached: true };
    });
    ipcMain.handle("legalwork:browser:connection", async (_event, tabID, context) => {
      if (!getBrowserTab(tabID) && nativeHost) await nativeHost.command(window(), context, { type: "snapshot", tabID });
      return browserConnection(getBrowserTab(tabID), context);
    });
    ipcMain.handle("legalwork:browser:show", (event, bounds, tabId) => {
      if (!validBounds(bounds)) return;
      if (tabId) {
        if (!browserTabs.has(tabId)) return;
        paneBounds.set(tabId, bounds);
        browserViewVisible = true;
        attachActiveBrowserView();
        return;
      }
      return attachBrowserView(bounds);
    });
    ipcMain.handle("legalwork:browser:hide", (event, tabId) => {
      if (event.sender !== window()?.webContents) return;
      return hideBrowserView(tabId);
    });
    ipcMain.handle("legalwork:browser:openUrl", (event, url, provider, context) => {
      return openBrowserUrlForAutomation(url, provider, context);
    });
    ipcMain.handle("legalwork:browser:navigate", async (event, url, tabId) => {
      idle.touch(getBrowserTab(tabId)?.taskSessionId);
      const view = tabId ? getBrowserTab(tabId)?.view : getActiveBrowserView() ?? createBrowserTab("about:blank", { select: true, downloadDirectory: await resolveTabDownloadDirectory() }).view;
      view?.webContents.loadURL(normalizeBrowserUrl(url));
    });
    ipcMain.handle("legalwork:browser:back", (event, tabId) => {
      idle.touch(getBrowserTab(tabId)?.taskSessionId);
      const webContents = tabId ? getBrowserTab(tabId)?.view.webContents : getActiveWebContents();
      const navigation = webContents?.navigationHistory ?? webContents;
      if (navigation?.canGoBack()) navigation.goBack();
    });
    ipcMain.handle("legalwork:browser:forward", (event, tabId) => {
      idle.touch(getBrowserTab(tabId)?.taskSessionId);
      const webContents = tabId ? getBrowserTab(tabId)?.view.webContents : getActiveWebContents();
      const navigation = webContents?.navigationHistory ?? webContents;
      if (navigation?.canGoForward()) navigation.goForward();
    });
    ipcMain.handle("legalwork:browser:reload", (event, tabId) => {
      idle.touch(getBrowserTab(tabId)?.taskSessionId);
      return (tabId ? getBrowserTab(tabId)?.view.webContents : getActiveWebContents())?.reload();
    });
    ipcMain.handle("legalwork:browser:bounds", (event, bounds, tabId) => {
      if (!validBounds(bounds)) return;
      if (event.sender !== window()?.webContents) return;
      if (tabId) {
        if (!paneBounds.has(tabId)) return;
        paneBounds.set(tabId, bounds);
        const view = getBrowserTab(tabId)?.view;
        if (view && bounds.width > 0 && bounds.height > 0) placeView(view, bounds);
        return;
      }
      lastBrowserBounds = bounds;
      const view = getActiveBrowserView();
      if (view && browserViewVisible && bounds.width > 0 && bounds.height > 0) {
        placeView(view, bounds);
      }
    });
    ipcMain.handle("legalwork:browser:state", () => {
      return browserStatePayload();
    });
    ipcMain.handle("legalwork:browser:createTab", async (event, url) => {
      const target = typeof url === "string" && url.trim() ? url : BROWSER_NEW_TAB_URL;
      const tab = createBrowserTab(target, { select: true, downloadDirectory: await resolveTabDownloadDirectory() });
      return { tabId: tab.tabId };
    });
    ipcMain.handle("legalwork:browser:closeTab", (event, tabId) => {
      const tab = getBrowserTab(tabId == null ? undefined : String(tabId));
      return tab ? closeUserBrowserTab(tab) : null;
    });
    ipcMain.handle("legalwork:browser:dismissTab", (_event, tabId) => {
      const tab = getBrowserTab(tabId);
      if (!tab?.background) return;
      if (!tab.taskActive) return closeBrowserTab(tabId);
      tab.dismissed = true;
      sendBrowserState();
    });
    ipcMain.handle("legalwork:browser:releaseSession", (_event, sessionId) => {
      idle.active(sessionId, false);
      nativeHost?.release(window(), sessionId);
      for (const tab of [...browserTabs.values()]) {
        if (tab.taskSessionId !== sessionId) continue;
        tab.taskActive = false;
        // Keep undismissed tabs and their chat ownership for follow-up turns.
        // An explicit dismissal during active work still closes at turn end.
        if (tab.background && tab.dismissed) closeBrowserTab(tab.tabId);
      }
      sendBrowserState();
    });
    ipcMain.handle("legalwork:browser:previewTab", (_event, tabId) => getBrowserTab(tabId)?.preview ?? null);
    ipcMain.handle("legalwork:browser:closeAllTabs", (event) => {
      return closeAllBrowserTabs();
    });
    ipcMain.handle("legalwork:browser:selectTab", (event, tabId) => {
      return selectBrowserTab(String(tabId ?? "")).tabId;
    });
    ipcMain.handle("legalwork:browser:reorderTabs", (event, tabIds) => {
      return reorderBrowserTabs(tabIds);
    });
    ipcMain.handle("legalwork:browser:listTabs", () => {
      return listBrowserTabs();
    });
    ipcMain.handle("legalwork:browser:setProxy", async (_event, proxy, context) => {
      await authorizeBrowserAutomation(context);
      return setBrowserProxy(proxy);
    });
    ipcMain.handle("legalwork:browser:getProxy", () => browserProxyState());
    ipcMain.handle("legalwork:browser:tabContextMenu", (event, tabId, point) => {
      return showBrowserTabContextMenu(tabId, point);
    });
    ipcMain.handle("legalwork:browser:destroy", (event) => {
      return destroyBrowserView();
    });
    ipcMain.on("legalwork:menu-overlay:ready", (event) => {
      if (event.sender !== menuOverlayView?.webContents) return;
      markMenuOverlayReady(menuOverlayView);
    });
    ipcMain.on("legalwork:menu-overlay:choose", (event, payload) => {
      if (event.sender !== menuOverlayView?.webContents || event.senderFrame !== event.sender.mainFrame) return;
      handleMenuOverlayChoice(payload);
    });
    ipcMain.on("legalwork:menu-overlay:close", (event, payload) => {
      if (event.sender !== menuOverlayView?.webContents) return;
      if (payload?.requestId && payload.requestId !== menuOverlayRequest?.id) return;
      const tab = menuOverlayRequest?.source === "autofill" ? browserTabs.get(menuOverlayRequest.tabId) : null;
      hideMenuOverlay();
      if (tab && !tab.view.webContents.isDestroyed()) {
        tab.view.webContents.send("legalwork:autofill:cancel");
        tab.view.webContents.focus();
      }
    });
    ipcMain.on("legalwork:menu-overlay:dismiss", (event) => {
      if (event.sender === menuOverlayView?.webContents) return;
      if ([...browserTabs.values()].some(tab => tab.view.webContents === event.sender) && (!menuOverlayRequest || menuOverlayRequest.source === "autofill")) return;
      hideMenuOverlay();
    });
  }

  return {
    destroy: destroyBrowserView,
    activity: sessionId => idle.use(sessionId),
    adoptNativePage,
    prepareCapture(contents) {
      const tab = [...browserTabs.values()].find(tab => tab.view.webContents === contents);
      if (!tab) throw new Error("Browser tab is closed.");
      return prepareBrowserCapture(tab);
    },
    captureActive(contents) {
      return [...capturingViews].some(view => view.webContents === contents);
    },
    updatePreview(contents, preview) {
      const tab = [...browserTabs.values()].find(tab => tab.view.webContents === contents);
      if (!tab) return;
      tab.preview = preview;
      sendBrowserState();
    },
    isMainWindowAllowedNavigation,
    registerIpc,
    routeBlockedMainWindowNavigation,
  };
}
