import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { Window } from "happy-dom";

const window = new Window({ url: "http://localhost/" });
Object.assign(globalThis, {
  window, document: window.document, navigator: window.navigator, localStorage: window.localStorage, sessionStorage: window.sessionStorage,
  HTMLElement: window.HTMLElement, Element: window.Element, Node: window.Node, ShadowRoot: window.ShadowRoot, getComputedStyle: window.getComputedStyle.bind(window),
  requestAnimationFrame: window.requestAnimationFrame.bind(window), cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
  MutationObserver: window.MutationObserver, ResizeObserver: window.ResizeObserver, IS_REACT_ACT_ENVIRONMENT: true,
});
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router-dom");
const { Toaster, toast } = await import("../src/components/ui/sonner");
const { UpdatePrompts } = await import("../src/react-app/shell/update-prompts");
const { useBackgroundWorkFlags } = await import("../src/react-app/shell/background-work");
const { useOrgPolicyStore } = await import("../src/react-app/domains/connections/org-policy");
const { useUpdateStatusStore } = await import("../src/react-app/domains/settings/state/update-status-store");
const { AUTOMATIC_DOWNLOAD_RETRY_MS, BACKGROUND_UPDATE_CHECK_INTERVAL_MS } = await import("../src/react-app/domains/settings/state/electron-updater-state");
const { CARD_REMINDER_AFTER_MS, DIALOG_REMINDER_AFTER_MS } = await import("../src/react-app/domains/settings/state/update-reminder");

const HOUR = BACKGROUND_UPDATE_CHECK_INTERVAL_MS;
const noPolicy = { state: "none", orgId: null, orgName: null, role: null, revision: 0, platformURL: null, restored: null, entries: {} };
let day = 0;
let calls: string[] = [];
let offer = { required: false, version: "2.0.0" };
let preferences = { autoCheck: true, autoDownload: true };
let download: { ok: boolean; reason?: string } = { ok: true };
type Install = { ok: boolean; cancelled?: boolean; reason?: string };
let install: Install | Promise<Install> = { ok: true };
let unmount = async () => {};

Object.assign(window, { __LEGALWORK_ELECTRON__: { updater: {
  getPreferences: async () => preferences,
  getChannel: async () => ({ channel: "stable", feedUrl: "", currentVersion: "1.0.0" }),
  check: async () => { calls.push("check"); return { available: true, required: offer.required, currentVersion: "1.0.0", latestVersion: offer.version, channel: "stable" }; },
  download: async () => { calls.push("download"); return download; },
  installAndRestart: async () => { calls.push("install"); return install; },
} } });

const text = () => window.document.body.textContent ?? "";
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 20)));
/** Time passes while the app stays open, then the member comes back to the window. */
async function wait(ms: number) {
  setSystemTime(new Date(Date.now() + ms));
  await act(async () => { window.dispatchEvent(new window.Event("focus")); });
  await settle();
}
async function click(label: string) {
  // A dismissed card leaves with an animation; the newest button is the one on screen.
  const button = [...window.document.querySelectorAll("button")].findLast((item) => item.textContent === label);
  if (!button) throw new Error(`No button "${label}" in: ${text()}`);
  await act(async () => button.click());
  await settle();
}
async function start() {
  const container = window.document.createElement("div");
  window.document.body.append(container);
  const root = createRoot(document.body.lastElementChild ?? document.body);
  await act(async () => root.render(<MemoryRouter><Toaster /><UpdatePrompts /></MemoryRouter>));
  unmount = async () => { await act(async () => root.unmount()); container.remove(); };
  await settle();
}
const state = () => useUpdateStatusStore.getState();

beforeEach(() => {
  // A new day each time: checks are throttled by the clock.
  setSystemTime(new Date(Date.UTC(2040, 0, (day += 40))));
  calls = [];
  offer = { required: false, version: `2.0.${day}` };
  preferences = { autoCheck: true, autoDownload: true };
  download = { ok: true };
  install = { ok: true };
  window.localStorage.clear();
  useOrgPolicyStore.setState({ view: noPolicy });
  useUpdateStatusStore.setState({ status: null, required: null, dialog: null, dismissedVersion: null, installing: false });
});
afterEach(async () => {
  toast.dismiss();
  await settle();
  await unmount();
  useBackgroundWorkFlags.setState({ flags: {} });
  setSystemTime();
});

test("downloads in the background and stays quiet until the update has waited", async () => {
  await start();
  expect(calls).toEqual(["check", "download"]);
  expect(state().status?.state).toBe("ready");
  await wait(CARD_REMINDER_AFTER_MS - HOUR);
  expect(text()).not.toContain("Restart to finish updating");
});

