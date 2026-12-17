import { FirstProjectContext } from "@/components/chat/chat-workspace-context";
import { previewFirstProjects } from "@/react-app/design-system/first-project-fixture";
import { providerListQueryKey } from "@/react-app/infra/provider-list-query";
import type { ProjectFolders, ProjectSyncStatus } from "@legalwork/types/workspace";
import { ProjectFileImportContext } from "./react-app/domains/workspace/use-project-file-import";
import { WorkspaceWindowButton } from "./react-app/domains/session/panel/workspace-window-button";
import { DocumentDiscardDialog } from "./react-app/domains/session/artifacts/document-discard-dialog";
import { projectFileTab } from "./react-app/domains/workspace/project-file-tab";
import type { ProjectFileLink } from "@legalwork/types/project-files";
import type { WikiVault } from "@legalwork/types/wiki";
import type { ViewInput, ViewOwner, ViewRecord } from "@legalwork/types/views";
import { useViewGenerationStore, viewDraftTab, viewGenerationId, type ViewGeneration } from "./react-app/domains/views/view-generation";
import { sameViewOwner, viewInput } from "./react-app/domains/views/view-save";
import type { Part, ToolPart } from "@/app/lib/opencode-view";
import { registerEmptySession } from "./react-app/domains/session/sidebar/session-list-visibility";
import { projectViewFromPath, workspaceSessionRoute } from "./react-app/shell/workspace-routes";
import { AssistantSettingsSchema, DEFAULT_ASSISTANT_SETTINGS, DEFAULT_ASSISTANT_PROFILE, type AssistantOnboardingState, type AssistantProfile } from "@legalwork/types/main-assistant";
/** @jsxImportSource react */
// Dev-only fixture: deliberately absent from the production Vite inputs.
// Uses the real session, composer, navigation, files, and Memory Drive views.
import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { HashRouter, MemoryRouter, useLocation, useNavigate } from "react-router-dom";
import { AssistantUpgradeModal } from "@/react-app/shell/assistant-upgrade";
import { QueryClientProvider } from "@tanstack/react-query";
import { MotionConfig } from "motion/react";

import {
  createLegalworkServerClient,
  LegalworkServerError,
  type LegalworkServerClient,
  type LegalworkSessionSnapshot,
  type LegalworkTask,
  type LegalworkWorkspaceDirectoryEntry,
  type LegalMemoryTreeFile,
} from "@/app/lib/legalwork-server";
import type { WorkspaceInfo } from "@/app/lib/desktop";
import type { ComposerDraft, WorkspaceSessionGroup } from "@/app/types";
import { Toaster, toast } from "@/components/ui/sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { initLocale, setLocale } from "@/i18n";
import { SavedReviewSchema } from "@legalwork/types/reviews";
import { usePanelTabStore, workspacePanelKey } from "@/react-app/domains/session/panel/panel-tab-store";
import { useSessionInboxStore } from "@/react-app/domains/session/sidebar/session-inbox-store";
import { requestPanelTab } from "@/react-app/domains/session/panel/panel-tab-request";
import { useLocale } from "@/i18n/use-locale";
import { TimeWorkspacePanels } from "./react-app/domains/back-office/time-workspace-panels";
import { TimeWorkspaceChat } from "./react-app/domains/back-office/time-workspace-chat";
import "./react-app/domains/back-office/timesheet-workday.css";
import { SessionPage } from "@/react-app/domains/session/chat/session-page";
import { ProviderAuthModal } from "@/react-app/domains/connections/provider-auth";
import { AiPlansOverlay } from "@/react-app/domains/onboarding/ai-plans-overlay";
import type { AiPlansVariant } from "@/app/lib/eigenwelt-access";
import { seedSessionState, snapshotKey, transcriptKey } from "@/react-app/domains/session/sync/session-sync";
import { seedPermissionState, seedQuestionState } from "@/react-app/domains/session/sync/interaction-state";
import { useSessionActivityStore } from "@/react-app/domains/session/status/session-activity-store";
import { getReactQueryClient } from "@/react-app/infra/query-client";
import { eigenweltEntitlementsQueryKey } from "@/react-app/domains/connections/eigenwelt-entitlements";
import { LocalProvider } from "@/react-app/kernel/local-provider";
import { LegalworkControlProvider } from "@/react-app/shell/control/control-provider";
import { ShellConfigProvider } from "@/react-app/shell/shell-config";
import { ReloadCoordinatorProvider } from "@/react-app/shell/reload-coordinator";
import { WorkspaceProvider } from "@/react-app/shell/workspace-provider";
import "./app/index.css";
import { WorkflowsPreview } from "./workflows-preview";
import { TasksPane } from "@/react-app/domains/tasks/tasks-pane";
import { CalendarView } from "@/react-app/domains/calendar/calendar-view";
import type { HomeDraftAttachment } from "@/react-app/domains/session/home/home-attachments";
import { AppHome } from "@/react-app/domains/session/home/app-home";
import { submitHomeMessage, type PendingHomeMessage } from "@/react-app/domains/session/home/home-submission";
import { providerUsageLimitErrorText } from "@/app/lib/provider-usage-limit";
import { organizationRequestLimit, usageLimitFixture } from "@/react-app/design-system/usage-limit-fixture";
import { chatModelKey, useSessionModelStore } from "@/react-app/domains/session/chat/session-model-store";

if (!import.meta.env.DEV) throw new Error("The session fixture is available only in development.");
initLocale();

const now = Date.now();
const previewParams = new URLSearchParams(window.location.search);
const dashboardExplorer = previewParams.has("dashboard-explorer");
const platform = previewParams.get("platform");
const captionHeight = previewParams.has("tall-titlebar") ? 64 : 44;
if (platform === "mac" || platform === "windows") document.documentElement.classList.add("legalwork-electron", `legalwork-platform-${platform}`);
if (previewParams.has("lang")) setLocale(previewParams.get("lang") === "de" ? "de" : "en");
if (previewParams.has("theme")) document.documentElement.dataset.theme = previewParams.get("theme") === "dark" ? "dark" : "light";
// `?subscription=ended&role=member` previews expiry without connected services.
const subscriptionPreview = previewParams.get("subscription") === "ended";
const trialPreview = previewParams.has("trial");
const fundedTrialPreview = previewParams.get("trial") === "member-limit";
const limitParam = previewParams.get("limit") ?? (subscriptionPreview ? "pro" : trialPreview ? "plus" : null);
const assistantPreview = previewParams.has("assistant");
const timekeepingPreview = previewParams.has("timekeeping-chat");
const keepPreviewWorkspace = () => {};
const modelSettingsPreview = previewParams.has("model-settings");
const assistantToday = "2026-10-07";
const limitPlan = limitParam === "sync" || limitParam === "plus" || limitParam === "pro" ? limitParam : null;
const model = { providerID: previewParams.get("provider") ?? (trialPreview ? "eigenwelt" : "openai"), modelID: previewParams.has("composer-layout") ? "GPT-5.6 Terra" : "Preview model" };
const requestTooLarge = previewParams.has("requestTooLarge");
const searchLimitPreview = previewParams.has("search-limit");
const limitFixture = usageLimitFixture(limitPlan, previewParams.get("role") !== "member", searchLimitPreview ? "eigenwelt" : model.providerID, requestTooLarge);
const upgradePreview = previewParams.get("upgrade");
const topUpPreview = previewParams.get("topup") ?? (trialPreview ? "success" : null);
const intentPreview = requestTooLarge ? "request" : fundedTrialPreview ? "personal" : previewParams.get("intent");
let topUpPending: { operationId: string; amountCents: number } | null = null;
let topUpReadyAt = 0;
let topUpQuote: { status: "requires_confirmation"; operationId: string; amountCents: number; taxCents: number; totalCents: number } | null = null;
let failNextUsageRead = false;
let hostedUpgrade: { plan: "plus" | "pro" | "max"; readyAt: number } | null = null;
if (upgradePreview) limitFixture.usage.me.blockedReason = "wallet_empty";
if (topUpPreview) {
  limitFixture.usage.walletCents = 0;
  limitFixture.usage.me.blockedReason = "wallet_empty";
  limitFixture.usage.me.extraUsedCents = 0;
  limitFixture.usage.me.extraRemainingCents = 0;
}
if (intentPreview === "personal" || intentPreview === "organization" || intentPreview === "enable") {
  limitFixture.usage.me.blockedReason = intentPreview === "personal" ? "member_limit" : intentPreview === "organization" ? "organization_limit" : "extra_disabled";
  if (intentPreview !== "personal") limitFixture.usage.me.extraUsedCents = 0;
  if (intentPreview === "organization") limitFixture.usage.orgExtraLimitCents = limitFixture.usage.orgExtraUsedCents;
  if (intentPreview === "enable") limitFixture.usage.extraEnabled = false;
}
const firstProjectIndex = Number(previewParams.get("first-project") ?? -1);
const firstProject = previewFirstProjects[firstProjectIndex];
const workspaceName = firstProject?.name ?? "Northstar Legal";
const workspace: WorkspaceInfo = {
  id: firstProject ? `visual-onboarding-${firstProjectIndex}` : "visual-workspace", name: workspaceName, displayName: workspaceName,
  path: "/workspaces/northstar-legal", preset: "starter", workspaceType: "local",
};
const otherWorkspace: WorkspaceInfo = {
  ...workspace, id: "visual-personal", name: "Personal", displayName: "Personal", path: "/workspaces/personal",
};
const fixtureWiki: WikiVault = { id: "visual-wiki", workspaceId: "visual-wiki-workspace", name: "Firm knowledge", root: "/synthetic/wiki", allowInProjects: true, sync: null, writable: true, pageCount: 0, totalBytes: 0, syncStatus: { state: "local", lastSyncedAt: null, error: null, conflicts: [] } };
const wikiWorkspace: WorkspaceInfo = { ...workspace, id: fixtureWiki.workspaceId, name: fixtureWiki.name, displayName: fixtureWiki.name, path: fixtureWiki.root, preset: "wiki" };
const fixtureWorkspaces = [workspace, otherWorkspace, ...(dashboardExplorer ? [wikiWorkspace] : []), ...(previewParams.has("many-destinations") ? Array.from({ length: 18 }, (_, index) => ({ ...otherWorkspace, id: `visual-destination-${index}`, name: `Project ${String(index + 1).padStart(2, "0")}`, displayName: `Project ${String(index + 1).padStart(2, "0")}`, path: `/synthetic/project-${index}` })) : [])];
const welcomeId = firstProject ? `visual-first-${firstProjectIndex}` : "visual-welcome";
const reply = "I've reviewed the sample terms and organized the key points.\n\n### Review priorities\n\n1. **Liability:** confirm the agreed cap applies consistently.\n2. **Termination:** align the notice periods for both parties.\n3. **Data handling:** make the return and deletion process explicit.\n\nThe next step is to compare these points against your standard playbook. This is a simulated response for visual review.";
const snapshots = new Map<string, LegalworkSessionSnapshot>();
const queryClient = getReactQueryClient();
queryClient.setDefaultOptions({ queries: { retry: false, refetchOnWindowFocus: false } });
if (trialPreview && limitFixture.entitlements.entitlements) {
  const endsAt = new Date(now + 3 * 86_400_000).toISOString();
  limitFixture.usage.trial = { endsAt };
  limitFixture.usage.billingInterval = previewParams.has("annual") ? "year" : "month";
  limitFixture.usage.me.allowanceCents = limitPlan === "pro" ? 7000 : 2900;
  limitFixture.usage.me.extraLimitCents = 0;
  limitFixture.usage.me.baseExtraLimitCents = 0;
  limitFixture.usage.me.resetsAt = endsAt;
  limitFixture.usage.extraEnabled = false;
  limitFixture.usage.me.blockedReason = "extra_disabled";
  if (fundedTrialPreview) {
    limitFixture.usage.walletCents = 2500;
    limitFixture.usage.extraEnabled = true;
    limitFixture.usage.me.baseExtraLimitCents = 1500;
    limitFixture.usage.me.extraLimitCents = 1500;
    limitFixture.usage.me.extraUsedCents = 1500;
    limitFixture.usage.me.blockedReason = "member_limit";
  }
  limitFixture.entitlements.entitlements.subscriptionStatus = "trialing";
  limitFixture.entitlements.entitlements.trialEndsAt = endsAt;
  queryClient.setQueryData(eigenweltEntitlementsQueryKey(), limitFixture.entitlements);
}
if (subscriptionPreview && limitFixture.entitlements.account && limitFixture.entitlements.entitlements) {
  limitFixture.entitlements.account.orgRole = limitFixture.usage.isAdmin ? "org:admin" : "org:member";
  limitFixture.entitlements.entitlements.subscriptionStatus = "canceled";
  limitFixture.entitlements.entitlements.features = [];
  limitFixture.usage.enabled = false;
  limitFixture.usage.me.blockedReason = null;
  queryClient.setQueryData(eigenweltEntitlementsQueryKey(), limitFixture.entitlements);
}
if (previewParams.has("review-checks")) {
  for (const directory of [workspace.path, otherWorkspace.path]) queryClient.setQueryData(providerListQueryKey({ baseUrl: "https://legalwork-preview.invalid/opencode", directory }), {
    all: [{ id: model.providerID, name: "Preview models", source: "api", models: { [model.modelID]: { id: model.modelID, name: model.modelID, capabilities: { reasoning: false } }, "Drafting model": { id: "Drafting model", name: "Drafting model", capabilities: { reasoning: false } } } }], connected: [model.providerID], default: { [model.providerID]: model.modelID },
  });
}
let copyFailed = false;
async function previewCopyDelay() {
  if (!previewParams.has("review-checks")) return;
  await new Promise(resolve => setTimeout(resolve, 2000));
  if (!copyFailed) { copyFailed = true; throw new Error("Simulated interrupted copy. Retry to finish."); }
}

