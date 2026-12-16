import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { BrowserWindow, screen } from "electron";
import { panelWasMoved, placePanel } from "./launcher-placement.mjs";

const PANEL_WIDTH = 560;
const DEFAULT_HEIGHT = 440;
const EVENT = "legalwork:launcher:event";

/** A single on-demand search panel. A hidden panel runs no searches. */
export class LauncherWindow {
  /**
   * @param {{ appRoot: string, startUrl?: string, preloadPath: string, icon?: import("electron").NativeImage | null, userDataDir: string, focusedDisplay: () => number | null }} options
   */
  constructor(options) {
    this.options = options;
    /** @type {BrowserWindow | null} */
    this.window = null;
    this.disposed = false;
    /** @type {Promise<BrowserWindow> | null} */
    this.loading = null;
    this.pinned = false;
    this.visibilityRequest = 0;
    this.positionPath = path.join(options.userDataDir, "launcher-position.json");
    /** @type {ReturnType<typeof setTimeout> | null} */
    this.blurTimer = null;
    /** @type {Record<string, { x: number, y: number, displayId: number }>} */
    this.positions = {};
    this.positionLoaded = false;
    this.positionWrite = Promise.resolve();
  }
  isVisible() { return Boolean(this.window && !this.window.isDestroyed() && this.window.isVisible()); }
  isFocused() { return Boolean(this.window && !this.window.isDestroyed() && this.window.isFocused()); }
  positionMoved() {
    if (!this.window || this.window.isDestroyed()) return false;
    const bounds = this.window.getBounds();
    const area = screen.getDisplayMatching(bounds).workArea;
    return panelWasMoved(area, bounds);
  }
  state() { return { visible: this.isVisible(), pinned: this.pinned, moved: this.positionMoved() }; }
  webContents() { return this.window && !this.window.isDestroyed() ? this.window.webContents : null; }
  notify() { this.webContents()?.send(EVENT, this.state()); }
  async loadPosition() {
    this.positionLoaded = true;
    try {
      const saved = JSON.parse(await readFile(this.positionPath, "utf8"));
      for (const position of Object.values(saved?.positions ?? {})) {
        if (position && typeof position === "object" && "x" in position && "y" in position && "displayId" in position && typeof position.displayId === "number" && Number.isFinite(position.x) && Number.isFinite(position.y)) {
          this.positions[String(position.displayId)] = position;
        }
      }
    } catch { /* no saved position */ }
  }
  savePosition() {
    if (!this.window || this.window.isDestroyed()) return;
    const [x, y] = this.window.getPosition();
    const displayId = screen.getDisplayMatching(this.window.getBounds()).id;
    const previous = this.positions[String(displayId)];
    if (previous?.x === x && previous.y === y) return;
    if (this.positionMoved()) this.positions[String(displayId)] = { x, y, displayId };
    else if (previous) delete this.positions[String(displayId)];
    else return;
    this.writePositions();
  }
  writePositions() {
    const saved = JSON.stringify({ positions: this.positions });
    this.positionWrite = this.positionWrite.then(() => writeFile(this.positionPath, saved)).catch(() => {});
  }
  display() {
    const focused = this.options.focusedDisplay();
    return screen.getAllDisplays().find(display => display.id === focused) ?? screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  }
  /** Concurrent shortcut and microphone bar opens share one renderer. */
  async ensure() {
    if (this.disposed) throw new Error("The launcher has been closed.");
    if (this.loading) return this.loading;
    if (this.window && !this.window.isDestroyed()) return this.window;
    this.loading = this.createWindow().finally(() => { this.loading = null; });
    return this.loading;
  }
  async createWindow() {
    if (!this.positionLoaded) await this.loadPosition();
    if (this.disposed) throw new Error("The launcher has been closed.");
    const window = new BrowserWindow({
      ...placePanel(this.display().workArea, { width: PANEL_WIDTH, height: DEFAULT_HEIGHT }, null),
      ...(process.platform === "darwin" ? { type: "panel" } : {}),
      frame: false, transparent: process.platform !== "linux", resizable: false, minimizable: false, maximizable: false, fullscreenable: false, skipTaskbar: true, show: false,
      hasShadow: false, backgroundColor: "#00000000", alwaysOnTop: true, title: "LegalWork",
      ...(this.options.icon && !this.options.icon.isEmpty() ? { icon: this.options.icon } : {}),
      webPreferences: { preload: this.options.preloadPath, contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: true },
    });
    this.window = window;
    window.setAlwaysOnTop(true, "floating");
    window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    window.setMenuBarVisibility(false);
    window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    window.webContents.on("will-navigate", event => event.preventDefault());
    window.on("blur", () => {
      if (this.pinned) return;
      if (this.blurTimer) clearTimeout(this.blurTimer);
      this.blurTimer = setTimeout(() => { if (!this.pinned && this.isVisible() && !this.isFocused()) this.hide(); }, 120);
    });
    window.on("focus", () => { if (this.blurTimer) clearTimeout(this.blurTimer); });
    window.on("moved", () => { this.savePosition(); this.notify(); });
    window.on("hide", () => this.notify());
    window.on("show", () => this.notify());
    window.on("closed", () => { if (this.window === window) this.window = null; });
    try {
      await (this.options.startUrl ? window.loadURL(new URL("launcher.html", this.options.startUrl).href) : window.loadFile(path.join(this.options.appRoot, "launcher.html")));
      if (window.isDestroyed()) throw new Error("The launcher closed while loading.");
    } catch (error) {
      if (!window.isDestroyed()) window.destroy();
      throw error;
    }
    return window;
  }
  place(window) {
    const display = this.display();
    const bounds = placePanel(display.workArea, { width: PANEL_WIDTH, height: DEFAULT_HEIGHT }, this.positions[String(display.id)]);
    const current = window.getBounds();
    if (current.x !== bounds.x || current.y !== bounds.y || current.width !== bounds.width || current.height !== bounds.height) window.setBounds(bounds);
  }
  async show() {
    const request = ++this.visibilityRequest;
    const window = await this.ensure();
    if (request !== this.visibilityRequest) return this.state();
    if (!window.isVisible()) {
      this.place(window);
      window.show();
    }
    if (!window.isFocused()) window.focus();
    return this.state();
  }
  async resetPosition() {
    const window = await this.ensure();
    const display = screen.getDisplayMatching(window.getBounds());
    delete this.positions[String(display.id)];
    this.writePositions();
    window.setBounds(placePanel(display.workArea, { width: PANEL_WIDTH, height: DEFAULT_HEIGHT }, null));
    this.notify();
    return this.state();
  }
  hide() {
    this.visibilityRequest++;
    if (this.blurTimer) clearTimeout(this.blurTimer);
    if (this.window && !this.window.isDestroyed() && this.window.isVisible()) {
      this.window.hide();
    }
    return this.state();
  }
  async toggle() { return this.isVisible() && this.isFocused() ? this.hide() : this.show(); }
  setPinned(pinned) {
    this.pinned = Boolean(pinned);
    this.notify();
    return this.state();
  }
  destroy() {
    this.disposed = true;
    this.release();
  }
  release() {
    this.visibilityRequest++;
    if (this.blurTimer) clearTimeout(this.blurTimer);
    if (this.window && !this.window.isDestroyed()) this.window.destroy();
    this.window = null;
  }
}
