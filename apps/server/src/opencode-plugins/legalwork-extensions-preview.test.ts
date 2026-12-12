import { z } from "zod";
import { CORE_OPENCODE_FILES } from "../core-skills.js";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { LegalWorkExtensionsPreview as NativeExtensions } from "./legalwork-extensions-preview.js";
import { nativePluginTools, nativeToolBefore, nativeTestInvocation } from "./native-plugin-test-support.js";
import type { OpenCodeContext } from "./office-plugin-shared.js";
const plugins: Array<Awaited<ReturnType<typeof nativePluginTools>>> = [];
async function LegalWorkExtensionsPreview(context: OpenCodeContext = {}) {
  const plugin = await nativePluginTools(NativeExtensions, context);
  plugins.push(plugin);
  return plugin;
}
function inputSchema(input: unknown) { return z.fromJSONSchema(z.record(z.string(), z.unknown()).parse(input)); }
/** Document rules load with the legalwork-documents skill; the fixed system text carries none of them. */
const DOCUMENTS_SKILL = CORE_OPENCODE_FILES.find(file => file.path === ".opencode/skills/legalwork-documents/SKILL.md")?.content ?? "";

async function fixedSystem(plugin: Awaited<ReturnType<typeof LegalWorkExtensionsPreview>>, sessionID = "ses_test") {
  const system: Array<{ type: "text"; text: string }> = [];
  const event = { sessionID, agent: "legalwork", system };
  await plugin.runtime.hook("session", "context", event);
  return event.system.map(part => part.text).join("\n");
}
import { ALL_PROJECTS_TASK_AGENT, PROJECT_TASK_AGENT } from "../scheduled-tasks/access.js";

const roots: string[] = [];
let originalFetch: typeof globalThis.fetch | null = null;
let previousDiscovery: string | undefined;

afterEach(async () => {
  for (const plugin of plugins.splice(0)) await plugin.close();
  if (originalFetch) globalThis.fetch = originalFetch;
  originalFetch = null;
  if (previousDiscovery === undefined) delete process.env.LEGALWORK_UI_CONTROL_DISCOVERY;
  else process.env.LEGALWORK_UI_CONTROL_DISCOVERY = previousDiscovery;
  while (roots.length) await rm(roots.pop()!, { recursive: true, force: true });
});

/** Point the plugin at a fake UI bridge that serves one snapshot payload. */
async function withBridge(snapshot: unknown, execute?: (body: unknown, signal?: AbortSignal | null) => unknown | Promise<unknown>) {
  const root = await mkdtemp(join(tmpdir(), "legalwork-ui-bridge-"));
  roots.push(root);
  const discovery = join(root, "legalwork-ui-control.json");
  await writeFile(discovery, JSON.stringify({ baseUrl: "http://ui.test", token: "t" }), "utf8");
  previousDiscovery = process.env.LEGALWORK_UI_CONTROL_DISCOVERY;
  process.env.LEGALWORK_UI_CONTROL_DISCOVERY = discovery;

  originalFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const url = input instanceof Request ? input.url : input.toString();
      if (url.endsWith("/assistant")) return Response.json({ workspace: null });
      if (url.endsWith("/snapshot")) return Response.json(snapshot);
      if (url.endsWith("/execute")) {
        const raw: unknown = typeof init?.body === "string" ? JSON.parse(init.body) : null;
        const { requestId, deadline, ...body } = z.object({ requestId: z.uuid(), deadline: z.number() }).passthrough().parse(raw);
        expect(deadline).toBeGreaterThan(Date.now());
        expect(requestId).toBeTruthy();
        if (body?.actionId === "documents.list") return Response.json({ ok: true, result: snapshot });
        if (execute) return Response.json(await execute(body, init?.signal));
      }
      return new Response("Not found", { status: 404 });
    },
    { preconnect: originalFetch.preconnect },
  );
}

/** What the model sees for a session: the fixed system text and the reminder on a new user message. */
async function modelContext(plugin: Awaited<ReturnType<typeof LegalWorkExtensionsPreview>>, sessionID: string) {
  const system = await fixedSystem(plugin, sessionID);
  const event = { sessionID, messageID: "msg_test", prompt: { text: "" } };
  await plugin.runtime.hook("session", "prompt", event);
  return { system, reminder: event.prompt.text.trim() };
}

describe("extension action arguments", () => {
  test("rejects misplaced or unknown arguments before contacting the server", async () => {
    const plugin = await LegalWorkExtensionsPreview();
    const tool = plugin.tool.legalwork_extension_call;
    const email = { to: ["recipient@example.com"], subject: "Review", body: "Please review." };
    const call = { extensionId: "outlook", action: "create_draft" };
    for (const invalid of [{ ...call, input: email }, { ...call, args: email, input: email }, { ...call, args: email, subject: "misplaced" }]) {
      expect(inputSchema(tool.input).safeParse(invalid).success).toBe(false);
      await expect(tool.execute(invalid)).rejects.toThrow();
    }
    expect(inputSchema(tool.input).safeParse({ ...call, args: email }).success).toBe(true);
    expect(inputSchema(tool.input).safeParse({ extensionId: "outlook", action: "status", args: {} }).success).toBe(true);
  });

  test("forwards exact draft fields and search filters under args", async () => {
    const saved = new Map(["LEGALWORK_SERVER_URL", "LEGALWORK_SERVER_TOKEN"].map(key => [key, process.env[key]]));
    process.env.LEGALWORK_SERVER_URL = "http://extensions.test";
    process.env.LEGALWORK_SERVER_TOKEN = "test";
    const requests: unknown[] = [];
    originalFetch = globalThis.fetch;
    globalThis.fetch = Object.assign(async (_input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      requests.push(JSON.parse(String(init?.body)));
      return Response.json({ ok: true });
    }, { preconnect: originalFetch.preconnect });
    try {
      const plugin = await LegalWorkExtensionsPreview();
      const context = { sessionID: "ses_draft", directory: "/Users/lawyer/Matter" };
      const email = { connectionId: "outlook-account", to: ["recipient@example.com"], subject: "Review", body: "Please review." };
      await plugin.tool.legalwork_extension_call.execute({ extensionId: "outlook", action: "create_draft", args: email }, context);
      await plugin.tool.legalwork_extension_call.execute({ extensionId: "outlook", action: "list_messages", args: { query: "Chris", maxResults: 10 } }, context);
      expect(requests).toMatchObject([
        { extensionId: "outlook", action: "create_draft", args: email, context: { sessionId: "ses_draft", directory: context.directory } },
        { extensionId: "outlook", action: "list_messages", args: { query: "Chris", maxResults: 10 } },
      ]);
    } finally {
      for (const [key, value] of saved) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    }
  });
});