if (modelSettingsPreview || assistantPreview) queryClient.setQueryData(providerListQueryKey({ baseUrl: "https://legalwork-preview.invalid/opencode", directory: workspace.path }), {
  connected: [model.providerID],
  all: [{ id: model.providerID, name: "Preview provider", models: {
    [model.modelID]: { name: model.modelID, variants: [] },
    "Another preview model": { name: "Another preview model", variants: [] },
    "gpt-6.1-terra": { name: "GPT-6.1 Terra", variants: [] },
  } }],
});

function snapshot(id: string, title: string, prompt?: string, response = reply, submittedId?: string): LegalworkSessionSnapshot {
  const turn = snapshots.get(id)?.messages.length ?? 0;
  const userId = submittedId ?? `${id}-user-${turn}`;
  const assistantId = `${id}-assistant-${turn}`;
  return {
    session: { id, title, slug: id, projectID: workspace.id, directory: workspace.path, version: "1", time: { created: now, updated: now } },
    status: { type: "idle" }, todos: [],
    messages: prompt ? [
      {
        info: { id: userId, sessionID: id, role: "user", time: { created: now - 60_000 }, agent: "build", model },
        parts: [{ id: `${userId}-text`, sessionID: id, messageID: userId, type: "text", text: prompt }],
      },
      {
        info: {
          id: assistantId, sessionID: id, role: "assistant", parentID: userId,
          time: { created: now - 59_000, completed: now - 55_000 }, providerID: model.providerID, modelID: model.modelID,
          mode: "build", agent: "build", path: { cwd: workspace.path, root: workspace.path }, cost: 0,
          tokens: { input: 420, output: 180, reasoning: 0, cache: { read: 0, write: 0 } }, finish: "stop",
        },
        parts: [{ id: `${assistantId}-text`, sessionID: id, messageID: assistantId, type: "text", text: response }],
      },
    ] : [],
  };
}

function saveSnapshot(item: LegalworkSessionSnapshot) {
  snapshots.set(item.session.id, item);
  const projectId = item.session.directory === otherWorkspace.path ? otherWorkspace.id : workspace.id;
  queryClient.setQueryData(snapshotKey(projectId, item.session.id), item);
  useSessionActivityStore.getState().setRunStatus(projectId, item.session.id, item.status);
  seedSessionState(projectId, item);
}

saveSnapshot(snapshot(welcomeId, firstProject ? "New chat" : "New task"));
// Open the same untouched chat in two preview windows to exercise list visibility.
const emptyChatId = previewParams.has("empty-chat") ? `visual-empty-${previewParams.get("empty-chat")}` : null;
if (emptyChatId) { registerEmptySession(emptyChatId); saveSnapshot(snapshot(emptyChatId, "New chat visibility check")); }
if (assistantPreview) {
  if (previewParams.has("messenger")) {
    const item = snapshot(welcomeId, "Johann", "Please prepare my morning briefing.", "Your briefing is ready. The urgent items are at the top.");
    const message = item.messages[1];
    for (const [tool, output] of [
      ["legalwork_assistant_react", { ok: true, reaction: { messageId: item.messages[0].info.id, emoji: "👍" } }],
      ["read", "Read the matter files"],
      ["legalwork_assistant_share_file", { ok: true, file: { path: "review-notes.md", title: "Morning briefing", description: "Today's priorities and next steps", size: 4820 } }],
    ] satisfies [string, unknown][]) message.parts.push({ id: tool, sessionID: welcomeId, messageID: message.info.id, type: "tool", callID: tool, tool, state: { status: "completed", input: {}, output: JSON.stringify(output), title: tool, time: { start: now, end: now } } });
    saveSnapshot(item);
    if (previewParams.has("typing")) {
      // ?typing=text|thinking|tools|waiting|complete exercises the same text
      // start/end metadata as live transport, including a completed acknowledgement.
      const phase = previewParams.get("typing") || "text";
      const next = snapshot(welcomeId, "Johann", "And check the upcoming deadlines.", "I'll take care of this and let you know when it's done.");
      for (const message of next.messages) {
        message.info.time.created = now + (message.info.role === "assistant" ? 1 : 0);
        if (message.info.role === "assistant") message.info.time.completed = now + 2;
      }
      const acknowledgement = next.messages[1];
      if (acknowledgement.info.role === "assistant") {
        const messageId = `${acknowledgement.info.id}-result`;
        const base = { id: `${messageId}-part`, sessionID: welcomeId, messageID: messageId };
        const part: Part = phase === "thinking" ? { ...base, type: "reasoning", text: "Checking the matter context", time: { start: now + 3 } }
          : phase === "tools" || phase === "waiting" ? { ...base, type: "tool", callID: "check-deadlines", tool: "read", state: phase === "tools"
            ? { status: "running", input: { filePath: "deadlines.md" }, time: { start: now + 3 } }
            : { status: "completed", input: { filePath: "deadlines.md" }, output: "Waiting for delegated check", title: "Check deadlines", time: { start: now + 3, end: now + 4 } } }
          : { ...base, type: "text", text: phase === "complete" ? "Your next deadline is Friday. The report is ready." : "An unfinished reply that must stay buffered", time: { start: now + 3, ...(phase === "complete" ? { end: now + 4 } : {}) } };
        saveSnapshot({ ...item, status: { type: phase === "complete" ? "idle" : "busy" }, messages: [...item.messages, ...next.messages, {
          info: { ...acknowledgement.info, id: messageId, time: { created: now + 3, ...(phase === "complete" ? { completed: now + 4 } : {}) }, finish: phase === "complete" ? "stop" : undefined }, parts: [part],
        }] });
      }
    }
  }
  if (previewParams.has("returned")) {
    const item = snapshot(welcomeId, "Today's assistant", "Review the subscription agreement from the provider's perspective.", "The [provider-side review](/workspace/visual-workspace/session/visual-review) is ready. It covers revenue protection, service commitments and liability. I've attached the review below.");
    const message = item.messages[1];
    message.parts.push({ id: "returned-file", sessionID: welcomeId, messageID: message.info.id, type: "tool", callID: "returned-file", tool: "legalwork_assistant_share_file", state: {
      status: "completed", input: { projectId: otherWorkspace.id, path: "reports/review.md", title: "Provider-side review" }, title: "Share review", time: { start: now, end: now },
      output: JSON.stringify({ ok: true, file: { path: "reports/review.md", title: "Provider-side review", size: 2400,
        source: { workspaceId: otherWorkspace.id, workspaceRoot: otherWorkspace.path, projectName: "Project Aster" } } }),
    } });
    saveSnapshot(item);
  }
  for (const date of ["2026-10-04", "2026-10-05", "2026-10-06"]) saveSnapshot(snapshot(`assistant-${date}`, date, `Review my open projects for ${date}.`));
  const prior = snapshots.get("assistant-2026-10-06");
  const last = prior?.messages.at(-1);
  if (prior && last) {
    last.parts.push({ id: "delegation-part", sessionID: prior.session.id, messageID: last.info.id, type: "tool", callID: "delegate-fixture", tool: "legalwork_assistant_delegate", state: { status: "completed", input: {}, time: { start: now, end: now }, title: "Review supplier terms", output: JSON.stringify({ ok: true, delegation: { workspaceId: otherWorkspace.id, sessionId: "delegated-review", title: "Review supplier terms", projectName: "Northstar Legal", scope: "Review liability and termination against our playbook. Save a draft for partner review.", status: "started" } }) } });
    saveSnapshot(prior);
  }
  if (previewParams.has("codemode-cards")) {
    for (const item of snapshots.values()) {
      for (const message of item.messages) message.parts = message.parts.map(part => {
        if (part.type !== "tool" || part.state.status !== "completed" || !["legalwork_assistant_share_file", "legalwork_assistant_delegate", "legalwork_assistant_set_name"].includes(part.tool)) return part;
        return { ...part, tool: "execute", state: { ...part.state, input: { code: "return result;" },
          metadata: { toolCalls: [{ tool: part.tool, status: "completed", input: part.state.input }] },
        } };
      });
      saveSnapshot(item);
    }
  }
}
saveSnapshot(snapshot("visual-review", "Review supplier agreement", "Review the supplier agreement against our standard playbook and highlight the clauses that need attention."));
// Deterministic status transitions for layout/scroll regression checks, without model calls.
if (previewParams.has("activity")) {
  const history = snapshots.get("visual-review");
  if (!history) throw new Error("Missing activity preview history");
  for (const message of history.messages) {
    message.info.time.created -= 120_000;
    if (message.info.role === "assistant") for (const part of message.parts) {
      if (part.type === "text") part.text = Array(5).fill(reply).join("\n\n");
    }
  }
  const turn = snapshot("visual-review", "Browser activity", "Inspect the page and check the result.", "");
  const user = turn.messages[0];
  const assistant = turn.messages[1];
  function activityStep(step: number) {
    const parts: Part[] = [];
    if (step > 0) {
      for (let index = 0; index < (step >= 3 ? 2 : 1); index++) {
        const running = (step === 1 && index === 0) || (step === 3 && index === 1);
        const input = { code: "await tools.browser.snapshot();" };
        const metadata = { toolCalls: ["browser.click", "browser.snapshot"].map(tool => ({ tool, status: running ? "running" : "completed", input: {} })) };
        parts.push({ id: `activity-tool-${index}`, messageID: assistant.info.id, sessionID: turn.session.id, type: "tool", tool: "execute", callID: `activity-call-${index}`,
          state: running
            ? { status: "running", input, metadata, time: { start: now } }
            : { status: "completed", input, output: "Page inspected.", title: "Browser", metadata, time: { start: now, end: now + 1 } } });
      }
    }
    if (step === 2) parts.push({ id: "activity-reasoning", messageID: assistant.info.id, sessionID: turn.session.id, type: "reasoning", text: "Checking the page result.", time: { start: now } });
    const info = assistant.info;
    if (info.role !== "assistant") return;
    saveSnapshot({ ...turn, status: { type: step === 4 ? "idle" : "busy" }, messages: [...history.messages, user, { ...assistant, info: { ...info, time: { created: now, ...(step === 4 ? { completed: now + 2 } : {}) } }, parts }] });
  }
  activityStep(1);
  window.addEventListener("legalwork-preview-activity", event => {
    if (event instanceof CustomEvent && typeof event.detail === "number") activityStep(event.detail);
  });
}
// A finished run in which the agent recovered from failed actions.
if (previewParams.has("tool-failures")) {
  const history = snapshots.get("visual-review");
  if (!history) throw new Error("Missing tool failure preview history");
  const turn = snapshot("visual-review", "Notice periods", "Check the notice periods in the supplier agreement.", "Both parties can terminate with three months' notice. This is a simulated response for visual review.");
  const [user, assistant] = turn.messages;
  const tools: Array<[string, Record<string, string>, string?]> = [
    ["read", { filePath: "/synthetic/agreement.docx" }, "File not found"],
    ["grep", { pattern: "notice period" }],
    ["read", { filePath: "/synthetic/Supplier agreement.docx" }],
    ["bash", { command: "ls", description: "List project files" }, "Command timed out"],
    ["webfetch", { url: "https://example.com" }],
  ];
  const parts: Part[] = tools.map(([tool, input, error], index) => ({ id: `failure-tool-${index}`, messageID: assistant.info.id, sessionID: turn.session.id, type: "tool", tool, callID: `failure-call-${index}`,
    state: error ? { status: "error", input, error, time: { start: now, end: now + 1 } } : { status: "completed", input, output: "Done.", title: tool, metadata: {}, time: { start: now, end: now + 1 } } }));
  saveSnapshot({ ...turn, messages: [...history.messages, user, { ...assistant, parts: [...parts, ...assistant.parts] }] });
}
// `?chat-errors=<case>` shows one failed or retrying turn per case with
// synthetic provider errors: retrying, recovered, connection, busy, blocked,
// timeout, auth, signin (an expired Eigenwelt sign-in).
const chatErrorCase = previewParams.get("chat-errors");
if (chatErrorCase) {
  const dropped = { type: "provider.transport", message: "Connection lost while reading the response: ECONNRESET: The socket connection was closed unexpectedly.", status: 200 };
  const errors: Record<string, { type: string; message: string; status?: number }> = {
    connection: dropped,
    busy: { type: "provider.rate-limit", message: "exceeded retry limit, last status: 429 Too Many Requests", status: 429 },
    blocked: { type: "provider.content-filter", message: "Provider blocked the response" },
    timeout: { type: "provider.timeout", message: "The provider did not answer within 10 minutes." },
    auth: { type: "provider.auth", message: "Incorrect API key provided.", status: 401 },
    signin: { type: "provider.auth", message: "Authentication Error, Invalid proxy server token passed.", status: 401 },
  };
  const turn = snapshot("visual-errors", "Notice periods", "Check the notice periods in the supplier agreement.", "Both parties can terminate with three months' notice. This is a simulated response for visual review.");
  const [user, assistant] = turn.messages;
  const partial = { ...assistant, info: { ...assistant.info, error: dropped }, parts: [{ ...assistant.parts[0], text: "I am reading the supplier agreement now." }] };
  const next = (id: string, error?: { type: string; message: string; status?: number }) => ({
    ...assistant, info: { ...assistant.info, id, time: { created: now - 50_000, completed: now - 45_000 }, ...(error ? { error } : {}) },
    parts: error ? [] : assistant.parts.map(part => ({ ...part, id: `${id}-text`, messageID: id })),
  });
  const messages = chatErrorCase === "retrying" ? [user, { ...assistant, parts: [], info: { ...assistant.info, time: { created: now - 5_000 } } }]
    : chatErrorCase === "recovered" ? [user, partial, next("visual-errors-continued")]
    : chatErrorCase === "blocked" ? [user, partial, next("visual-errors-blocked", errors.blocked)]
    : [user, { ...assistant, parts: [], info: { ...assistant.info, ...(chatErrorCase === "signin" ? { providerID: "eigenwelt" } : {}), error: errors[chatErrorCase] ?? dropped } }];
  saveSnapshot({ ...turn, messages, status: chatErrorCase === "retrying"
    ? { type: "retry", attempt: 3, message: dropped.message, next: Date.now() + 45_000 }
    : { type: "idle" } });
}
if (previewParams.has("sent-by")) {
  const delegated = snapshots.get("visual-review");
  const prompt = delegated?.messages[0]?.parts[0];
  if (delegated && prompt?.type === "text") {
    prompt.metadata = { legalworkAssistantSender: { name: "Johannes", icon: "cat" }, legalworkSharedFiles: [
      { name: "Subscription Agreement.pdf", path: "Files/Assistant/preview/1-Subscription Agreement.pdf", bytes: 80400 },
    ] };
    saveSnapshot(delegated);
  }
}
saveSnapshot(snapshot("visual-board", "Prepare board meeting notes", "Help me organize the open legal topics for next week's board meeting."));
saveSnapshot(snapshot("visual-policy", "Update the privacy policy", "Summarize the changes we need to make to the privacy policy."));

