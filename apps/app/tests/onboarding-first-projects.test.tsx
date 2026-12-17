/** @jsxImportSource react */
import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import type { OnboardingStage } from "../src/react-app/domains/onboarding/onboarding-steps";
import type { FirstProjectSuggestion } from "@legalwork/types/workspace";

const window = new Window({ url: "http://localhost" });
window.document.write("<!doctype html><html><head></head><body></body></html>");
for (const [key, value] of Object.entries({
  window, document: window.document, navigator: window.navigator, localStorage: window.localStorage,
  SVGElement: window.SVGElement, HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement, Element: window.Element, Node: window.Node, Event: window.Event,
  MutationObserver: window.MutationObserver, ResizeObserver: window.ResizeObserver, getComputedStyle: window.getComputedStyle.bind(window),
  requestAnimationFrame: window.requestAnimationFrame.bind(window), cancelAnimationFrame: window.cancelAnimationFrame.bind(window), IS_REACT_ACT_ENVIRONMENT: true,
})) Object.defineProperty(globalThis, key, { value, configurable: true });
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { createLegalworkServerClient } = await import("../src/app/lib/legalwork-server");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { FirstProjectStep, suggestedProjectInput, useFirstProjects } = await import("../src/react-app/domains/onboarding/first-projects");
const { usageLimitFixture } = await import("../src/react-app/design-system/usage-limit-fixture");

const choice = { name: "Harbour lease", client: "Willow", matter: "Lease renewal" };
const mailProject: Required<FirstProjectSuggestion> = { ...choice, starters: [
  { title: "Weigh the rent increase against a longer term", prompt: "Compare Willow’s options for the Harbour lease under MAT-771.", icon: "list" },
  { title: "Propose a two-year break clause", prompt: "Draft a two-year break clause for Willow’s lease.", icon: "document" },
  { title: "Ask who covers repairs", prompt: "Draft a note to the landlord about repairs under MAT-771.", icon: "mail" },
] };
const fileProject: Required<FirstProjectSuggestion> = { ...choice, starters: [
  { title: "Flag unusual notice periods", prompt: "Find Harbour lease draft.docx and flag any unusual notice periods.", icon: "document" },
  { title: "Check the break clause", prompt: "Does the break clause in Harbour lease draft.docx protect Willow?" },
  { title: "Find key dates", prompt: "Read Harbour lease draft.docx and list the key dates." },
] };
const noop = () => {};

test("only the chosen names go to Back Office, never text metadata, chat prompts or files", () => {
  for (const client of [null, choice.client]) for (const matter of [null, choice.matter]) {
    const input = suggestedProjectInput({ ...mailProject, client, matter });
    expect(input).toEqual({ name: choice.name, folderMode: "default", templateLanguage: "en", firstProjectRecords: { client, matter } });
  }
});

const progress = { step: 6, total: 6 };

test("the last step shows up to three matters, a manual option and Skip", async () => {
  const box = document.createElement("div");
  const root = createRoot(box);
  const projects = [choice, { ...choice, name: "Second", client: null }, { ...choice, name: "Third", matter: null }];
  const selected: FirstProjectSuggestion[] = [];
  let skipped = 0;
  try {
    await act(async () => root.render(<FirstProjectStep projects={projects} progress={progress}
      onCreate={project => selected.push(project)} onSkip={() => { skipped++; }} onBack={noop} />));
    expect(box.querySelector("h1")?.textContent).toBe("Create your first project");
    expect(box.querySelector("[role=progressbar]")?.getAttribute("aria-valuenow")).toBe("6");
    expect(box.textContent).toContain("Client Willow");
    expect(box.textContent).toContain("Matter Lease renewal");
    expect(box.textContent).toContain("creates missing entries in Back Office");
    expect(selected).toHaveLength(0);
    expect(box.querySelectorAll("button")).toHaveLength(6);
    expect(box.querySelector(".animate-spin")).toBeNull();
    const click = (name: string) => act(async () => [...box.querySelectorAll("button")].find(b => b.textContent?.includes(name))?.click());
    await click("Harbour lease");
    expect(selected).toEqual([choice]);
    await click("Create your own project");
    expect(box.querySelectorAll("input")).toHaveLength(3);
    await click("Back");
    expect(box.textContent).toContain("Harbour lease");
    await click("Skip");
    expect(skipped).toBe(1);
  } finally { await act(async () => root.unmount()); }
});

