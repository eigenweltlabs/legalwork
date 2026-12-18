import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// An app's calls the whole way: the kit an app imports, the app window's bridge
// and a real LegalWork server, each as it ships. Only the frame is missing:
// the kit's messages to its parent window are handed to the bridge directly.
// It runs in a process of its own, so the server's deadline skills, runtime
// database and task list are this test's and nobody else's.
test("an app's calls reach LegalWork through the kit, the window's bridge and the server: deadlines, the calendar, tasks, the project's matter", async () => {
  const root = await mkdtemp(join(tmpdir(), "legalwork-app-e2e-")), script = join(root, "check.mjs");
  // Each module as a literal URL, so CI's test selection sees what this test loads (scripts/ci/test-dependencies.mjs).
  const source = (url: URL) => JSON.stringify(url.href);
  await writeFile(script, `
    import { mkdir, writeFile } from "node:fs/promises";
    import { dirname, join } from "node:path";
    import assert from "node:assert/strict";

    // The frame's window, as far as the kit's bridge uses it: messages go to the parent, answers come back as events.
    const listeners = new Set();
    let handle = async () => null;
    const parent = { postMessage(message) {
      const copy = structuredClone(message);
      queueMicrotask(async () => {
        const response = await handle(copy);
        if (response) for (const listener of [...listeners]) listener({ source: parent, data: structuredClone(response) });
      });
    } };
    globalThis.window = { parent, addEventListener: (type, listener) => { if (type === "message") listeners.add(listener); }, removeEventListener: (_type, listener) => listeners.delete(listener) };

    const { startServer } = await import(${source(new URL("../../server/src/server.ts", import.meta.url))});
    const { createAppBridge } = await import(${source(new URL("../src/react-app/domains/apps/app-bridge.ts", import.meta.url))});
    const { createLegalworkServerClient } = await import(${source(new URL("../src/app/lib/legalwork-server.ts", import.meta.url))});
    const { connect, request } = await import(${source(new URL("../../../packages/app-kit/src/bridge.ts", import.meta.url))});
    const { setContext } = await import(${source(new URL("../../../packages/app-kit/src/sdk/context.ts", import.meta.url))});
    const { AppError } = await import(${source(new URL("../../../packages/app-kit/src/sdk/errors.ts", import.meta.url))});
    const { db } = await import(${source(new URL("../../../packages/app-kit/src/sdk/db.ts", import.meta.url))});
    const { tasks } = await import(${source(new URL("../../../packages/app-kit/src/sdk/tasks.ts", import.meta.url))});
    const { calendar, deadlines } = await import(${source(new URL("../../../packages/app-kit/src/sdk/calendar.ts", import.meta.url))});
    const { projects } = await import(${source(new URL("../../../packages/app-kit/src/sdk/projects.ts", import.meta.url))});
    const { ui } = await import(${source(new URL("../../../packages/app-kit/src/sdk/ui.ts", import.meta.url))});
    const { secret, web } = await import(${source(new URL("../../../packages/app-kit/src/sdk/web.ts", import.meta.url))});
    connect();

    const root = process.env.XDG_CONFIG_HOME, folder = join(root, "project"), assistant = join(root, "assistant");
    await mkdir(join(folder, ".git"), { recursive: true });
    await mkdir(join(assistant, ".git"), { recursive: true });
    const ICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor"><path d="M4 6h16"/></svg>';
    const CODE = 'import { Page } from "@legalwork/app-kit";\\n\\nexport default function App() {\\n  return <Page title="Fixture">Nothing yet</Page>;\\n}\\n';
    const PLANNER = { backOffice: { read: ["matters"], write: [] }, tasks: "write", calendar: "write", project: "read" };
    const NOTHING = { backOffice: { read: [], write: [] }, tasks: "none", calendar: "none", project: "none" };
    for (const [id, permissions] of [["planner-app", PLANNER], ["plain-app", NOTHING]]) {
      const files = { "app.json": JSON.stringify({ id, name: id, version: "1.0.0", runtime: 1, permissions }), "icon.svg": ICON, "src/App.tsx": CODE };
      for (const [path, content] of Object.entries(files)) {
        await mkdir(dirname(join(folder, "Apps", id, path)), { recursive: true });
        await writeFile(join(folder, "Apps", id, path), content);
      }
    }
    // An app that reaches another service with the member's key.
    const PEP = { "app.json": JSON.stringify({ id: "pep-app", name: "PEP check", version: "1.0.0", runtime: 1, permissions: NOTHING,
      secrets: [{ name: "PEP_API_KEY", description: "API key of your PEP screening account", hosts: ["api.pep-check.example"] }] }), "icon.svg": ICON, "src/App.tsx": CODE };
    for (const [path, content] of Object.entries(PEP)) {
      await mkdir(dirname(join(folder, "Apps", "pep-app", path)), { recursive: true });
      await writeFile(join(folder, "Apps", "pep-app", path), content);
    }
    const config = { host: "127.0.0.1", port: 0, token: "test", hostToken: "host", configPath: join(root, "server.json"),
      approval: { mode: "auto", timeoutMs: 1000 }, corsOrigins: [],
      // The assistant's own project keeps the calendar entries that belong to no project.
      workspaces: [{ id: "project", name: "Alpha lease", path: folder, preset: "starter", workspaceType: "local" }, { id: "assistant", name: "Assistant", path: assistant, preset: "main-assistant", workspaceType: "local" }],
      authorizedRoots: [folder, assistant], readOnly: false, startedAt: 0, tokenSource: "cli", hostTokenSource: "cli", logFormat: "pretty", logRequests: false };
    const server = await startServer(config), base = "http://127.0.0.1:" + server.port;
    const client = createLegalworkServerClient({ baseUrl: base, token: "test", hostToken: "host" });
    const host = async (path, method = "GET", body) => (await fetch(base + path, { method, headers: { "x-legalwork-host-token": "host", "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })).json();

    /** Opens an app the way a tab does: its context for the kit, its bridge for the window. */
    const shown = [];
    function open(id, permissions, project, requestSecret) {
      const context = { app: { id, name: id, version: "1.0.0" }, surface: project ? "project" : "page", project, theme: "light", locale: "en", mode: "live" };
      setContext(context);
      handle = createAppBridge({
        client, app: { id, permissions }, mode: "live", context: () => context,
        toast: (message, tone) => shown.push("toast:" + tone + ":" + message),
        openRecord: (objectId, recordId) => shown.push("record:" + objectId + ":" + recordId),
        openTask: (taskId, title) => shown.push("task:" + taskId + ":" + title),
        askAssistant: () => false,
        onSaved: (area) => shown.push("saved:" + area),
        ...(requestSecret ? { requestSecret } : {}),
      });
    }
    const refusal = async (call) => {
      try { await call(); } catch (error) { assert.ok(error instanceof AppError, String(error)); return error; }
      assert.fail("The call was not refused.");
    };
    const project = { id: "project", name: "Alpha lease" };
    const facts = { rule: "de-zpo-period", region: "NW", triggerDate: "2026-01-31", duration: 1, unit: "months", source: "Court service record of 31 January 2026" };
    try {
      // As a member gets an app: a preview from the project, saved by the member.
      for (const id of ["planner-app", "plain-app"]) {
        assert.equal((await host("/apps/register", "POST", { path: "Apps/" + id, workspaceId: "project" })).ok, true);
        assert.equal((await host("/apps/" + id + "/save", "POST")).app?.id, id);
      }

      // --- In a project's tab ---------------------------------------------------------------
      open("planner-app", PLANNER, project);
      assert.deepEqual((await deadlines.rules()).map((rule) => rule.rule), ["de-zpo-period", "de-bgb-event", "de-bgb-beginning", "de-zpo-517", "de-zpo-520", "ew-cpr-clear-days", "us-frcp-6-days"]);
      const calculation = await deadlines.calculate(facts);
      assert.deepEqual([calculation.deadlineDay, calculation.rule, calculation.timeZone], ["2026-03-02", "de-zpo-period", "Europe/Berlin"]);
      assert.ok(calculation.trace.length > 2 && calculation.sources.length > 0);
      // A fact left open is left out, and the calculator says which one it needs.
      const missing = await refusal(() => deadlines.calculate({ ...facts, region: undefined }));
      assert.deepEqual([missing.code, missing.details], ["invalid", { reason: "missing_inputs" }]);
      assert.match(missing.message, /Bundesland/);
      assert.deepEqual((await refusal(() => deadlines.calculate({ ...facts, specialRuleOrOrder: true }))).details, { reason: "unsupported_scenario" });
      // Calculating stored nothing.
      const year = { from: "2026-01-01", to: "2026-12-31" };
      assert.deepEqual(await calendar.list(year), []);

      // The deadline goes into the project's calendar with the server's own calculation of it.
      const deadline = await calendar.addDeadline({ title: "Statement of defence", input: facts });
      assert.deepEqual([deadline.kind, deadline.start, deadline.origin, deadline.verified, deadline.projectId, deadline.projectName, deadline.calculation.deadlineDay],
        ["deadline", "2026-03-02", "calculated", false, "project", "Alpha lease", "2026-03-02"]);
      assert.equal((await refusal(() => calendar.addDeadline({ title: "No region", input: { ...facts, region: undefined } }))).code, "invalid");
      const hearing = await calendar.add({ title: "Hearing", start: "2026-05-04T09:30:00+02:00", end: "2026-05-04T11:00:00+02:00", kind: "event" });
      assert.deepEqual([hearing.kind, hearing.origin, hearing.calculation, hearing.allDay], ["event", "manual", null, false]);

      // A task for it, in the project the app is open in; then done.
      const task = await tasks.create({ title: "File the statement of defence", dueDate: deadline.start });
      assert.deepEqual([task.status, task.projectId, task.dueDate], ["open", "project", "2026-03-02"]);
      const inbox = await tasks.create({ title: "Call the client", projectId: null });
      assert.equal(inbox.projectId, null);
      assert.deepEqual((await tasks.list({ projectId: "project" })).map((each) => each.title), ["File the statement of defence"]);
      assert.equal((await tasks.list()).length, 2);
      assert.deepEqual((await calendar.list(year)).map((entry) => entry.kind + ":" + entry.title), ["deadline:Statement of defence", "task:File the statement of defence", "event:Hearing"]);
      const done = await tasks.update(task.id, { status: "done" });
      assert.deepEqual([done.status, done.title], ["done", "File the statement of defence"]);
      assert.deepEqual((await tasks.list({ status: "done" })).map((each) => each.id), [task.id]);
      assert.equal((await tasks.get(task.id)).status, "done");
      assert.equal(await tasks.get(crypto.randomUUID()), null);
      // Opening it is the window's to do, with the task's title for the tab.
      shown.length = 0;
      ui.openTask(task.id);
      await new Promise((resolve) => setTimeout(resolve, 200));
      assert.deepEqual(shown, ["task:" + task.id + ":File the statement of defence"]);

      // The project's matter, once the project is assigned to one; and the matter's records through db.
      assert.deepEqual((await request("project.records", {})).records, []);
      const directory = await host("/back-office?scope=local&schema=1");
      const matter = (await host("/back-office/records?scope=local", "POST", { directoryId: directory.directoryId, objectId: "matters", revision: 0, values: { name: "Alpha lease dispute" } })).record;
      const template = { fields: [
        { id: "matter", labelSource: "suggested", label: "Matters", type: "backoffice", objectId: "matters", multiple: true, quickAction: true, value: null },
        { id: "client", labelSource: "suggested", label: "Client", type: "backoffice", objectId: "clients", multiple: true, value: null }] };
      const details = await host("/workspace/project/project");
      await host("/workspace/project/project", "PATCH", { revision: details.revision,
        fields: template.fields.map((field) => field.type === "backoffice" && field.objectId === "matters" ? { ...field, value: { directoryId: directory.directoryId, recordIds: [matter.id] } } : field) });
      assert.deepEqual((await request("project.records", {})).records.map((record) => [record.objectId, record.values.name]), [["matters", "Alpha lease dispute"]]);
      // What the member filled in about the project, with the matter it names.
      const here = await projects.current();
      assert.deepEqual([here.id, here.name, here.fields.find((field) => field.id === "matter")], ["project", "Alpha lease",
        { id: "matter", label: "Matters", type: "record", value: "Alpha lease dispute", records: [{ objectId: "matters", id: matter.id, name: "Alpha lease dispute" }], unavailable: 0 }]);
      assert.deepEqual((await db.table("matters").list()).map((record) => record.values.name), ["Alpha lease dispute"]);
      // In the order they were created, not by name.
      await new Promise((resolve) => setTimeout(resolve, 5));
      const later = (await host("/back-office/records?scope=local", "POST", { directoryId: directory.directoryId, objectId: "matters", revision: 0, values: { name: "Aardvark appeal" } })).record;
      assert.deepEqual((await db.table("matters").list()).map((record) => record.values.name), ["Alpha lease dispute", "Aardvark appeal"]);
      await host("/back-office/records?scope=local", "POST", { directoryId: directory.directoryId, id: later.id, objectId: "matters", revision: later.revision, values: {}, archived: true });
      assert.equal((await refusal(() => db.table("matters").create({ name: "Refused" }))).code, "scope");

      // --- On a page of its own: no project, unless the member chooses one -------------------------
      open("planner-app", PLANNER, null);
      assert.equal((await deadlines.calculate(facts)).deadlineDay, "2026-03-02");
      assert.deepEqual(await projects.list(), [{ id: "project", name: "Alpha lease" }]);
      // A deadline of no project: saved, and in the calendar like every other.
      const general = await calendar.addDeadline({ title: "Reply to the chamber", input: { ...facts, triggerDate: "2026-02-10" } });
      assert.deepEqual([general.start, general.general, general.origin, general.verified, deadline.general], ["2026-03-10", true, "calculated", false, false]);
      // One filed under the project the member chose.
      const visit = await calendar.add({ title: "Site visit", start: "2026-07-01", kind: "event", projectId: "project" });
      assert.deepEqual([visit.projectId, visit.general, visit.allDay], ["project", false, true]);
      // Everything is read from there, or one project's calendar; the calendar of "the tab's project" is not, on a page.
      const all = await calendar.list(year);
      assert.deepEqual(all.map((entry) => entry.kind + ":" + entry.title), ["deadline:Statement of defence", "task:File the statement of defence", "deadline:Reply to the chamber", "event:Hearing", "event:Site visit"]);
      assert.equal((await calendar.list({ ...year, projectId: "project" })).length, 4);
      const noTab = await refusal(() => calendar.list({ ...year, scope: "project" }));
      assert.deepEqual([noTab.code, noTab.message], ["unavailable", "Open the app in a project: it asks for the calendar of the project it is open in."]);
      assert.deepEqual((await request("project.records", {})).records, []);
      assert.equal(await projects.current(), null);

      // Changing an entry names it as the app read it.
      const read = all.find((entry) => entry.title === "Reply to the chamber");
      const confirmed = await calendar.confirm(read);
      assert.deepEqual([confirmed.verified, confirmed.revision], [true, read.revision + 1]);
      // What the app read before that is stale now: nothing is overwritten.
      assert.equal((await refusal(() => calendar.update(read, { title: "Stale" }))).code, "conflict");
      const renamed = await calendar.update(confirmed, { title: "Reply to the chamber of commerce", status: "completed" });
      assert.deepEqual([renamed.title, renamed.status, renamed.start, renamed.verified], ["Reply to the chamber of commerce", "completed", "2026-03-10", true]);
      // The facts corrected: the server calculates again, and the entry needs review again.
      const corrected = await calendar.update(renamed, { input: { ...facts, triggerDate: "2026-02-03" } });
      assert.deepEqual([corrected.start, corrected.origin, corrected.verified, corrected.calculation.deadlineDay], ["2026-03-03", "calculated", false, "2026-03-03"]);
      // A calculated deadline gets another day by hand only with the reason.
      assert.equal((await refusal(() => calendar.update(corrected, { start: "2026-03-06" }))).code, "invalid");
      const extended = await calendar.update(corrected, { start: "2026-03-06", reason: "Extended by order of the court of 27 February 2026." });
      assert.deepEqual([extended.start, extended.origin, extended.calculation], ["2026-03-06", "manual", null]);
      // A task that is due is a task: the calendar refuses it before anything is asked of LegalWork.
      const due = all.find((entry) => entry.kind === "task");
      assert.deepEqual([(await refusal(() => calendar.remove(due))).code, (await refusal(() => calendar.confirm(due))).code], ["invalid", "invalid"]);
      // Removed: out of every list, and the window hears that the calendar changed.
      shown.length = 0;
      await calendar.remove(visit);
      assert.deepEqual(shown, ["saved:calendar"]);
      assert.deepEqual((await calendar.list(year)).map((entry) => entry.title), ["Statement of defence", "File the statement of defence", "Reply to the chamber of commerce", "Hearing"]);
      // A task made on a page goes to the inbox.
      assert.equal((await tasks.create({ title: "From the page" })).projectId, null);

      // --- An app that asks for nothing --------------------------------------------------------
      open("plain-app", NOTHING, project);
      assert.equal((await deadlines.calculate(facts)).deadlineDay, "2026-03-02");
      const asks = [() => tasks.list(), () => tasks.create({ title: "Refused" }), () => calendar.list(year), () => calendar.addDeadline({ title: "Refused", input: facts }),
        () => calendar.update(deadline, { title: "Refused" }), () => calendar.confirm(deadline), () => calendar.remove(deadline), () => projects.list(), () => projects.current(), () => db.table("matters").list()];
      for (const call of asks) assert.equal((await refusal(call)).code, "scope");
      assert.deepEqual((await request("project.records", {})).records, []);

      // --- A window that believes more than app.json says: the server refuses --------------------
      open("plain-app", PLANNER, project);
      for (const call of asks) {
        const refused = await refusal(call);
        assert.deepEqual([refused.code, /app\\.json/.test(refused.message)], ["scope", true], refused.message);
      }
      // Nothing of that was written.
      open("planner-app", PLANNER, project);
      assert.deepEqual((await tasks.list()).map((each) => each.title).sort(), ["Call the client", "File the statement of defence", "From the page"]);
      assert.deepEqual((await calendar.list(year)).filter((entry) => entry.kind !== "task").map((entry) => [entry.title, entry.revision, entry.verified]), [["Statement of defence", 1, false], ["Hearing", 1, false]]);
      // --- A key the member has not entered: LegalWork asks beside the app, then sends -----------
      assert.equal((await host("/apps/register", "POST", { path: "Apps/pep-app", workspaceId: "project" })).ok, true);
      assert.equal((await host("/apps/pep-app/save", "POST")).app?.id, "pep-app");
      const screen = () => web.fetch("https://api.pep-check.example/v1", { headers: { Authorization: "Bearer " + secret("PEP_API_KEY") } });
      // Where nobody can be asked (a hidden check mount), the app hears which key is missing.
      open("pep-app", NOTHING, project);
      const unasked = await refusal(screen);
      assert.deepEqual([unasked.code, unasked.details], ["secret_missing", { name: "PEP_API_KEY" }]);
      // The member closes LegalWork's card: the app hears the same, and was asked about once.
      const asked = [];
      open("pep-app", NOTHING, project, async (name) => { asked.push(name); return false; });
      assert.equal((await refusal(screen)).code, "secret_missing");
      assert.deepEqual(asked, ["PEP_API_KEY"]);
      // The member enters it in the card: the request goes out again, with it. The app never holds it.
      const value = "pk_live_e2e_7d1c4b";
      open("pep-app", NOTHING, project, async (name) => {
        asked.push(name);
        await host("/apps/pep-app/secrets/" + name, "PUT", { value, hosts: ["api.pep-check.example"] });
        return true;
      });
      const sent = await screen().then((answer) => answer, (error) => error);
      // This computer may not reach the service: that is the network's answer, never a missing key.
      assert.ok(!(sent instanceof AppError) || sent.code !== "secret_missing", String(sent));
      assert.ok(!JSON.stringify(sent).includes(value));
      assert.deepEqual(asked, ["PEP_API_KEY", "PEP_API_KEY"]);
      assert.deepEqual((await host("/apps/pep-app/secrets")).secrets.map((each) => [each.name, each.source]), [["PEP_API_KEY", "own"]]);

      console.log("app end-to-end checks passed");
    } finally { await server.stop(); }
    process.exit(0);
  `);
  try {
    const child = Bun.spawn([process.execPath, script], { env: { ...process.env, XDG_CONFIG_HOME: root, LEGALWORK_RUNTIME_DB: join(root, "runtime.sqlite") }, stdout: "pipe", stderr: "pipe" });
    const [output, errors, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect({ code, failure: code === 0 ? "" : `${errors}\n${output}` }).toEqual({ code: 0, failure: "" });
    expect(output).toContain("app end-to-end checks passed");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 120_000);
