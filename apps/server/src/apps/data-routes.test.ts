import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// A real server in a process of its own, so the deadline skills, the runtime
// database and the task list it uses are this test's and nobody else's.
test("what an app may do is decided by its app.json on the server, call by call: tasks, the calendar, the deadline calculator, the project's records and Back Office", async () => {
  const root = await mkdtemp(join(tmpdir(), "legalwork-app-data-")), script = join(root, "check.mjs");
  const serverSource = new URL("../server.ts", import.meta.url).href;
  await writeFile(script, `
    import { mkdir, writeFile } from "node:fs/promises";
    import { dirname, join } from "node:path";
    import assert from "node:assert/strict";
    const { startServer } = await import(${JSON.stringify(serverSource)});
    const root = process.env.XDG_CONFIG_HOME, folder = join(root, "project"), other = join(root, "other"), assistant = join(root, "assistant");
    await mkdir(join(folder, ".git"), { recursive: true });
    await mkdir(join(other, ".git"), { recursive: true });
    await mkdir(join(assistant, ".git"), { recursive: true });

    const ICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor"><path d="M4 6h16"/></svg>';
    const CODE = 'import { Page } from "@legalwork/app-kit";\\n\\nexport default function App() {\\n  return <Page title="Fixture">Nothing yet</Page>;\\n}\\n';
    // One app per kind of permission, so every refusal has an app that is refused and one that is not.
    const APPS = {
      "plain-app": {},
      "reader-app": { backOffice: { read: ["matters"] }, tasks: "read" },
      "viewer-app": { calendar: "read" },
      "planner-app": { backOffice: { read: ["matters"] }, tasks: "write", calendar: "write" },
      "people-app": { backOffice: { write: ["people"] } },
      "sheet-app": { project: "read" },
    };
    for (const [id, permissions] of Object.entries(APPS)) {
      const files = { "app.json": JSON.stringify({ id, name: id, version: "1.0.0", runtime: 1, permissions }), "icon.svg": ICON, "src/App.tsx": CODE };
      for (const [path, content] of Object.entries(files)) {
        await mkdir(dirname(join(folder, "Apps", id, path)), { recursive: true });
        await writeFile(join(folder, "Apps", id, path), content);
      }
    }

    const config = { host: "127.0.0.1", port: 0, token: "test", hostToken: "host", configPath: join(root, "server.json"),
      approval: { mode: "auto", timeoutMs: 1000 }, corsOrigins: [],
      workspaces: [{ id: "project", name: "Alpha lease", path: folder, preset: "starter", workspaceType: "local" }, { id: "other", name: "Other", path: other, preset: "starter", workspaceType: "local" },
        // The assistant's own project: it keeps the calendar entries that belong to no project.
        { id: "assistant", name: "Assistant", path: assistant, preset: "main-assistant", workspaceType: "local" }],
      authorizedRoots: [folder, other, assistant], readOnly: false, startedAt: 0, tokenSource: "cli", hostTokenSource: "cli", logFormat: "pretty", logRequests: false };
    const server = await startServer(config), base = "http://127.0.0.1:" + server.port;
    const call = (path, method = "GET", body, host = false, token = "test") => fetch(base + path, {
      method, headers: { ...(host ? { "x-legalwork-host-token": "host" } : { authorization: "Bearer " + token }), "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const answer = async (response) => ({ status: response.status, json: await response.json() });
    const data = async (app, path, method = "GET", body) => answer(await call("/apps/" + app + "/data" + path, method, body));
    const refused = (result, status, code) => assert.deepEqual([result.status, result.json.code], [status, code], JSON.stringify(result.json));
    const uuid = () => crypto.randomUUID();
    try {
      // As a member gets an app: the agent's preview from the project, saved by the member.
      for (const id of Object.keys(APPS)) {
        const registered = await answer(await call("/apps/register", "POST", { path: "Apps/" + id, workspaceId: "project" }));
        assert.equal(registered.json.ok, true, JSON.stringify(registered.json));
        const saved = await answer(await call("/apps/" + id + "/save", "POST", undefined, true));
        assert.equal(saved.status, 200, JSON.stringify(saved.json));
      }

      // --- Who may ask at all ---------------------------------------------------------------
      assert.equal((await fetch(base + "/apps/planner-app/data/tasks")).status, 401);
      refused(await data("no-such-app", "/tasks"), 400, "app_unknown");
      refused(await data("no-such-app", "/deadline-rules"), 400, "app_unknown");

      // --- Tasks ----------------------------------------------------------------------------
      for (const app of ["plain-app", "viewer-app", "people-app"]) {
        refused(await data(app, "/tasks"), 403, "app_scope");
        refused(await data(app, "/tasks/" + uuid()), 403, "app_scope");
      }
      for (const app of ["plain-app", "reader-app", "viewer-app"])
        refused(await data(app, "/tasks", "POST", { id: uuid(), create: true, values: { title: "Refused" } }), 403, "app_scope");
      const scope = (await data("reader-app", "/tasks", "POST", { id: uuid(), create: true, values: { title: "Refused" } })).json.message;
      assert.match(scope, /permissions\\.tasks/);
      assert.deepEqual((await data("reader-app", "/tasks")).json, { tasks: [] });

      const taskId = uuid();
      const created = await data("planner-app", "/tasks", "POST", { id: taskId, create: true, values: { title: "File the appeal", dueDate: "2026-03-02", projectId: "project", priority: 1, tags: ["appeal"] } });
      assert.equal(created.status, 200, JSON.stringify(created.json));
      assert.deepEqual(Object.keys(created.json.task).sort(), ["assigneeName", "assigneeUserId", "createdAt", "description", "dueDate", "id", "priority", "projectId", "status", "tags", "title", "updatedAt"]);
      assert.deepEqual([created.json.task.id, created.json.task.title, created.json.task.status, created.json.task.dueDate, created.json.task.projectId, created.json.task.priority, created.json.task.tags],
        [taskId, "File the appeal", "open", "2026-03-02", "project", 1, ["appeal"]]);
      // Asked again after a lost answer: the same task, not a second one.
      const again = await data("planner-app", "/tasks", "POST", { id: taskId, create: true, values: { title: "File the appeal", dueDate: "2026-03-02", projectId: "project" } });
      assert.equal(again.json.task.id, taskId);
      assert.equal((await data("planner-app", "/tasks")).json.tasks.length, 1);
      // A task that starts in another state, in the inbox.
      const inbox = await data("planner-app", "/tasks", "POST", { id: uuid(), create: true, values: { title: "Call the client", status: "in_progress" } });
      assert.deepEqual([inbox.json.task.status, inbox.json.task.projectId], ["in_progress", null]);
      // Only the keys given change.
      const done = await data("planner-app", "/tasks", "POST", { id: taskId, values: { status: "done" } });
      assert.deepEqual([done.json.task.status, done.json.task.title, done.json.task.dueDate], ["done", "File the appeal", "2026-03-02"]);
      // Reading: one, all, by project and by status; a reader sees what the planner wrote.
      assert.equal((await data("reader-app", "/tasks/" + taskId)).json.task.status, "done");
      assert.deepEqual((await data("reader-app", "/tasks/" + uuid())).json, { task: null });
      assert.equal((await data("reader-app", "/tasks")).json.tasks.length, 2);
      assert.deepEqual((await data("reader-app", "/tasks?projectId=project")).json.tasks.map((task) => task.id), [taskId]);
      assert.deepEqual((await data("reader-app", "/tasks?status=in_progress")).json.tasks.map((task) => task.title), ["Call the client"]);
      assert.equal((await data("reader-app", "/tasks?status=open&status=done")).json.tasks.length, 1);
      refused(await data("reader-app", "/tasks?status=sleeping"), 400, "app_input");
      // A project this computer does not have, a title that is missing, a key the contract does not know.
      assert.equal((await data("planner-app", "/tasks", "POST", { id: uuid(), create: true, values: { title: "Elsewhere", projectId: "no-such-project" } })).status, 404);
      assert.equal((await data("planner-app", "/tasks", "POST", { id: uuid(), create: true, values: {} })).status, 400);
      refused(await data("planner-app", "/tasks", "POST", { id: uuid(), create: true, values: { title: "x", owner: "someone" } }), 400, "app_input");

      // --- The deadline calculator: every registered app, no permission ------------------------
      const rules = await data("plain-app", "/deadline-rules");
      assert.deepEqual(rules.json.rules.map((rule) => rule.rule), ["de-zpo-period", "de-bgb-event", "de-bgb-beginning", "de-zpo-517", "de-zpo-520", "ew-cpr-clear-days", "us-frcp-6-days"]);
      assert.deepEqual([rules.json.rules[0].jurisdiction, rules.json.rules[0].timeZone, rules.json.rules[6].timeZone], ["DE", "Europe/Berlin", null]);
      const facts = { rule: "de-zpo-period", region: "NW", triggerDate: "2026-01-31", duration: 1, unit: "months", source: "Synthetic court service record" };
      // On a page of its own (no project) and in a project's tab: the same day.
      for (const workspaceId of [null, "project"]) {
        const calculated = await data("plain-app", "/deadline", "POST", { workspaceId, input: facts });
        assert.equal(calculated.status, 200, JSON.stringify(calculated.json));
        assert.deepEqual(Object.keys(calculated.json.calculation).sort(), ["cutoff", "deadlineDay", "input", "rule", "skill", "sources", "timeZone", "trace", "version"]);
        assert.deepEqual([calculated.json.calculation.deadlineDay, calculated.json.calculation.rule, calculated.json.calculation.timeZone, calculated.json.calculation.skill], ["2026-03-02", "de-zpo-period", "Europe/Berlin", "de-civil-deadlines"]);
        assert.ok(calculated.json.calculation.trace.length > 2);
        assert.ok(calculated.json.calculation.sources.some((source) => source.includes("zpo/__222")));
      }
      // The appeal period: one month from service of the complete judgment, moved past a Sunday.
      const appeal = await data("plain-app", "/deadline", "POST", { input: { rule: "de-zpo-517", region: "BY", triggerDate: "2026-02-13", pronouncementDate: "2026-02-05", judgmentComplete: true, source: "Acknowledgement of receipt of 13 February 2026" } });
      assert.equal(appeal.json.calculation.deadlineDay, "2026-03-13", JSON.stringify(appeal.json));
      // What the calculator refuses reaches the app as it is: which fact is missing, or that no rule covers it.
      const { region: _region, ...withoutRegion } = facts;
      const missing = await data("plain-app", "/deadline", "POST", { input: withoutRegion });
      refused(missing, 422, "missing_inputs");
      assert.match(missing.json.message, /Bundesland/);
      refused(await data("plain-app", "/deadline", "POST", { input: { ...facts, rule: "de-tax-limitation" } }), 422, "unsupported_rule");
      refused(await data("plain-app", "/deadline", "POST", { input: { ...facts, specialRuleOrOrder: true } }), 422, "unsupported_scenario");
      refused(await data("plain-app", "/deadline", "POST", { input: { ...facts, triggerDate: "2041-01-31" } }), 422, "outside_coverage");
      // Nothing was stored by calculating.
      assert.deepEqual((await data("planner-app", "/calendar?from=2026-01-01&to=2026-12-31&workspaceId=project")).json.entries.filter((entry) => entry.kind !== "task"), []);

      // --- The calendar -----------------------------------------------------------------------
      const range = "from=2026-01-01&to=2026-12-31";
      for (const app of ["plain-app", "reader-app", "people-app"]) refused(await data(app, "/calendar?" + range), 403, "app_scope");
      for (const app of ["plain-app", "reader-app", "viewer-app"])
        refused(await data(app, "/calendar", "POST", { workspaceId: "project", id: uuid(), title: "Refused", description: "", kind: "deadline", start: "2026-05-04" }), 403, "app_scope");
      assert.match((await data("viewer-app", "/calendar", "POST", { workspaceId: "project", id: uuid(), title: "Refused", description: "", kind: "deadline", start: "2026-05-04" })).json.message, /permissions\\.calendar/);

      // A deadline: the server calculates from the facts and enters the day with its calculation.
      const deadlineId = uuid();
      const deadline = await data("planner-app", "/calendar", "POST", { workspaceId: "project", id: deadlineId, title: "Statement of defence", description: "", input: facts });
      assert.equal(deadline.status, 200, JSON.stringify(deadline.json));
      const entry = deadline.json.entry;
      assert.deepEqual([entry.id, entry.kind, entry.title, entry.start, entry.allDay, entry.timeZone, entry.projectId, entry.projectName, entry.verified, entry.origin, entry.status],
        [deadlineId, "deadline", "Statement of defence", "2026-03-02", true, "Europe/Berlin", "project", "Alpha lease", false, "calculated", "active"]);
      assert.deepEqual([entry.calculation.deadlineDay, entry.calculation.rule], ["2026-03-02", "de-zpo-period"]);
      // The calendar itself holds it as a calculated entry with its receipt, like one the assistant saved.
      const item = (await answer(await call("/workspace/project/calendar/" + deadlineId))).json.item;
      assert.deepEqual([item.provenance.kind, item.provenance.calculation.deadlineDay, item.start, item.verified], ["calculated", "2026-03-02", "2026-03-02", false]);
      // A day the app names itself is no way around the calculator: the contract has no such key.
      refused(await data("planner-app", "/calendar", "POST", { workspaceId: "project", id: uuid(), title: "Own day", description: "", input: facts, start: "2026-04-01" }), 400, "app_input");
      // Facts the calculator refuses enter nothing.
      refused(await data("planner-app", "/calendar", "POST", { workspaceId: "project", id: uuid(), title: "No region", description: "", input: withoutRegion }), 422, "missing_inputs");
      // A date somebody set: a manual entry that names the app.
      const hearingId = uuid();
      const hearing = await data("planner-app", "/calendar", "POST", { workspaceId: "project", id: hearingId, title: "Hearing", description: "Room 2.14", kind: "event", start: "2026-05-04T09:30:00+02:00", end: "2026-05-04T11:00:00+02:00" });
      assert.equal(hearing.status, 200, JSON.stringify(hearing.json));
      assert.deepEqual([hearing.json.entry.kind, hearing.json.entry.origin, hearing.json.entry.calculation, hearing.json.entry.allDay, hearing.json.entry.verified], ["event", "manual", null, false, false]);
      assert.match(JSON.stringify((await answer(await call("/workspace/project/calendar/" + hearingId))).json.item.provenance), /planner-app/);
      // No project: the entry belongs to none. It is kept with the assistant's own project and is an entry like every other.
      const dinnerId = uuid();
      const dinner = await data("planner-app", "/calendar", "POST", { workspaceId: null, id: dinnerId, title: "Bar association dinner", description: "", kind: "event", start: "2026-06-11T19:00:00+02:00" });
      assert.equal(dinner.status, 200, JSON.stringify(dinner.json));
      assert.deepEqual([dinner.json.entry.general, dinner.json.entry.projectId, dinner.json.entry.revision, entry.general, entry.revision], [true, "assistant", 1, false, 1]);
      const reply = await data("planner-app", "/calendar", "POST", { workspaceId: null, id: uuid(), title: "Reply to the chamber", description: "", input: { ...facts, triggerDate: "2026-02-10" } });
      assert.deepEqual([reply.status, reply.json.entry.general, reply.json.entry.start, reply.json.entry.origin], [200, true, "2026-03-10", "calculated"]);
      // Whether it has a project is said, never guessed: the key must be there. A project this computer does not have is refused.
      refused(await data("planner-app", "/calendar", "POST", { id: uuid(), title: "Nowhere", description: "", kind: "deadline", start: "2026-05-04" }), 400, "app_input");
      assert.equal((await data("planner-app", "/calendar", "POST", { workspaceId: "no-such-project", id: uuid(), title: "Nowhere", description: "", kind: "deadline", start: "2026-05-04" })).status, 404);

      // Reading: the project's calendar and every project's, in order of time. The task due on 2 March is in it
      // for an app that may read tasks, and is not there for one that may not.
      const titles = async (app, query) => (await data(app, "/calendar?" + query)).json.entries.map((each) => each.kind + ":" + each.title);
      assert.deepEqual(await titles("planner-app", range + "&workspaceId=project"), ["deadline:Statement of defence", "task:File the appeal", "event:Hearing"]);
      assert.deepEqual(await titles("viewer-app", range + "&workspaceId=project"), ["deadline:Statement of defence", "event:Hearing"]);
      const everything = ["deadline:Statement of defence", "deadline:Reply to the chamber", "event:Hearing", "event:Bar association dinner"];
      assert.deepEqual(await titles("viewer-app", range), everything);
      assert.deepEqual((await titles("planner-app", range)).filter((title) => !title.startsWith("task:")), everything);
      assert.deepEqual(await titles("viewer-app", range + "&workspaceId=other"), []);
      const listed = (await data("viewer-app", "/calendar?" + range + "&workspaceId=project")).json.entries[0];
      assert.deepEqual([listed.itemId, listed.origin, listed.calculation.deadlineDay, listed.projectName, listed.general, listed.revision], [deadlineId, "calculated", "2026-03-02", "Alpha lease", false, 1]);
      assert.deepEqual((await data("viewer-app", "/calendar?" + range)).json.entries.map((each) => each.general), [false, true, false, true]);
      refused(await data("viewer-app", "/calendar?from=2026-01-01"), 400, "app_input");
      refused(await data("viewer-app", "/calendar?from=2026-01-01&to=2028-01-01"), 400, "calendar_range");

      // --- Changing, confirming and removing an entry ---------------------------------------------
      const change = (app, itemId, body) => data(app, "/calendar/" + itemId, "PATCH", body);
      const act = (app, itemId, action, body) => data(app, "/calendar/" + itemId + "/" + action, "POST", body);
      for (const app of ["plain-app", "reader-app", "viewer-app"]) {
        refused(await change(app, hearingId, { workspaceId: "project", revision: 1, values: { title: "Refused" } }), 403, "app_scope");
        refused(await act(app, hearingId, "confirm", { workspaceId: "project", revision: 1 }), 403, "app_scope");
        refused(await act(app, hearingId, "remove", { workspaceId: "project", revision: 1 }), 403, "app_scope");
      }
      // Only the fields given change, and the revision moves on.
      const renamed = await change("planner-app", hearingId, { workspaceId: "project", revision: 1, values: { title: "Hearing, room 2.14", status: "completed" } });
      assert.equal(renamed.status, 200, JSON.stringify(renamed.json));
      assert.deepEqual([renamed.json.entry.title, renamed.json.entry.status, renamed.json.entry.start, renamed.json.entry.revision], ["Hearing, room 2.14", "completed", hearing.json.entry.start, 2]);
      // A change made from what the app read before that is refused.
      refused(await change("planner-app", hearingId, { workspaceId: "project", revision: 1, values: { title: "Stale" } }), 409, "calendar_conflict");
      const moved = await change("planner-app", hearingId, { workspaceId: "project", revision: 2, values: { start: "2026-05-05T09:30:00+02:00", end: "2026-05-05T11:00:00+02:00" } });
      assert.deepEqual([moved.status, moved.json.entry.revision, moved.json.entry.title], [200, 3, "Hearing, room 2.14"]);
      // The member confirms the calculated deadline: it no longer needs review.
      const confirmed = await act("planner-app", deadlineId, "confirm", { workspaceId: "project", revision: 1 });
      assert.deepEqual([confirmed.status, confirmed.json.entry.verified, confirmed.json.entry.revision, confirmed.json.entry.origin], [200, true, 2, "calculated"]);
      // A calculated deadline does not get another day by hand without the reason.
      refused(await change("planner-app", deadlineId, { workspaceId: "project", revision: 2, values: { start: "2026-03-04" } }), 400, "override_reason_required");
      // The facts corrected: the server calculates again, and what was confirmed needs review again.
      const recalculated = await change("planner-app", deadlineId, { workspaceId: "project", revision: 2, values: { input: { ...facts, triggerDate: "2026-02-03" } } });
      assert.equal(recalculated.status, 200, JSON.stringify(recalculated.json));
      assert.deepEqual([recalculated.json.entry.start, recalculated.json.entry.origin, recalculated.json.entry.calculation.deadlineDay, recalculated.json.entry.verified, recalculated.json.entry.revision],
        ["2026-03-03", "calculated", "2026-03-03", false, 3]);
      // With the facts, the day is the calculator's; facts it refuses change nothing; only a deadline is calculated.
      refused(await change("planner-app", deadlineId, { workspaceId: "project", revision: 3, values: { input: facts, start: "2026-04-01" } }), 400, "app_input");
      refused(await change("planner-app", deadlineId, { workspaceId: "project", revision: 3, values: { input: withoutRegion } }), 422, "missing_inputs");
      refused(await change("planner-app", hearingId, { workspaceId: "project", revision: 3, values: { input: facts } }), 400, "app_input");
      assert.equal((await answer(await call("/workspace/project/calendar/" + deadlineId))).json.item.revision, 3);
      // Moved by hand with the reason: entered by hand from then on, with the reason and the app that did it.
      const overridden = await change("planner-app", deadlineId, { workspaceId: "project", revision: 3, values: { start: "2026-03-05", reason: "The court extended the period by order of 24 February 2026." } });
      assert.equal(overridden.status, 200, JSON.stringify(overridden.json));
      assert.deepEqual([overridden.json.entry.start, overridden.json.entry.origin, overridden.json.entry.verified, overridden.json.entry.calculation], ["2026-03-05", "manual", false, null]);
      const kept = (await answer(await call("/workspace/project/calendar/" + deadlineId))).json.item.provenance;
      assert.match(kept.reason, /extended the period/);
      assert.match(kept.source, /planner-app/);
      // A key the contract does not know (an app confirms with confirm, never with a field), and an entry asked for under another project.
      refused(await change("planner-app", deadlineId, { workspaceId: "project", revision: 4, values: { verified: true } }), 400, "app_input");
      assert.equal((await change("planner-app", deadlineId, { workspaceId: "other", revision: 4, values: { title: "Elsewhere" } })).status, 404);
      // Removing moves it to the Calendar's trash: gone from every list, still there to restore, and not to be changed meanwhile.
      refused(await act("planner-app", hearingId, "remove", { workspaceId: "project", revision: 1 }), 409, "calendar_conflict");
      const removed = await act("planner-app", hearingId, "remove", { workspaceId: "project", revision: 3 });
      assert.deepEqual([removed.status, removed.json], [200, { removed: true }]);
      assert.deepEqual(await titles("viewer-app", range + "&workspaceId=project"), ["deadline:Statement of defence"]);
      assert.ok((await answer(await call("/workspace/project/calendar/" + hearingId))).json.item.deletedAt);
      assert.equal((await change("planner-app", hearingId, { workspaceId: "project", revision: 4, values: { title: "Back" } })).status, 410);
      // An entry of no project is changed like every other, under the project that keeps it.
      const attended = await change("planner-app", dinnerId, { workspaceId: dinner.json.entry.projectId, revision: 1, values: { status: "completed" } });
      assert.deepEqual([attended.status, attended.json.entry.general, attended.json.entry.status], [200, true, "completed"]);

      // --- The member's projects ----------------------------------------------------------------
      // For an app that reads tasks or the calendar. The assistant's own project is no choice: no project means that one.
      for (const app of ["plain-app", "people-app"]) refused(await data(app, "/projects"), 403, "app_scope");
      for (const app of ["reader-app", "viewer-app", "planner-app"])
        assert.deepEqual((await data(app, "/projects")).json, { projects: [{ id: "project", name: "Alpha lease" }, { id: "other", name: "Other" }] });

      // --- The project's matter -----------------------------------------------------------------
      const directory = (await answer(await call("/back-office?scope=local&schema=1", "GET", undefined, true))).json;
      const save = (body, app) => call("/back-office/records?scope=local" + (app ? "&app=" + app : ""), "POST", { directoryId: directory.directoryId, ...body }, true);
      const matter = (await answer(await save({ objectId: "matters", revision: 0, values: { name: "Alpha lease dispute", fileNumber: "2026/041" } }))).json.record;
      // The project gets the fields of the legal-matter template, and its matter field this matter.
      const template = (await answer(await call("/workspaces/project-templates"))).json.templates.find((each) => each.fields.some((field) => field.type === "backoffice" && field.objectId === "matters"));
      const project = (await answer(await call("/workspace/project/project"))).json;
      const assigned = await answer(await call("/workspace/project/project", "PATCH", { revision: project.revision,
        fields: [...template.fields.map((field) => field.type === "backoffice" && field.objectId === "matters" ? { ...field, value: { directoryId: directory.directoryId, recordIds: [matter.id] } } : field),
          { id: "court_ref", label: "Gerichtliches Aktenzeichen", labelSource: "custom", type: "text", value: "27 O 112/26" },
          { id: "hearing", label: "Termin", labelSource: "custom", type: "date", value: "2026-03-02" },
          { id: "notes", label: "Notizen", labelSource: "custom", type: "text", value: "" }] }));
      assert.equal(assigned.status, 200, JSON.stringify(assigned.json));
      const records = await data("planner-app", "/project-records?workspaceId=project");
      assert.equal(records.status, 200, JSON.stringify(records.json));
      assert.deepEqual(records.json.records.map((record) => [record.objectId, record.id, record.values.name, "url" in record]), [["matters", matter.id, "Alpha lease dispute", false]]);
      // An app that reads no matters gets none; a project with nothing assigned has none.
      assert.deepEqual((await data("plain-app", "/project-records?workspaceId=project")).json, { records: [] });
      assert.deepEqual((await data("planner-app", "/project-records?workspaceId=other")).json, { records: [] });
      assert.equal((await data("planner-app", "/project-records")).status, 400);

      // --- The project's details ------------------------------------------------------------------
      // What the member filled in, as the project's page shows it: a field naming records gives their names.
      refused(await data("planner-app", "/project?workspaceId=project"), 403, "app_scope");
      const sheet = await data("sheet-app", "/project?workspaceId=project&locale=de-DE");
      assert.equal(sheet.status, 200, JSON.stringify(sheet.json));
      assert.deepEqual([sheet.json.project.id, sheet.json.project.name], ["project", "Alpha lease"]);
      const fields = Object.fromEntries(sheet.json.project.fields.map((field) => [field.id, field]));
      assert.deepEqual(fields.matter, { id: "matter", label: "Akten", type: "record", value: "Alpha lease dispute", records: [{ objectId: "matters", id: matter.id, name: "Alpha lease dispute" }], unavailable: 0 });
      assert.deepEqual(fields.client, { id: "client", label: "Mandant", type: "record", value: null, records: [], unavailable: 0 });
      assert.deepEqual(fields.court_ref, { id: "court_ref", label: "Gerichtliches Aktenzeichen", type: "text", value: "27 O 112/26", records: [], unavailable: 0 });
      assert.deepEqual([fields.hearing.type, fields.hearing.value, fields.notes.value], ["date", "2026-03-02", null]);
      // Labels in the app's language; the record's values beyond its name stay with permissions.backOffice.
      assert.equal(Object.fromEntries((await data("sheet-app", "/project?workspaceId=project&locale=en")).json.project.fields.map((field) => [field.id, field.label])).matter, "Matters");
      assert.equal(JSON.stringify(sheet.json).includes("2026/041"), false);
      // A project with nothing filled in reads without Back Office; one that is not on this computer is refused.
      assert.deepEqual((await data("sheet-app", "/project?workspaceId=other")).json, { project: { id: "other", name: "Other", fields: [] } });
      // A field naming a record this member cannot open here (removed, or in another directory) says so; it is not empty.
      await mkdir(join(other, ".legalwork"), { recursive: true });
      await writeFile(join(other, ".legalwork", "project.json"), JSON.stringify({ version: 1, revision: 1, fields: [{ id: "matter", label: "Matters", labelSource: "suggested", type: "backoffice",
        objectId: "matters", multiple: true, value: { directoryId: directory.directoryId, recordIds: [matter.id, uuid()] } }] }));
      assert.deepEqual((await data("sheet-app", "/project?workspaceId=other&locale=en")).json.project.fields,
        [{ id: "matter", label: "Matters", type: "record", value: "Alpha lease dispute", records: [{ objectId: "matters", id: matter.id, name: "Alpha lease dispute" }], unavailable: 1 }]);
      assert.equal((await data("sheet-app", "/project")).status, 400);

      // --- Back Office through an app ---------------------------------------------------------
      const backOffice = async (path, app, method = "GET", body) => answer(await call("/back-office" + path + (path.includes("?") ? "&" : "?") + "scope=local&app=" + app, method, body, true));
      // The model, one record, the records of an object, saving a record. Nothing else answers an app.
      assert.equal((await backOffice("?schema=1", "plain-app")).status, 200);
      refused(await backOffice("", "planner-app"), 403, "app_scope");
      refused(await backOffice("/history/record/" + matter.id, "planner-app"), 403, "app_scope");
      refused(await backOffice("/model", "planner-app", "PUT", {}), 403, "app_scope");
      refused(await backOffice("/records/matters", "no-such-app"), 400, "app_unknown");
      // Reading: only the objects app.json lists.
      assert.deepEqual((await backOffice("/records/matters", "planner-app")).json.records.map((record) => record.id), [matter.id]);
      refused(await backOffice("/records/matters", "plain-app"), 403, "app_scope");
      refused(await backOffice("/records/matters", "people-app"), 403, "app_scope");
      // The record query reads the same, page by page: of the types app.json lists, without search, filters or sorting
      // (they read linked records' names), and links only to records of types the app may read.
      const client = (await answer(await save({ objectId: "clients", revision: 0, values: { name: "Weber GmbH" } }))).json.record;
      assert.equal((await answer(await save({ id: matter.id, objectId: "matters", revision: matter.revision, values: { clients: [client.id] } }))).status, 200);
      const queried = (await backOffice("/query", "planner-app", "POST", { objectId: "matters", limit: 200 })).json;
      assert.deepEqual([queried.records.map((record) => record.id), queried.links, queried.total], [[matter.id], [], 1]);
      refused(await backOffice("/query", "plain-app", "POST", { objectId: "matters" }), 403, "app_scope");
      refused(await backOffice("/query", "people-app", "POST", { objectId: "matters" }), 403, "app_scope");
      refused(await backOffice("/query", "planner-app", "POST", { objectId: "clients" }), 403, "app_scope");
      refused(await backOffice("/query", "planner-app", "POST", { objectId: "matters", query: "Weber" }), 403, "app_scope");
      refused(await backOffice("/query", "planner-app", "POST", { objectId: "matters", sortField: "clients" }), 403, "app_scope");
      refused(await backOffice("/query", "planner-app", "POST", { objectId: "matters", filterCriteria: { mode: "all", conditions: [{ fieldId: "clients", operator: "is", values: [client.id] }] } }), 403, "app_scope");
      refused(await backOffice("/query", "planner-app", "POST", { objectId: "matters", ids: [client.id] }), 403, "app_scope");
      assert.deepEqual((await backOffice("/record-page?ids=" + matter.id, "planner-app")).json.rows.map((row) => row.record.id), [matter.id]);
      assert.deepEqual((await backOffice("/record-page?ids=" + matter.id, "people-app")).json.rows, []);
      // Writing: only the objects under write, and a record stays in the object it is in.
      refused(await answer(await save({ objectId: "matters", revision: 0, values: { name: "Refused" } }, "planner-app")), 403, "app_scope");
      const person = await answer(await save({ objectId: "people", revision: 0, values: { name: "Dr. Jana Weber" } }, "people-app"));
      assert.equal(person.status, 200, JSON.stringify(person.json));
      refused(await answer(await save({ id: matter.id, objectId: "people", revision: matter.revision, values: { name: "Taken over" } }, "people-app")), 403, "app_scope");
      refused(await answer(await save({ objectId: "people", revision: 0, values: { name: "Private" }, privateDraft: true }, "people-app")), 403, "app_scope");
      assert.equal((await backOffice("/records/matters", "planner-app")).json.records[0].values.name, "Alpha lease dispute");

      // --- A computer that only reads ---------------------------------------------------------
      config.readOnly = true;
      assert.equal((await data("planner-app", "/tasks", "POST", { id: uuid(), create: true, values: { title: "Read-only" } })).status, 403);
      assert.equal((await data("planner-app", "/calendar", "POST", { workspaceId: "project", id: uuid(), title: "Read-only", description: "", input: facts })).status, 403);
      assert.equal((await change("planner-app", deadlineId, { workspaceId: "project", revision: 4, values: { title: "Read-only" } })).status, 403);
      assert.equal((await act("planner-app", deadlineId, "remove", { workspaceId: "project", revision: 4 })).status, 403);
      assert.equal((await data("planner-app", "/tasks")).status, 200);
      assert.equal((await data("plain-app", "/deadline", "POST", { input: facts })).status, 200);
      console.log("app data checks passed");
    } finally { await server.stop(); }
  `);
  try {
    const child = Bun.spawn([process.execPath, script], { env: { ...process.env, XDG_CONFIG_HOME: root, LEGALWORK_RUNTIME_DB: join(root, "runtime.sqlite") }, stdout: "pipe", stderr: "pipe" });
    const [output, errors, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(`${output}\n${errors}`).toContain("app data checks passed");
    expect(code).toBe(0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 120_000);
