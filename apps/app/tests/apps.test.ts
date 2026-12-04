import { describe, expect, test } from "bun:test";
import type { StateStorage } from "zustand/middleware";
import { BackOfficeRecordSchema, defaultBackOfficeModel, z } from "@legalwork/types/back-office";
import { appUrl, type AppBridgeResponse, type AppContext, type AppMountReport, type AppObject, type AppPermissions } from "@legalwork/types/apps";

import { createLegalworkServerClient, LegalworkServerError, LegalworkTransportError } from "../src/app/lib/legalwork-server";
import { appLinkDestination, parseAppLink } from "../src/lib/app-link";
import { appBridgeError, appScopeError, createAppBridge } from "../src/react-app/domains/apps/app-bridge";
import { appDataNeeds } from "../src/react-app/domains/apps/app-data";
import { appIconMask } from "../src/react-app/domains/apps/app-icon";
import { createAppMount, type AppMountPhase } from "../src/react-app/domains/apps/app-mount";
import { appRailKey, isAppRailKey, railAppId } from "../src/react-app/domains/apps/app-rail";
import { appPanelTab, createPanelTabStore, workspacePanelKey } from "../src/react-app/domains/session/panel/panel-tab-store";
import { appPageId, sessionMainPage } from "../src/react-app/shell/workspace-routes";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const permissions: AppPermissions = { backOffice: { read: ["matters"], write: ["courtDeadlines"] } };
const app = { id: "deadline-tracker", permissions };
const record = BackOfficeRecordSchema.parse({
  id: crypto.randomUUID(), objectId: "courtDeadlines", values: { name: "Statement of defence", due: "2027-01-22" },
  revision: 2, schemaRevision: 2, ownerId: "local", createdAt: "2026-12-04T10:00:00.000Z", updatedAt: "2026-12-04T10:05:00.000Z", archivedAt: null,
});

describe("rail keys", () => {
  test("an app's rail key round-trips and is told apart from built-in keys", () => {
    expect(appRailKey("deadline-tracker")).toBe("app:deadline-tracker");
    expect(isAppRailKey("app:deadline-tracker")).toBe(true);
    expect(railAppId(appRailKey("deadline-tracker"))).toBe("deadline-tracker");
    for (const key of ["navWikis", "app:", "apps", "navHome"]) expect(isAppRailKey(key)).toBe(false);
  });
});

describe("app icon", () => {
  test("SVG text only ever travels percent-encoded inside one quoted data URL", () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M4 4h16v16H4z"/></svg>"); background: url("https://example.com/x`;
    const mask = appIconMask(svg);
    const inner = /^url\("data:image\/svg\+xml;utf8,([^"\\\s]*)"\)$/.exec(mask)?.[1];
    expect(inner).toBeDefined();
    expect(decodeURIComponent(inner ?? "")).toBe(svg);
    expect(mask.slice(5, -2)).not.toMatch(/["\\<>\s]/);
  });
});

describe("routes", () => {
  test("links in answers open the library and an app's page, and nothing else", () => {
    expect(parseAppLink("legalwork://app/apps")).toBe("/apps");
    expect(parseAppLink(appUrl("deadline-tracker"))).toBe("/apps/deadline-tracker");
    expect(appLinkDestination(appUrl("court-deadlines-2"), "/workspace/matter-1/session/chat-2")).toBe("/apps/court-deadlines-2");
    for (const href of [
      "legalwork://app/apps/Deadline-Tracker", "legalwork://app/apps/../settings", "legalwork://app/apps/%2e%2e", "legalwork://app/apps/a",
      "legalwork://app/apps/deadline-tracker/delete", "legalwork://app/apps/deadline-tracker?remove=1", "legalwork://app/apps/deadline-tracker#x",
    ]) expect(parseAppLink(href)).toBeNull();
  });

  test("the library and an app's page are main pages of their own", () => {
    expect(sessionMainPage("/apps")).toBe("apps");
    expect(sessionMainPage("/apps/deadline-tracker")).toBe("apps");
    expect(appPageId("/apps")).toBeNull();
    expect(appPageId("/apps/deadline-tracker")).toBe("deadline-tracker");
    expect(appPageId("/apps/deadline-tracker/")).toBe("deadline-tracker");
    expect(appPageId("/apps/deadline-tracker/more")).toBeNull();
    expect(sessionMainPage("/appsx")).toBeNull();
  });
});