describe("legalwork_ui_snapshot session identity", () => {
  test("scheduled agents cannot read or navigate the active UI even with saved tool approval", async () => {
    let executions = 0;
    await withBridge({ ok: true }, () => { executions++; return { ok: true }; });
    const plugin = await LegalWorkExtensionsPreview();
    for (const agent of [PROJECT_TASK_AGENT, ALL_PROJECTS_TASK_AGENT]) {
      const context = { agent, sessionID: "scheduled" };
      await expect(plugin.tool.legalwork_ui_snapshot.execute({}, context)).rejects.toThrow("cannot control");
      await expect(plugin.tool.legalwork_ui_list_actions.execute({}, context)).rejects.toThrow("cannot control");
      await expect(plugin.tool.legalwork_ui_execute_action.execute({ actionId: "session.open", args: { sessionId: "other" } }, context)).rejects.toThrow("cannot control");
    }
    expect(executions).toBe(0);
    await plugin.tool.legalwork_ui_execute_action.execute({ actionId: "settings.panel.open" }, { agent: "legalwork" });
    expect(executions).toBe(1);
  });
  // Regression: asked "give me the session id of this convo", the agent found
  // no tool carrying it, navigated to the session view, and read an id out of
  // the resulting route — a DIFFERENT session than the one it was running in —
  // then stated it as fact. The engine had the real id in the tool context all
  // along, so the snapshot now carries it.
  test("reports the running session id, not the id in the route", async () => {
    await withBridge({
      ok: true,
      route: "/workspace/ws_84ca3ac552ab/session/ses_someOtherSessionOnScreen",
      status: "ready",
    });

    const plugin = await LegalWorkExtensionsPreview();
    const raw = await plugin.tool.legalwork_ui_snapshot.execute(
      {},
      { sessionID: "ses_theRunningSession", agent: "legalwork", directory: "/Users/lawyer/Matter" },
    );
    const parsed = JSON.parse(raw) as {
      route: string;
      session: { id: string; agent: string; directory: string };
    };

    expect(parsed.session.id).toBe("ses_theRunningSession");
    expect(parsed.session.agent).toBe("legalwork");
    expect(parsed.session.directory).toBe("/Users/lawyer/Matter");
    // The route still reflects the screen, and must stay distinguishable from
    // the running session — that difference is the whole point.
    expect(parsed.route).toContain("ses_someOtherSessionOnScreen");
    expect(parsed.session.id).not.toBe("ses_someOtherSessionOnScreen");
  });

  test("still carries session identity when the bridge reports an error", async () => {
    await withBridge({ ok: false, error: "LegalWork UI bridge not available." });

    const plugin = await LegalWorkExtensionsPreview();
    const raw = await plugin.tool.legalwork_ui_snapshot.execute({}, { sessionID: "ses_abc" });
    const parsed = JSON.parse(raw) as { ok: boolean; session: { id: string } };

    expect(parsed.ok).toBe(false);
    expect(parsed.session.id).toBe("ses_abc");
  });

  test("the tool description sends the agent to session.id rather than the route", async () => {
    const plugin = await LegalWorkExtensionsPreview();
    expect(plugin.tool.legalwork_ui_snapshot.description).toContain("session.id");
    expect(plugin.tool.legalwork_ui_snapshot.description).toContain("never from `route`");
  });
});

