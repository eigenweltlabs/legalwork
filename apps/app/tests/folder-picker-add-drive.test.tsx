/** @jsxImportSource react */
import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import type { StorageInput } from "@legalwork/types/file-storage";

const window = new Window();
Object.assign(globalThis, { window, document: window.document, navigator: window.navigator, HTMLElement: window.HTMLElement, Element: window.Element, Node: window.Node, Event: window.Event, MouseEvent: window.MouseEvent, getComputedStyle: window.getComputedStyle.bind(window), MutationObserver: window.MutationObserver, requestAnimationFrame: (callback: () => void) => setTimeout(callback, 0), cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id), IS_REACT_ACT_ENVIRONMENT: true });
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { createLegalworkServerClient } = await import("../src/app/lib/legalwork-server");
const { AddDrive } = await import("../src/react-app/domains/workspace/project-folder-picker");

const drive = { id: "disk:s", name: "S:", kind: "disk", service: "Network drive", writable: true, localPath: "S:\\" };

async function offer(answer: string) {
  const saved: StorageInput[] = [];
  const client = createLegalworkServerClient({ baseUrl: "http://localhost:1", token: "synthetic", hostToken: "synthetic-host" });
  client.saveStorageConnection = async (_workspaceId, input) => {
    saved.push(input);
    const { secrets: _secrets, ...connection } = input;
    return { connection: { ...connection, id: "drive-s", updatedAt: 0, configuredSecrets: [] } };
  };
  let used = 0;
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => root.render(<QueryClientProvider client={new QueryClient()}><AddDrive client={client} workspaceId="workspace" root={drive} onDone={() => { used++; }} onBack={() => {}} /></QueryClientProvider>));
  expect(container.textContent).toContain("Add S: as a global integration?");
  const button = [...container.querySelectorAll("button")].find((item) => item.textContent === answer);
  await act(async () => { button?.click(); });
  await act(async () => root.unmount());
  return { saved, used };
}

test("a folder on a drive found here offers the drive for every project, and is used either way", async () => {
  const added = await offer("Add integration");
  expect(added.saved).toEqual([{ name: "S:", config: { kind: "drive", place: { kind: "local", path: "S:\\" } }, readOnly: false, enabled: true, secrets: {} }]);
  expect(added.used).toBe(1);
  const only = await offer("Not now");
  expect(only.saved).toEqual([]);
  expect(only.used).toBe(1);
});
