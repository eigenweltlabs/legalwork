/** @jsxImportSource react */
import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import type { StorageRoot } from "@legalwork/types/file-storage";

const window = new Window({ url: "http://localhost" });
window.document.write("<!doctype html><html><head></head><body></body></html>");
for (const [key, value] of Object.entries({
  window, document: window.document, navigator: window.navigator, localStorage: window.localStorage,
  HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement, Element: window.Element, Node: window.Node, Event: window.Event,
  MutationObserver: window.MutationObserver, ResizeObserver: window.ResizeObserver, getComputedStyle: window.getComputedStyle.bind(window),
  requestAnimationFrame: window.requestAnimationFrame.bind(window), cancelAnimationFrame: window.cancelAnimationFrame.bind(window), IS_REACT_ACT_ENVIRONMENT: true,
})) Object.defineProperty(globalThis, key, { value, configurable: true });
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { createLegalworkServerClient } = await import("../src/app/lib/legalwork-server");
const { PlatformProvider } = await import("../src/react-app/kernel/platform");
const { ConnectionsStep } = await import("../src/react-app/domains/onboarding/connections-step");
const { useOrgPolicyStore } = await import("../src/react-app/domains/connections/org-policy");

const account = { id: "shared-account", createdAt: null, needsReconnect: false };

function fixture() {
  const client = createLegalworkServerClient({ baseUrl: "http://fixture.invalid", hostToken: "fixture" });
  const activated: string[][] = [];
  let signedIn = false;
  let calendar = false;
  client.connectorSavedStatus = client.connectorStatus = async () => ({
    configured: true, requiresSignIn: false,
    connectors: ["outlook", "outlook-calendar"].map(id => ({
      id, name: id, configured: true, active: id === "outlook" ? signedIn : calendar,
      connections: signedIn ? [account] : [],
    })),
  });
  client.connectorSettings = async () => ({ writeAccess: false, readOnly: false });
  client.connectorOAuthClient = async () => ({
    family: "microsoft", configured: true, builtIn: true, clientId: "fixture", tenantId: "common",
    hasClientSecret: false, supportsClientSecret: false, redirectUri: "http://fixture.invalid", scopes: [],
  });
  client.connectorConnect = async () => ({ flowId: "flow", connectUrl: "http://fixture.invalid", expiresAt: Date.now() + 60000 });
  client.connectorFlowStatus = async () => {
    signedIn = true;
    return { status: "connected", connection: account };
  };
  client.connectorCancelFlow = async () => ({ ok: true });
  client.connectorActivation = async (id, connectionId, active) => {
    activated.push([id, connectionId]);
    calendar = active;
    return { active };
  };
  return { client, activated };
}

const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
async function click(label: string) {
  const button = [...document.querySelectorAll("button")].find(item => item.textContent?.startsWith(label));
  if (!button || button.disabled) throw new Error("Missing enabled button " + label);
  await act(async () => button.click());
  await settle();
}

async function setup(client: ReturnType<typeof fixture>["client"], stage: "mail" | "storage", run: () => Promise<void>, onDone: () => void = () => {}) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const cache = new QueryClient();
  try {
    await act(async () => root.render(<QueryClientProvider client={cache}>
      <PlatformProvider value={{ platform: "web", openLink: () => {}, restart: async () => {}, notify: async () => {} }}>
        <ConnectionsStep stage={stage} client={client} workspaceId="workspace" progress={{ step: 2, total: 4 }} onDone={onDone} suggestProjects />
      </PlatformProvider>
    </QueryClientProvider>));
    await settle();
    await run();
  } finally {
    await act(async () => root.unmount());
    container.remove();
    cache.clear();
  }
}

test("successful Outlook sign-in closes the dialog and activates Calendar on the same account", async () => {
  const { client, activated } = fixture();
  await setup(client, "mail", async () => {
    await click("Outlook Email");
    expect(document.querySelector('[role="dialog"]')).toBeTruthy();
    expect(activated).toEqual([]);
    await click("Connect Outlook Email");
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(activated).toEqual([["outlook-calendar", account.id]]);
    expect(document.body.textContent).toContain("Outlook EmailConnected");
    expect(document.body.textContent).toContain("Outlook CalendarConnected");
  });
});