describe("in-app Word document routing", () => {
  const activeDocumentSnapshot = {
    ok: true,
    route: "/workspace/ws_matter/session/ses_open",
    activeSurface: {
      id: "ses_open:file:compensation-memo.docx",
      kind: "document",
      format: "docx",
      sessionId: "ses_open",
      workspaceId: "ws_matter",
      name: "compensation-memo.docx",
      path: "compensation-memo.docx",
      editable: true,
      agentEditsTracked: true,
    },
    actions: [],
  };

  test("reports the active document and live tracked-edit route to the matching session", async () => {
    await withBridge(activeDocumentSnapshot);
    const plugin = await LegalWorkExtensionsPreview();

    const { system, reminder } = await modelContext(plugin, "ses_open");

    expect(reminder).toStartWith('<system-reminder topic="sidebar">');
    expect(reminder).toContain("compensation-memo.docx");
    expect(reminder).toContain("inapp_docx_suggest_change");
    expect(reminder).toContain("never reuse identity or handles from earlier turns");
    expect(reminder).toContain("targetSearch");
    expect(reminder).toContain("inapp_docx_reject_changes");
    expect(reminder).toContain("save automatically");
    expect(reminder).toContain("Do not search LegalMemory merely");
    // The open document never enters the system prompt.
    expect(system).not.toContain("compensation-memo.docx");
  });

  test("does not claim a document open in a different session", async () => {
    await withBridge(activeDocumentSnapshot);
    const plugin = await LegalWorkExtensionsPreview();

    expect((await modelContext(plugin, "ses_other")).reminder).not.toContain("The active right-hand document");
  });

  test("keeps the system prompt identical while files open and close", async () => {
    let snapshot: unknown = { ok: true, openFiles: [] };
    await withBridge(null);
    // Serve whatever the sidebar currently shows.
    globalThis.fetch = Object.assign(async () => Response.json({ ok: true, result: snapshot }), { preconnect: globalThis.fetch.preconnect });
    const plugin = await LegalWorkExtensionsPreview();

    const before = await modelContext(plugin, "ses_open");
    expect(before.reminder).toBe("");

    // The agent opens a document mid-run: the next tool result reports it.
    snapshot = activeDocumentSnapshot;
    const opened = { ...nativeTestInvocation("ses_open"), tool: "fixture", status: "completed", result: { content: "opened" } };
    await plugin.runtime.hook("tool", "execute.after", opened);
    expect(JSON.stringify(opened.result.content)).toContain("compensation-memo.docx");
    const unchanged = { ...nativeTestInvocation("ses_open"), tool: "fixture", status: "completed", result: { content: "read" } };
    await plugin.runtime.hook("tool", "execute.after", unchanged);
    expect(unchanged.result.content).toBe("read");
    plugin.runtime.histories.get("ses_open")?.push({ type: "assistant", id: "msg_tool", content: [{ type: "tool", name: "fixture", state: { status: "completed", ...opened.result } }] });

    // The user closes it between turns: the next message says so once.
    snapshot = { ok: true, openFiles: [] };
    const after = await modelContext(plugin, "ses_open");
    expect(after.reminder).toContain("No files are open in this session's sidebar any more");
    expect(after.system).toBe(before.system);

    // A bridge that cannot be reached is not a change.
    snapshot = { ok: false, error: "UI bridge unreachable" };
    expect((await modelContext(plugin, "ses_open")).reminder).toBe("");
  });

  test("allows reads of documents open in the editor", async () => {
    await withBridge(activeDocumentSnapshot);
    const plugin = await LegalWorkExtensionsPreview();

    await expect(nativeToolBefore(plugin.runtime, "bash", { command: 'node docx-agent.mjs inspect "compensation-memo.docx"' }, "ses_open")).resolves.toBeUndefined();
  });

  test("leaves shell write coordination to the execution service", async () => {
    await withBridge({
      ...activeDocumentSnapshot,
      activeSurface: { ...activeDocumentSnapshot.activeSurface, format: "xlsx", name: "Data.xlsx", path: "Data.xlsx" },
      protectedSurfaces: [activeDocumentSnapshot.activeSurface],
    });
    const plugin = await LegalWorkExtensionsPreview();
    await expect(nativeToolBefore(plugin.runtime, "legalwork_shell", { command: 'python format.py "compensation-memo.docx"', write: true }, "ses_open")).resolves.toBeUndefined();
    await nativeToolBefore(plugin.runtime, "legalwork_shell", { command: 'python inspect.py "compensation-memo.docx"', write: false }, "ses_open");
  });

  test("Word file handoff addresses the exact path and reports save failure", async () => {
    let request: unknown;
    await withBridge(activeDocumentSnapshot, body => {
      request = body;
      return { ok: true, result: { ok: false, saved: false, error: "Save failed" } };
    });
    const plugin = await LegalWorkExtensionsPreview();
    const path = "compensation-memo.docx";
    const result = JSON.parse(await plugin.tool.inapp_docx_prepare_file_edit.execute({ path }, { sessionID: "ses_open" }));
    expect(request).toEqual({ actionId: "document.agent_tool", args: { sessionId: "ses_open", path, toolName: "prepare_file_edit", args: { path } } });
    expect(result.result).toEqual({ ok: false, saved: false, error: "Save failed" });
    expect((await modelContext(plugin, "ses_open")).reminder).toContain("inapp_docx_prepare_file_edit");
  });

  test("routes in-app document tools to the matching session-scoped editor action", async () => {
    let request: unknown;
    await withBridge(activeDocumentSnapshot, (body) => {
      request = body;
      return {
        ok: true,
        actionId: "document.agent_tool",
        result: { ok: true, data: "[P1] Compensation", saved: false },
      };
    });
    const plugin = await LegalWorkExtensionsPreview();

    const raw = await plugin.tool.inapp_docx_read_document.execute(
      { fromIndex: 0, toIndex: 5 },
      { sessionID: "ses_open" },
    );

    expect(request).toEqual({
      actionId: "document.agent_tool",
      args: {
        sessionId: "ses_open",
        toolName: "read_document",
        args: { fromIndex: 0, toIndex: 5 },
      },
    });
    expect(JSON.parse(raw)).toMatchObject({ ok: true, result: { data: "[P1] Compensation" } });
  });

  test("routes clean template fills and native replies to the originating chat", async () => {
    const requests: unknown[] = [];
    await withBridge(activeDocumentSnapshot, body => {
      requests.push(body);
      return { ok: true, result: { ok: true, saved: true } };
    });
    const plugin = await LegalWorkExtensionsPreview();
    const fill = { paraId: "p1", placeholder: "[DATE]", value: "11 October 2026" };
    const reply = { commentId: 2, text: "Agreed." };
    await plugin.tool.inapp_docx_fill_template.execute(fill, { sessionID: "ses_open" });
    await plugin.tool.inapp_docx_reply_comment.execute(reply, { sessionID: "ses_open" });
    expect(requests).toEqual([
      { actionId: "document.agent_tool", args: { sessionId: "ses_open", toolName: "fill_template", args: fill } },
      { actionId: "document.agent_tool", args: { sessionId: "ses_open", toolName: "reply_comment", args: reply } },
    ]);
    await expect(plugin.tool.inapp_docx_reply_comment.execute({ commentId: -1, text: "Agreed." }, { sessionID: "ses_open" })).rejects.toThrow();
    expect(requests).toHaveLength(2);
  });

  test("routes targeted tracked-change rejection to the live editor", async () => {
    let request: unknown;
    await withBridge(activeDocumentSnapshot, (body) => {
      request = body;
      return { ok: true, actionId: "document.agent_tool", result: { ok: true, saved: true } };
    });
    const plugin = await LegalWorkExtensionsPreview();

    await plugin.tool.inapp_docx_reject_changes.execute(
      { changeIds: [11, 12] },
      { sessionID: "ses_open" },
    );

    expect(request).toEqual({
      actionId: "document.agent_tool",
      args: {
        sessionId: "ses_open",
        toolName: "reject_changes",
        args: { changeIds: [11, 12] },
      },
    });
  });
});