test("the firm or the member can keep downloads off, and an unknown policy never downloads", async () => {
  preferences = { autoCheck: true, autoDownload: false };
  await start();
  expect(calls).toEqual(["check"]);
  expect(state().status?.state).toBe("available");
  await unmount();

  preferences = { autoCheck: true, autoDownload: true };
  useOrgPolicyStore.setState({ view: { ...noPolicy, entries: { "updates.autoDownload": { mode: "enforced", value: false, locked: true, released: false } } } });
  await start();
  await wait(HOUR);
  expect(calls).toEqual(["check", "check"]);

  useOrgPolicyStore.setState({ view: null });
  await wait(HOUR);
  expect(calls).toEqual(["check", "check", "check"]);
});

test("a failed background download is quiet and not repeated with every check", async () => {
  download = { ok: false, reason: "Signature verification failed" };
  await start();
  expect(state().status).toMatchObject({ state: "available", version: offer.version });
  await wait(HOUR);
  expect(calls).toEqual(["check", "download", "check"]);
  await wait(AUTOMATIC_DOWNLOAD_RETRY_MS);
  expect(calls).toEqual(["check", "download", "check", "check", "download"]);
});

test("reminds with a card after three days and a dialog after seven, once each", async () => {
  await start();
  state().dismissVersion(offer.version);
  await wait(CARD_REMINDER_AFTER_MS);
  expect(text()).toContain("A new version of LegalWork has been waiting for a few days.");
  expect(state().dialog).toBeNull();
  expect(state().dismissedVersion).toBeNull();
  await click("Later");
  await wait(HOUR);
  expect(state().dialog).toBeNull();

  await wait(DIALOG_REMINDER_AFTER_MS - CARD_REMINDER_AFTER_MS);
  expect(state().dialog).toBe("reminder");
  await click("Later");
  expect(state().dialog).toBeNull();
  await wait(DIALOG_REMINDER_AFTER_MS);
  expect(state().dialog).toBeNull();
  expect(calls).not.toContain("install");
});

test("a reminder waits for a recording or running chat to finish", async () => {
  await start();
  useBackgroundWorkFlags.setState({ flags: { recording: true } });
  await wait(DIALOG_REMINDER_AFTER_MS);
  expect(state().dialog).toBeNull();
  await act(async () => useBackgroundWorkFlags.setState({ flags: {} }));
  await settle();
  expect(state().dialog).toBe("reminder");
  await click("Restart now");
  expect(calls.at(-1)).toBe("install");
});

test("a required update found while working can be postponed once, then blocks", async () => {
  await start();
  await unmount();
  useUpdateStatusStore.setState({ status: null });
  offer = { required: true, version: `3.0.${day}` };
  setSystemTime(new Date(Date.now() + HOUR));
  await start();
  expect(text()).toContain("Update needed to continue");
  await click("In one hour");
  expect(state().dialog).toBeNull();
  await wait(HOUR / 2);
  expect(state().dialog).toBeNull();
  await wait(HOUR / 2);
  expect(state().dialog).toBe("required");
  expect(text()).not.toContain("In one hour");
  expect(text()).not.toContain("Keep working for now");

  // The question about unsaved changes brings the window to the front; the
  // dialog must not cover it, and comes back when the member cancels.
  let cancel = (_: Install) => {};
  install = new Promise((resolve) => { cancel = resolve; });
  await click("Restart now");
  await wait(1_000);
  expect(state().dialog).toBeNull();
  expect(text()).not.toContain("Update needed to continue");
  cancel({ ok: true, cancelled: true });
  await settle();
  expect(state().dialog).toBe("required");
});

test("a required update that cannot be installed never locks the member out", async () => {
  offer = { required: true, version: `3.0.${day}` };
  install = { ok: false, reason: "Too many attempts to install" };
  await start();
  expect(state().dialog).toBe("required");
  await click("Restart now");
  expect(text()).toContain("Too many attempts to install");
  await click("Keep working for now");
  expect(state().dialog).toBeNull();
  await unmount();

  // The app restarted, but the old version still runs.
  useUpdateStatusStore.setState({ status: null, required: null });
  window.localStorage.setItem("legalwork.react.updates.installing", offer.version);
  setSystemTime(new Date(Date.now() + HOUR));
  await start();
  expect(state().dialog).toBe("required");
  await click("Keep working for now");
  expect(state().dialog).toBeNull();
});
