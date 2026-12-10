import { expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import type { FormInfo } from "@opencode/client";
import { appSecretRequest, type AppSecretState } from "@legalwork/types/apps";
import { createLegalworkServerClient } from "../src/app/lib/legalwork-server";
import { createClient } from "../src/app/lib/opencode";
import { appSecretsQueryKey } from "../src/react-app/domains/apps/app-queries";
import { NativeFormPanel } from "../src/react-app/domains/session/modals/native-form-panel";
import { questionWithReceivedAt, replyToQuestion } from "../src/react-app/domains/session/sync/interaction-state";

const request = { appId: "pep-check", appName: "PEP check", name: "PEP_API_KEY" };
const form: FormInfo = { id: "form_key", sessionID: "chat", title: "Enter PEP_API_KEY for PEP check", metadata: { legalworkAppSecret: request },
  fields: [{ key: "entered", type: "boolean", hidden: true, default: false }] };
const state = (changes: Partial<AppSecretState> = {}): AppSecretState => ({
  name: "PEP_API_KEY", description: "API key of your PEP screening account", hosts: ["api.pep-check.example", "eu.pep-check.example"],
  source: null, approved: null, shared: false, ...changes,
});

test("the assistant's request for an app's key is LegalWork's secure card: a masked field and where it may go, or the firm's key, never a value", () => {
  const client = createLegalworkServerClient({ baseUrl: "http://fixture.invalid", token: "fixture", hostToken: "fixture-host" });
  const cache = new QueryClient();
  const render = (owner = client) => renderToStaticMarkup(<QueryClientProvider client={cache}>
    <NativeFormPanel form={form} client={owner} busy={false} onReply={() => {}} />
  </QueryClientProvider>);
  try {
    cache.setQueryData(appSecretsQueryKey(client.baseUrl, "pep-check"), { secrets: [state()] });
    const html = render();
    expect(html).toContain("A key for “PEP check”");
    expect(html).toContain("PEP_API_KEY");
    expect(html).toContain("API key of your PEP screening account");
    expect(html).toContain('type="password"');
    expect(html).toContain("api.pep-check.example");
    expect(html).toContain("eu.pep-check.example");
    expect(html).toContain("Neither the app nor the assistant sees it.");
    expect(html).toContain("data-private");
    expect(html).not.toContain('name="entered"');
    // Entered before: an empty field keeps it, and only the addresses change.
    cache.setQueryData(appSecretsQueryKey(client.baseUrl, "pep-check"), { secrets: [state({ source: "own", approved: ["api.pep-check.example"] })] });
    expect(render()).toContain("Leave empty to keep the current value");
    // The firm provides it: nothing to enter.
    cache.setQueryData(appSecretsQueryKey(client.baseUrl, "pep-check"), { secrets: [state({ source: "firm", approved: ["api.pep-check.example"] })] });
    const firm = render();
    expect(firm).toContain("Provided by your firm");
    expect(firm).not.toContain('type="password"');
    // Only the member's own window may enter a key.
    const viewer = createLegalworkServerClient({ baseUrl: "http://fixture.invalid", token: "fixture" });
    const refused = render(viewer);
    expect(refused).toContain("trusted access");
    expect(refused).not.toContain('type="password"');
  } finally { cache.clear(); }
});

test("the key goes to LegalWork's server with the owner's token; the form's answer says only whether one is entered", async () => {
  const value = "pk_live_card_only_4c1f", calls: Array<{ path: string; method: string; body: unknown; host: string | null }> = [];
  const server = Bun.serve({ port: 0, async fetch(httpRequest) {
    const path = new URL(httpRequest.url).pathname;
    calls.push({ path, method: httpRequest.method, body: await httpRequest.json(), host: httpRequest.headers.get("x-legalwork-host-token") });
    if (path === "/apps/pep-check/secrets/PEP_API_KEY") return Response.json({ secrets: [state({ source: "own", approved: ["api.pep-check.example"] })] });
    return new Response(null, { status: 204 });
  } });
  try {
    const owner = createLegalworkServerClient({ baseUrl: server.url.origin, token: "fixture", hostToken: "fixture-host" });
    const engine = createClient(server.url.origin);
    await owner.setAppSecret("pep-check", "PEP_API_KEY", { value, hosts: ["api.pep-check.example"] });
    await replyToQuestion(engine, questionWithReceivedAt(form, Date.now()), [["true"]], "/fixture");
    await replyToQuestion(engine, questionWithReceivedAt({ ...form, id: "form_closed" }, Date.now()), [["false"]], "/fixture");
    expect(calls[0]).toMatchObject({ path: "/apps/pep-check/secrets/PEP_API_KEY", method: "PUT", host: "fixture-host", body: { value, hosts: ["api.pep-check.example"] } });
    expect(calls[1]?.body).toEqual({ answer: { entered: true } });
    expect(calls[2]?.body).toEqual({ answer: { entered: false } });
    expect(JSON.stringify(calls.slice(1))).not.toContain(value);
  } finally { server.stop(true); }
});

test("the card's metadata names an app and a key, and nothing else", () => {
  expect(appSecretRequest({ legalworkAppSecret: request })).toEqual(request);
  for (const changed of [{ name: "pep_api_key" }, { appId: "PEP check" }, { appName: "" }, { value: "pk_live_must_not_be_here" }])
    expect(appSecretRequest({ legalworkAppSecret: { ...request, ...changed } })).toBeNull();
  expect(appSecretRequest({ legalworkBrowserPassword: request })).toBeNull();
  expect(appSecretRequest(null)).toBeNull();
});