// `?statusStates` lines up one chat per sidebar indicator, each named after the
// state it stands for, so the whole vocabulary can be compared in one look.
const statusStateRows = ["idle", "thinking", "responding", "waiting", "compacting", "error", "unread"] as const;
const statusStatesById: Record<string, string> = {};
if (previewParams.has("statusStates")) {
  for (const state of statusStateRows) {
    saveSnapshot(snapshot(`visual-state-${state}`, state));
    // `idle` draws nothing and `unread` comes from the inbox store below.
    if (state !== "idle" && state !== "unread") statusStatesById[`visual-state-${state}`] = state;
  }
  useSessionInboxStore.setState({
    trackingStartedAt: 1,
    entries: { "visual-state-unread": { workspaceId: workspace.id, sessionId: "visual-state-unread", updatedAt: 2, assistantAt: 2 } },
    readAt: {},
  });
}
if (limitParam) {
  // Keep provider variants deterministic when the same preview chat was opened before.
  if (searchLimitPreview) useSessionModelStore.getState().select(chatModelKey("https://legalwork-preview.invalid/opencode", workspace.id, "visual-limit"), { model, variant: null });
  const item = snapshot("visual-limit", "Review supplier agreement", "Review the supplier agreement and highlight the clauses that need attention.");
  saveSnapshot({
    ...item,
    messages: item.messages.map(message => message.info.role === "assistant" && searchLimitPreview ? {
      ...message, parts: [{ id: "search-limit-tool", sessionID: item.session.id, messageID: message.info.id, type: "tool", callID: "search-limit-call", tool: "legalwork_websearch",
        state: { status: "error", input: { query: "§ 203 StGB" }, time: { start: now, end: now + 1 },
          error: 'Web search is blocked because your AI allowance or spending limit has been reached. Eigenwelt usage limit: {"reason":"member_limit","requiredMicros":1,"availableMicros":0}' } }],
    } : message.info.role === "assistant" ? {
      ...message, parts: [], info: { ...message.info, error: subscriptionPreview ? {
        name: "APIError", data: { statusCode: 403, providerID: "eigenwelt", message: "Forbidden",
          responseBody: '{"error":{"message":"team not allowed to access model","type":"team_model_access_denied"}}' },
      } : { name: "UnknownError", data: { message: providerUsageLimitErrorText(model.providerID, requestTooLarge ? organizationRequestLimit : null) } } },
    } : message),
  });
  if (previewParams.has("continued")) {
    const previous = snapshots.get("visual-limit");
    const continued = snapshot("visual-limit", "Review supplier agreement", "Hallo?");
    saveSnapshot({ ...continued, messages: [...(previous?.messages ?? []), ...continued.messages] });
  }
}

// `?subagentApprovals` exercises the real descendant selectors and approval
// panels. Decisions are simulated locally, like the rest of this fixture.
const subagentApprovals = new URLSearchParams(window.location.search).has("subagentApprovals");
const subagentTabs = new URLSearchParams(window.location.search).has("subagentTabs");
const PreviewRouter = subagentTabs ? HashRouter : MemoryRouter;
if (subagentApprovals || subagentTabs) {
  for (const { id, parentID, title } of [
    { id: "visual-research", parentID: "visual-review", title: "Research contract history" },
    { id: "visual-reference", parentID: "visual-research", title: "Compare policy references" },
  ]) {
    const item = snapshot(id, title);
    saveSnapshot({ ...item, session: { ...item.session, parentID } });
    if (subagentApprovals) seedPermissionState(workspace.id, id, [{
      id: `approval-${id}`, sessionID: id, permission: "external_directory",
      patterns: ["/Shared/Client precedents/*"], metadata: { path: "/Shared/Client precedents", description: "Read the precedents used for this review" }, always: [],
    }]);
  }
  for (const { id, title, running } of [
    { id: "visual-drafting", title: "Draft review summary", running: true },
    { id: "visual-completed", title: "Check liability clauses", running: false },
  ]) {
    const item = snapshot(id, title, running ? undefined : "Check the liability clauses.");
    saveSnapshot({ ...item, session: { ...item.session, parentID: "visual-review" }, status: { type: running ? "busy" : "idle" } });
  }
  const parent = snapshots.get("visual-review");
  if (parent) saveSnapshot({ ...parent, messages: parent.messages.map(message => {
    if (message.info.role !== "assistant") return message;
    const tools: ToolPart[] = [
      { id: "visual-research", title: "Research contract history", completed: false },
      { id: "visual-drafting", title: "Draft review summary", completed: false },
      { id: "visual-completed", title: "Check liability clauses", completed: true },
    ].map(agent => ({
      type: "tool", id: `tool-${agent.id}`, callID: `call-${agent.id}`, messageID: message.info.id, sessionID: parent.session.id, tool: "task",
      state: agent.completed ? {
        status: "completed", input: { description: agent.title, prompt: "Review the assigned clauses", subagent_type: "general" }, metadata: { sessionId: agent.id }, title: agent.title, output: "Review completed.", time: { start: now - 60_000, end: now - 30_000 },
      } : {
        status: "running", input: { description: agent.title, prompt: "Review the assigned clauses", subagent_type: "general" }, metadata: { sessionId: agent.id }, time: { start: now - 60_000 },
      },
    }));
    return { ...message, parts: [...tools, ...message.parts] };
  }) });
  if (subagentApprovals) seedQuestionState(workspace.id, "visual-reference", [{
    id: "reference-question", sessionID: "visual-reference", questions: [{
      header: "Reference version", question: "Which policy version should I use for the comparison?",
      options: [{ label: "Current policy", description: "Use the approved policy" }, { label: "Draft policy", description: "Compare against the latest draft" }],
    }],
  }]);
  if (subagentApprovals) seedPermissionState(workspace.id, "visual-board", [{
    id: "unrelated-approval", sessionID: "visual-board", permission: "bash", patterns: ["echo unrelated"], metadata: {}, always: [],
  }]);
  // Each workspace chat owns its reply handlers. Simulate the transport so
  // approvals still exercise those handlers when chats are split or moved.
  const originalFetch = globalThis.fetch.bind(globalThis);
  const requestIds = new Set(["approval-visual-research", "approval-visual-reference", "reference-question", "unrelated-approval"]);
  globalThis.fetch = (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const reply = url.pathname.match(/^\/opencode\/(?:permission|question)\/([^/]+)\/reply$/);
    if (url.hostname === "legalwork-preview.invalid" && request.method === "POST" && reply && requestIds.has(reply[1]!)) {
      return Promise.resolve(Response.json(true));
    }
    return originalFetch(input, init);
  };
}

