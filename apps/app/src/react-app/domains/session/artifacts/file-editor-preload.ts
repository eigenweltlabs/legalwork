type TextEditorModule = typeof import("./artifact-text-editor");
type SpreadsheetEditorModule = typeof import("./artifact-spreadsheet-editor");
type MarkdownPanelModule = typeof import("./artifact-markdown-panel");

/** Editors whose code is already loaded. A tab renders these directly: a lazy component
 * suspends on its first render even when its code is ready, and React then holds the
 * content back for up to 300 ms after showing the fallback. */
export const loadedEditors: { text?: TextEditorModule; sheet?: SpreadsheetEditorModule; markdown?: MarkdownPanelModule } = {};

/** The editors behind a file tab. Loaded once while the app is idle, so the
 * first tab of each kind does not wait for its editor's code to load and compile. */
export const loadTextEditor = () => import("./artifact-text-editor").then(module => loadedEditors.text = module);
export const loadSpreadsheetEditor = () => import("./artifact-spreadsheet-editor").then(module => loadedEditors.sheet = module);
export const loadMarkdownPanel = () => import("./artifact-markdown-panel").then(module => loadedEditors.markdown = module);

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