describe("in-app Office sidebar routing", () => {
  const surface = { kind: "document", format: "xlsx", sessionId: "ses_office", name: "Budget.xlsx", path: "matter/Budget.xlsx", editable: true, agentEditsTracked: false };
  const snapshot = { activeSurface: surface, openFiles: [
    { sessionId: "ses_office", name: "Budget.xlsx", path: surface.path, active: true },
    { sessionId: "ses_office", name: "Review.pptx", path: "matter/Review.pptx", active: false },
    { sessionId: "ses_other", name: "Private.xlsx", path: "Private.xlsx", active: true },
  ] };
  test("reports all open files for this session and injects the live Excel route", async () => {
    await withBridge(snapshot);
    const plugin = await LegalWorkExtensionsPreview();
    const result = JSON.parse(await plugin.tool.inapp_documents_list.execute({}, { sessionID: "ses_office" }));
    expect(result.files).toHaveLength(2);
    expect(result.files[1].active).toBe(false);
    const { reminder } = await modelContext(plugin, "ses_office");
    expect(reminder).toContain("inapp_xlsx_write");
    expect(reminder).toContain("matter/Review.pptx");
    expect(reminder).not.toContain("Private.xlsx");
    expect(reminder).toContain("not tracked changes");
  });
  test("routes writes with exact file and engine session identity", async () => {
    let called: unknown;
    await withBridge(snapshot, (body) => { called = body; return { ok: true, result: { saved: true } }; });
    const plugin = await LegalWorkExtensionsPreview();
    const args = { path: surface.path, sheet: "Budget", range: "B4", values: [[18]] };
    await plugin.tool.inapp_xlsx_write.execute(args, { sessionID: "ses_office" });
    expect(called).toEqual({ actionId: "office.agent_tool", args: { sessionId: "ses_office", path: surface.path, format: "xlsx", toolName: "write", args } });
  });
  test("dispatches explicit targets without consulting the foreground editor", async () => {
    const calls: unknown[] = [];
    await withBridge({ ...snapshot, surfaces: [{ ...surface, path: "background.xlsx", sessionId: "background-task" }] }, body => { calls.push(body); return { ok: true }; });
    const plugin = await LegalWorkExtensionsPreview();
    await plugin.tool.inapp_xlsx_read.execute({ path: "background.xlsx" }, { sessionID: "background-task" });
    expect(calls).toEqual([{ actionId: "office.agent_tool", args: { sessionId: "background-task", path: "background.xlsx", format: "xlsx", toolName: "read", args: { path: "background.xlsx" } } }]);
    expect(JSON.parse(await plugin.tool.inapp_documents_list.execute({}, { sessionID: "" })).files).toEqual([]);
  });
  test("selects open tabs and retries save without repeating mutations", async () => {
    const calls: unknown[] = [];
    await withBridge(snapshot, (body) => { calls.push(body); return { ok: true }; });
    const plugin = await LegalWorkExtensionsPreview();
    await plugin.tool.inapp_documents_select.execute({ path: surface.path }, { sessionID: "ses_office" });
    await plugin.tool.inapp_office_save.execute({ path: surface.path }, { sessionID: "ses_office" });
    expect(calls).toEqual([
      { actionId: "documents.select_open", args: { sessionId: "ses_office", path: surface.path } },
      { actionId: "office.agent_tool", args: { sessionId: "ses_office", path: surface.path, format: "xlsx", toolName: "save", args: { path: surface.path } } },
    ]);
  });
  test("does not reject shell commands based on an open Office filename", async () => {
    await withBridge(snapshot);
    const plugin = await LegalWorkExtensionsPreview();
    await expect(nativeToolBefore(plugin.runtime, "legalwork_shell", { command: "rewrite matter/Budget.xlsx" }, "ses_office")).resolves.toBeUndefined();
    await nativeToolBefore(plugin.runtime, "bash", { command: "read other.xlsx" }, "ses_office");
    await nativeToolBefore(plugin.runtime, "legalwork_shell", { command: "inspect matter/Budget.xlsx", write: false }, "ses_office");
  });
  test("routes presentation replacements to the live editor", async () => {
    const pptx = { ...surface, format: "pptx", path: "Review.pptx" };
    let call: unknown;
    await withBridge({ activeSurface: pptx }, (body) => { call = body; return { ok: true }; });
    const plugin = await LegalWorkExtensionsPreview();
    const args = { path: pptx.path, slideIndex: 0, elementId: "title", search: "Draft", replaceWith: "Approved" };
    await plugin.tool.inapp_pptx_replace_text.execute(args, { sessionID: "ses_office" });
    expect(call).toEqual({ actionId: "office.agent_tool", args: { sessionId: "ses_office", path: pptx.path, format: "pptx", toolName: "replace_text", args } });
  });
});

test("live Office tool schemas are serializable for model tool calling", async () => {
  const plugin = await LegalWorkExtensionsPreview();
  for (const [name, tool] of Object.entries(plugin.tool)) {
    if (name.startsWith("inapp_")) expect(() => tool.input).not.toThrow();
  }
});

test("live Office schemas have no empty enum choices rejected by Vertex", async () => {
  const plugin = await LegalWorkExtensionsPreview();
  function checkEnums(value: unknown) {
    if (!value || typeof value !== "object") return;
    const choices = Reflect.get(value, "enum");
    if (Array.isArray(choices)) expect(choices).not.toContain("");
    Object.values(value).forEach(checkEnums);
  }
  for (const [name, tool] of Object.entries(plugin.tool)) {
    if (name.startsWith("inapp_")) checkEnums(tool.input);
  }
});

describe("in-app Markdown routing", () => {
  test("reads and edits the live draft with exact session/path routing", async () => {
    const surface = { kind: "document", format: "md", sessionId: "ses_md", name: "Brief.md", path: "matter/Brief.md", editable: true, agentEditsTracked: false };
    const calls: unknown[] = [];
    await withBridge({ activeSurface: surface }, (body) => { calls.push(body); return { ok: true }; });
    const plugin = await LegalWorkExtensionsPreview();
    expect((await modelContext(plugin, "ses_md")).reminder).toContain("inapp_md_replace_text");
    const args = { path: surface.path, search: "draft", replacement: "final" };
    await plugin.tool.inapp_md_replace_text.execute(args, { sessionID: "ses_md" });
    expect(calls).toEqual([{ actionId: "markdown.agent_tool", args: { sessionId: "ses_md", path: surface.path, format: "md", toolName: "replace_text", args } }]);

    expect(calls).toHaveLength(1);
  });
});

test("opens workspace and connected files in the engine session, then exposes live editing", async () => {
  const calls: unknown[] = [];
  await withBridge({}, (body) => { calls.push(body); return { ok: true, status: "opening" }; });
  const plugin = await LegalWorkExtensionsPreview();
  expect(JSON.parse(await plugin.tool.inapp_documents_open.execute({ path: "draft.md" }, { sessionID: "" })).ok).toBe(false);
  expect(calls).toEqual([]);
  await plugin.tool.inapp_documents_open.execute({ path: "draft.md" }, { sessionID: "ses_this" });
  await plugin.tool.inapp_documents_open.execute({ path: "Matter/draft.docx", connection_id: "team:s3" }, { sessionID: "ses_this" });
  await plugin.tool.inapp_documents_open.execute({ path: "Templates/Pitch.pptx", connection_id: "team:s3", copy_to: "Client pitch.pptx" }, { sessionID: "ses_this" });
  expect(calls).toEqual([
    { actionId: "documents.open", args: { sessionId: "ses_this", path: "draft.md" } },
    { actionId: "documents.open", args: { sessionId: "ses_this", path: "Matter/draft.docx", connectionId: "team:s3" } },
    { actionId: "documents.open", args: { sessionId: "ses_this", path: "Templates/Pitch.pptx", connectionId: "team:s3", copyTo: "Client pitch.pptx" } },
  ]);
  expect(await fixedSystem(plugin, "ses_this")).toBe("");
  const output = DOCUMENTS_SKILL;
  expect(output).toContain("inapp_documents_open");
  expect(output).toContain("inapp_md_*");
  expect(output).toContain("Source reading, extraction and wiki imports never require opening a viewer");
  expect(output).toContain("Document work is independent of the user's screen");
});