function setup() {
  const cache = new QueryClient();
  const box = document.createElement("div");
  document.body.append(box);
  const root = createRoot(box);
  const view = usageLimitFixture("plus", true, "eigenwelt").entitlements;
  const client = createLegalworkServerClient({ baseUrl: "http://127.0.0.1:1234", hostToken: "test" });
  const selected: FirstProjectSuggestion[] = [];
  const calls: { source: string; signal: AbortSignal; finish: (projects: FirstProjectSuggestion[]) => void }[] = [];
  const status = (ids: string[]) => ({ configured: true, requiresSignIn: false, connectors: ids.map(id => ({
    id, name: id, configured: true, active: true, connections: [{ id, createdAt: null, needsReconnect: false }],
  })) });
  client.connectorSavedStatus = async () => status([]);
  client.firstProjectSuggestions = async (_language, signal, source) =>
    new Promise(resolve => calls.push({ source, signal, finish: projects => resolve({ projects }) }));
  function Panel({ stage, signedIn, prompts }: { stage: OnboardingStage | "done"; signedIn: boolean; prompts: boolean }) {
    const hook = useFirstProjects(client, signedIn ? view : undefined, stage, prompts);
    return stage === "projects" ? <FirstProjectStep progress={progress} projects={hook.projects} pending={hook.pending} suggestManual={hook.available} onSkip={noop}
      onCreate={project => selected.push(project)} /> : <p>{hook.projects.map(row => row.name).join(",")}</p>;
  }
  return {
    box, calls, selected,
    render: (stage: OnboardingStage | "done", signedIn = true, prompts = true) => act(async () => root.render(
      <QueryClientProvider client={cache}><Panel stage={stage} signedIn={signedIn} prompts={prompts} /></QueryClientProvider>)),
    connect: (...ids: string[]) => act(async () => {
      cache.setQueryData(["settings", "connector-accounts", client.baseUrl], status(ids));
      await new Promise(resolve => setTimeout(resolve, 10));
    }),
    close: async () => {
      await act(async () => root.unmount());
      box.remove();
      cache.clear();
    },
  };
}

test("mail and files start independently on connection and never block the last step", async () => {
  const { render, connect, box, calls, close } = setup();
  try {
    await render("mail");
    await connect("outlook-calendar");
    expect(calls).toHaveLength(0);
    await connect("outlook", "outlook-calendar");
    expect(calls.map(call => call.source)).toEqual(["mail"]);
    await render("storage");
    await connect("outlook", "google-drive");
    expect(calls.map(call => call.source)).toEqual(["mail", "files"]);
    expect(calls[0].signal.aborted).toBe(false);
    await act(async () => calls[0].finish([choice]));
    await render("office");
    await render("projects");
    expect(calls).toHaveLength(2);
    expect(box.textContent).toContain("Harbour lease");
    expect(calls[1].signal.aborted).toBe(false);
    await act(async () => calls[1].finish([{ ...choice, name: "Atlas trademark" }]));
    expect(box.textContent).toContain("Atlas trademark");
    expect(box.querySelector(".animate-spin")).toBeNull();
    await render("done");
    expect(box.textContent).toBe("");
    await connect("gmail");
    expect(calls).toHaveLength(2);
  } finally { await close(); }
});

test("a slower source can populate an untouched last step and skipping cancels unfinished work", async () => {
  const { render, connect, box, calls, close } = setup();
  try {
    await render("mail");
    await connect("gmail", "google-drive");
    await render("projects");
    expect(calls).toHaveLength(2);
    expect(box.querySelector("[role=status]")?.textContent).toBe("Finding projects…");
    expect(box.querySelector(".animate-spin")).toBeNull();
    expect(box.textContent).toContain("Create your own project");
    expect(box.textContent).toContain("Skip");
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 350)); });
    expect(box.querySelector("[role=status] .animate-spin")).not.toBeNull();
    expect(calls.some(call => call.signal.aborted)).toBe(false);
    await act(async () => calls[1].finish([choice]));
    expect(box.textContent).toContain(choice.name);
    expect(box.querySelector("[role=status], .animate-spin")).toBeNull();
    expect(box.querySelector("form")).toBeNull();
    await render("done");
    expect(calls[0].signal.aborted).toBe(true);
    await act(async () => calls[0].finish([choice]));
    expect(box.textContent).toBe("");
  } finally { await close(); }
});

