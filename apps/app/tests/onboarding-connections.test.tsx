import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createLegalworkServerClient } from "../src/app/lib/legalwork-server";
import { ConnectionsStep } from "../src/react-app/domains/onboarding/connections-step";
import { useOrgPolicyStore } from "../src/react-app/domains/connections/org-policy";
import { connectorStatusQuery } from "../src/react-app/domains/settings/connector-status-query";

function render(stage: "mail" | "storage") {
  const client = createLegalworkServerClient({ baseUrl: "http://fixture.invalid", token: "fixture", hostToken: "fixture-host" });
  const cache = new QueryClient();
  const connection = { id: "shared", createdAt: null, needsReconnect: false };
  cache.setQueryData(connectorStatusQuery(client).queryKey, {
    configured: true, requiresSignIn: false,
    connectors: [
      { id: "outlook", active: true, connections: [connection] },
      { id: "outlook-calendar", active: false, connections: [connection] },
    ],
  });
  cache.setQueryData(["files-roots", client.baseUrl, "workspace"], { roots: [
    { id: "disk:work", kind: "disk", name: "Work drive", service: "Network drive", localPath: "/Volumes/Work" },
    { id: "saved", kind: "drive", name: "Existing drive", service: "Network drive" },
    { id: "connector:google-drive:test", kind: "oauth", name: "Duplicate root" },
    { id: "project:one", kind: "linked", name: "Project link" },
  ] });
  try {
    return renderToStaticMarkup(<QueryClientProvider client={cache}>
      <ConnectionsStep stage={stage} client={client} workspaceId="workspace"
        progress={{ step: stage === "mail" ? 3 : 4, total: 5 }} onDone={() => {}} />
    </QueryClientProvider>);
  } finally { cache.clear(); }
}

test("mail and calendar have independent connection status for a shared Outlook account", () => {
  const html = render("mail");
  for (const label of ["Gmail", "Google Calendar", "Outlook Email", "Outlook Calendar", "Continue"]) expect(html).toContain(label);
  const rows = html.split("</button>");
  expect(rows.find(row => row.includes("Outlook Email"))).toContain(">Connected<");
  expect(rows.find(row => row.includes("Outlook Calendar"))).toContain(">Connect<");
  expect(html).not.toContain("Google Drive");
});

test("files lists detected drives and external storage without duplicating connected roots", () => {
  const html = render("storage");
  const rows = html.split("</button>");
  expect(rows.find(row => row.includes("Work drive"))).toContain(">Connect<");
  for (const label of ["Existing drive", "Connected", "Google Drive", "OneDrive", "SharePoint", "Other storage and folders", "Continue"]) expect(html).toContain(label);
  for (const label of ["Duplicate root", "Project link", "Gmail", "WebDAV"]) expect(html).not.toContain(label);
});

test("a firm restriction hides personal storage options and allows setup to continue", () => {
  const state = useOrgPolicyStore.getInitialState();
  const before = state.view;
  state.view = {
    state: "active", orgId: "firm", orgName: "Firm", role: "member", revision: 1, platformURL: null, restored: null,
    entries: { "storage.allowPersonal": { mode: "enforced", locked: true, released: false, value: false } },
  };
  try {
    const html = render("storage");
    expect(html).toContain("Continue");
    expect(html).not.toContain("Work drive");
    expect(html).not.toContain("Google Drive");
  } finally { state.view = before; }
});
