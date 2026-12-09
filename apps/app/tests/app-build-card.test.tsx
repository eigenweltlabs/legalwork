import { expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { DynamicToolUIPart } from "ai";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { AppDraftSchema, AppSummarySchema, type AppDraft, type AppSummary } from "@legalwork/types/apps";
import { createLegalworkServerClient } from "../src/app/lib/legalwork-server";
import { MessageListProvider } from "../src/components/chat/message-list-provider";
import { AppBuildCard } from "../src/react-app/domains/apps/app-build-card";
import { appsQueryKey } from "../src/react-app/domains/apps/app-queries";

const client = createLegalworkServerClient({ baseUrl: "http://app-card-fixture.invalid", token: "fixture" });
const ICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M4 6h16"/></svg>';
const app = (extra: Partial<AppSummary> = {}): AppSummary => AppSummarySchema.parse({
  id: "deadline-app", name: "Deadlines", description: "", version: "1.0.0", digest: "a".repeat(64), icon: ICON, surfaces: ["page"],
  permissions: { backOffice: { read: [], write: [] }, tasks: "none", calendar: "none" }, data: { objects: [] }, origin: "local",
  registeredAt: "2026-12-01T10:00:00.000Z", health: "ok", issues: [], hub: null, ...extra,
});
const draft = (): AppDraft => AppDraftSchema.parse({ ...app(), workspaceId: "project", path: "Apps/deadline-app" });

/** The agent's registration of the app, as the chat keeps it. */
const registered: DynamicToolUIPart = {
  type: "dynamic-tool", toolName: "legalwork_app_register", toolCallId: "call_1", state: "output-available",
  input: { path: "Apps/deadline-app" },
  output: JSON.stringify({ ok: true, saved: false, app: { id: "deadline-app", name: "Deadlines" }, issues: [] }),
};

function card(data: { apps?: AppSummary[]; drafts?: AppDraft[] }) {
  const cache = new QueryClient({ defaultOptions: { queries: { gcTime: 0 } } });
  cache.setQueryData(appsQueryKey(client.baseUrl), { apps: data.apps ?? [], drafts: data.drafts ?? [], builds: [] });
  const noop = () => {};
  try {
    return renderToStaticMarkup(<QueryClientProvider client={cache}><MemoryRouter>
      <MessageListProvider legalworkClient={client} workspaceId="project" sessionId="chat" showThinking={false} developerMode={false}
        displaySuggestions={false} providerConnectedCount={1} dispatchAction={noop} setPrompt={noop}
        onRevertToUserMessage={noop} onForkAtMessage={noop} onEditUserMessage={noop}>
        <AppBuildCard part={registered} />
      </MessageListProvider>
    </MemoryRouter></QueryClientProvider>);
  } finally { cache.clear(); }
}

test("the card of a running preview opens it, and says nothing of where the app's files are", () => {
  const html = card({ drafts: [draft()] });
  expect(html).toContain("Deadlines");
  expect(html).toContain("Preview running. It follows every change.");
  expect(html).toContain(">Open<");
  expect(html).not.toContain("Show again");
  expect(html).not.toContain("Apps/");
});

test("a discarded preview is no dead end: the card offers to show it again", () => {
  const html = card({});
  expect(html).toContain("Deadlines");
  expect(html).toContain("The preview was discarded.");
  expect(html).toContain(">Show again</button>");
  expect(html).not.toContain(">Open<");
  expect(html).not.toContain("Apps/");
});

test("a preview the member saved is in the library: the card opens the app", () => {
  const html = card({ apps: [app()] });
  expect(html).toContain("In your App library.");
  expect(html).toContain(">Open<");
  expect(html).not.toContain("Show again");
});