test("opens local documents when models send unused optional arguments", async () => {
  const calls: unknown[] = [];
  await withBridge({}, body => { calls.push(body); return { ok: true, status: "opening" }; });
  const plugin = await LegalWorkExtensionsPreview();
  const tool = plugin.tool.inapp_documents_open;
  const modelArgs = inputSchema(tool.input);
  // Captured GPT call: the unused fields were repeated as empty strings four
  // times, so opening the successfully created file never reached the UI.
  for (const args of [
    { path: "Neues-Dokument.docx", connection_id: "", copy_to: "", show: true },
    { path: "Neues-Dokument.docx", connection_id: null, copy_to: null, show: true },
    { path: "Neues-Dokument.docx", show: true },
  ]) {
    expect(modelArgs.safeParse(args).success).toBe(true);
    await tool.execute(args, { sessionID: "ses_this" });
  }
  expect(calls).toEqual(Array.from({ length: 3 }, () => ({
    actionId: "documents.open",
    args: { sessionId: "ses_this", path: "Neues-Dokument.docx", show: true },
  })));
  await tool.execute({ path: "Neues-Dokument.docx", show: null }, { sessionID: "ses_this" });
  expect(calls.at(-1)).toEqual({ actionId: "documents.open", args: { sessionId: "ses_this", path: "Neues-Dokument.docx" } });
});

test("document-open schemas retain required paths and optional argument limits", async () => {
  const calls: unknown[] = [];
  await withBridge({}, body => { calls.push(body); return { ok: true }; });
  const tool = (await LegalWorkExtensionsPreview()).tool.inapp_documents_open;
  for (const args of [
    {}, { path: "" }, { path: null }, { path: "x".repeat(4097) },
    { path: "Draft.docx", connection_id: 1 },
    { path: "Draft.docx", connection_id: "x".repeat(201) },
    { path: "Draft.docx", copy_to: "x".repeat(4097) },
    { path: "Draft.docx", show: "true" },
  ]) {
    expect(inputSchema(tool.input).safeParse(args).success).toBe(false);
    await expect(tool.execute(args, { sessionID: "ses_this" })).rejects.toThrow();
  }
  expect(calls).toEqual([]);
});

describe("PowerPoint visual feedback", () => {
  const snapshot = { activeSurface: { kind: "document", format: "pptx", sessionId: "ses_slides", name: "Deck.pptx", path: "Deck.pptx", editable: true } };
  test("adds and fills a slide through a named, session-scoped tool", async () => {
    const calls: unknown[] = [];
    await withBridge(snapshot, body => { calls.push(body); return { ok: true, result: { saved: true, data: { slideIndex: 0 } } }; });
    const plugin = await LegalWorkExtensionsPreview();
    const args = { path: "Deck.pptx", templateSlideIndex: 2, insertIndex: 0, replacements: [{ elementId: "title", text: "Introduction" }] };
    await plugin.tool.inapp_pptx_add_slide.execute(args, { sessionID: "ses_slides" });
    expect(calls).toEqual([{ actionId: "office.agent_tool", args: { sessionId: "ses_slides", path: "Deck.pptx", format: "pptx", toolName: "add_slide", args } }]);
    await plugin.tool.inapp_pptx_add_slide.execute(args, { sessionID: "other" });
    expect(calls).toHaveLength(1);
    expect(await fixedSystem(plugin, "ses_slides")).toBe("");
  const output = DOCUMENTS_SKILL;
    expect(output).toContain("inapp_pptx_add_slide");
    expect(output).toMatch(/do not [^\n.]*probe internal app bundles/i);
  });
  test("reads a complete read-only presentation in one session-scoped request", async () => {
    const calls: unknown[] = [];
    await withBridge({ activeSurface: { ...snapshot.activeSurface, editable: false } }, body => {
      calls.push(body);
      return { ok: true, result: { success: true, saved: false, data: { activeSlideIndex: 4, slideCount: 2, slides: [
        { slideIndex: 0, elements: [{ id: "title", text: "Introduction" }], notes: "Opening notes" },
        { slideIndex: 1, elements: [{ id: "body", text: "Conclusion" }], notes: "Closing notes" },
      ] } } };
    });
    const plugin = await LegalWorkExtensionsPreview();
    const result = await plugin.tool.inapp_pptx_read_presentation.execute({ path: "Deck.pptx" }, { sessionID: "ses_slides" });
    expect(calls).toEqual([{ actionId: "office.agent_tool", args: { sessionId: "ses_slides", path: "Deck.pptx", format: "pptx", toolName: "read_presentation", args: { path: "Deck.pptx" } } }]);
    if (typeof result !== "string") throw new Error("A read must not return image attachments");
    expect(JSON.parse(result).result.data.slides).toHaveLength(2);
    expect(await fixedSystem(plugin, "ses_slides")).toBe("");
  const instructions = DOCUMENTS_SKILL;
    expect(instructions).toContain("inapp_pptx_read_presentation");
    expect(instructions).toContain("Do not loop over slides just to read the deck");
    await plugin.tool.inapp_pptx_read_presentation.execute({ path: "Deck.pptx" }, { sessionID: "other-session" });
    await plugin.tool.inapp_pptx_read_presentation.execute({ path: "Other.pptx" }, { sessionID: "ses_slides" });
    expect(calls).toHaveLength(1);
  });
  test("only explicit previews send a slide image attachment", async () => {
    let request: unknown;
    await withBridge(snapshot, (body) => {
      request = body;
      return { ok: true, result: { ok: true, saved: true, data: { slideIndex: 2, layout: { warnings: [{ kind: "text_overlap", elementIds: ["title", "body"] }] }, preview: { available: true, width: 1280, height: 720, dataUrl: "data:image/png;base64,cHJldmlldw==" } } } };
    });
    const plugin = await LegalWorkExtensionsPreview();
    const result = await plugin.tool.inapp_pptx_preview.executeResult({ path: "Deck.pptx", slideIndex: 2 }, { sessionID: "ses_slides" });
    expect(request).toMatchObject({ actionId: "office.agent_tool", args: { toolName: "preview", args: { slideIndex: 2 } } });
    const edits = [
      await plugin.tool.inapp_pptx_read.execute({ path: "Deck.pptx", slideIndex: 2 }, { sessionID: "ses_slides" }),
      await plugin.tool.inapp_pptx_replace_text.execute({ path: "Deck.pptx", slideIndex: 2, elementId: "title", search: "Draft", replaceWith: "Final" }, { sessionID: "ses_slides" }),
      await plugin.tool.inapp_pptx_update_layout.execute({ path: "Deck.pptx", slideIndex: 2, elementId: "title", height: 120, fontSize: 28 }, { sessionID: "ses_slides" }),
    ];
    for (const edit of edits) {
      if (typeof edit !== "string") throw new Error("Routine calls must not return attachments");
      expect(edit).not.toContain("base64");
      expect(JSON.parse(edit)).toMatchObject({ result: { data: { layout: { warnings: [{ kind: "text_overlap" }] } } } });
      expect(JSON.parse(edit).result.data.preview).toBeUndefined();
    }
    expect(await fixedSystem(plugin, "ses_slides")).toBe("");
  const instructions = DOCUMENTS_SKILL;
    expect(instructions).toContain("Do not request a preview after every read or individual edit");
    expect(result.content).toContainEqual({ type: "file", mime: "image/png", uri: "data:image/png;base64,cHJldmlldw==", name: "slide-3.png" });
    const text = typeof result.content === "string" ? result.content : (result.content ?? []).flatMap(part => part.type === "text" ? [part.text] : []).join("\n");
    expect(text).not.toContain("base64");
    expect(JSON.parse(text)).toMatchObject({ result: { saved: true, data: { layout: { warnings: [{ kind: "text_overlap" }] }, preview: { attached: true, width: 1280 } } } });
    expect(result.output).toMatchObject({ result: { saved: true, data: { preview: { attached: true, width: 1280 } } } });
  });
  test("retains saved edits and reports unavailable preview honestly", async () => {
    await withBridge(snapshot, () => ({ ok: true, result: { ok: true, saved: true, data: { slideIndex: 0, preview: { available: false, error: "Canvas unavailable" } } } }));
    const plugin = await LegalWorkExtensionsPreview();
    const result = await plugin.tool.inapp_pptx_replace_text.execute({ path: "Deck.pptx", slideIndex: 0, elementId: "title", search: "Draft", replaceWith: "Final" }, { sessionID: "ses_slides" });
    expect(typeof result).toBe("string");
    if (typeof result !== "string") throw new Error("Unexpected attachment");
    expect(JSON.parse(result)).toMatchObject({ result: { saved: true, data: { preview: { available: false } } } });
    const wrongSession = await plugin.tool.inapp_pptx_preview.execute({ path: "Deck.pptx" }, { sessionID: "ses_other" });
    expect(typeof wrongSession === "string" && JSON.parse(wrongSession).ok).toBe(false);
  });
});