describe("bridge scope", () => {
  test("reading takes read or write; writing takes write; refusals name the app.json key", () => {
    expect(appScopeError(app, "read", "matters")).toBeNull();
    expect(appScopeError(app, "read", "courtDeadlines")).toBeNull();
    expect(appScopeError(app, "write", "courtDeadlines")).toBeNull();
    const write = appScopeError(app, "write", "matters");
    expect(write?.code).toBe("scope");
    expect(write?.message).toContain("permissions.backOffice.write");
    const read = appScopeError(app, "read", "clients");
    expect(read?.code).toBe("scope");
    expect(read?.message).toContain("permissions.backOffice.read");
    expect(read?.message).toContain("deadline-tracker");
  });
});

describe("bridge error mapping", () => {
  const server = (status: number, code: string, message = "Server says no.", details?: unknown) => appBridgeError(new LegalworkServerError(status, code, message, details));

  test("a field conflict carries the current record and the fields; other conflicts carry none", () => {
    expect(server(409, "back_office_field_conflict", "Two edits changed the same field.", { record, fields: ["due"] }))
      .toEqual({ code: "conflict", message: "Two edits changed the same field.", details: { record, fields: ["due"] } });
    expect(server(409, "back_office_field_conflict", "Two edits changed the same field.", { fields: "due" }))
      .toEqual({ code: "conflict", message: "Two edits changed the same field." });
    expect(server(409, "back_office_conflict")).toEqual({ code: "conflict", message: "Server says no." });
  });

  test("statuses map to the contract's codes and keep the server's message", () => {
    expect(server(403, "back_office_forbidden")).toEqual({ code: "forbidden", message: "Server says no." });
    expect(server(401, "unauthorized").code).toBe("forbidden");
    expect(server(404, "back_office_record")).toEqual({ code: "not_found", message: "Server says no." });
    expect(server(400, "back_office_value", "Name is required.")).toEqual({ code: "invalid", message: "Name is required." });
    expect(server(500, "internal").code).toBe("unknown");
  });

  test("an unreachable, busy or switching Back Office is unavailable, not the app's fault", () => {
    for (const [status, code] of [[503, "x"], [502, "x"], [504, "x"], [429, "x"], [409, "back_office_directory_changed"], [409, "back_office_account_changed"]] as const)
      expect(server(status, code).code).toBe("unavailable");
    expect(appBridgeError(new LegalworkTransportError(new Error("connect ECONNREFUSED"))).code).toBe("unavailable");
  });

  test("bad parameters are the app's; anything else is unknown", () => {
    const parsed = z.strictObject({ objectId: z.string() }).safeParse({ objectId: 1 });
    expect(parsed.success).toBe(false);
    if (!parsed.success) expect(appBridgeError(parsed.error).code).toBe("bad_request");
    expect(appBridgeError(new Error("boom"))).toEqual({ code: "unknown", message: "boom" });
  });
});

