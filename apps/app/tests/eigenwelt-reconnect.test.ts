import { afterEach, expect, test } from "bun:test";
import type { EigenweltEntitlementsView, LegalworkServerClient } from "../src/app/lib/legalwork-server";
import { createLegalworkServerClient } from "../src/app/lib/legalwork-server";
import {
  eigenweltEntitlementsQueryOptions,
  reconnectEigenweltIfOffline,
} from "../src/react-app/domains/connections/eigenwelt-entitlements";
import { getReactQueryClient } from "../src/react-app/infra/query-client";

/**
 * Offline, the local server waits between token refreshes. When the network is
 * back or the user needs the platform, the next account read asks it to try now.
 */

afterEach(() => {
  getReactQueryClient().clear();
});

function fakeClient(views: EigenweltEntitlementsView[]) {
  const asked: Array<{ refresh?: boolean; reconnect?: boolean } | undefined> = [];
  const client = {
    eigenweltEntitlements: async (_workspaceId: string, opts?: { refresh?: boolean; reconnect?: boolean }) => {
      asked.push(opts);
      return views[Math.min(asked.length - 1, views.length - 1)];
    },
  } as unknown as LegalworkServerClient;
  return { client, asked };
}

const offline: EigenweltEntitlementsView = { entitlements: null, account: null, platformURL: null, connected: true, reconnecting: true, offline: true };
const online: EigenweltEntitlementsView = { entitlements: null, account: null, platformURL: null, connected: true };

test("offline: a reconnect request makes the next read ask the server to try now, once", async () => {
  const queryClient = getReactQueryClient();
  const { client, asked } = fakeClient([offline, online]);
  await queryClient.fetchQuery(eigenweltEntitlementsQueryOptions({ client, workspaceId: "ws_1" }));
  reconnectEigenweltIfOffline();
  const current = () => queryClient.getQueryData<EigenweltEntitlementsView>(["eigenwelt-entitlements"]);
  for (let waited = 0; current()?.offline && waited < 1_000; waited += 10) await Bun.sleep(10);
  expect(asked).toEqual([{ refresh: true }, { refresh: true, reconnect: true }]);
  expect(queryClient.getQueryData<EigenweltEntitlementsView>(["eigenwelt-entitlements"])?.offline).toBeUndefined();
  await queryClient.refetchQueries({ queryKey: ["eigenwelt-entitlements"] });
  expect(asked[2]).toEqual({ refresh: true });
});

test("online: nothing is asked", async () => {
  const queryClient = getReactQueryClient();
  const { client, asked } = fakeClient([online]);
  await queryClient.fetchQuery(eigenweltEntitlementsQueryOptions({ client, workspaceId: "ws_1" }));
  reconnectEigenweltIfOffline();
  await Bun.sleep(50);
  expect(asked).toEqual([{ refresh: true }]);
});

test("the browser's online event counts as a reconnect request", async () => {
  const target = globalThis as { window?: EventTarget };
  const hadWindow = target.window !== undefined;
  // The renderer suite runs without a DOM: an event target stands in for the window.
  if (!hadWindow) target.window = new EventTarget();
  const window = target.window as EventTarget;
  const queryClient = getReactQueryClient();
  const { client, asked } = fakeClient([offline, online]);
  await queryClient.fetchQuery(eigenweltEntitlementsQueryOptions({ client, workspaceId: "ws_1" }));
  try {
    window.dispatchEvent(new Event("online"));
    for (let waited = 0; asked.length < 2 && waited < 1_000; waited += 10) await Bun.sleep(10);
    expect(asked[1]).toEqual({ refresh: true, reconnect: true });
  } finally {
    if (!hadWindow) delete target.window;
  }
});

test("offline, the account is looked at every 5 s (a local read; the server limits platform attempts)", () => {
  const options = eigenweltEntitlementsQueryOptions({ client: null, workspaceId: null });
  const interval = options.refetchInterval as (query: { state: { data?: EigenweltEntitlementsView } }) => number;
  expect(interval({ state: { data: offline } })).toBe(5_000);
  expect(interval({ state: { data: online } })).toBe(5 * 60_000);
});

test("the client sends refresh and reconnect as query parameters", async () => {
  const urls: string[] = [];
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      urls.push(new URL(request.url).search);
      return Response.json(online);
    },
  });
  try {
    const client = createLegalworkServerClient({ baseUrl: `http://127.0.0.1:${server.port}`, token: "t" });
    await client.eigenweltEntitlements("ws_1");
    await client.eigenweltEntitlements("ws_1", { refresh: true });
    await client.eigenweltEntitlements("ws_1", { refresh: true, reconnect: true });
    expect(urls).toEqual(["", "?refresh=1", "?refresh=1&reconnect=1"]);
  } finally {
    server.stop(true);
  }
});