describe("project-scoped document controls", () => {
  test("both open chats see and read the project document, while other chats and pane ids cannot", async () => {
    const sessionIds = ["ses_left", "ses_right"];
    const surface = { kind: "document", format: "md", sessionId: "workspace:project-a", sessionIds, workspaceId: "project-a", name: "Brief.md", path: "Brief.md", editable: true, agentEditsTracked: false };
    const calls: unknown[] = [];
    await withBridge({ activeSurface: surface, openFiles: [{ ...surface, active: true }] }, body => { calls.push(body); return { ok: true }; });
    const plugin = await LegalWorkExtensionsPreview();
    for (const sessionID of sessionIds) {
      const result = JSON.parse(await plugin.tool.inapp_documents_list.execute({}, { sessionID }));
      expect(result.files).toEqual([{ name: "Brief.md", path: "Brief.md", active: true }]);
      expect(result.activeDocument?.path).toBe("Brief.md");
      expect(JSON.parse(await plugin.tool.inapp_md_read.execute({ path: "Brief.md" }, { sessionID })).ok).toBe(true);
    }
    for (const sessionID of ["ses_other_project", "workspace:project-a"]) {
      expect(JSON.parse(await plugin.tool.inapp_documents_list.execute({}, { sessionID }))).toEqual({ files: [], activeDocument: null });
      expect(JSON.parse(await plugin.tool.inapp_md_read.execute({ path: "Brief.md" }, { sessionID })).ok).toBe(false);
    }
    expect(calls).toHaveLength(2);
  });
  test("an explicitly empty chat scope does not fall back to a stale legacy session", async () => {
    const surface = { kind: "document", format: "docx", sessionId: "ses_old", sessionIds: [], name: "Brief.docx", path: "Brief.docx" };
    await withBridge({ activeSurface: surface, openFiles: [{ ...surface, active: true }] });
    const plugin = await LegalWorkExtensionsPreview();
    expect(JSON.parse(await plugin.tool.inapp_documents_list.execute({}, { sessionID: "ses_old" }))).toEqual({ files: [], activeDocument: null });
  });
});

describe("requested document navigation", () => {
  test("instructions require a user request without quote or confirmation fields", async () => {
    const plugin = await LegalWorkExtensionsPreview();
    expect(await fixedSystem(plugin)).toBe("");
  const output = DOCUMENTS_SKILL;
    expect(output).toContain("ONLY when the user explicitly asks");
    expect(Object.keys(z.object({properties:z.record(z.string(),z.unknown())}).parse(plugin.tool.inapp_documents_navigate.input).properties)).toEqual(["path", "target"]);
  });

  test("routes all four formats using this session and preserves read-only access", async () => {
    let currentFormat = "pdf";
    const calls: unknown[] = [];
    await withBridge({ activeSurface: { kind: "document", get format() { return currentFormat; }, sessionId: "pane", sessionIds: ["chat"], name: "File", path: "file", editable: false } }, body => { calls.push(body); return { ok: true }; });
    const plugin = await LegalWorkExtensionsPreview();
    for (const format of ["pdf", "docx", "pptx", "xlsx"]) {
      currentFormat = format;
      const target = format === "pptx" ? { kind: "slide", slide: 3 } : format === "xlsx" ? { kind: "cells", sheet: "Budget", range: "B20:D22" } : { kind: "page", page: 3 };
      expect(JSON.parse(await plugin.tool.inapp_documents_navigate.execute({ path: "file", target }, { sessionID: "chat" })).ok).toBe(true);
      expect(calls.at(-1)).toEqual({ actionId: "documents.navigate", args: { path: "file", target, sessionId: "chat" } });
    }
  });

  test("rejects a different session, stale path, wrong format, invalid destination and scheduled runs", async () => {
    let executions = 0;
    await withBridge({ activeSurface: { kind: "document", format: "pdf", sessionId: "chat", name: "File", path: "file.pdf" } }, () => { executions++; return { ok: true }; });
    const plugin = await LegalWorkExtensionsPreview();
    const args = { path: "file.pdf", target: { kind: "page", page: 2 } };
    for (const [request, context] of [[args, { sessionID: "other" }], [{ ...args, path: "other.pdf" }, { sessionID: "chat" }], [{ ...args, target: { kind: "slide", slide: 2 } }, { sessionID: "chat" }]] satisfies Array<[unknown, { sessionID: string }]>) {
      expect(JSON.parse(await plugin.tool.inapp_documents_navigate.execute(request, context)).ok).toBe(false);
    }
    for (const page of [0, -1, 1.5]) await expect(plugin.tool.inapp_documents_navigate.execute({ ...args, target: { kind: "page", page } }, { sessionID: "chat" })).rejects.toThrow();
    for (const agent of [PROJECT_TASK_AGENT, ALL_PROJECTS_TASK_AGENT]) await expect(plugin.tool.inapp_documents_navigate.execute(args, { sessionID: "chat", agent })).rejects.toThrow("cannot control");
    expect(executions).toBe(0);
  });
});

