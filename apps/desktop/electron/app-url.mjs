// Recognises LegalWork's own app documents, and guards IPC so only those
// documents can use the desktop bridge. Pure helpers so they can be tested
// without Electron.
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Returns `isAppUrl(url)`: true for the dev server origin when one is set,
 * otherwise for file URLs inside `appRoot` (the folder holding index.html).
 * @param {{ devServerUrl?: string, appRoot: string, pathApi?: import("node:path").PlatformPath }} options
 * @returns {(url: string | null | undefined) => boolean}
 */
export function createAppUrlMatcher({ devServerUrl, appRoot, pathApi = path }) {
  const devOrigin = devServerUrl ? new URL(devServerUrl).origin : null;
  return function isAppUrl(url) {
    let target;
    try {
      target = new URL(String(url ?? ""));
    } catch {
      return false;
    }
    if (devOrigin) return target.origin === devOrigin;
    if (target.protocol !== "file:") return false;
    let filePath;
    try {
      filePath = fileURLToPath(target, { windows: pathApi === path.win32 });
    } catch {
      return false;
    }
    const relative = pathApi.relative(appRoot, filePath);
    return relative !== "" && !pathApi.isAbsolute(relative) && relative.split(pathApi.sep)[0] !== "..";
  };
}

/**
 * Wraps ipcMain so every handler only runs for senders whose frame URL passes
 * `isTrustedUrl`. Channels in `openChannels` accept any sender.
 * @param {{
 *   handle: import("electron").IpcMain["handle"],
 *   on: (channel: string, listener: Parameters<import("electron").IpcMain["on"]>[1]) => unknown,
 * }} ipcMain
 * @param {{
 *   isTrustedUrl: (url: string | null | undefined) => boolean,
 *   openChannels?: string[],
 *   onRejected?: (channel: string, event: import("electron").IpcMainEvent | import("electron").IpcMainInvokeEvent) => void,
 * }} options
 */
export function guardIpcMain(ipcMain, { isTrustedUrl, openChannels = [], onRejected = () => {} }) {
  const open = new Set(openChannels);
  /** @param {string} channel @param {import("electron").IpcMainEvent | import("electron").IpcMainInvokeEvent} event */
  const trusted = (channel, event) => open.has(channel) || isTrustedUrl(event?.senderFrame?.url);
  return {
    /** @type {import("electron").IpcMain["handle"]} */
    handle(channel, listener) {
      ipcMain.handle(channel, (event, ...args) => {
        if (!trusted(channel, event)) {
          onRejected(channel, event);
          throw new Error(`Refused ${channel} from a page outside LegalWork`);
        }
        return listener(event, ...args);
      });
    },
    /** @param {string} channel @param {Parameters<import("electron").IpcMain["on"]>[1]} listener */
    on(channel, listener) {
      ipcMain.on(channel, (event, ...args) => {
        if (!trusted(channel, event)) {
          onRejected(channel, event);
          return;
        }
        listener(event, ...args);
      });
    },
  };
}

/**
 * App-owned previews use srcdoc/blob URLs. Keep their own navigation offline too:
 * CSP blocks subresources, but does not stop a frame navigating itself to a URL.
 * Browser-panel webContents are deliberately separate and do not use this guard.
 * @param {import("electron").WebContents} contents
 * @param {{isAppUrl?: (url: string) => boolean}} options
 */
export function guardPreviewNavigation(contents, options = {}) {
  contents.on("will-frame-navigate", (event) => {
    if (!allowsPreviewNavigation(event, options)) event.preventDefault();
  });
}

/**
 * Electron resolves `event.frame` and `event.initiator` when they are read, and
 * throws once the frame is gone (a preview or app frame that was replaced while
 * its navigation was on the way). A navigation of a frame that no longer exists
 * is refused, never an error in the main process.
 * @param {Parameters<typeof isAllowedPreviewNavigation>[0]} event
 * @param {{isAppUrl?: (url: string) => boolean}} options
 */
export function allowsPreviewNavigation(event, options = {}) {
  try {
    return isAllowedPreviewNavigation(event, options);
  } catch {
    return false;
  }
}

/** @typedef {{url: string, parent?: NavigationFrame | null}} NavigationFrame */

/**
 * @param {{url: string, isMainFrame?: boolean, frame?: {url?: string, parent?: NavigationFrame | null} | null, initiator?: NavigationFrame | null}} event
 * @param {{isAppUrl?: (url: string) => boolean}} options
 */
export function isAllowedPreviewNavigation(event, { isAppUrl = () => false } = {}) {
  if (event.isMainFrame) return true;
  if (event.url === "about:blank" || event.url === "about:srcdoc" || event.url.startsWith("blob:")) return true;
  if (isAllowedPaymentNavigation(event, isAppUrl)) return true;
  // PDFium loads its internal stream in a child of Chromium's trusted PDF
  // viewer. Permit only that parent and destination, not arbitrary extensions.
  const pdfViewer = "chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/";
  return event.frame?.parent?.url === `${pdfViewer}index.html` && event.url.startsWith(pdfViewer);
}

/** @param {string | undefined} url */
function paymentUrl(url) {
  try {
    const target = new URL(url);
    return target.protocol === "https:" && !target.username && !target.password && !target.port ? target : null;
  } catch {
    return null;
  }
}

/** @param {URL | null} url */
function isStripeFrameUrl(url) {
  return !!url && (url.hostname === "js.stripe.com" || url.hostname.endsWith(".js.stripe.com") || url.hostname === "hooks.stripe.com");
}

/**
 * Stripe.js mounts controllers directly under the app. Their descendants load
 * metrics and bank-owned 3DS challenges. A preview must never establish this
 * exception, even if it contains a Stripe URL further down its frame tree.
 * @param {{url: string, frame?: {url?: string, parent?: NavigationFrame | null} | null, initiator?: NavigationFrame | null}} event
 * @param {(url: string) => boolean} isAppUrl
 */
function isAllowedPaymentNavigation(event, isAppUrl) {
  const target = paymentUrl(event.url);
  let parent = event.frame?.parent;
  if (!target || !parent) return false;
  if (!parent.parent) {
    const appInitiated = event.initiator && !event.initiator.parent && isAppUrl(event.initiator.url);
    return isAppUrl(parent.url) && isStripeFrameUrl(target) &&
      (!!appInitiated || isStripeFrameUrl(paymentUrl(event.frame?.url)));
  }
  while (parent.parent?.parent) parent = parent.parent;
  return !!parent.parent && isAppUrl(parent.parent.url) && isStripeFrameUrl(paymentUrl(parent.url));
}