describe("bridge requests", () => {
  // A real client of a server that is not there: anything that reaches the network fails as unavailable.
  const client = createLegalworkServerClient({ baseUrl: "http://127.0.0.1:9" });
  const context: AppContext = { app: { id: app.id, name: "Deadline tracker", version: "1.0.0" }, surface: "page", project: null, theme: "light", locale: "en", mode: "live" };
  const bridge = (mode: AppContext["mode"]) => {
    const shown: string[] = [];
    const handle = createAppBridge({
      client, app, mode, context: () => ({ ...context, mode }),
      toast: (message, tone) => shown.push(`toast:${tone}:${message}`),
      openRecord: (objectId, id) => shown.push(`open:${objectId}:${id}`),
      onSaved: () => shown.push("saved"),
    });
    return { handle, shown };
  };
  const errorCode = (response: AppBridgeResponse | null) => response && !response.ok ? response.error.code : null;

  test("only well-formed requests are answered; malformed ones with an id get bad_request", async () => {
    const { handle } = bridge("live");
    expect(await handle("hello")).toBeNull();
    expect(await handle({ lw: 1, method: "db.list", params: {} })).toBeNull();
    expect(await handle({ lw: 2, id: 1, method: "db.list", params: {} })).toBeNull();
    expect(errorCode(await handle({ lw: 1, id: 1, method: "fs.read", params: {} }))).toBe("bad_request");
    expect(errorCode(await handle({ lw: 1, id: 2, method: "db.list", params: { objectId: "matters", where: {} } }))).toBe("bad_request");
    expect(errorCode(await handle({ lw: 1, id: 3, method: "db.get", params: { objectId: "matters", id: "not-a-uuid" } }))).toBe("bad_request");
    expect(await handle({ lw: 1, id: 4, method: "context.get", params: {} })).toEqual({ lw: 1, id: 4, ok: true, result: context });
  });

  test("scope is checked before anything reaches Back Office", async () => {
    const { handle, shown } = bridge("live");
    expect(errorCode(await handle({ lw: 1, id: 1, method: "db.list", params: { objectId: "clients" } }))).toBe("scope");
    expect(errorCode(await handle({ lw: 1, id: 2, method: "db.get", params: { objectId: "clients", id: crypto.randomUUID() } }))).toBe("scope");
    expect(errorCode(await handle({ lw: 1, id: 3, method: "db.save", params: { objectId: "matters", id: crypto.randomUUID(), revision: 1, values: {} } }))).toBe("scope");
    expect(shown).toEqual([]);
  });

  test("an unreachable server answers unavailable", async () => {
    const { handle, shown } = bridge("live");
    expect(errorCode(await handle({ lw: 1, id: 1, method: "db.list", params: { objectId: "matters" } }))).toBe("unavailable");
    expect(errorCode(await handle({ lw: 1, id: 2, method: "db.schema", params: {} }))).toBe("unavailable");
    expect(errorCode(await handle({ lw: 1, id: 3, method: "db.save", params: { objectId: "courtDeadlines", id: crypto.randomUUID(), create: true, revision: 0, values: { name: "x" } } }))).toBe("unavailable");
    expect(shown).toEqual([]);
  });

  test("a check mount writes nothing and shows nothing", async () => {
    const { handle, shown } = bridge("check");
    expect(errorCode(await handle({ lw: 1, id: 1, method: "db.save", params: { objectId: "courtDeadlines", id: crypto.randomUUID(), create: true, revision: 0, values: { name: "x" } } }))).toBe("dry_run");
    expect(await handle({ lw: 1, id: 2, method: "ui.toast", params: { message: "Saved" } })).toEqual({ lw: 1, id: 2, ok: true, result: null });
    expect(await handle({ lw: 1, id: 3, method: "ui.openRecord", params: { objectId: "matters", id: record.id } })).toEqual({ lw: 1, id: 3, ok: true, result: null });
    expect(shown).toEqual([]);
  });

  test("a live mount shows toasts and opens records", async () => {
    const { handle, shown } = bridge("live");
    await handle({ lw: 1, id: 1, method: "ui.toast", params: { message: "Saved", tone: "success" } });
    await handle({ lw: 1, id: 2, method: "ui.toast", params: { message: "Plain" } });
    await handle({ lw: 1, id: 3, method: "ui.openRecord", params: { objectId: "matters", id: record.id } });
    expect(shown).toEqual(["toast:success:Saved", "toast:neutral:Plain", `open:matters:${record.id}`]);
  });
});

