/** @jsxImportSource react */
import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import type { FirstProjectSuggestion, ProjectField } from "@legalwork/types/workspace";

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
const { createLegalworkServerClient } = await import("../src/app/lib/legalwork-server");
const { FirstProjectPanel, suggestedProjectInput, useFirstProjects } = await import("../src/react-app/domains/onboarding/first-projects");
const { usageLimitFixture } = await import("../src/react-app/design-system/usage-limit-fixture");

const choice = { name: "Harbour lease", client: "Willow", matter: "Lease renewal", actions: ["List the risks", "Draft terms", "Prepare questions"] };
const noop = () => {};

test("one choice fills only the supported names, with no records, folder links or action payload", () => {
  for (const client of [null, choice.client]) for (const matter of [null, choice.matter]) {
    const input = suggestedProjectInput({ ...choice, client, matter });
    const projectFields: ProjectField[] = [];
    if (client) projectFields.push({ id: "client", type: "text", label: "Client", value: client });
    if (matter) projectFields.push({ id: "matter", type: "text", label: "Matter", value: matter });
    expect(input).toEqual({ name: choice.name, folderMode: "default", templateLanguage: "en", projectFields });
  }
});

test("three choices and manual creation give way to three prompts without starting a chat", async () => {
  const box = document.createElement("div");
  const root = createRoot(box);
  const projects = [choice, { ...choice, name: "Second", client: null }, { ...choice, name: "Third", matter: null }];
  const selected: FirstProjectSuggestion[] = [], prompts: string[] = [];
  let manual = 0;
  const props = { onDismiss: noop, onChoose: (project: FirstProjectSuggestion) => selected.push(project),
    onNew: () => { manual++; }, onPrompt: (text: string) => prompts.push(text) };
  try {
    await act(async () => root.render(<FirstProjectPanel {...props} state={{ kind: "projects", projects }} />));
    expect(box.querySelectorAll("li")).toHaveLength(3);
    expect(box.textContent).toContain("Willow · Lease renewal");
    const own = Array.from(box.querySelectorAll("button")).find(el => el.textContent === "Create your own project");
    await act(async () => { own?.click(); box.querySelector<HTMLButtonElement>("li button")?.click(); });
    expect(manual).toBe(1);
    expect(selected).toEqual([choice]);
    await act(async () => root.render(<FirstProjectPanel {...props} state={{ kind: "actions", projectId: "new", actions: choice.actions }} />));
    expect(box.querySelectorAll("li")).toHaveLength(3);
    expect(prompts).toEqual([]);
    await act(async () => box.querySelector<HTMLButtonElement>("li button")?.click());
    expect(prompts).toEqual([choice.actions[0]]);
  } finally { await act(async () => root.unmount()); }
});

test("suggestions run only on request, honor opt-out, and clear on sign-out or empty results", async () => {
  const box = document.createElement("div");
  const root = createRoot(box);
  const requests: string[] = [];
  const view = usageLimitFixture("plus", true, "eigenwelt").entitlements;
  const client = {
    ...createLegalworkServerClient({ baseUrl: "http://127.0.0.1:1234", hostToken: "test" }),
    firstProjectSuggestions: async (locale: string, signal: AbortSignal) => {
      expect(signal).toBeInstanceOf(AbortSignal);
      requests.push(locale);
      return { projects: requests.length === 1 ? [choice] : [] };
    },
  };
  let hook: ReturnType<typeof useFirstProjects>;
  function Panel({ signedIn }: { signedIn: boolean }) {
    hook = useFirstProjects(client, signedIn ? view : undefined);
    return <p>{hook.state?.kind ?? "empty"}</p>;
  }
  const render = (signedIn: boolean) => act(async () => root.render(<Panel signedIn={signedIn} />));
  try {
    await render(true);
    expect(requests).toEqual([]);
    await act(async () => hook.option?.setEnabled(false));
    await act(async () => hook.prepare());
    expect(requests).toEqual([]);
    await act(async () => hook.option?.setEnabled(true));
    await act(async () => hook.prepare());
    expect(requests).toEqual(["en"]);
    expect(box.textContent).toBe("projects");
    await act(async () => hook.created("new", choice.actions));
    expect(box.textContent).toBe("actions");
    await render(false);
    expect(box.textContent).toBe("empty");
    await render(true);
    await act(async () => hook.prepare());
    expect(box.textContent).toBe("empty");
    expect(requests).toHaveLength(2);
  } finally {
    await act(async () => root.unmount());
  }
});
