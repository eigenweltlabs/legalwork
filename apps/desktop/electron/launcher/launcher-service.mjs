import { randomUUID } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { LauncherShortcutRegistry } from "./launcher-shortcuts.mjs";

/** @typedef {import("@legalwork/types/desktop-ipc").LauncherShortcut} Shortcut */
/** @typedef {import("@legalwork/types/desktop-ipc").LauncherAction} Action */

/** Only the last requested navigation can still be active while the main window loads. */
export class LauncherService {
  /**
   * @param {{
   *   panel: { hide(): void, toggle(): Promise<unknown>, destroy(): void },
   *   globalShortcut: Pick<import("electron").GlobalShortcut, "register" | "unregister" | "isRegistered">,
   *   userDataDir: string, reserved: () => string[],
   *   openMain: () => Promise<Pick<import("electron").BrowserWindow, "isDestroyed" | "isMinimized" | "restore" | "show" | "focus"> &
   *     { webContents: { send(channel: string, id: string): void, once(event: "did-finish-load", fn: () => void): void, isLoadingMainFrame(): boolean } }>,
   * }} options
   */
  constructor(options) {
    this.options = options;
    this.registry = new LauncherShortcutRegistry(options);
    this.path = path.join(options.userDataDir, "launcher-shortcut.json");
    /** @type {Shortcut} */
    this.shortcut = process.platform === "win32" ? "Control+F8" : "CommandOrControl+Shift+Space";
    /** @type {{ id: string, action: Action, server: string } | null} */
    this.pending = null;
    this.writes = Promise.resolve();
    this.stopped = false;
  }
  async initialize() {
    try {
      const shortcut = JSON.parse(await readFile(this.path, "utf8"));
      if (validShortcut(shortcut)) this.shortcut = shortcut;
    } catch { /* The shortcut has not been customized. */ }
    this.rebind();
  }
  bindings() {
    return this.shortcut ? [{ id: "launcher.open", accelerator: this.shortcut, handler: () => this.toggle() }] : [];
  }
  toggle() {
    if (!this.stopped) void this.options.panel.toggle().catch(error => console.warn("[launcher]", error.message));
  }
  rebind() {
    if (!this.stopped) this.registry.apply(this.bindings());
  }
  refresh() {
    if (!this.stopped) this.registry.refresh(this.bindings());
  }
  /** @param {Shortcut} [shortcut] */
  async status(shortcut) {
    if (shortcut !== undefined) {
      if (!validShortcut(shortcut)) throw new Error("Invalid launcher shortcut.");
      const save = this.writes.then(async () => {
        await writeFile(this.path + ".tmp", JSON.stringify(shortcut), { mode: 0o600 });
        await rename(this.path + ".tmp", this.path);
        this.shortcut = shortcut;
        this.rebind();
      });
      this.writes = save.catch(() => {});
      await save;
    }
    return { shortcut: this.shortcut, registered: this.registry.isRegistered("launcher.open") };
  }
  /** @param {Action} action @param {string} server */
  async open(action, server) {
    const win = await this.options.openMain();
    if (this.stopped || win.isDestroyed()) throw new Error("The main window is unavailable.");
    const id = randomUUID();
    this.clear();
    this.pending = { id, action, server };
    this.expiry = setTimeout(() => this.clear(), 60_000);
    this.expiry.unref();
    const deliver = () => {
      if (this.pending?.id === id && !win.isDestroyed()) win.webContents.send("legalwork:launcher:open", id);
    };
    this.options.panel.hide();
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    if (win.webContents.isLoadingMainFrame()) win.webContents.once("did-finish-load", deliver);
    else deliver();
  }
  take(id) {
    if (!this.pending || this.pending.id !== id) return null;
    const { action, server } = this.pending;
    this.clear();
    return { action, server };
  }
  clear() {
    clearTimeout(this.expiry);
    this.pending = null;
  }
  dispose() {
    this.stopped = true;
    this.clear();
    this.registry.dispose();
    this.options.panel.destroy();
  }
}

function validShortcut(value) {
  return value === "CommandOrControl+Shift+Space" || value === "Control+F8" || value === "Alt+Space" || value === "";
}
