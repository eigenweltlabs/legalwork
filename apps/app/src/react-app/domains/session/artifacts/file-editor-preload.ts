/** The editors behind a file tab. Loaded once while the app is idle, so the
 * first tab of each kind does not wait for its editor's code to load and compile. */
export const loadTextEditor = () => import("./artifact-text-editor");
export const loadSpreadsheetEditor = () => import("./artifact-spreadsheet-editor");
export const loadMarkdownPanel = () => import("./artifact-markdown-panel");

let preloading = false;

/** Called where files can be opened; loads one editor per idle period. */
export function preloadFileEditors() {
  if (preloading || typeof requestIdleCallback !== "function") return;
  preloading = true;
  const queue = [loadTextEditor, loadSpreadsheetEditor, loadMarkdownPanel];
  const next = () => {
    const load = queue.shift();
    if (load) requestIdleCallback(() => { void load().then(next, next); }, { timeout: 10_000 });
  };
  next();
}