describe("mount reports", () => {
  const digest = "a".repeat(64);
  const mount = (mode: AppMountReport["mode"], attached = () => true) => {
    const reports: Pick<AppMountReport, "ok" | "issues">[] = [];
    const phases: AppMountPhase[] = [];
    let settled = 0;
    const handle = createAppMount({
      mode, attached, timeoutMs: 60, burstMs: 10, settleMs: 30,
      send: async (result) => { reports.push(result); return { digest, mode, ...result }; },
      onPhase: (phase) => phases.push(phase),
      onSettled: () => { settled++; },
    });
    return { handle, reports, phases, settled: () => settled };
  };
  const issue = { severity: "error", code: "app_render", message: "x is undefined", file: "src/App.tsx", line: 3 } as const;

  test("a live mount that comes up reports once, at once", async () => {
    const live = mount("live");
    live.handle.ready();
    live.handle.ready();
    await sleep(80);
    expect(live.reports).toEqual([{ ok: true, issues: [] }]);
    expect(live.phases).toEqual(["ready"]);
    expect(live.settled()).toBe(1);
    live.handle.dispose();
  });

  test("no start within the time limit fails with app_timeout, but not while the frame is detached", async () => {
    const late = mount("live");
    await sleep(90);
    expect(late.phases).toEqual(["failed"]);
    expect(late.reports).toHaveLength(1);
    expect(late.reports[0]?.ok).toBe(false);
    expect(late.reports[0]?.issues.map((item) => item.code)).toEqual(["app_timeout"]);
    late.handle.dispose();

    let attached = false;
    const background = mount("live", () => attached);
    await sleep(90);
    expect(background.reports).toEqual([]);
    attached = true;
    background.handle.ready();
    await sleep(20);
    expect(background.reports).toEqual([{ ok: true, issues: [] }]);
    background.handle.dispose();
  });

  test("errors before the first render fail the mount; repeats are counted, not listed", async () => {
    const broken = mount("live");
    broken.handle.issue(issue);
    broken.handle.issue(issue);
    expect(broken.phases.at(-1)).toBe("failed");
    await sleep(30);
    expect(broken.reports).toEqual([{ ok: false, issues: [{ ...issue, count: 2 }] }]);
    broken.handle.dispose();
  });

  test("a check mount waits after coming up, so an error right after the first render is in its one report", async () => {
    const check = mount("check");
    check.handle.ready();
    await sleep(5);
    check.handle.issue(issue);
    await sleep(60);
    expect(check.reports).toEqual([{ ok: false, issues: [issue] }]);
    expect(check.settled()).toBe(1);
    check.handle.dispose();
  });

  test("what a frame reported in its last moment still goes out; nothing after it", async () => {
    const closing = mount("live");
    closing.handle.ready();
    await sleep(5);
    closing.handle.issue({ ...issue, severity: "warning" });
    closing.handle.dispose();
    closing.handle.issue(issue);
    await sleep(30);
    expect(closing.reports).toEqual([{ ok: true, issues: [] }, { ok: true, issues: [{ ...issue, severity: "warning" }] }]);
  });
});

describe("data an app needs", () => {
  const declared: AppObject[] = [
    { id: "courtDeadlines", label: "Court deadline", plural: "Court deadlines", description: "", icon: "database", fields: [
      { id: "name", label: "Name", type: "text", required: true, multiple: false, options: [] },
      { id: "due", label: "Due on", type: "date", required: false, multiple: false, options: [] },
      { id: "matter", label: "Matter", type: "relation", target: "matters", required: false, multiple: false, options: [] },
    ] },
    { id: "matters", label: "Matter", plural: "Matters", description: "", icon: "database", fields: [
      { id: "courtRef", label: "Court reference", type: "text", required: true, multiple: false, options: [] },
      { id: "status", label: "Status", type: "select", required: false, multiple: false, options: ["Intake", "Appeal pending"] },
    ] },
  ];

  test("lists new objects, new fields and new choices by the names a member sees", () => {
    const needs = appDataNeeds(defaultBackOfficeModel(), declared);
    expect(needs.missing).toBe(true);
    expect(needs.conflicts).toEqual([]);
    expect(needs.objects).toEqual([{ label: "Court deadlines", fields: ["Name", "Due on", "Matter"] }]);
    expect(needs.fields).toEqual([{ object: "Matters", fields: ["Court reference"] }]);
    expect(needs.options).toEqual([{ object: "Matters", field: "Status", options: ["Appeal pending"] }]);
  });

  test("a field the firm has with another type is a conflict, and a model that has everything needs nothing", () => {
    const model = defaultBackOfficeModel();
    const clash = appDataNeeds(model, [{ ...declared[1]!, fields: [{ id: "status", label: "Status", type: "text", required: false, multiple: false, options: [] }] }]);
    expect(clash.conflicts.map((item) => item.code)).toEqual(["data_field_mismatch"]);
    const present = appDataNeeds(model, [{ ...declared[1]!, fields: [{ id: "status", label: "Status", type: "select", required: false, multiple: false, options: ["Intake"] }] }]);
    expect(present).toEqual({ objects: [], fields: [], options: [], conflicts: [], missing: false });
  });
});

