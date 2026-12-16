import { expect, test } from "bun:test";
import type { Client } from "../src/app/types";
import { shareProviderCatalogObserver } from "../src/react-app/infra/provider-list-query";

test("open chats of one project share a single catalog event subscription", async () => {
  const opened: Array<{ client: Client; signal: AbortSignal; refresh: () => Promise<void> }> = [];
  const observe = async (client: Client, refresh: () => Promise<void>, signal: AbortSignal) => { opened.push({ client, signal, refresh }); };
  const refreshed: string[] = [];
  const chat = (name: string) => ({ client: { name } as unknown as Client, refresh: async () => { refreshed.push(name); } });
  const [a, b, c] = [chat("a"), chat("b"), chat("c")];
  const releaseA = shareProviderCatalogObserver("project-1", a.client, a.refresh, observe);
  const releaseB = shareProviderCatalogObserver("project-1", b.client, b.refresh, observe);
  const releaseC = shareProviderCatalogObserver("project-2", c.client, c.refresh, observe);
  expect(opened.map(item => item.client)).toEqual([a.client, c.client]);
  // The subscription's chat closes: a remaining chat of the project takes it over.
  releaseA();
  expect(opened[0].signal.aborted).toBe(true);
  expect(opened.length).toBe(3);
  expect(opened[2].client).toBe(b.client);
  await opened[2].refresh();
  expect(refreshed).toEqual(["b"]);
  releaseB(); releaseC();
  expect(opened.every(item => item.signal.aborted)).toBe(true);
  // Releasing twice is harmless; a new chat starts a fresh subscription.
  releaseB();
  const releaseD = shareProviderCatalogObserver("project-1", a.client, a.refresh, observe);
  expect(opened.length).toBe(4);
  releaseD();
});
