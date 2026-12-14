import { describe, expect, test } from "bun:test";
import type { StateStorage } from "zustand/middleware";
import { BackOfficeRecordSchema, defaultBackOfficeModel, z } from "@legalwork/types/back-office";
import { appUrl, type AppBridgeResponse, type AppContext, type AppMountReport, type AppObject, type AppPermissions } from "@legalwork/types/apps";

import { createLegalworkServerClient, LegalworkServerError, LegalworkTransportError } from "../src/app/lib/legalwork-server";
import { appLinkDestination, parseAppLink } from "../src/lib/app-link";
import { chatBesideApp, draftWithPrompt } from "../src/react-app/domains/apps/app-ask-assistant";
import { appBridgeError, appScopeError, createAppBridge } from "../src/react-app/domains/apps/app-bridge";
import { appDataNeeds } from "../src/react-app/domains/apps/app-data";
import { appIconMask } from "../src/react-app/domains/apps/app-icon";
import { createAppMount, type AppMountPhase } from "../src/react-app/domains/apps/app-mount";
import { appRailKey, isAppRailKey, railAppId } from "../src/react-app/domains/apps/app-rail";
import { appPanelTab, createPanelTabStore, workspacePanelKey } from "../src/react-app/domains/session/panel/panel-tab-store";
import { appPageId, sessionMainPage } from "../src/react-app/shell/workspace-routes";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const permissions: AppPermissions = { backOffice: { read: ["matters"], write: ["courtDeadlines"] }, tasks: "none", calendar: "none" };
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
  const bridge = (mode: AppContext["mode"], beside: { project?: AppContext["project"]; chat?: boolean; permissions?: Partial<AppPermissions> } = {}) => {
    const shown: string[] = [];
    const handle = createAppBridge({
      client, app: { ...app, permissions: { ...permissions, ...beside.permissions } }, mode, context: () => ({ ...context, mode, project: beside.project ?? null }),
      toast: (message, tone) => shown.push(`toast:${tone}:${message}`),
      openRecord: (objectId, id) => shown.push(`open:${objectId}:${id}`),
      openTask: (id, title) => shown.push(`task:${id}:${title}`),
      askAssistant: (prompt) => {
        if (beside.chat) shown.push(`ask:${prompt}`);
        return beside.chat === true;
      },
      onSaved: (area) => shown.push(`saved:${area}`),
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

  test("db.get names the record's type to the server: a type that is not billing is never asked of the firm", async () => {
    const paths: string[] = [];
    const handle = createAppBridge({
      client: { ...client, backOffice: async (path: string) => { paths.push(path); return { rows: [] }; } }, app: { ...app, permissions }, mode: "live",
      context: () => context, toast: () => undefined, openRecord: () => undefined, openTask: () => undefined, askAssistant: () => false, onSaved: () => undefined,
    });
    const id = crypto.randomUUID();
    expect(await handle({ lw: 1, id: 1, method: "db.get", params: { objectId: "matters", id } })).toEqual({ lw: 1, id: 1, ok: true, result: { record: null } });
    expect(paths).toEqual([`/record-page?ids=${id}&objectId=matters`, `/record-page?ids=${id}&archivedObject=matters`]);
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
    expect(await handle({ lw: 1, id: 4, method: "ui.askAssistant", params: { prompt: "Draft the engagement letter" } })).toEqual({ lw: 1, id: 4, ok: true, result: null });
    expect(shown).toEqual([]);
  });

  test("a live mount shows toasts and opens records", async () => {
    const { handle, shown } = bridge("live");
    await handle({ lw: 1, id: 1, method: "ui.toast", params: { message: "Saved", tone: "success" } });
    await handle({ lw: 1, id: 2, method: "ui.toast", params: { message: "Plain" } });
    await handle({ lw: 1, id: 3, method: "ui.openRecord", params: { objectId: "matters", id: record.id } });
    expect(shown).toEqual(["toast:success:Saved", "toast:neutral:Plain", `open:matters:${record.id}`]);
  });

  const project = { id: "ws_1", name: "Alpha lease" };
  const facts = { rule: "de-zpo-period", region: "NW", triggerDate: "2026-01-31", duration: 1, unit: "months", source: "Court service record" };
  const failure = (response: AppBridgeResponse | null) => response && !response.ok ? response.error : null;
  /** A calendar entry as an app names it for a change. */
  const entry = () => ({ itemId: crypto.randomUUID(), projectId: project.id, revision: 1 });

  test("tasks and the calendar are refused unless app.json asks for them, before anything reaches the server", async () => {
    const { handle, shown } = bridge("live", { project });
    const calls: [AppBridgeResponse | null, string][] = [
      [await handle({ lw: 1, id: 1, method: "tasks.list", params: {} }), "permissions.tasks"],
      [await handle({ lw: 1, id: 2, method: "tasks.get", params: { id: "t1" } }), "permissions.tasks"],
      [await handle({ lw: 1, id: 3, method: "tasks.save", params: { id: crypto.randomUUID(), create: true, values: { title: "x" } } }), "permissions.tasks"],
      [await handle({ lw: 1, id: 4, method: "ui.openTask", params: { id: "t1" } }), "permissions.tasks"],
      [await handle({ lw: 1, id: 5, method: "calendar.list", params: { from: "2026-01-01", to: "2026-02-01" } }), "permissions.calendar"],
      [await handle({ lw: 1, id: 6, method: "calendar.add", params: { id: crypto.randomUUID(), title: "Hearing", start: "2026-05-04" } }), "permissions.calendar"],
      [await handle({ lw: 1, id: 7, method: "calendar.addDeadline", params: { id: crypto.randomUUID(), title: "Defence", input: facts } }), "permissions.calendar"],
      [await handle({ lw: 1, id: 8, method: "calendar.update", params: { ...entry(), values: { title: "Moved" } } }), "permissions.calendar"],
      [await handle({ lw: 1, id: 9, method: "calendar.confirm", params: entry() }), "permissions.calendar"],
      [await handle({ lw: 1, id: 10, method: "calendar.remove", params: entry() }), "permissions.calendar"],
      // The projects are listed for an app that reads tasks or the calendar.
      [await handle({ lw: 1, id: 11, method: "projects.list", params: {} }), "permissions.calendar or permissions.tasks"],
    ];
    // Each refusal names the app.json key to set.
    for (const [response, key] of calls) expect([failure(response)?.code, failure(response)?.message.includes(key)]).toEqual(["scope", true]);
    expect(shown).toEqual([]);
  });

  test("reading is not writing: with \"read\" the writes are refused, and the reads go to the server", async () => {
    const { handle } = bridge("live", { project, permissions: { tasks: "read", calendar: "read" } });
    expect(errorCode(await handle({ lw: 1, id: 1, method: "tasks.save", params: { id: crypto.randomUUID(), create: true, values: { title: "x" } } }))).toBe("scope");
    expect(errorCode(await handle({ lw: 1, id: 2, method: "calendar.add", params: { id: crypto.randomUUID(), title: "Hearing", start: "2026-05-04" } }))).toBe("scope");
    expect(errorCode(await handle({ lw: 1, id: 3, method: "calendar.addDeadline", params: { id: crypto.randomUUID(), title: "Defence", input: facts } }))).toBe("scope");
    expect(errorCode(await handle({ lw: 1, id: 6, method: "calendar.update", params: { ...entry(), values: { status: "completed" } } }))).toBe("scope");
    expect(errorCode(await handle({ lw: 1, id: 7, method: "calendar.confirm", params: entry() }))).toBe("scope");
    expect(errorCode(await handle({ lw: 1, id: 8, method: "calendar.remove", params: entry() }))).toBe("scope");
    // Past the permission check: the server that is not there answers.
    expect(errorCode(await handle({ lw: 1, id: 4, method: "tasks.list", params: { statuses: ["open"] } }))).toBe("unavailable");
    expect(errorCode(await handle({ lw: 1, id: 5, method: "calendar.list", params: { from: "2026-01-01", to: "2026-02-01" } }))).toBe("unavailable");
    expect(errorCode(await handle({ lw: 1, id: 9, method: "projects.list", params: {} }))).toBe("unavailable");
    // Reading tasks alone is enough to list the projects.
    expect(errorCode(await bridge("live", { permissions: { tasks: "read" } }).handle({ lw: 1, id: 1, method: "projects.list", params: {} }))).toBe("unavailable");
  });

  test("a check mount writes no task and no calendar entry, and opens no task", async () => {
    const { handle, shown } = bridge("check", { project, permissions: { tasks: "write", calendar: "write" } });
    expect(errorCode(await handle({ lw: 1, id: 1, method: "tasks.save", params: { id: crypto.randomUUID(), create: true, values: { title: "x" } } }))).toBe("dry_run");
    expect(errorCode(await handle({ lw: 1, id: 2, method: "calendar.add", params: { id: crypto.randomUUID(), title: "Hearing", start: "2026-05-04" } }))).toBe("dry_run");
    expect(errorCode(await handle({ lw: 1, id: 3, method: "calendar.addDeadline", params: { id: crypto.randomUUID(), title: "Defence", input: facts } }))).toBe("dry_run");
    expect(errorCode(await handle({ lw: 1, id: 5, method: "calendar.update", params: { ...entry(), values: { title: "Moved" } } }))).toBe("dry_run");
    expect(errorCode(await handle({ lw: 1, id: 6, method: "calendar.confirm", params: entry() }))).toBe("dry_run");
    expect(errorCode(await handle({ lw: 1, id: 7, method: "calendar.remove", params: entry() }))).toBe("dry_run");
    expect(await handle({ lw: 1, id: 4, method: "ui.openTask", params: { id: "t1" } })).toEqual({ lw: 1, id: 4, ok: true, result: null });
    expect(shown).toEqual([]);
  });

  test("on a page of its own a calendar entry needs no project: it is saved all the same, or in the project the app names", async () => {
    const page = bridge("live", { permissions: { calendar: "write" } });
    // The server that is not there answers: no missing project stood in the way.
    const unreachable = "LegalWork cannot reach this data right now. Try again in a moment.";
    const added = [
      await page.handle({ lw: 1, id: 1, method: "calendar.add", params: { id: crypto.randomUUID(), title: "Hearing", start: "2026-05-04" } }),
      await page.handle({ lw: 1, id: 2, method: "calendar.addDeadline", params: { id: crypto.randomUUID(), title: "Defence", input: facts } }),
      await page.handle({ lw: 1, id: 6, method: "calendar.add", params: { id: crypto.randomUUID(), title: "Site visit", start: "2026-07-01", projectId: project.id } }),
      await page.handle({ lw: 1, id: 7, method: "calendar.addDeadline", params: { id: crypto.randomUUID(), title: "Defence", input: facts, projectId: null } }),
      await page.handle({ lw: 1, id: 8, method: "calendar.list", params: { from: "2026-01-01", to: "2026-02-01", projectId: project.id } }),
    ];
    for (const response of added) expect([failure(response)?.code, failure(response)?.message]).toEqual(["unavailable", unreachable]);
    // Only the calendar of "the project of the tab" cannot be asked for where there is no tab.
    const tabOnly = await page.handle({ lw: 1, id: 3, method: "calendar.list", params: { from: "2026-01-01", to: "2026-02-01", scope: "project" } });
    expect([failure(tabOnly)?.code, failure(tabOnly)?.message]).toEqual(["unavailable", "Open the app in a project: it asks for the calendar of the project it is open in."]);
    expect(page.shown).toEqual([]);
    // Everything is read from a page; that call goes to the server.
    expect(failure(await page.handle({ lw: 1, id: 4, method: "calendar.list", params: { from: "2026-01-01", to: "2026-02-01" } }))?.message).toBe(unreachable);
    // No project, so no records assigned to one: answered without asking the server.
    expect(await page.handle({ lw: 1, id: 5, method: "project.records", params: {} })).toEqual({ lw: 1, id: 5, ok: true, result: { records: [] } });
  });

  test("the deadline calculator needs no permission; what is no call of the contract is refused as the app's mistake", async () => {
    const { handle } = bridge("live", { project, permissions: { tasks: "write", calendar: "write" } });
    const plain = bridge("live");
    // Both reach the server (which is not there): no permission stood in the way.
    expect(errorCode(await plain.handle({ lw: 1, id: 1, method: "deadlines.calculate", params: { input: facts } }))).toBe("unavailable");
    expect(errorCode(await plain.handle({ lw: 1, id: 2, method: "deadlines.rules", params: {} }))).toBe("unavailable");
    // A day of the app's own beside the facts, a key tasks do not have, a span that is no date.
    expect(errorCode(await handle({ lw: 1, id: 3, method: "calendar.addDeadline", params: { id: crypto.randomUUID(), title: "Defence", input: facts, start: "2026-04-01" } }))).toBe("bad_request");
    expect(errorCode(await handle({ lw: 1, id: 4, method: "tasks.save", params: { id: crypto.randomUUID(), create: true, values: { title: "x", owner: "someone" } } }))).toBe("bad_request");
    expect(errorCode(await handle({ lw: 1, id: 5, method: "calendar.list", params: { from: "next week", to: "2026-02-01" } }))).toBe("bad_request");
    expect(errorCode(await handle({ lw: 1, id: 6, method: "calendar.add", params: { id: "not-a-uuid", title: "Hearing", start: "2026-05-04" } }))).toBe("bad_request");
    // A change that does not say which revision it was made from, and one of a field an app does not set.
    expect(errorCode(await handle({ lw: 1, id: 7, method: "calendar.update", params: { itemId: crypto.randomUUID(), projectId: project.id, values: { title: "Moved" } } }))).toBe("bad_request");
    expect(errorCode(await handle({ lw: 1, id: 8, method: "calendar.update", params: { ...entry(), values: { verified: true } } }))).toBe("bad_request");
    expect(errorCode(await handle({ lw: 1, id: 9, method: "calendar.remove", params: { ...entry(), itemId: "task:t1" } }))).toBe("bad_request");
  });

  test("the server's refusals reach the app in its own words: scope, and what the calculator is missing", () => {
    const refused = (status: number, code: string, message: string) => appBridgeError(new LegalworkServerError(status, code, message));
    expect(refused(403, "app_scope", 'The app "x" may not change tasks.')).toEqual({ code: "scope", message: 'The app "x" may not change tasks.' });
    expect(refused(422, "missing_inputs", "Provide the German Bundesland code from the user or source evidence."))
      .toEqual({ code: "invalid", message: "Provide the German Bundesland code from the user or source evidence.", details: { reason: "missing_inputs" } });
    expect(refused(422, "unsupported_scenario", "A special rule needs its own profile.").details).toEqual({ reason: "unsupported_scenario" });
  });

  test("askAssistant hands text to the project's chat, and says why when there is none", async () => {
    const beside = bridge("live", { project, chat: true });
    expect(await beside.handle({ lw: 1, id: 1, method: "ui.askAssistant", params: { prompt: "Draft the engagement letter" } })).toEqual({ lw: 1, id: 1, ok: true, result: null });
    expect(beside.shown).toEqual(["ask:Draft the engagement letter"]);
    expect(errorCode(await beside.handle({ lw: 1, id: 2, method: "ui.askAssistant", params: { prompt: "   " } }))).toBe("bad_request");

    const noChat = await bridge("live", { project }).handle({ lw: 1, id: 3, method: "ui.askAssistant", params: { prompt: "x" } });
    const onPage = await bridge("live").handle({ lw: 1, id: 4, method: "ui.askAssistant", params: { prompt: "x" } });
    expect([noChat, onPage].map(errorCode)).toEqual(["unavailable", "unavailable"]);
    const messages = [noChat, onPage].map((response) => response && !response.ok ? response.error.message : "");
    expect(messages[0]).toContain("chat");
    expect(messages[1]).toContain("project");
  });
});

describe("the chat beside an app", () => {
  const chat = (sessionId: string, parentID?: string) => ({ id: `chat:${sessionId}`, type: "chat" as const, sessionId, label: sessionId, ...(parentID ? { parentID } : {}) });
  const tab = appPanelTab("deadline-tracker", "Deadlines");

  test("is the chat on screen, else the one opened last, never a subagent's", () => {
    const tabs = [chat("s1"), chat("s2"), chat("sub", "s2"), tab];
    expect(chatBesideApp({ tabs, panes: [{ id: "main", tabIds: tabs.map((each) => each.id), activeTabId: "chat:s1" }] })?.sessionId).toBe("s1");
    expect(chatBesideApp({ tabs, panes: [{ id: "main", tabIds: tabs.map((each) => each.id), activeTabId: tab.id }] })?.sessionId).toBe("s2");
    expect(chatBesideApp({ tabs: [chat("sub", "s2"), tab], panes: [{ id: "main", tabIds: [], activeTabId: "chat:sub" }] })).toBeNull();
    expect(chatBesideApp(undefined)).toBeNull();
  });

  test("what the member already typed stays in front of the app's text", () => {
    expect(draftWithPrompt("", "Draft the letter")).toBe("Draft the letter");
    expect(draftWithPrompt("  \n", "Draft the letter")).toBe("Draft the letter");
    expect(draftWithPrompt("Also check the dates  ", "Draft the letter")).toBe("Also check the dates\n\nDraft the letter");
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
  test("a new preview shows once; a change to it and what was there when the project opened stay where they are", async () => {
    const { previewsToShow } = await import("../src/react-app/domains/apps/app-tab");
    const first = { id: "deadline-tracker", digest: "a".repeat(64) };
    const changed = { id: "deadline-tracker", digest: "b".repeat(64) };
    const other = { id: "intake-form", digest: "c".repeat(64) };
    // Nothing noted yet: the project was just opened.
    expect(previewsToShow(null, [first])).toEqual([]);
    expect(previewsToShow(new Set(["deadline-tracker"]), [first])).toEqual([]);
    // A preview built again after a change stays where the member has it; a new one opens.
    expect(previewsToShow(new Set(["deadline-tracker"]), [changed, other])).toEqual([other]);
    expect(previewsToShow(new Set(), [first])).toEqual([first]);
  });
});

describe("the chat's card for an app being built", () => {
  test("register and copy calls on one working copy are one card, showing the latest call", async () => {
    const { getAssistantRenderGroups } = await import("../src/components/chat/utils");
    const call = (toolCallId: string, toolName: string, input: unknown) => ({ type: "dynamic-tool" as const, toolCallId, toolName, state: "input-available" as const, input });
    const parts = [
      call("copy", "legalwork_app_copy", { id: "deadline-tracker" }),
      call("write", "write", { filePath: "/p/Apps/deadline-tracker/src/App.tsx", content: "" }),
      call("first", "legalwork_app_register", { path: "./Apps/deadline-tracker/" }),
      call("other", "legalwork_app_register", { path: "Apps/intake" }),
      call("second", "legalwork_app_register", { path: "Apps/deadline-tracker" }),
    ];
    const groups = getAssistantRenderGroups(parts, false);
    expect(groups.map((group) => group.kind)).toEqual(["app-build", "tools", "app-build"]);
    const [first, , other] = groups;
    expect(first?.kind === "app-build" ? first.part.toolCallId : null).toBe("second");
    expect(other?.kind === "app-build" ? other.part.toolCallId : null).toBe("other");
  });
});