describe("project tab", () => {
  const memoryStorage = (): StateStorage => {
    const memory = new Map<string, string>();
    return { getItem: (key) => memory.get(key) ?? null, setItem: (key, value) => { memory.set(key, value); }, removeItem: (key) => { memory.delete(key); } };
  };

  test("one tab per app, named by the app, kept across a restart", async () => {
    const storage = memoryStorage();
    const panels = createPanelTabStore(() => storage);
    const scope = workspacePanelKey("project-1");
    panels.getState().openTab(scope, appPanelTab("deadline-tracker", "Deadline tracker"));
    panels.getState().updateTabLabel(scope, "app:deadline-tracker", "Deadlines · Müller");
    panels.getState().openTab(scope, appPanelTab("deadline-tracker", "Deadline tracker"));
    const named = { id: "app:deadline-tracker", type: "app", appId: "deadline-tracker", label: "Deadlines · Müller" };
    expect(panels.getState().sessions[scope]?.tabs.filter((tab) => tab.type === "app")).toEqual([named]);

    const restarted = createPanelTabStore(() => storage);
    await restarted.persist.rehydrate();
    expect(restarted.getState().sessions[scope]?.tabs.filter((tab) => tab.type === "app")).toEqual([named]);
  });

  test("a stored app tab without an app is dropped", () => {
    const panels = createPanelTabStore(memoryStorage);
    const restored = panels.getState().readLayout({
      tabs: [{ id: "app:a", type: "app", appId: "a", label: "A" }, { id: "app:b", type: "app", label: "B" }],
      panes: [{ id: "main", tabIds: ["app:a", "app:b"], activeTabId: "app:b" }],
      tree: { type: "pane", id: "main" }, sizes: {}, focusedPaneId: "main", activeTabId: null, sideTabIds: [], sideActiveTabId: null,
    });
    expect(restored?.tabs).toEqual([appPanelTab("a", "A")]);
  });
});

describe("Back Office history names the app a change came through", () => {
  test("by its installed name, else by its ID; agents and members stay as they are", async () => {
    const { historyAppName } = await import("../src/react-app/domains/back-office/history-panel");
    expect(historyAppName("app:deadline-tracker", new Map([["deadline-tracker", "Court deadlines"]]))).toBe("Court deadlines");
    expect(historyAppName("app:deadline-tracker")).toBe("Deadline tracker");
    expect(historyAppName("back-office")).toBeNull();
    expect(historyAppName(null)).toBeNull();
  });
});

describe("previews open beside the chat", () => {
  test("a new or changed preview shows once; what was there when the project opened stays closed", async () => {
    const { previewsToShow } = await import("../src/react-app/domains/apps/app-tab");
    const first = { id: "deadline-tracker", digest: "a".repeat(64) };
    const changed = { id: "deadline-tracker", digest: "b".repeat(64) };
    const other = { id: "intake-form", digest: "c".repeat(64) };
    // Nothing noted yet: the project was just opened.
    expect(previewsToShow(null, [first])).toEqual([]);
    expect(previewsToShow(new Set(["deadline-tracker:" + first.digest]), [first])).toEqual([]);
    expect(previewsToShow(new Set(["deadline-tracker:" + first.digest]), [changed, other])).toEqual([changed, other]);
    expect(previewsToShow(new Set(), [first])).toEqual([first]);
  });
});