test("Markdown chunks are scoped to the originating task and a failed save is a tool error", async () => {
  const calls: unknown[] = [];
  let fail = false;
  await withBridge({}, body => { calls.push(body); return fail ? { ok: false, error: "File already exists" } : { ok: true, result: { saved: false } }; });
  const plugin = await LegalWorkExtensionsPreview();
  const args = { path: "Draft.md", content: "# Draft\n", append: false, complete: false };
  await plugin.tool.inapp_markdown_create.execute(args, { sessionID: "background-task" });
  expect(calls).toEqual([{ actionId: "markdown.create", args: { ...args, sessionId: "background-task" } }]);
  fail = true;
  await expect(plugin.tool.inapp_markdown_create.execute({ ...args, append: true, complete: true }, { sessionID: "background-task" })).rejects.toThrow("File already exists");
  await expect(plugin.tool.inapp_markdown_create.execute(args, { sessionID: "" })).rejects.toThrow("A task is required");
});


test("Word reads preserve whole-document defaults and accept optional ranges above 50 paragraphs", async () => {
  const requests: unknown[] = [];
  await withBridge({}, body => { requests.push(body); return { ok: true, result: { ok: true } }; });
  const plugin = await LegalWorkExtensionsPreview();
  for (const args of [{}, { view: "proposed", paraId: "CLAUSE" }, { fromIndex: 0, toIndex: 100 }, { fromIndex: 10, limit: 75 }]) {
    await plugin.tool.inapp_docx_read_document.execute(args, { sessionID: "ses_open" });
    expect(requests.at(-1)).toEqual({ actionId: "document.agent_tool", args: { sessionId: "ses_open", toolName: "read_document", args } });
  }
  expect(plugin.tool.inapp_docx_read_document.description).toContain("whole document by default");
  await expect(plugin.tool.inapp_docx_read_document.execute({ fromIndex: 2, toIndex: 1 }, { sessionID: "ses_open" })).rejects.toThrow("ordered paragraph range");
});

test("Word reads treat empty or null optional selectors as whole-document defaults", async () => {
  const requests: unknown[] = [];
  await withBridge({}, body => { requests.push(body); return { ok: true, result: { success: true } }; });
  const tool = (await LegalWorkExtensionsPreview()).tool.inapp_docx_read_document;
  const modelArgs = inputSchema(tool.input);
  const input = { path: "Draft.docx", view: "all", paraId: "", fromIndex: 0, toIndex: 10000, limit: 10000, includeStyles: false };
  expect(modelArgs.safeParse(input).success).toBe(true);
  await tool.execute(input, { sessionID: "ses_this" });
  expect(requests.at(-1)).toEqual({ actionId: "document.agent_tool", args: {
    sessionId: "ses_this", path: "Draft.docx", toolName: "read_document",
    args: { path: "Draft.docx", view: "all", fromIndex: 0, toIndex: 10000, limit: 10000, includeStyles: false },
  } });
  for (const args of [
    { path: null, view: null, paraId: null, fromIndex: null, toIndex: null, limit: null, includeStyles: null },
    { path: "", view: "", paraId: "" },
  ]) {
    expect(modelArgs.safeParse(args).success).toBe(true);
    await tool.execute(args, { sessionID: "ses_this" });
    expect(requests.at(-1)).toEqual({ actionId: "document.agent_tool", args: { sessionId: "ses_this", toolName: "read_document", args: {} } });
  }
  const focused = { path: "Draft.docx", paraId: "P1", view: "formatting", includeStyles: true };
  await tool.execute(focused, { sessionID: "ses_this" });
  expect(requests.at(-1)).toEqual({ actionId: "document.agent_tool", args: { sessionId: "ses_this", path: "Draft.docx", toolName: "read_document", args: focused } });
  const count = requests.length;
  for (const args of [{ limit: 0 }, { fromIndex: -1 }, { fromIndex: 0.5 }, { fromIndex: 2, toIndex: 1 }, { view: "invented" }]) {
    await expect(tool.execute(args, { sessionID: "ses_this" })).rejects.toThrow();
  }
  expect(requests).toHaveLength(count);
});