const explorerDashboard: ViewRecord = {
  version: 1, id: "11111111-1111-4111-8111-111111111111", title: "Matter overview", mode: "dashboard", catalog: "legalwork-1",
  owner: { kind: "workspace", id: workspace.id }, revision: "fixture-1", updatedAt: now, queries: {},
  datasets: { priorities: { rows: [{ matter: "Supplier agreement", status: "In review" }, { matter: "Office lease", status: "Ready" }], total: 2, revision: "fixture-data-1", asOf: now, truncated: false } },
  program: 'priorities = Query("data",{name:"priorities"})\nroot = Stack([Heading("Matter overview",1),Text("Synthetic project dashboard"),Stack([Metric("Open matters",12),Metric("Due this week",3)],2),Card("Priorities",[Table(priorities.rows,[{field:"matter",label:"Matter"},{field:"status",label:"Status"}])])])',
};
const explorerDashboardPath = `Dashboards/${explorerDashboard.id}.view.json`;
const explorerViews = new Map([[explorerDashboard.id, explorerDashboard]]);
function saveExplorerView(owner: ViewOwner, input: ViewInput, id = crypto.randomUUID()): ViewRecord {
  const view = { ...input, owner, id, revision: crypto.randomUUID(), updatedAt: Date.now() };
  explorerViews.set(id, view);
  if (owner.kind === "workspace") {
    const folder = input.mode === "dashboard" ? "Dashboards" : "Reports";
    if (!files.some(file => file.path === folder)) files.push({ name: folder, path: folder, kind: "dir", empty: false });
    const path = `${folder}/${id}.view.json`;
    if (!files.some(file => file.path === path)) files.push({ name: `${id}.view.json`, path, kind: "file", size: 850, updatedAt: view.updatedAt });
  }
  return view;
}
let files: LegalworkWorkspaceDirectoryEntry[] = [
  { name: "Contracts", path: "Contracts", kind: "dir" },
  { name: "Policies", path: "Policies", kind: "dir" },
  { name: "Board materials", path: "Board materials", kind: "dir" },
  { name: "review-notes.md", path: "review-notes.md", kind: "file", size: 4820, updatedAt: now },
  { name: "Supplier agreement.docx", path: "Supplier agreement.docx", kind: "file", size: 28450, updatedAt: now },
  { name: "Due diligence checklist.xlsx", path: "Due diligence checklist.xlsx", kind: "file", size: 18200, updatedAt: now },
  { name: "Annual report.pdf", path: "Annual report.pdf", kind: "file", size: 2480000, updatedAt: now },
  { name: ".workspace.json", path: ".workspace.json", kind: "file", size: 320, updatedAt: now },
];
if (dashboardExplorer) files.unshift(
  { name: "Dashboards", path: "Dashboards", kind: "dir", empty: false },
  { name: `${explorerDashboard.id}.view.json`, path: explorerDashboardPath, kind: "file", size: 850, updatedAt: now },
);
const memoryFiles: LegalMemoryTreeFile[] = files.filter((file) => file.kind === "file" && !file.name.startsWith(".")).map((file) => ({
  source_object_id: file.path, source_id: "visual-drive", name: file.name, path: file.path,
  mime_type: null, size_bytes: file.size ?? null, mtime: new Date(now).toISOString(), document_id: file.path,
}));
if (new URLSearchParams(window.location.search).get("memory") === "large") {
  memoryFiles.push(...Array.from({ length: 196 }, (_, index) => ({ source_object_id: `synthetic-${index}`, source_id: "visual-drive", name: `Synthetic file ${String(index + 1).padStart(3, "0")}.pdf`, path: `Synthetic file ${index + 1}.pdf`, mime_type: "application/pdf", size_bytes: 1000, mtime: new Date(now).toISOString(), document_id: `synthetic-${index}` })));
}
const previewNotice = () => { toast("Visual preview", { description: "This action needs the running desktop app or a connected service." }); };

// `?plans=new|signed-out|ended|no-models|onboarding` lays the plan screen over
// the session. Sign-in and upgrades are simulated: nothing leaves the page
// except a blank tab where the platform would open.
const PLAN_VARIANTS: AiPlansVariant[] = ["new", "signed-out", "ended", "no-models"];
const plansParam = new URLSearchParams(window.location.search).get("plans");
const initialPlans: { variant: AiPlansVariant; onboarding: boolean } | null =
  plansParam === "onboarding"
    ? { variant: "new", onboarding: true }
    : PLAN_VARIANTS.includes(plansParam as AiPlansVariant)
      ? { variant: plansParam as AiPlansVariant, onboarding: false }
      : null;
const previewAccount = { email: "anna.berg@kanzlei-berg.de", firmName: "Kanzlei Berg" };
const previewDelay = (ms: number, cancelled: () => boolean) =>
  new Promise<boolean>((resolve) => {
    const started = Date.now();
    const tick = () => {
      if (cancelled()) resolve(false);
      else if (Date.now() - started >= ms) resolve(true);
      else window.setTimeout(tick, 200);
    };
    tick();
  });

function PlansPreview() {
  const [plans, setPlans] = useState(initialPlans);
  const [providersOpen, setProvidersOpen] = useState(previewParams.get("connect") === "openai");
  const upgradeChecks = useRef(0);
  if (!plans) return null;
  const close = () => window.setTimeout(() => setPlans(null), 1_200);
  return (
    <>
      <AiPlansOverlay
        assistantUpgrade={previewParams.has("assistant-plans")}
        mode={plans.onboarding ? "onboarding" : "gate"}
        variant={plans.variant}
        account={plans.variant === "new" ? null : previewAccount}
        serverReady
        onStartSignIn={async () => ({ authorizeUrl: "about:blank", sessionId: "preview" })}
        onWaitSignIn={async (_sessionId, opts) => {
          const done = await previewDelay(8_000, opts.cancelled);
          return done ? { connected: true } : { connected: false, cancelled: true };
        }}
        onSignedIn={close}
        onBringOwnModel={() => setProvidersOpen(true)}
        onOpenBilling={previewNotice}
        onCheckModels={async () => {
          // The third check finds the upgraded plan.
          upgradeChecks.current += 1;
          if (upgradeChecks.current < 3) return false;
          close();
          return true;
        }}
        onUseOtherAccount={async () => setPlans({ ...plans, variant: "new" })}
        onBack={plans.onboarding || previewParams.has("assistant-plans") ? previewNotice : undefined}
        onOpenUpdates={previewNotice}
      />
      {providersOpen ? (
        <ProviderAuthModal
          open
          allowChatGptSubscription={limitPlan !== null}
          loading={false}
          submitting={false}
          error={null}
          preferredProviderId={previewParams.get("connect") === "openai" ? "openai" : undefined}
          providers={[
            { id: "openai", name: "OpenAI", env: [] },
            { id: "anthropic", name: "Anthropic", env: [] },
            { id: "mistral", name: "Mistral", env: [] },
          ]}
          connectedProviderIds={[]}
          authMethods={{
            openai: [{ type: "oauth", label: "ChatGPT Plus/Pro (browser)", methodIndex: 0 }, { type: "api", label: "API key", methodIndex: 1 }],
            anthropic: [{ type: "api", label: "API key" }],
            mistral: [{ type: "api", label: "API key" }],
          }}
          onSelect={async (providerId, methodIndex) => {
            throw new Error(`Preview only: ${providerId} sign-in method ${methodIndex} selected. No account is connected.`);
          }}
          onSubmitApiKey={async () => {
            // A connected provider makes a model usable: the plan screen goes.
            setProvidersOpen(false);
            setPlans(null);
          }}
          onSubmitCustomProvider={async () => {
            setProvidersOpen(false);
            setPlans(null);
          }}
          onSubmitOAuth={async () => ({ connected: false })}
          onClose={() => setProvidersOpen(false)}
        />
      ) : null}
    </>
  );
}

