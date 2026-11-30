/** @jsxImportSource react */
import { expect, test } from "bun:test";
import { Window } from "happy-dom";

const window = new Window();
Object.assign(globalThis, { window, document: window.document, navigator: window.navigator, HTMLElement: window.HTMLElement, Element: window.Element, Node: window.Node, MouseEvent: window.MouseEvent, getComputedStyle: window.getComputedStyle.bind(window), MutationObserver: window.MutationObserver, requestAnimationFrame: (callback: () => void) => setTimeout(callback, 0), cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id), IS_REACT_ACT_ENVIRONMENT: true });
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { FileEntryActions } = await import("../src/react-app/domains/session/panel/file-entry-actions");

const pins = Array.from({ length: 200 }, (_, index) => ({ workspaceId: "w", source: "local", path: `d/f${index}.txt`, name: `f${index}.txt` }));
function List({ from }: { from: number }) {
  // Only two rows are mounted, as in a scrolled virtual list.
  return <>{pins.slice(from, from + 2).map(pin => <FileEntryActions key={pin.path} name={pin.name} actions={[]} pin={pin}><button>{pin.name}</button></FileEntryActions>)}</>;
}

test("a row's menu is mounted when the row is focused, not for every row scrolled past", async () => {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const render = (from: number) => root.render(<QueryClientProvider client={new QueryClient()}><List from={from} /></QueryClientProvider>);
  await act(async () => render(0));
  expect(container.querySelectorAll("[data-file-actions-trigger]")).toHaveLength(0);
  expect(container.querySelectorAll('button[aria-label="Actions for f0.txt"]')).toHaveLength(1);
  await act(async () => { container.querySelector<HTMLButtonElement>('button[aria-label="Actions for f0.txt"]')!.focus(); });
  expect(container.querySelectorAll("[data-file-actions-trigger]")).toHaveLength(1);
  // Scrolled far down: the rows now mounted have no menu until pointed at or focused.
  await act(async () => render(150));
  expect(container.querySelectorAll("[data-file-actions-trigger]")).toHaveLength(0);
  await act(async () => root.unmount());
});