test("more than three results prioritize known clients and keep the focused choice stable", async () => {
  const { render, connect, box, calls, close } = setup();
  try {
    await render("mail");
    await connect("gmail", "google-drive");
    const files = ["A", "B", "C"].map(name => ({ name: name + " lease", client: null, matter: null }));
    await act(async () => calls[1].finish(files));
    await render("projects");
    const first = box.querySelector("button");
    await act(async () => first?.focus());
    await act(async () => calls[0].finish([choice, { ...choice, name: "Keller divorce" }]));
    expect(box.querySelector("button")).toBe(first);
    expect(box.textContent).toContain("A lease");
    await render("storage");
    await render("projects");
    expect(box.querySelector("button")?.textContent).toContain(choice.name);
    expect(box.textContent).toContain("Keller divorce");
    expect(box.textContent).toContain("A lease");
    expect(box.textContent).not.toContain("B lease");
    expect(calls).toHaveLength(2);
  } finally { await close(); }
});

test("only waits for eligible sources and opens the form after the last empty result", async () => {
  const { render, connect, box, calls, close } = setup();
  try {
    await render("mail");
    await connect("google-calendar");
    await render("projects");
    expect(box.querySelectorAll("input")).toHaveLength(3);
    expect(box.querySelector("[role=status]")).toBeNull();
    await render("storage");
    await connect("google-drive", "gmail");
    await render("projects");
    await act(async () => calls[0].finish([]));
    expect(box.querySelector("[role=status]")).not.toBeNull();
    await act(async () => calls[1].finish([]));
    expect(box.querySelector("[role=status], .animate-spin")).toBeNull();
    expect(box.querySelectorAll("input")).toHaveLength(3);
  } finally { await close(); }
});

test("manual creation is available immediately and preserves edits when results arrive", async () => {
  const { render, connect, box, calls, selected, close } = setup();
  try {
    await render("storage");
    await connect("onedrive");
    await render("projects");
    expect(calls[0].signal.aborted).toBe(false);
    const own = [...box.querySelectorAll("button")].find(button => button.textContent === "Create your own project");
    await act(async () => own?.click());
    expect(box.querySelector(".animate-spin, [role=status]")).toBeNull();
    expect(box.querySelectorAll("input")).toHaveLength(3);
    expect(box.textContent).toContain("Luna uses the names you enter");
    expect(box.textContent).toContain("creates missing entries in Back Office");
    const input = box.querySelector("input");
    if (!input) throw new Error("Missing name input");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, " My matter ");
      input.dispatchEvent(new Event("input", { bubbles: true }));
      calls[0].finish([choice]);
    });
    expect(box.textContent).not.toContain("Harbour lease");
    expect(box.querySelector("input")).toBe(input);
    await act(async () => { box.querySelector("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    expect(selected).toEqual([{ name: "My matter", client: null, matter: null }]);
  } finally { await close(); }
});

test("prompt preference, disconnect and sign-out discard earlier suggestions", async () => {
  const { render, connect, box, calls, close } = setup();
  try {
    await render("mail", true, false);
    await connect("gmail");
    expect(calls).toHaveLength(0);
    await render("mail");
    await render("mail", true, false);
    expect(calls[0].signal.aborted).toBe(true);
    await render("mail");
    await act(async () => calls[1].finish([choice]));
    expect(box.textContent).toBe(choice.name);
    await connect();
    expect(box.textContent).toBe("");
    await connect("gmail");
    await act(async () => calls[2].finish([choice]));
    await render("mail", false);
    expect(box.textContent).toBe("");
    await render("projects", false);
    expect(box.querySelectorAll("input")).toHaveLength(3);
  } finally { await close(); }
});