test("expired sign-in leaves the dialog open for retry and never activates Calendar", async () => {
  const { client, activated } = fixture();
  client.connectorFlowStatus = async () => ({ status: "expired", connection: null });
  await setup(client, "mail", async () => {
    await click("Outlook Email");
    await click("Connect Outlook Email");
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("The connection link expired");
    expect(activated).toEqual([]);
  });
});

test("a failed Calendar activation can be retried from the list without signing in again", async () => {
  const { client, activated } = fixture();
  const activate = client.connectorActivation;
  client.connectorActivation = async () => { throw new Error("offline"); };
  await setup(client, "mail", async () => {
    await click("Outlook Email");
    await click("Connect Outlook Email");
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(document.body.textContent).toContain("Outlook CalendarActivate");
    expect(document.body.textContent).toContain("Could not activate Outlook Calendar");
    client.connectorActivation = activate;
    await click("Outlook Calendar");
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(activated).toEqual([["outlook-calendar", account.id]]);
    expect(document.body.textContent).toContain("Outlook CalendarConnected");
    expect(document.body.textContent).not.toContain("Could not activate");
  });
});

test("Outlook sign-in respects a firm restriction on Calendar", async () => {
  const { client, activated } = fixture();
  const restrictions: Record<string, boolean> = { "outlook-calendar": false };
  useOrgPolicyStore.setState({ view: {
    state: "active", orgId: "firm", orgName: "Firm", role: "member", revision: 1, platformURL: null, restored: null,
    entries: { "extensions.builtIn": { mode: "enforced", locked: true, released: false, value: restrictions } },
  } });
  try {
    await setup(client, "mail", async () => {
      await click("Outlook Email");
      await click("Connect Outlook Email");
      expect(activated).toEqual([]);
      expect(document.body.textContent).toContain("Outlook EmailConnected");
    });
  } finally { useOrgPolicyStore.setState({ view: null }); }
});

test("a detected network drive stays in its row after the server moves it to saved roots", async () => {
  const { client } = fixture();
  const drive = (name: string): StorageRoot => ({ id: "disk:" + name, name, kind: "disk", writable: true, service: "Network drive", localPath: "/Volumes/" + name });
  const alpha = drive("Alpha");
  const beta = drive("Beta");
  let roots = [alpha, beta];
  client.storageRoots = async () => ({ roots });
  client.storageOAuthProviders = async () => ({ providers: [] });
  client.saveStorageConnection = async (_workspaceId, input) => {
    roots = [beta, { ...alpha, kind: "drive", id: "saved" }];
    const { secrets: _secrets, ...connection } = input;
    return { connection: { ...connection, id: "saved", updatedAt: 0, configuredSecrets: [] } };
  };
  await setup(client, "storage", async () => {
    const order = () => document.body.textContent?.match(/Alpha|Beta/g);
    expect(order()).toEqual(["Alpha", "Beta"]);
    await click("Alpha");
    expect(order()).toEqual(["Alpha", "Beta"]);
    expect(document.body.textContent).toMatch(/Alpha.*Connected.*Beta/);
  });
});

test("the file step omits firm S3 buckets but shows the user's own S3 connection", async () => {
  const { client } = fixture();
  client.storageRoots = async () => ({ roots: [
    { id: "team:first", kind: "s3", name: "Firm archive", writable: false },
    { id: "team:second", kind: "s3", name: "Firm S3", writable: true },
    { id: "personal", kind: "s3", name: "Personal S3", writable: true },
  ] });
  client.storageOAuthProviders = async () => ({ providers: [] });
  await setup(client, "storage", async () => {
    expect(document.body.textContent).not.toContain("Firm archive");
    expect(document.body.textContent).not.toContain("Firm S3");
    expect(document.body.textContent).toContain("Personal S3");
    expect(document.body.textContent).toContain("Google Drive");
  });
});

test("both connection steps explain the source without a switch or extra click", async () => {
  for (const stage of ["mail", "storage"] as const) {
    const { client } = fixture();
    client.storageRoots = async () => ({ roots: [] });
    client.storageOAuthProviders = async () => ({ providers: [] });
    let count = 0;
    await setup(client, stage, async () => {
      expect(document.querySelector('[role="switch"]')).toBeNull();
      expect(document.body.textContent).not.toContain("Suggest my first project");
      expect(document.body.textContent).toContain(stage === "mail" ? "email threads" : "cloud filenames");
      await click("Continue");
    }, () => { count++; });
    expect(count).toBe(1);
  }
});
