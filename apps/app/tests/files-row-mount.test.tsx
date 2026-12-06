/** @jsxImportSource react */
import { expect, test } from "bun:test";
import { Window } from "happy-dom";

const window = new Window();
Object.assign(globalThis, { window, document: window.document, navigator: window.navigator, HTMLElement: window.HTMLElement, Element: window.Element, Node: window.Node, MouseEvent: window.MouseEvent, getComputedStyle: window.getComputedStyle.bind(window), MutationObserver: window.MutationObserver, requestAnimationFrame: (callback: () => void) => setTimeout(callback, 0), cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id), IS_REACT_ACT_ENVIRONMENT: true });
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { FileSelectionProvider, useFileSelectionCollection } = await import("../src/react-app/domains/workspace/file-selection");
const { FileEntryActions } = await import("../src/react-app/domains/session/panel/file-entry-actions");
const { filePinKey } = await import("../src/react-app/domains/session/panel/file-pins");

const pins = Array.from({ length: 200 }, (_, index) => ({ workspaceId: "w", source: "local", path: `d/f${index}.txt`, name: `f${index}.txt` }));
const collection = pins.map(pin => ({ key: filePinKey(pin), name: pin.name, pin, open: () => {} }));
function List({ from }: { from: number }) {
  // The folder's full list is known; only two rows are mounted, as in a scrolled virtual list.
  useFileSelectionCollection(collection);
  return <>{pins.slice(from, from + 2).map(pin => <FileEntryActions key={pin.path} name={pin.name} actions={[]} pin={pin} onOpen={() => {}}><button>{pin.name}</button></FileEntryActions>)}</>;
}

test("a row's menu is mounted when the row is focused, and Select all still covers rows never mounted", async () => {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const render = (from: number) => root.render(<QueryClientProvider client={new QueryClient()}><FileSelectionProvider scope="p">{toolbar => <>{toolbar}<List from={from} /></>}</FileSelectionProvider></QueryClientProvider>);
  await act(async () => render(0));
  expect(container.querySelectorAll("[data-file-actions-trigger]")).toHaveLength(0);
  expect(container.querySelectorAll('button[aria-label="Actions for f0.txt"]')).toHaveLength(1);
  await act(async () => { container.querySelector<HTMLButtonElement>('button[aria-label="Actions for f0.txt"]')!.focus(); });
  expect(container.querySelectorAll("[data-file-actions-trigger]")).toHaveLength(1);
  // scrolled far down: other rows mounted
  await act(async () => render(150));
  const selectAll = [...container.querySelectorAll("button")].find(button => button.textContent === "Select files")!;
  await act(async () => { selectAll.click(); });
  expect(container.textContent).toContain("200 selected");
  await act(async () => root.unmount());
});