test("the same matter keeps complete suggestions from both sources without mixing clients", async () => {
  const { render, connect, box, calls, selected, close } = setup();
  try {
    await render("mail");
    await connect("gmail", "google-drive");
    await act(async () => calls[0].finish([mailProject]));
    await act(async () => calls[1].finish([fileProject]));
    await render("projects");
    const choose = () => act(async () => [...box.querySelectorAll("button")].find(button => button.textContent?.includes(choice.name))?.click());
    await choose();
    expect(selected[0].starters).toEqual([mailProject.starters[0], fileProject.starters[0], mailProject.starters[1]]);
    await connect("gmail", "onedrive");
    await act(async () => calls[2].finish([{ ...fileProject, client: "Different client" }]));
    await choose();
    expect(selected[1]).toEqual(mailProject);
  } finally { await close(); }
});

test("only the first workspace chat gets the three starter drafts, with no automatic submission", async () => {
  const { FirstProjectContext, ChatWorkspaceContext } = await import("../src/components/chat/chat-workspace-context");
  const { TaskSuggestions } = await import("../src/components/chat/task-suggestions");
  const { MessageListProvider } = await import("../src/components/chat/message-list-provider");
  const { setLocale } = await import("../src/i18n");
  const box = document.createElement("div");
  const root = createRoot(box);
  const prompts: string[] = [];
  const render = (project: FirstProjectSuggestion, workspaceId = "created", sessionId = "first",
    variant?: "support", scope: "wiki" | "project" | "timekeeping" = "project", show = true) => act(async () => root.render(
    <FirstProjectContext.Provider value={{ workspaceId: "created", sessionId: "first", project }}>
      <ChatWorkspaceContext.Provider value={scope}>
        <MessageListProvider workspaceId={workspaceId} sessionId={sessionId} providerConnectedCount={1} displaySuggestions={show}
          developerMode={false} showThinking={false} dispatchAction={noop} setPrompt={text => prompts.push(text)}
          onEditUserMessage={noop} onForkAtMessage={noop} onRevertToUserMessage={noop}>
          <TaskSuggestions variant={variant} />
        </MessageListProvider>
      </ChatWorkspaceContext.Provider>
    </FirstProjectContext.Provider>));
  const clickFirst = () => act(async () => box.querySelector("button")?.click());
  try {
    await render(mailProject, "another");
    expect(box.textContent).not.toContain("rent increase");
    await render(mailProject, "created", "later");
    expect(box.textContent).not.toContain("rent increase");
    await render(mailProject, "created", "first", "support");
    expect(box.textContent).not.toContain("rent increase");
    await render(mailProject, "created", "first", undefined, "wiki");
    expect(box.textContent).not.toContain("rent increase");
    await render(mailProject, "created", "first", undefined, "project", false);
    expect(box.querySelectorAll("li")).toHaveLength(0);
    await render(mailProject);
    expect([...box.querySelectorAll("li")].map(li => li.textContent)).toEqual(mailProject.starters.map(row => row.title));
    expect(prompts).toEqual([]);
    await clickFirst();
    expect(prompts).toEqual([mailProject.starters[0].prompt]);
    await render(fileProject);
    expect(box.querySelector("button")?.textContent).toBe(fileProject.starters[0].title);
    await clickFirst();
    expect(prompts[1]).toBe(fileProject.starters[0].prompt);
    for (const project of [choice, { ...choice, starters: [] }]) {
      await render(project);
      expect(box.querySelector("button, ul")).toBeNull();
      expect(box.textContent).toBe("");
    }
    // A locale change must not wrap or rewrite a response that has already arrived.
    setLocale("de");
    await render({ ...choice, starters: fileProject.starters.slice(1, 2) });
    expect(box.querySelectorAll("li")).toHaveLength(1);
    expect(box.querySelector("button")?.textContent).toBe(fileProject.starters[1].title);
    await clickFirst();
    expect(prompts[2]).toBe(fileProject.starters[1].prompt);
  } finally { setLocale("en"); await act(async () => root.unmount()); }
});
