/** @jsxImportSource react */
import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import type { ReactNode } from "react";
import type { LegalworkControlAction } from "../src/react-app/shell/control/control-provider";

const window = new Window();
Object.assign(globalThis, { window, document: window.document, navigator: window.navigator, HTMLElement: window.HTMLElement, Element: window.Element, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true });
const { act, useState } = await import("react");
const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router-dom");
const { LegalworkControlProvider, useControlAction } = await import("../src/react-app/shell/control/control-provider");
const { loadedEditors, loadSpreadsheetEditor } = await import("../src/react-app/domains/session/artifacts/file-editor-preload");

const renders = { shell: 0 };
const action = (id: string): LegalworkControlAction => ({ id, label: id, sideEffect: "none", execute: () => ({}) });
function Shell({ children }: { children: ReactNode }) {
  renders.shell++;
  useControlAction(action("shell.action"));
  return <>{children}</>;
}
function Document() {
  useControlAction(action("document.action"));
  return null;
}
let showDocument: (show: boolean) => void = () => {};
function App() {
  const [show, setShow] = useState(false);
  showDocument = setShow;
  return <Shell>{show ? <Document /> : null}</Shell>;
}

test("registering a document's control action does not re-render components that only register actions", async () => {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => root.render(<MemoryRouter><LegalworkControlProvider><App /></LegalworkControlProvider></MemoryRouter>));
  const before = renders.shell;
  await act(async () => showDocument(true));
  // Shell re-renders once because its child changed, not again when the document registers its action.
  expect(renders.shell - before).toBe(1);
  await act(async () => root.unmount());
});

test("a loaded editor is kept so tabs render it without suspending", async () => {
  expect(loadedEditors.sheet).toBeUndefined();
  const module = await loadSpreadsheetEditor();
  expect(loadedEditors.sheet).toBe(module);
  expect(typeof loadedEditors.sheet?.ArtifactSpreadsheetEditor).toBe("function");
});