// Unimplemented operations point only at the reserved .invalid domain. No
// existing server connection or provider credential is used by this fixture.
const previewReview = SavedReviewSchema.parse({
  id: "11111111-1111-4111-8111-111111111111", name: "Supplier terms", revision: 1, createdAt: now, updatedAt: now,
  settings: { mode: "llm", jev: null, llm: { providerId: model.providerID, model: model.modelID } }, status: "draft", runId: null,
  columns: [{ key: "notice", kind: "text", label: "Notice period", question: "What notice is required?" }],
  documents: [{ id: "memo", name: "review-notes.md", path: "review-notes.md", status: "ready", sourceHash: null }], cells: [],
});
const previewTask: LegalworkTask = {
    id: "visual-task", projectId: workspace.id, origin: "desktop", title: "Review supplier notice", description: "Check the notice period against the playbook.",
    status: "open", priority: 2, tags: [], dueDate: null, assigneeUserId: null, assigneeName: null, createdByUserId: null,
    endpointId: null, endpointName: null, submissionId: null, assignmentNote: null, workflowHubItemId: null, workflowVersion: null,
    cloudRunId: null, lastLocalRunAt: null, attachments: previewParams.has("attachment-review") ? [{ id: "fixture-docx", filename: "Attachment review.docx", contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", size: 4820, cached: true }] : [], createdAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString(),
    deletedAt: null, sync: { orgId: null, syncedAt: null, pending: false, error: null }, sessions: [], createdSession: null,
  };
const previewTasks = new Map([[previewTask.id, previewTask]]);
// Synthetic documents are shared only by preview windows on this dev origin.
function previewFile(path: string): { content: string; updatedAt: number } {
  const saved = localStorage.getItem(`legalwork:synthetic-file:${path}`);
  return saved ? JSON.parse(saved) : { content: `# Review notes\n\n${reply}`, updatedAt: now };
}
let previewAssistantSettings = { ...DEFAULT_ASSISTANT_SETTINGS };
let previewFolders: ProjectFolders = {
  main: { path: "/Volumes/Mandate/Northstar Legal", name: "Northstar Legal", location: { kind: "network", server: "fs01", share: "mandate", path: "Northstar Legal", volume: "Mandate" } },
  folders: [
    { id: "b2d0f7d4-0000-4000-8000-000000000002", path: "/synthetic/Expert Reports", name: "Expert Reports", available: true, location: { kind: "local" } },
    { id: "b2d0f7d4-0000-4000-8000-000000000005", path: "/synthetic/CloudStorage/Tresorit/Client Archive", name: "Client Archive", available: true, location: { kind: "cloud", service: "Tresorit", path: "Client Archive" } },
  ],
  unconnected: previewParams.has("sharedFolders") ? [
    { id: "b2d0f7d4-0000-5000-8000-000000000003", kind: "cloud", service: "Google Drive", name: "Acme Holdings", main: true, address: "Google Drive › Shared drives/Mandate/Acme Holdings", found: "/Volumes/GoogleDrive/Shared drives/Mandate/Acme Holdings" },
    { id: "b2d0f7d4-0000-5000-8000-000000000004", kind: "network", name: "Expert Witnesses", main: false, address: "smb://fs01/archive/Expert Witnesses" },
  ] : [],
};
// A colleague's synced project, for the shared-folder notices (?sharedFolders).
const previewSyncStatus = (workspaceId: string): ProjectSyncStatus => ({
  workspaceId, connected: true, mode: "synced", role: "member", viewerUserId: "user_synthetic_ben", ownerUserId: "user_synthetic_anna",
  settings: { access: "members", memberIds: ["user_synthetic_ben"], scope: { documents: false, notes: false, tasks: true, recordings: false, metadata: true, reviews: true } },
  fileSharingDisabledReason: "cloud_folder", state: "synced", lastSyncAt: new Date(now).toISOString(), error: null,
  pendingChanges: 0, conflicts: [], skipped: [], notesPaused: null, notesBlockedBy: null, pausedDeletions: 0, ownFolder: false, offer: null,
});
const fixtureClient: LegalworkServerClient = {
  ...createLegalworkServerClient({ baseUrl: "https://legalwork-preview.invalid", token: "visual-fixture" }),
  privateTimeConversation: async () => ({ workspace, day: { date: assistantToday, sessionId: welcomeId } }),
  privateTimeHistory: async () => ({ days: [], nextBefore: null }),
  assistantSettings: async () => ({ settings: previewAssistantSettings }),
  updateAssistantSettings: async settings => ({ settings: previewAssistantSettings = AssistantSettingsSchema.parse(settings) }),
  ...(dashboardExplorer ? {
    listWorkspaces: async () => ({ items: fixtureWorkspaces }),
    listWikis: async () => ({ items: [fixtureWiki] }),
    wikiContributions: async () => ({ items: [], unavailableProjects: [] }),
    wikiSnapshot: async () => ({ wiki: fixtureWiki, pages: [], assets: [], folders: ["Dashboards"], warnings: [] }),
    listViews: async (owner: ViewOwner) => ({ items: [...explorerViews.values()].filter(view => sameViewOwner(view.owner, owner)).map(view => ({ ...view, path: `${view.mode === "dashboard" ? "Dashboards" : "Reports"}/${view.id}.view.json` })), issues: [] }),
    readView: async (owner: ViewOwner, id: string) => { const view = explorerViews.get(id); if (!view || !sameViewOwner(view.owner, owner)) throw new LegalworkServerError(404, "view_not_found", "Synthetic dashboard not found"); return view; },
    createView: async (owner: ViewOwner, input: ViewInput) => saveExplorerView(owner, input),
    updateView: async (owner: ViewOwner, id: string, change: { baseRevision: string; input: ViewInput }) => {
      if (explorerViews.get(id)?.revision !== change.baseRevision) throw new LegalworkServerError(409, "view_revision_conflict", "Synthetic dashboard changed on disk");
      return saveExplorerView(owner, change.input, id);
    },
  } : {}),
  reviewLibrary: async (_workspaceId, language) => ({ entries: [{
    id: "11111111-1111-4111-8111-111111111112", kind: "set", version: 1,
    name: "Supplier terms", description: "Compare notice requirements across supplier agreements.",
    tags: [], language, source: "builtin", columns: previewReview.columns, updatedAt: now,
  }] }),
  getReview: async (_workspaceId, id) => ({ ...previewReview, id }),
  listReviews: async () => ({ reviews: [{ ...previewReview, documents: previewReview.documents.length, columns: previewReview.columns.length, total: previewReview.documents.length * previewReview.columns.length, completed: previewReview.cells.length }] }),
  queryReviewRows: async () => ({ revision: previewReview.revision, documentIds: previewReview.documents.map(document => document.id) }),
  editReview: async (_workspaceId, _id, input) => {
    previewReview.documents = (input.files ?? previewReview.documents.map(document => document.path)).map(path =>
      previewReview.documents.find(document => document.path === path) ?? { id: path, name: path.split("/").at(-1) ?? path, path, status: "ready", sourceHash: null, completedPages: 0, pageCount: 0, error: null });
    previewReview.revision++;
    return { ...previewReview };
  },
  getReviewSession: async () => ({ sessionId: null }),
  openReviewSession: async () => ({ sessionId: "visual-contract", prefill: true }),
  listTaskMembers: async () => ({ members: [] }), listTaskTags: async () => ({ tags: [] }),
  getTask: async (_workspaceId, id) => ({ task: previewTasks.get(id) ?? previewTask, submission: null, notes: [], conflicts: [] }),
  listTasks: async () => ({ tasks: [...previewTasks.values()], nextCursor: null }),
  createTask: async (_workspaceId, input) => {
    const task: LegalworkTask = { ...previewTask, ...input, id: crypto.randomUUID() };
    previewTasks.set(task.id, task); return { ok: true, task };
  },
  downloadTaskAttachment: async () => ({ data: await fetch(new URL("../scripts/fixtures/legal-review.docx", import.meta.url)).then(response => response.arrayBuffer()), filename: "Attachment review.docx", contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" }),
  listTaskEndpoints: async () => ({ endpoints: [] }),
  taskSyncStatus: async () => ({ connected: false, orgId: null, accountUserId: null, pending: 0, lastSyncAt: null, error: null, signedOut: false }),
  getProjectDetails: async () => ({ version: 1, revision: 1, fields: [] }),
  projectSetup: async () => ({ notesFolder: "Notes" }),
  getEngineProjectStatus: async () => ({ state: "ready", required: false, directory: workspace.path, approvalScope: [], projection: {}, plugins: [] }),
  calendarOccurrences: async () => ({ occurrences: [] }),
  calendarItems: async () => ({ items: [], conflicts: [] }),
  calendarSubscription: async () => ({ available: false, url: null, lastSyncedAt: null }),
  sessionMessageQueue: async (workspaceId, sessionId) => ({ workspaceId, sessionId, revision: 0, paused: false, entries: [], completedIds: [] }),

  assistantAttention: async () => ({ items: [], nextCursor: null, unavailable: [] }),
  eigenweltEntitlements: async () => limitFixture.entitlements,
  eigenweltUsage: async () => {
    if (failNextUsageRead) { failNextUsageRead = false; throw new Error("Simulated usage refresh failure"); }
    return limitFixture.usage;
  },
  eigenweltUsageAction: async (_workspaceId, action) => {
    if (trialPreview && action.action === "trialSubscription") {
      const quoteId = "215d5d04-97a9-431e-9ae7-67112023a0d4";
      if (action.preview) return { quoteId, recurringAmountCents: previewParams.has("annual") ? limitPlan === "pro" ? 82800 : 34800 : limitPlan === "pro" ? 8900 : 3900, seatCount: 1, amountCents: previewParams.has("annual") ? limitPlan === "pro" ? 98532 : 41412 : limitPlan === "pro" ? 10591 : 4641, billingInterval: limitFixture.usage.billingInterval };
      const allowance = limitPlan === "pro" ? 7000 : 3000;
      const me = { ...limitFixture.usage.me, allowanceCents: allowance, remainingCents: allowance, availableMicros: allowance*10_000, blockedReason: null };
      limitFixture.usage = { ...limitFixture.usage, trial: null, me, members: [me] };
      return { status: "paid", quoteId };
    }
    if (intentPreview && (action.action === "increaseLimit" || action.action === "enableExtraUsage")) {
      const previous = limitFixture.usage;
      const personal = action.action === "increaseLimit" && action.scope === "personal";
      const organization = action.action === "increaseLimit" && action.scope === "organization";
      const me = { ...previous.me,
        baseExtraLimitCents: personal ? action.limitCents : previous.me.baseExtraLimitCents,
        extraLimitCents: personal ? action.limitCents : previous.me.extraLimitCents,
        inheritsLimit: personal ? false : previous.me.inheritsLimit,
      };
      const orgLimit = organization ? action.limitCents : previous.orgExtraLimitCents;
      const wallet = previewParams.get("intentRecovery") === "blocked" ? 0 : previous.walletCents ?? 0;
      me.extraRemainingCents = Math.max(0, Math.min(me.extraLimitCents - me.extraUsedCents, orgLimit === null ? Infinity : orgLimit - (previous.orgExtraUsedCents ?? 0), wallet));
      me.availableMicros = (me.remainingCents + me.extraRemainingCents) * 10_000;
      me.blockedReason = me.extraRemainingCents > 0 ? null : "wallet_empty";
      limitFixture.usage = { ...previous, me, members: [me], orgExtraLimitCents: orgLimit, walletCents: wallet,
        extraEnabled: action.action === "enableExtraUsage" || previous.extraEnabled };
      failNextUsageRead = previewParams.get("intentRecovery") === "refresh-failed";
      return { ok: true };
    }
    if (action.action === "paymentDetails") {
      if (topUpPending && Date.now() >= topUpReadyAt) {
        const me = { ...limitFixture.usage.me,
          extraRemainingCents: topUpPreview === "blocked" ? 0 : topUpPending.amountCents,
          blockedReason: topUpPreview === "blocked" ? "member_limit" : null,
        };
        limitFixture.usage = { ...limitFixture.usage, me: { ...me, extraLimitCents: topUpPending.amountCents }, members: [me], extraEnabled: true, walletCents: topUpPending.amountCents };
        topUpPending = null;
      }
      return {
        card: { id: "visual-card", brand: "visa", last4: "4242", expMonth: 9, expYear: 2027 },
        pendingTopUps: topUpPending ? [topUpPending] : topUpQuote ? [topUpQuote] : [],
      };
    }
    // Explicit dev-only simulation. No payment service, account, or credentials are used.
    if (action.action === "topUp" && topUpPreview) {
      topUpPending = { operationId: action.operationId, amountCents: Math.round(action.amountCents / 1.19) };
      topUpReadyAt = Date.now();
      return { status: "paid", operationId: action.operationId };
    }
    if (action.action === "quoteTopUp" && topUpPreview) {
      if (topUpPending) return { status: "paid", operationId: topUpPending.operationId };
      const taxCents = Math.round(action.amountCents * 0.19);
      topUpQuote = { status: "requires_confirmation", operationId: action.operationId,
        amountCents: action.amountCents, taxCents, totalCents: action.amountCents + taxCents };
      return topUpQuote;
    }
    if (action.action === "resumeTopUp" && topUpQuote) {
      if (action.expectedTotalCents === undefined) {
        if (!action.preview) throw new Error("top_up_confirmation_required");
        return topUpQuote;
      }
      if (action.expectedTotalCents !== topUpQuote.totalCents) throw new Error("top_up_amount_changed");
      topUpPending = { operationId: topUpQuote.operationId, amountCents: topUpQuote.amountCents };
      topUpQuote = null;
      topUpReadyAt = Date.now() + (topUpPreview === "delayed" ? 10_000 : 0);
      failNextUsageRead = topUpPreview === "refresh-failed";
      return { status: "paid", operationId: action.operationId };
    }
    if (action.action === "cancelTopUp" && topUpQuote) {
      topUpQuote = null;
      return { status: "canceled", operationId: action.operationId };
    }
    if (action.action === "memberChange" && action.preview) return {
      quoteId: "visual-quote", amountCents: 1500, recurringAmountCents: 12800, billingInterval: "month",
      paymentMethodRequired: previewParams.has("no-card"),
    };
    if (action.action === "cancelMemberChange" && upgradePreview) {
      hostedUpgrade = null;
      return { status: "canceled", quoteId: action.quoteId };
    }
    if (action.action === "resumeMemberChange" && hostedUpgrade && Date.now() < hostedUpgrade.readyAt)
      return { status: "processing", quoteId: action.quoteId };
    if (action.action === "memberChange" && action.hostedPayment && action.target.kind === "plan" &&
        (action.target.plan === "plus" || action.target.plan === "pro")) {
      // Offline simulation of an in-progress invoice payment. It never opens Stripe.
      hostedUpgrade = { plan: action.target.plan, readyAt: Date.now() + (upgradePreview === "payment-pending" ? Infinity : 15_000) };
      return { status: "processing", quoteId: "visual-quote" };
    }
    if (action.action === "memberChange" && !action.preview && upgradePreview && action.target.kind === "plan" && action.target.plan !== "none") {
      const used = limitFixture.usage.me.allowanceCents - limitFixture.usage.me.remainingCents;
      const updated = usageLimitFixture(action.target.plan, true, model.providerID);
      const remaining = upgradePreview === "blocked" ? 0 : Math.max(0, updated.usage.me.allowanceCents - used);
      updated.usage.me.remainingCents = remaining;
      updated.usage.me.blockedReason = remaining > 0 ? null : "wallet_empty";
      if (updated.entitlements.entitlements) {
        updated.entitlements.entitlements.usage.remainingCents = remaining;
        updated.entitlements.entitlements.usage.dailyRemainingCents = remaining;
      }
      limitFixture.usage = updated.usage;
      limitFixture.entitlements = updated.entitlements;
      failNextUsageRead = upgradePreview === "refresh-failed";
      return { ok: true };
    }
    if (action.action === "resumeMemberChange" && hostedUpgrade) {
      const updated = usageLimitFixture(hostedUpgrade.plan, true, model.providerID);
      limitFixture.usage = updated.usage;
      limitFixture.entitlements = updated.entitlements;
      hostedUpgrade = null;
      return { ok: true };
    }
    throw new Error("Billing changes and payments are disabled in this visual preview.");
  },
  mainAssistantHistory: async (before = assistantToday, limit = 14) => {
    if (previewParams.has("onboarding")) return { days: [], nextBefore: null };
    const days = ["2026-10-06", "2026-10-05", "2026-10-04"].filter(date => date < before).map(date => ({ date, sessionId: `assistant-${date}` }));
    return { days: days.slice(0, limit), nextBefore: days.length > limit ? days[limit - 1].date : null };
  },
  getSessionSnapshot: async (_workspaceId, sessionId) => {
    const item = snapshots.get(sessionId);
    if (!item) throw new Error("Unknown preview session");
    return { item };
  },
  getConfig: async () => ({ opencode: {}, legalwork: {} }),
  sessionSandbox: async () => ({ enabled: false, supported: false, networkMode: "allow", source: "application", policy: null, application: { enabled: false, networkMode: "allow" } }),
  getVoiceRealtimeCapability: async () => ({ supported: false, providerId: null, model: null, reason: "Voice is unavailable in the visual fixture." }),
  getUserEnvStatus: async () => ({ runtimeKey: "visual-fixture", pendingChanges: false }),
  listUserEnv: async () => ({ items: [] }),
  listSkills: async () => ({ items: [], skipped: [] }),
  listMcp: async () => ({ items: [] }),
  resolveArtifacts: async () => ({ items: [] }),
  searchContents: async (_workspaceId, kind, query) => ({ items: kind === "files" ? files.filter(file => file.kind === "file" && file.name.toLowerCase().includes(query.toLowerCase())).map(file => ({ kind, id: file.path, workspaceId: workspace.id, title: file.name, path: file.path, excerpt: "Synthetic project file", updatedAt: now })) : [] }),
  applyWorkspaceFileOperations: async (_workspaceId, operations) => operations.map(operation => {
    if (operation.type === "mkdir") files = [...files, { path: operation.path, name: operation.path.split("/").at(-1)!, kind: "dir" }];
    else if (operation.type === "rename") {
      if (files.some(file => file.path === operation.to)) return { ok: false, message: "A synthetic file already has that name." };
      files = files.map(file => file.path === operation.from ? { ...file, path: operation.to, name: operation.to.split("/").at(-1)! } : file);
    } else files = files.filter(file => file.path !== operation.path);
    return { ok: true };
  }),
  projectFileLinks: async (id) => ({ links: JSON.parse(localStorage.getItem(`legalwork:synthetic-links:${id}`) ?? "[]") }),
  updateProjectFileLink: async (id, input) => {
    const links: ProjectFileLink[] = JSON.parse(localStorage.getItem(`legalwork:synthetic-links:${id}`) ?? "[]");
    const next = "remove" in input ? links.filter(link => link.id !== input.id) : [...links.filter(link => link.id !== input.id), { ...input, id: input.id ?? crypto.randomUUID(), createdAt: Date.now() }];
    localStorage.setItem(`legalwork:synthetic-links:${id}`, JSON.stringify(next));
    return { links: next };
  },
  importProjectFile: async (_id, path, _source, data) => {
    await previewCopyDelay();
    if (files.some(file => file.path === path)) throw new LegalworkServerError(409, "file_exists", "A synthetic file already has that name.");
    const updatedAt = Date.now();
    files.push({ name: path.split("/").at(-1)!, path, kind: "file", size: data.byteLength });
    localStorage.setItem(`legalwork:synthetic-file:${path}`, JSON.stringify({ content: new TextDecoder().decode(data), updatedAt }));
    return { ok: true, path, bytes: data.byteLength, updatedAt };
  },
  listWorkspaceDirectory: async (_workspaceId, path) => path.startsWith("/synthetic/") ? {
    path, entries: [{ name: "Valuation report.md", path: `${path}/Valuation report.md`, kind: "file", size: 2380 }, { name: "Drafts", path: `${path}/Drafts`, kind: "dir" }], truncated: false,
  } : ({
    path, entries: files.filter(file => file.path.slice(0, Math.max(0, file.path.lastIndexOf("/"))) === path), truncated: false,
  }),
  readWorkspaceFile: async (_workspaceId, path) => ({ path, ...previewFile(path), bytes: previewFile(path).content.length }),
  writeWorkspaceFile: async (_workspaceId, payload) => {
    const previous = previewFile(payload.path);
    if (payload.baseContent !== undefined && payload.baseContent !== previous.content) throw new LegalworkServerError(409, "conflict", "Synthetic file changed in another window.");
    const saved = { content: payload.content, updatedAt: Date.now() };
    localStorage.setItem(`legalwork:synthetic-file:${payload.path}`, JSON.stringify(saved));
    return { ok: true, path: payload.path, bytes: payload.content.length, ...saved };
  },
  downloadWorkspaceFile: async (_workspaceId, path) => {
    if (path.endsWith(".pdf")) return { data: await fetch(new URL("../scripts/fixtures/workspace-preview.pdf", import.meta.url)).then(response => response.arrayBuffer()), contentType: "application/pdf", filename: path, updatedAt: now };
    if (path.endsWith(".md")) return { data: await new Blob([previewFile(path).content]).arrayBuffer(), contentType: "text/markdown", filename: path, updatedAt: previewFile(path).updatedAt };
    if (!path.endsWith(".docx")) throw new Error("Open review-notes.md or a DOCX to inspect the synthetic document panel.");
    const saved = localStorage.getItem(`legalwork:synthetic-binary:${path}`);
    const fixture = saved ? JSON.parse(saved) : null;
    const data = fixture ? Uint8Array.from(atob(fixture.data), character => character.charCodeAt(0)).buffer : await fetch(new URL("../scripts/fixtures/legal-review.docx", import.meta.url)).then(response => response.arrayBuffer());
    return { data, contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", filename: path, updatedAt: fixture?.updatedAt ?? now };
  },
  statWorkspaceFile: async (_workspaceId, path) => ({ ok: true, path, exists: true, kind: "file", size: 4820, updatedAt: path.endsWith(".docx") ? JSON.parse(localStorage.getItem(`legalwork:synthetic-binary:${path}`) ?? "null")?.updatedAt ?? now : previewFile(path).updatedAt, fileId: `synthetic:${path}` }),
  writeWorkspaceBinaryFile: async (_workspaceId, payload) => {
    if (previewParams.has("review-checks")) await new Promise(resolve => setTimeout(resolve, Number(previewParams.get("save-delay") ?? 2500)));
    const updatedAt = Date.now();
    const bytes = payload.data instanceof Blob ? new Uint8Array(await payload.data.arrayBuffer()) : new Uint8Array(payload.data);
    localStorage.setItem(`legalwork:synthetic-binary:${payload.path}`, JSON.stringify({ data: btoa(Array.from(bytes, byte => String.fromCharCode(byte)).join("")), updatedAt }));
    return { ok: true, path: payload.path, bytes: bytes.byteLength, updatedAt };
  },
  // Synthetic project folders: the project folder on a network drive, one further local folder and a linked storage folder.
  projectFolders: async () => previewFolders,
  connectProjectFolders: async (_workspaceId, paths) => {
    previewFolders.folders.push(...paths.map(path => ({ id: crypto.randomUUID(), path, name: path.split("/").at(-1) ?? path, available: true, location: { kind: "local" as const } })));
    return previewFolders;
  },
  connectSharedProjectFolder: async (_workspaceId, id, path) => {
    const folder = previewFolders.unconnected?.find(item => item.id === id);
    const chosen = path ?? folder?.found;
    const unconnected = previewFolders.unconnected?.filter(item => item.id !== id);
    // The shared project folder becomes the project folder; a further one is connected beside it.
    if (folder?.main && chosen) previewFolders = { ...previewFolders, unconnected, main: { path: chosen, name: folder.name, location: { kind: "cloud", service: "Google Drive", path: "Shared drives/Mandate/Acme Holdings" } } };
    else if (folder && chosen) previewFolders = { ...previewFolders, unconnected,
      folders: [...previewFolders.folders, { id: crypto.randomUUID(), path: chosen, name: folder.name, available: true, shared: { main: false }, location: { kind: "network", server: "fs01", share: "archive", path: "Expert Witnesses", volume: "Archive" } }] };
    return previewFolders;
  },
  projectSyncStatus: async workspaceId => previewParams.has("sharedFolders") ? previewSyncStatus(workspaceId) : {
    ...previewSyncStatus(workspaceId), mode: "local", state: "local", connected: false, role: null, viewerUserId: null, ownerUserId: null, lastSyncAt: null,
  },
  ...(previewParams.has("sharedFolders") ? {
    listTaskMembers: async () => ({ members: [{ userId: "user_synthetic_anna", name: "Anna Example", email: "anna@example.test", role: "member" }, { userId: "user_synthetic_ben", name: "Ben Example", email: "ben@example.test", role: "member" }] }),
  } : {}),
  disconnectProjectFolder: async (_workspaceId, id) => { previewFolders.folders = previewFolders.folders.filter(folder => folder.id !== id); return previewFolders; },
  folderLocation: async (path) => path.startsWith("/Volumes/") ? { kind: "network", server: "fs01", share: "mandate", path: path.split("/").slice(3).join("/"), volume: path.split("/")[2] ?? "" } : { kind: "local" },
  projectFolderSources: async () => ({ sources: [{ sourceWorkspaceId: workspace.id, connectionId: "visual-cloud", name: "Northstar SharePoint" }] }),
  projectRemoteFolders: async () => ({ revision: 1, initialization: "none", folders: [{
    location: { id: "4f1c2a8e-0000-4000-8000-000000000001", connectionId: "visual-cloud", connectionName: "Northstar SharePoint", connectionFingerprint: "0".repeat(64), folder: { path: "~lw~bWF0dGVycw~Matters/~lw~Ym9hcmQ~Board minutes", name: "Board minutes", namespace: "sharepoint-files:synthetic:drive:root" } },
    connectionId: "project:4f1c2a8e-0000-4000-8000-000000000001", status: "available", limitations: [],
  }] }),
  storageRoots: async () => ({ roots: [{ id: "visual-cloud", name: "Northstar cloud files", kind: "s3", writable: true }] }),
  // SharePoint and Google Drive paths carry item IDs; people see only the folder names.
  storageChildren: async (_workspaceId, _root, path) => ({ entries: [
    ...(path.split("/").length < 3 ? [{ name: path ? "Board minutes" : "Matters", path: [path, path ? "~lw~Ym9hcmQ~Board minutes" : "~lw~bWF0dGVycw~Matters"].filter(Boolean).join("/"), kind: "folder" as const, modifiedAt: null }] : []),
    { name: "Cloud review.md", path: [path, "Cloud review.md"].filter(Boolean).join("/"), kind: "file" as const, size: 4820, modifiedAt: null },
  ] }),
  checkoutStorageFile: async () => ({ localPath: ".legalwork/storage/Cloud review.md", contentType: "text/markdown", version: "1", size: 4820, updatedAt: now, writable: true, localWritable: true }),
  legalMemoryTreeRoots: async () => ({ roots: [{ source_id: "visual-drive", display_name: "Northstar shared drive", kind: "gdrive", project_id: null, status: "ready", files: memoryFiles.length }] }),
  legalMemoryTreeChildren: async (_workspaceId, payload) => ({
    source_id: payload.source_id, path: payload.path ?? "", folders: [], files: memoryFiles,
    pagination: { total: memoryFiles.length, offset: 0, limit: 200, returned: memoryFiles.length, has_more: false },
  }),
  legalMemoryTreeSearch: async (_workspaceId, payload) => ({ files: memoryFiles.filter((file) => file.name.toLowerCase().includes(payload.query.toLowerCase())) }),
  legalMemoryOpen: async (_workspaceId, payload) => {
    if (!payload.document_id.endsWith(".md")) throw new Error("Open review-notes.md to inspect the preview document.");
    return { ok: true, path: payload.document_id, bytes: reply.length, mimeType: "text/markdown" };
  },
};

function SessionPreview() {
  useEffect(() => {
    if (!assistantPreview || !previewParams.has("unread")) return;
    useSessionInboxStore.persist.setOptions({ name: "legalwork.preview.sessionInbox" });
    useSessionInboxStore.setState({ entries: {}, trackingStartedAt: 0, readAt: {}, openSessionId: null, openWorkspaceId: null });
    useSessionInboxStore.getState().receive([{ workspaceId: workspace.id, sessionId: welcomeId, updatedAt: Date.now(), assistantAt: 0,
      automation: { runId: "briefing-preview", at: Date.now(), pinRunId: null } }]);
  }, []);
  const [announcementOpen, setAnnouncementOpen] = useState(previewParams.has("assistant-upgrade"));
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const [selectedModel, setSelectedModel] = useState(model);
  const [modelVariant, setModelVariant] = useState<string | null>("balanced");
  const [assistantProfile, setAssistantProfile] = useState<AssistantProfile>(previewParams.has("messenger") ? { name: "Johann", icon: "cat" } : DEFAULT_ASSISTANT_PROFILE);
  const [onboarding, setOnboarding] = useState<AssistantOnboardingState | undefined>(assistantPreview && previewParams.has("onboarding") ? {
    needed: true, greetingUnread: true, step: "name", sessionId: null, name: null, icon: "flower",
  } : undefined);
  // Repaint on language change, the way AppRoot does in the real app.
  useLocale();
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(window.location.hash.includes("view=workspace") ? null : subagentApprovals || subagentTabs || previewParams.has("sent-by") || previewParams.has("activity") || previewParams.has("tool-failures") ? "visual-review" : chatErrorCase ? "visual-errors" : limitParam ? "visual-limit" : emptyChatId ?? welcomeId);
  const [activeWorkspace, setActiveWorkspace] = useState(workspace);
  const location = useLocation();
  const navigate = useNavigate();
  const projectPage = projectViewFromPath(location.pathname);
  useEffect(() => {
    const id = /^\/workspace\/[^/]+\/session\/([^/]+)$/.exec(location.pathname)?.[1];
    if (id && snapshots.has(id)) setSelectedSessionId(id);
  }, [location.pathname]);
  const [revision, setRevision] = useState(0);
  const [projectOrder, setProjectOrder] = useState([workspace.id, otherWorkspace.id]);
  const [showWorkflows, setShowWorkflows] = useState(new URLSearchParams(window.location.search).has("workflows"));
  useEffect(() => {
    const projectRoute = location.pathname.match(/^\/(?:workspace|wikis)\/([^/]+)/);
    const routedWorkspace = projectRoute && fixtureWorkspaces.find(item => item.id === decodeURIComponent(projectRoute[1]));
    if (routedWorkspace) setActiveWorkspace(routedWorkspace);
    if (location.pathname.startsWith("/wikis/")) { setSelectedSessionId(null); setShowHome(false); setShowWorkflows(false); return; }
    if (location.pathname === "/home") { setShowHome(true); setShowWorkflows(false); return; }
    const route = location.pathname.match(/^\/workspace\/[^/]+\/session(?:\/([^/]+))?$/);
    if (projectPage) { setShowHome(false); setShowWorkflows(false); }
    if (!route) return;
    setSelectedSessionId(route[1] ? decodeURIComponent(route[1]) : null);
    setShowWorkflows(false); setShowHome(false);
  }, [location.pathname, location.search, location.key]);
  const [showHome, setShowHome] = useState(previewParams.has("home"));
  const [homeProject, setHomeProject] = useState<string | null>(workspace.id);
  const pendingHome = useRef<PendingHomeMessage>({ sessionId: null, uploads: new Map() });
  const failHome = useRef(previewParams.has("home-fail"));
  const homeComposer = {
    disabled: false, providerConnectedCount: 1, onConnect: previewNotice,
    selectedModel: model, modelLocked: true, onModelChange: () => {},
    modelVariant: null, modelVariantLabel: "Standard", modelBehaviorOptions: [], onModelVariantChange: () => {},
    onSend: async (text: string, attachments: HomeDraftAttachment[], onCreated?: (sessionId: string) => void) => {
      const destination = showHome ? homeProject || workspace.id : activeWorkspace.id;
      const files = attachments.flatMap(({ source }) => source instanceof File ? [source] : []);
      const references = attachments.flatMap(({ source }) => source instanceof File ? [] : [source]);
      const delay = () => new Promise<void>((resolve) => window.setTimeout(resolve, Number(previewParams.get("home-delay") ?? 1_500)));
      const id = await submitHomeMessage({
        workspaceId: destination, text, files, references, attachments, pending: pendingHome.current,
        client: fixtureClient, referenceClient: fixtureClient,
        createSession: async () => { await delay(); return { id: showHome ? "visual-home-chat" : `visual-new-${crypto.randomUUID()}` }; },
        sendPrompt: async (id, prompt) => {
          await delay();
          if (failHome.current) { failHome.current = false; throw new Error("Simulated connection failure. Please try again."); }
          const item = snapshot(id, text.slice(0, 44) || "File review", prompt);
          const owner = fixtureWorkspaces.find(item => item.id === destination) ?? workspace;
          saveSnapshot({ ...item, session: { ...item.session, directory: owner.path } });
        },
      });
      pendingHome.current = { sessionId: null, uploads: new Map() };
      onCreated?.(id);
      if (!showHome) navigate(workspaceSessionRoute(destination, id));
      setSelectedSessionId(id);
      setShowHome(false);
    },
  };
  const groups: WorkspaceSessionGroup[] = [
    { workspace, status: "ready", sessions: assistantPreview || firstProject ? [] : Array.from(snapshots.values()).map((item) => item.session).filter(session => session.directory !== otherWorkspace.path) },
    { workspace: otherWorkspace, status: "ready", sessions: Array.from(snapshots.values()).map(item => item.session).filter(session => session.directory === otherWorkspace.path) },
  ];
  const newTask = (projectId = activeWorkspace.id) => {
    const id = `visual-new-${crypto.randomUUID()}`;
    registerEmptySession(id);
    queryClient.setQueryData(transcriptKey(projectId, id), []);
    const created = snapshot(id, "New task");
    const owner = projectId === workspace.id ? workspace : otherWorkspace;
    saveSnapshot({ ...created, session: { ...created.session, directory: owner.path } });
    navigate(`/workspace/${projectId}/session/${id}`);
    setSelectedSessionId(id);
    setRevision((value) => value + 1);
    return id;
  };
  const failSend = useRef(previewParams.has("send-fail"));
  const sendDraft = async (draft: ComposerDraft, sessionId: string, options?: { queue?: { id: string } }) => {
    const delay = Number(previewParams.get("send-delay"));
    if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
    if (failSend.current) { failSend.current = false; throw new Error("Simulated interrupted send. Your draft is still available."); }
    const previous = snapshots.get(sessionId);
    const next = snapshot(sessionId, draft.resolvedText.slice(0, 44) || "Sample review", draft.resolvedText, previewParams.has("messenger") ? "I've checked. Your next steps are ready." : reply, options?.queue ? `msg_${options.queue.id.replaceAll("-", "")}` : undefined);
    next.session.directory = previous?.session.directory ?? activeWorkspace.path;
    const sentAt = Date.now();
    for (const message of next.messages) {
      message.info.time.created = sentAt + (message.info.role === "assistant" ? 1 : 0);
      if (message.info.role === "assistant") message.info.time.completed = sentAt + 3400;
    }
    if (previewParams.has("messenger")) {
      const publish = (item: LegalworkSessionSnapshot) => { saveSnapshot(item); setRevision(value => value + 1); };
      const history = previous?.messages ?? [];
      publish({ ...next, status: { type: "busy" }, messages: [...history, next.messages[0]] });
      window.setTimeout(() => publish({ ...next, status: { type: "busy" }, messages: [...history, ...next.messages.map(message => message.info.role === "assistant" ? {
        ...message, info: { ...message.info, time: { created: Date.now() }, finish: undefined },
        parts: message.parts.map(part => part.type === "text" ? { ...part, time: { start: Date.now() } } : part),
      } : message)] }), 1500);
      window.setTimeout(() => publish({ ...next, messages: [...history, ...next.messages] }), 3400);
      return;
    }
    saveSnapshot({ ...next, messages: [...(previous?.messages ?? []), ...next.messages] });
    setRevision((value) => value + 1);
  };
  const openDashboardPreview = (mode: "new" | "edit" | "conflict" | "wiki") => {
    const callId = crypto.randomUUID();
    const id = viewGenerationId(fixtureClient.baseUrl, welcomeId, callId);
    const current = explorerViews.get(explorerDashboard.id)!;
    const generation: ViewGeneration = {
      serverUrl: fixtureClient.baseUrl, workspaceId: workspace.id, sessionId: welcomeId, toolCallId: callId,
      title: "Matter overview", program: current.program, status: "preview",
      preview: { status: "preview", owner: mode === "wiki" ? { kind: "wiki", id: "visual-wiki" } : current.owner,
        input: { ...viewInput(current), title: mode === "new" ? "New matter dashboard" : current.title },
        ...(mode === "edit" || mode === "conflict" ? { target: { viewId: current.id, baseRevision: mode === "conflict" ? "outdated" : current.revision } } : {}),
      },
    };
    useViewGenerationStore.getState().update(id, generation);
    requestPanelTab(viewDraftTab(id, generation), { kind: "workspace", workspaceId: workspace.id });
  };

  return (
    <div className="flex h-dvh flex-col" data-preview-revision={revision}>
      <AssistantUpgradeModal open={previewParams.has("assistant-upgrade") && announcementOpen} onDismiss={() => setAnnouncementOpen(false)} onUpgrade={() => { window.location.href = "session-preview.html?assistant&messenger&assistant-plans&plans=new&lang=" + (previewParams.get("lang") ?? "en"); }} />
      {platform === "windows" && <>
        {captionHeight === 64 && <style>{"html.legalwork-electron.legalwork-platform-windows .lw-window-frame { --lw-window-bar-height: 64px; }"}</style>}
        <div data-preview-caption-controls aria-hidden style={{ height: captionHeight }} className="fixed right-0 top-0 z-[2147483647] flex w-[138px] items-center justify-around bg-background text-foreground"><span>−</span><span>□</span><span>×</span></div>
      </>}

      <div className="shrink-0 border-b border-border bg-muted/40 px-4 py-1.5 text-center text-[11px] text-muted-foreground">
        Interactive visual preview · Sample data and simulated replies · No connected services
        {previewParams.has("activity") && <span className="ml-4 inline-flex gap-3">
          {["Thinking", "Run tool", "Review results", "Next tool", "Complete"].map((label, step) => <button key={label} className="underline" onClick={() => window.dispatchEvent(new CustomEvent("legalwork-preview-activity", { detail: step }))}>{label}</button>)}
        </span>}
        {subagentTabs && <button className="ml-3" onClick={() => {
          const item = snapshots.get("visual-drafting");
          if (item) saveSnapshot({ ...item, status: { type: "idle" } });
        }}>Finish sample subagent</button>}
        {dashboardExplorer && <span className="ml-3 inline-flex gap-3">
          <button onClick={() => openDashboardPreview("new")}>New dashboard preview</button>
          <button onClick={() => openDashboardPreview("edit")}>Updated preview</button>
          <button onClick={() => openDashboardPreview("conflict")}>Conflicting preview</button>
          <button onClick={() => openDashboardPreview("wiki")}>Wiki preview</button>
        </span>}
        {previewParams.has("unified") && <span className="ml-3 inline-flex gap-3">
          <button onClick={() => requestPanelTab({ id: `review:${previewReview.id}`, type: "review", reviewId: previewReview.id, label: previewReview.name })}>Open sample review</button>
          <button onClick={() => requestPanelTab({ id: "task:visual-task", type: "task", taskId: "visual-task", label: "Review supplier notice" })}>Open sample task</button>
          <button onClick={() => setShowWorkflows(true)}>Open workflow library</button>
          <WorkspaceWindowButton workspaceId={workspace.id} openWindow={async (_id, _tab, mode) => { toast.success(mode === "empty" ? "Preview: empty workspace window" : "Preview: copied workspace window"); }} />
          <button onClick={() => {
            usePanelTabStore.getState().openTab(workspacePanelKey(otherWorkspace.id), projectFileTab({ projectId: workspace.id, workspaceId: workspace.id, path: "Annual report.pdf", name: "Annual report.pdf" }));
            navigate(`/workspace/${otherWorkspace.id}/session?view=workspace`);
          }}>Open cross-project PDF</button>
        </span>}
      </div>
      <div className="min-h-0 flex-1">
        <SessionPage
          projectsPage={location.pathname === "/projects"}
          projectPage={projectPage}
          renderProjectComposer={onCreated => <AppHome inProject projectId={activeWorkspace.id} {...homeComposer}
            onSend={(text, attachments) => homeComposer.onSend(text, attachments, onCreated)} />}
          projectTasksView={(embedded, inWorkspace) => <TasksPane embedded={embedded} client={fixtureClient} workspaceId={activeWorkspace.id} projectId={activeWorkspace.id} detailMode={inWorkspace ? "panel" : "inline"} onOpenInProject={(_projectId, task) => { usePanelTabStore.getState().openTab(workspacePanelKey(activeWorkspace.id), { id: `task:${task.id}`, type: "task", taskId: task.id, label: task.title }); navigate(`/workspace/${activeWorkspace.id}/session?view=workspace`); }} baseUrl={fixtureClient.baseUrl} token="visual-fixture" workspaces={[workspace, otherWorkspace]} defaultModel={model} onOpenSession={(_workspaceId, id) => setSelectedSessionId(id)} />}
          projectCalendarView={<CalendarView client={fixtureClient} workspaceId={activeWorkspace.id} projectId={activeWorkspace.id} projectName={activeWorkspace.name} />}
          homePage={showHome}
          workflowLibraryView={<WorkflowsPreview active={showWorkflows} workspaceId={activeWorkspace.id} reviewClient={fixtureClient} />}
          selectEmbeddedWorkspace={timekeepingPreview ? keepPreviewWorkspace : undefined}
          mainView={timekeepingPreview ? <div className="flex h-full min-h-0 flex-col">
            <TimeWorkspacePanels visible scope="visual-timekeeping" entries={<p>Sample time entries</p>} timeline={() => <p>Sample workday</p>}
              chat={visible => <TimeWorkspaceChat client={fixtureClient} date={assistantToday} visible={visible}
                identity={{ profileId: "visual-timekeeping", user: "local", scope: "local", principal: "" }} />} />
          </div> : showHome ? <AppHome
            workspaces={[workspace, otherWorkspace]} projectId={homeProject}
            onProjectChange={(id) => { setHomeProject(id); pendingHome.current = { sessionId: null, uploads: new Map() }; }} onCreateProject={previewNotice}
            {...homeComposer}
          /> : showWorkflows ? <WorkflowsPreview reviewClient={fixtureClient} /> : undefined}
          selectedSessionId={selectedSessionId} selectedWorkspaceId={activeWorkspace.id} selectedWorkspaceDisplay={{ ...activeWorkspace, displayName: activeWorkspace.displayName ?? activeWorkspace.name }}
          selectedWorkspaceRoot={activeWorkspace.path} runtimeWorkspaceId={activeWorkspace.id} workspaces={fixtureWorkspaces}
          wikiWorkspace={activeWorkspace.id === wikiWorkspace.id ? fixtureWiki : undefined}
          wiki={dashboardExplorer ? { client: fixtureClient, serverUrl: fixtureClient.baseUrl, workspaceId: activeWorkspace.id, workspaces: fixtureWorkspaces, selectedWikiId: fixtureWiki.id, onOpenWiki: wiki => navigate(`/wikis/${wiki.workspaceId}`), onOpenWikiSession: async () => { previewNotice(); } } : undefined}
          clientConnected legalworkServerClient={fixtureClient} environmentClient={fixtureClient}
          legalworkServerToken="visual-fixture" opencodeBaseUrl="https://legalwork-preview.invalid/opencode"
          developerMode={false} headerStatus="Ready" busyHint={null} startupPhase="ready" providerConnectedIds={[model.providerID]}
          onOpenSettings={previewNotice} onStartProjectRecording={previewNotice} todos={[]} sessionLoadingById={() => false}
          onCreateProjectSession={() => { newTask(); }}
          onArchiveSession={(id, archived) => {
            const item = snapshots.get(id);
            if (item) saveSnapshot({ ...item, session: { ...item.session, time: { ...item.session.time, archived: archived ? Date.now() : undefined } } });
            setRevision(value => value + 1);
          }}
          onOpenInteractionSession={setSelectedSessionId}
          onRenameSession={(id, title) => {
            const item = snapshots.get(id);
            if (item) saveSnapshot({ ...item, session: { ...item.session, title } });
            setRevision((value) => value + 1);
          }}
          sidebar={{
            assistantGreetingUnread: onboarding?.greetingUnread,
            assistantProfile, onSaveAssistantProfile: async profile => setAssistantProfile(profile),
            assistantWorkspaceId: assistantPreview ? workspace.id : undefined,
            assistantDay: assistantPreview ? { sessionId: welcomeId, date: assistantToday } : undefined,
            onOpenAssistant: assistantPreview ? () => { setOnboarding(state => state && { ...state, greetingUnread: false }); setSelectedSessionId(welcomeId); useSessionInboxStore.getState().open(welcomeId, workspace.id); } : undefined, assistantActive: assistantPreview && selectedSessionId === welcomeId,
            workspaceSessionGroups: activeWorkspace.id === wikiWorkspace.id ? [{ workspace: wikiWorkspace, status: "ready", sessions: [] }] : projectOrder.flatMap(id => groups.filter(group => group.workspace.id === id)), onReorderWorkspaces: setProjectOrder, selectedWorkspaceId: activeWorkspace.id, selectedSessionId, developerMode: false,
            sessionStatusById: statusStatesById, connectingWorkspaceId: null, workspaceConnectionStateById: {}, newChatDisabled: false,
            sidebarHydratedFromCache: true, startupPhase: "ready", onSelectWorkspace: id => {
              setActiveWorkspace(id === workspace.id ? workspace : otherWorkspace);
              setSelectedSessionId(id === workspace.id ? welcomeId : null); setShowWorkflows(false);
            },
            onOpenSession: (workspaceId, id) => { setActiveWorkspace(workspaceId === workspace.id ? workspace : otherWorkspace); setShowWorkflows(false); setSelectedSessionId(id); navigate(workspaceSessionRoute(workspaceId, id)); }, onCreateChatInWorkspace: newTask,
            onOpenRenameWorkspace: previewNotice, onRevealWorkspace: previewNotice, onForgetWorkspace: previewNotice,
            onOpenCreateWorkspace: previewNotice, onCreateChatInNewWorkspace: previewNotice,
            onShowProjects: () => { setShowHome(false); setShowWorkflows(false); navigate("/projects"); },
            onShowChats: () => { setShowHome(true); setShowWorkflows(false); }, onShowEvals: previewNotice, onShowWorkflows: () => { setShowHome(false); setShowWorkflows(true); navigate("/workflows"); }, onShowExtensions: previewNotice, onShowRecorder: previewNotice,
            activeNav: showWorkflows ? "workflows" : activeWorkspace.id === wikiWorkspace.id ? "wikis" : null,
          }}
          surface={{
            assistantOnboarding: onboarding ? {
              state: onboarding,
              onName: async name => { setAssistantProfile({ name, icon: "flower" }); setOnboarding({ ...onboarding, greetingUnread: false, name, step: "avatar", sessionId: welcomeId }); },
              onIcon: async icon => { setAssistantProfile({ name: onboarding.name, icon }); setOnboarding({ ...onboarding, icon, needed: false, step: "complete" }); },
            } : undefined,
            assistantDate: assistantPreview && selectedSessionId === welcomeId ? assistantToday : undefined,
            workspaceRoot: activeWorkspace.path, developerMode: false, modelLabel: model.providerID === "eigenwelt" ? "LegalWork AI" : "ChatGPT", onModelClick: previewNotice,
            onChooseAiPlan: async plan => {
              if (!subscriptionPreview) { previewNotice(); return; }
              await new Promise<void>(resolve => window.setTimeout(resolve, 1_500));
              const updated = usageLimitFixture(plan, true, model.providerID);
              if (updated.entitlements.account) updated.entitlements.account.orgRole = "org:admin";
              limitFixture.entitlements = updated.entitlements;
              limitFixture.usage = updated.usage;
              queryClient.setQueryData(eigenweltEntitlementsQueryKey(), updated.entitlements);
            },
            modelPickerOpen, modelSelectorLocked: !modelSettingsPreview && !chatErrorCase && !previewParams.has("composer-layout") && !previewParams.has("review-checks"), selectedModel, onModelPickerOpenChange: setModelPickerOpen,
            onModelChange: next => { setSelectedModel(next); setModelPickerOpen(false); },
            onSendDraft: sendDraft, onDraftChange: () => {}, attachmentsEnabled: timekeepingPreview, attachmentsDisabledReason: timekeepingPreview ? null : "Use the connected app to upload files.",
            modelVariantLabel: "Standard", modelVariant, onModelVariantChange: setModelVariant,
            modelBehaviorOptions: modelSettingsPreview ? [{ value: "balanced", label: "Balanced" }, { value: "light", label: "Light" }] : previewParams.has("composer-layout") ? [{ value: null, label: "Reasoning effort", isDefault: true }, { value: "high", label: "High" }] : [],
            agentLabel: "Assistant", selectedAgent: null,
            listAgents: async () => [], onSelectAgent: () => {}, listCommands: async () => [],
            recentFiles: files.map((file) => file.path), searchFiles: async (query) => files.filter((file) => file.name.toLowerCase().includes(query.toLowerCase())).map((file) => file.path),
            isRemoteWorkspace: false, isSandboxWorkspace: false, providerConnectedCount: 1,
          }}
        />
      </div>
    </div>
  );
}

const root = document.getElementById("root");
if (!root) throw new Error("Preview root element not found");
const previewRoot = createRoot(root);
if (import.meta.hot) import.meta.hot.dispose(() => previewRoot.unmount());
previewRoot.render(
  <QueryClientProvider client={queryClient}>
    <MotionConfig reducedMotion="user">
      <TooltipProvider>
        <LocalProvider>
          <ShellConfigProvider>
            <ReloadCoordinatorProvider>
              <WorkspaceProvider client={null} selectedWorkspaceRoot={workspace.path} workspaces={fixtureWorkspaces.map(item => ({ ...item, displayNameResolved: item.displayName ?? item.name }))} baseUrl="https://legalwork-preview.invalid" token="visual-fixture" opencodeBaseUrl="https://legalwork-preview.invalid/opencode" onOpenSession={previewNotice}>
                <PreviewRouter initialEntries={[window.location.hash.slice(1) || (firstProject ? workspaceSessionRoute(workspace.id, welcomeId) : "/")]}>
                  <LegalworkControlProvider>
                    <ProjectFileImportContext value={async (_projectId, imported, folder) => { await previewCopyDelay(); return { files: await Promise.all(imported.map(async file => {
                      const path = folder ? `${folder}/${file.name}` : file.name;
                      if (files.some(entry => entry.path === path)) return { name: file.name, path, status: "already_here" };
                      files = [...files, { name: file.name, path, kind: "file", size: file.size }];
                      localStorage.setItem(`legalwork:synthetic-file:${path}`, JSON.stringify({ content: await file.text(), updatedAt: Date.now() }));
                      return { name: file.name, path, status: "copied" };
                    })) }; }}>
                      <FirstProjectContext.Provider value={firstProject ? { workspaceId: workspace.id, sessionId: welcomeId, project: firstProject } : null}>
                        <SessionPreview />
                      </FirstProjectContext.Provider>
                    </ProjectFileImportContext>
                    <PlansPreview />
                    <Toaster /><DocumentDiscardDialog />
                  </LegalworkControlProvider>
                </PreviewRouter>
              </WorkspaceProvider>
            </ReloadCoordinatorProvider>
          </ShellConfigProvider>
        </LocalProvider>
      </TooltipProvider>
    </MotionConfig>
  </QueryClientProvider>,
);