test("Word exposes focused tools and routes typed batches, controls and copy workflows", async () => {
  const requests: unknown[] = [];
  await withBridge({}, body => { requests.push(body); return { ok: true, result: { ok: true, saved: true } }; });
  const plugin = await LegalWorkExtensionsPreview();
  const names = Object.keys(plugin.tool).filter(name => name.startsWith("inapp_docx"));
  expect(names).toHaveLength(16); expect(names).toContain("inapp_docx_preview"); expect(names).not.toContain("inapp_docx");
  const identity = { documentId: "live-1", draftRevision: 2, path: "Contract.docx" };
  const edit = { ...identity, operations: [{ operation: "apply_formatting", paraId: "P1", marks: { bold: false, fontSize: 11 }, paragraph: { spaceAfter: 6 } }, { operation: "insert_cross_reference", paraId: "P2", targetParaId: "P3", kind: "number", search: "clause 3" }] };
  await plugin.tool.inapp_docx_edit.execute(edit, { sessionID: "ses_open" });
  await plugin.tool.inapp_docx_edit.execute({ ...identity, action: "save" }, { sessionID: "ses_open" });
  await plugin.tool.inapp_docx_fill_template.execute({ ...identity, tag: "ClientName", value: "Nordfeld GmbH" }, { sessionID: "ses_open" });
  await plugin.tool.inapp_docx_read_document.execute({ path: identity.path, view: "formatting", paraId: "P1", includeStyles: true }, { sessionID: "ses_open" });
  await plugin.tool.inapp_docx_compare_documents.execute({ ...identity, fileName: "Compared.docx", versions: [{ path: "Returned.docx", author: "Counsel" }] }, { sessionID: "ses_open" });
  await plugin.tool.inapp_docx_inspect_document.execute({ path: identity.path }, { sessionID: "ses_open" });
  await plugin.tool.inapp_docx_inspect_document.execute({ ...identity, fileName: "Outgoing.docx", categories: ["properties"] }, { sessionID: "ses_open" });
  expect(requests.map(body => body && typeof body === "object" ? Reflect.get(body, "args") : undefined)).toMatchObject([
    { sessionId: "ses_open", path: identity.path, toolName: "edit", args: edit },
    { sessionId: "ses_open", path: identity.path, toolName: "edit", args: { action: "save" } },
    { sessionId: "ses_open", path: identity.path, toolName: "fill_template", args: { tag: "ClientName" } },
    { sessionId: "ses_open", path: identity.path, toolName: "read_document", args: { view: "formatting" } },
    { sessionId: "ses_open", path: identity.path, toolName: "create_comparison_copy" },
    { sessionId: "ses_open", path: identity.path, toolName: "inspect_document" },
    { sessionId: "ses_open", path: identity.path, toolName: "create_clean_copy" },
  ]);
  const count = requests.length;
  await expect(plugin.tool.inapp_docx_edit.execute({ ...identity, operations: [{ operation: "set_bookmark" }] }, { sessionID: "ses_open" })).rejects.toThrow("Use create_bookmark (not set_bookmark)");
  await expect(plugin.tool.inapp_docx_edit.execute({ ...identity, action: "save", operations: edit.operations }, { sessionID: "ses_open" })).rejects.toThrow();
  await expect(plugin.tool.inapp_docx_compare_documents.execute({ ...identity, fileName: "x.docx", versions: [{ path: "../foreign.docx", author: "X" }] }, { sessionID: "ses_open" })).rejects.toThrow();
  await expect(plugin.tool.inapp_docx_fill_template.execute({ tag: "ClientName", value: "X" }, { sessionID: "ses_open" })).rejects.toThrow();
  expect(requests).toHaveLength(count);
  for (const name of ["inapp_docx_edit", "inapp_docx_compare_documents", "inapp_docx_inspect_document"]) {
    const method = Object.entries(plugin.tool).find(([key]) => key === name)?.[1];
    expect(method && JSON.stringify(method.input)).toContain("documentId");
  }
  const editSchema = JSON.stringify(plugin.tool.inapp_docx_edit.input);
  expect(editSchema).toContain('"enum":["create_bookmark"]');
  expect(editSchema).toContain('"enum":["insert_cross_reference"]');
  expect(editSchema).toContain('"targetSearch"');
});

test("Word visual inspection attaches a labeled live page without leaking base64 into text", async () => {
  let request: unknown;
  await withBridge({}, body => {
    request = body;
    return { ok: true, result: { ok: true, saved: false, data: { documentId: "draft", draftRevision: 3, page: 2, labels: [{ label: "main: BODY" }], preview: { available: true, width: 800, height: 1100, dataUrl: "data:image/png;base64,cHJldmlldw==" } } } };
  });
  const plugin = await LegalWorkExtensionsPreview();
  const result = await plugin.tool.inapp_docx_preview.executeResult({ path: "Letter.docx", page: 2 }, { sessionID: "ses_word" });
  expect(request).toMatchObject({ actionId: "document.agent_tool", args: { sessionId: "ses_word", path: "Letter.docx", toolName: "preview", args: { page: 2, annotate: true } } });
  expect(result.content).toContainEqual({ type: "file", mime: "image/png", uri: "data:image/png;base64,cHJldmlldw==", name: "docx-inspection-page-2.png" });
  expect(JSON.stringify(result.output)).not.toContain("cHJldmlldw==");
  expect(result.output).toMatchObject({ result: { data: { page: 2, preview: { attached: true } } } });
});

test("Word proposals carry fresh identity and explicit writing area through the bridge", async () => {
  const requests: unknown[] = [];
  await withBridge({}, body => { requests.push(body); return { ok: true }; });
  const plugin = await LegalWorkExtensionsPreview();
  await expect(plugin.tool.inapp_docx_suggest_change.execute({ path: "Letter.docx", paraId: "BOX", search: "", replaceWith: "Letter" }, { sessionID: "ses_word" })).rejects.toThrow();
  expect(requests).toHaveLength(0);
  await plugin.tool.inapp_docx_suggest_change.execute({ path: "Letter.docx", documentId: "draft", draftRevision: 4, paraId: "BOX", area: "textBox", search: "", replaceWith: "Requested box text" }, { sessionID: "ses_word" });
  expect(requests[0]).toMatchObject({ args: { toolName: "suggest_change", args: { documentId: "draft", draftRevision: 4, area: "textBox", paraId: "BOX" } } });
});

test("native cancellation reaches the UI bridge and never retries an uncertain mutation", async () => {
  let started: (() => void) | undefined;
  const delivery = new Promise<void>(resolve => { started = resolve; });
  const controller = new AbortController();
  let calls = 0;
  let observed: AbortSignal | null | undefined;
  await withBridge({}, (_body, signal) => {
    calls++;
    observed = signal;
    started?.();
    return new Promise((_resolve, reject) => {
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  });
  const plugin = await LegalWorkExtensionsPreview();
  const pending = plugin.tool.inapp_docx_fill_template.execute({ path: "Draft.docx", paraId: "P1", placeholder: "[DATE]", value: "Today" }, { sessionID: "ses_cancel", abort: controller.signal });
  await delivery;
  const reason = new Error("The user cancelled this edit");
  controller.abort(reason);
  await expect(pending).rejects.toBe(reason);
  expect(observed?.aborted).toBe(true);
  expect(calls).toBe(1);
  await expect(plugin.tool.inapp_docx_fill_template.execute({ path: "Draft.docx", paraId: "P1", placeholder: "[DATE]", value: "Today" }, { sessionID: "ses_cancel", abort: controller.signal })).rejects.toBe(reason);
  expect(calls).toBe(1);
});
