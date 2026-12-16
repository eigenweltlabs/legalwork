import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("assistant HTTP provisioning, scheduling, source scope, delegation and permissions", async () => {
  const root = await mkdtemp(join(tmpdir(), "assistant-http-"));
  const script = join(root, "test.mjs");
  await writeFile(script, `
    import assert from "node:assert/strict";
    import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
    import { dirname, join } from "node:path";
    const { startServer } = await import(${JSON.stringify(new URL("./server.ts", import.meta.url).href)});
    const { nativeAssistantFixture } = await import(${JSON.stringify(new URL("./assistant-engine.test-support.ts", import.meta.url).href)});
    const { writeEigenweltConnection } = await import(${JSON.stringify(new URL("./eigenwelt-connection-store.ts", import.meta.url).href)});
    const { ensureWikiAgentToken, grantWikiAgentSession } = await import(${JSON.stringify(new URL("./wiki/agent-access.ts", import.meta.url).href)});
    const { activeCaptureProfile, isTimekeepingProject } = await import(${JSON.stringify(new URL("./time-capture/profile.ts", import.meta.url).href)});
    const root = process.env.XDG_CONFIG_HOME, folder = join(root, "matter");
    await mkdir(folder);
    const sessions = new Map(); const deliveries = []; const finished = new Set(); const notices = new Map();
    let failSend = false, rejectSend = false, failReads = false; const running = new Set(); const disposals = [];
    let pendingApprovals = [], pendingQuestions = []; const attentionReplies = [];
    const engine = Bun.serve({ port: 0, fetch: nativeAssistantFixture(async request => {
      const url = new URL(request.url), path = url.pathname;
      const directory = decodeURIComponent(request.headers.get("x-opencode-directory") || url.searchParams.get("directory") || folder);
      if (path === "/permission") return Response.json(pendingApprovals);
      if (path === "/question") return Response.json(pendingQuestions);
      if (path.startsWith("/api/session/")) return new Response(null, { status: 404 });
      if ((path.startsWith("/permission/") || path.startsWith("/question/")) && path.endsWith("/reply")) {
        attentionReplies.push({ path, body: await request.json() });
        pendingApprovals = []; pendingQuestions = [];
        return Response.json(true);
      }
      if (path.endsWith("/children")) return Response.json([]);
      if (path.endsWith("/abort")) { running.delete(path.split("/")[2]); return Response.json(true); }
      if (path === "/session/status") return failReads ? new Response(null, { status: 503 }) : Response.json(Object.fromEntries([...running].map(id => [id, { type: "busy" }])));
      if (path === "/instance/dispose") { disposals.push(directory); running.clear(); return Response.json(true); }
      if (path === "/session" && request.method === "GET") return Response.json([...sessions.values()]);
      if (path === "/session" && request.method === "POST") {
        const id = "chat-" + sessions.size;
        const session = { id, title: (await request.json()).title, directory, time: { created: Date.now(), updated: Date.now() }, version: "1", slug: id, projectID: "project" };
        sessions.set(id, session); return Response.json(session);
      }
      if (path.endsWith("/prompt_async")) { const sessionId = path.split("/")[2]; const input = await request.json(); deliveries.push({ sessionId, directory, ...input }); if (!failSend) { running.add(sessionId); if (input.messageID) notices.set(input.messageID, { info: { id: input.messageID, sessionID: sessionId, role: "user" }, parts: input.parts }); } return rejectSend ? Response.json({ error: { message: "Register this project first" } }, { status: 409 }) : new Response(null, { status: failSend ? 503 : 204 }); }
      if (path.endsWith("/todo")) return failReads ? new Response(null, { status: 503 }) : Response.json([{ content: "Review draft", status: "pending", priority: "medium" }]);
      if (path.endsWith("/message")) return failReads ? new Response(null, { status: 503 }) : Response.json([...Array.from(notices.values()).filter(message => message.info.sessionID === path.split("/")[2]), { info: { id: "last-reply", sessionID: path.split("/")[2], role: "assistant", time: { created: Date.now(), ...(finished.has(path.split("/")[2]) ? { completed: Date.now() } : {}) }, finish: finished.has(path.split("/")[2]) ? "stop" : undefined, providerID: "fixture-provider", modelID: "chosen-model" }, parts: [{ type: "text", text: "Draft ready; awaiting partner review." }, { type: "text", synthetic: true, text: "hidden reminder" }, { type: "tool", tool: "todowrite", state: { status: "completed", input: {}, metadata: { todos: [{ content: "Review draft", status: "pending", priority: "medium" }] }, output: "[]" } }] }]);
      if (path.includes("/message/")) return notices.has(path.split("/").at(-1)) ? Response.json(notices.get(path.split("/").at(-1))) : new Response(null, { status: 404 });
      if (path.startsWith("/session/")) { const item = sessions.get(path.split("/")[2]); return item ? Response.json(item) : new Response(null, { status: 404 }); }
      return Response.json({});
    }, folder) });
    const config = { host: "127.0.0.1", port: 0, token: "fixture", hostToken: "host", configPath: join(root, "server.json"), projectsDirectory: join(root, "projects"),
      opencodeBaseUrl: engine.url.origin, approval: { mode: "auto", timeoutMs: 1000 }, corsOrigins: [],
      workspaces: [{ id: "matter", name: "Matter", path: folder, preset: "starter", workspaceType: "local", baseUrl: engine.url.origin }],
      authorizedRoots: [root], readOnly: false, startedAt: 0, tokenSource: "cli", hostTokenSource: "cli", logFormat: "pretty", logRequests: false };
    const recordings = Array.from({ length: 105 }, (_, index) => ({ id: "rec-" + index, title: "Recording " + index, createdAt: 1000 - index, durationMs: 1000, status: "complete", segmentCount: 1, projectIds: [], error: null }));
    const recorderCalls = [];
    config.recorder = {
      status: () => ({ available: true, recordingActive: false, liveTranscriptActive: false, fileName: null, error: null }),
      setLiveTranscript: () => { throw new Error("Not used"); },
      library: {
        list: async () => recordings,
        read: async id => { const meta = recordings.find(item => item.id === id); return meta ? { meta, segments: [{ startMs: 0, text: id === "rec-104" ? "Needle client transcript" : "Long transcript ".repeat(1000) }] } : null; },
        rename: async (id, title) => { recordings.find(item => item.id === id).title = title; },
        link: async (id, projectId, linked) => { const item = recordings.find(item => item.id === id); item.projectIds = linked ? [...new Set([...item.projectIds, projectId])] : item.projectIds.filter(id => id !== projectId); },
        trash: async id => { recordings.splice(recordings.findIndex(item => item.id === id), 1); },
        control: async input => { recorderCalls.push(input); return { ok: true, recording: null }; },
      },
    };
    // This fixture exercises manual hand-off even when it runs after 18:00.
    const capture = await activeCaptureProfile(config);
    await mkdir(dirname(capture.path), { recursive: true });
    await writeFile(capture.path, JSON.stringify({ settings: { calendar: true, tasks: true }, days: {}, lastRun: 0, lastScheduledSlot: Date.now() }));
    const server = await startServer(config), base = "http://127.0.0.1:" + server.port;
    const call = (path, method="GET", body, token="fixture") => fetch(base + path, { method, headers: { authorization: "Bearer " + token, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const entitlement = { plan: "plus", subscriptionStatus: "active", trialEndsAt: null, features: [], seats: 1,
      usage: { window: "month", allowanceCents: 1000, remainingCents: 1000, usedPercent: 0, resetsAt: null,
        dailyAllowanceCents: 1000, dailyRemainingCents: 1000, dailyUsedPercent: 0, extraUsageEnabled: false, prepaidBalanceCents: 0 } };
    const subscribe = (plan = "plus", subscriptionStatus = "active") => writeEigenweltConnection(config, {
      platformToken: "fixture-subscription", platformTokenExpiresAt: Date.now() + 3600000,
      entitlements: { ...entitlement, plan, subscriptionStatus },
    });
    try {
      // Setup runs in the Assistant's project before any plan: it is made without a chat, by the host only.
      const setupCall = () => fetch(base + "/assistant/workspace", { method: "POST", headers: { "x-legalwork-host-token": "host" } });
      const setup = await setupCall();
      assert.equal(setup.status, 200);
      const setupProject = (await setup.json()).workspace;
      assert.equal(setupProject.preset, "main-assistant");
      assert.equal(sessions.size, 0, "Setup must not create an Assistant chat");
      assert.equal((await (await setupCall()).json()).workspace.id, setupProject.id, "Setup reuses the Assistant's project");
      assert.equal((await call("/assistant/workspace", "POST", {})).status, 401, "A client token cannot create the Assistant's project");
      const unpaid = await call("/assistant/current", "POST", {});
      assert.equal(unpaid.status, 403); assert.equal((await unpaid.json()).code, "assistant_subscription_required");
      assert.equal(sessions.size, 0, "Unpaid visits must not create an Assistant chat");
      const launcherSearch = await call("/launcher/search?q=Matter&kinds=projects");
      assert.equal(launcherSearch.status, 200, "Local project search needs no cloud setup or Assistant subscription");
      assert.ok((await launcherSearch.json()).items.some(item => item.kind === "projects" && item.id === "matter"));
      const launcherCurrent = await call("/assistant/conversations/current");
      assert.equal(launcherCurrent.status, 200);
      assert.equal((await launcherCurrent.json()).conversation, null);
      assert.equal(sessions.size, 0, "Opening the launcher must not provision an Assistant chat");
      await subscribe("sync");
      assert.equal((await call("/assistant/current", "POST", {})).status, 403);
      await subscribe("plus", "canceled");
      assert.equal((await call("/assistant/current", "POST", {})).status, 403);
      await subscribe();
      assert.equal((await call("/assistant/current", "POST", {}, "wrong")).status, 401);
      for (const path of ["/assistant/cloud", "/assistant/channel-history", "/assistant/channel-days", "/assistant/channel-context"])
        assert.equal((await call(path)).status, 404, "Cloud-only routes must not ship in the local assistant");
      assert.equal((await call("/assistant/cloud", "POST", {})).status, 404);
      assert.equal((await call("/assistant/cloud", "DELETE")).status, 404);
      assert.equal((await call("/cloud-sync/status")).status, 404);
      for (const path of ["checkpoint", "resume", "ready", "projects/matter/prepare"])
        assert.equal((await call("/cloud-sync/" + path, "POST", {})).status, 404);
      const projectFields = [{ id: "our_client", label: "Our client", type: "text", value: null }];
      const [a, b] = await Promise.all([call("/assistant/current", "POST", { projectFields }), call("/assistant/current", "POST", {})]);
      const assistant = await a.json(); assert.deepEqual(await b.json(), assistant);
      assert.equal(assistant.workspace.preset, "main-assistant");
      assert.equal(assistant.workspace.path, await realpath(join(root, "projects", assistant.workspace.id)));
      assert.equal(assistant.workspace.contentPath, join(assistant.workspace.path, "files"));
      assert.equal(sessions.size, 1);
      await subscribe("sync");
      assert.equal((await call("/workspace/" + assistant.workspace.id + "/opencode/session/" + assistant.day.sessionId + "/prompt", "POST", { text: "Must not run" })).status, 403);
      assert.equal((await call("/assistant/delegate", "POST", {})).status, 403);
      assert.equal((await call("/workspace/" + assistant.workspace.id + "/sessions/" + assistant.day.sessionId + "/dispatch", "POST", { kind: "synthetic", text: "Must not run" })).status, 403);
      assert.equal((await call("/assistant/history")).status, 200);
      await subscribe("pro", "trialing");
      assert.equal((await call("/assistant/current", "POST", {})).status, 200, "Pro trials include the Assistant without a feature flag");
      assert.deepEqual(assistant.profile, { name: null, icon: "flower" });
      assert.equal((await (await call("/assistant/onboarding")).json()).needed, true);
      assert.equal((await (await call("/assistant/onboarding")).json()).greetingUnread, true);
      const viewed = await (await call("/assistant/onboarding/view", "POST")).json();
      assert.equal(viewed.greetingUnread, false); assert.equal(viewed.needed, true);
      for (const invalid of [{ name: " " }, { name: "x".repeat(61) }, { icon: "unknown" }, { name: "Josi", icon: "bird" }]) {
        assert.equal((await call("/assistant/onboarding", "POST", invalid)).status, 400);
      }
      assert.equal((await call("/assistant/onboarding", "POST", { icon: "bird" })).status, 409);
      const naming = await (await call("/assistant/name", "POST", { name: "Josi" })).json();
      assert.equal(naming.showAvatarPicker, true); assert.equal(naming.onboarding.agentNamed, true);
      const named = naming.onboarding;
      assert.equal(named.step, "avatar"); assert.equal(named.sessionId, assistant.day.sessionId);
      assert.deepEqual((await (await call("/assistant")).json()).profile, { name: "Josi", icon: "flower" });
      const chosen = await (await call("/assistant/onboarding", "POST", { icon: "professional_bear" })).json();
      assert.equal(chosen.needed, false); assert.equal(chosen.step, "complete");
      for (const icon of ["flower", "dot", "bird", "professional_bear", "professional_fox", "professional_owl"]) {
        assert.equal((await call("/assistant/profile", "PATCH", { name: null, icon })).status, 200);
        assert.deepEqual((await (await call("/assistant/current", "POST", {})).json()).profile, { name: null, icon });
      }
      assert.equal((await call("/assistant/profile", "PATCH", { name: "Momo", icon: "otter" })).status, 200);
      assert.equal((await (await call("/assistant/onboarding")).json()).needed, false);
      assert.equal((await call("/assistant/onboarding", "GET", undefined, "wrong")).status, 401);
      assert.equal((await (await call("/assistant/current", "POST", {})).json()).workspace.name, "Momo");
      assert.equal((await call("/assistant/profile", "PATCH", { name: " ", icon: "otter" })).status, 400);
      assert.equal((await call("/assistant/profile", "PATCH", { name: "Momo", icon: "unknown" })).status, 400);
      const originalProjects = config.workspaces;
      config.workspaces = Array.from({ length: 500 }, (_, index) => ({ ...originalProjects[0], id: "project-" + String(index).padStart(4, "0"), name: "Project " + String(index).padStart(4, "0") }));
      let cursor = "", listed = [];
      do {
        const page = await (await call("/assistant/projects?limit=50" + (cursor ? "&cursor=" + cursor : ""))).json();
        listed.push(...page.projects.map(project => project.id)); cursor = page.nextCursor;
      } while (cursor);
      assert.equal(new Set(listed).size, 500); assert.equal(listed.length, 500);
      assert.equal((await (await call("/assistant/projects?query=0499")).json()).projects[0].id, "project-0499");
      config.workspaces.push({ ...originalProjects[0], id: "aster", name: "Project Aster" }, { ...originalProjects[0], id: "alster", name: "Alster" });
      const firstMatch = await (await call("/assistant/projects?query=alster&limit=1")).json();
      assert.equal(firstMatch.projects[0].id, "alster"); assert.equal(firstMatch.projects[0].match, "exact");
      const secondMatch = await (await call("/assistant/projects?query=alster&limit=1&cursor=" + firstMatch.nextCursor)).json();
      assert.equal(secondMatch.projects[0].id, "aster"); assert.equal(secondMatch.projects[0].match, "approximate"); assert.equal(secondMatch.nextCursor, null);
      assert.equal((await call("/assistant/projects?query=other&cursor=" + firstMatch.nextCursor)).status, 400);
      config.workspaces = originalProjects;
      assert.equal((await (await call("/assistant/history")).json()).days[0].sessionId, assistant.day.sessionId);
      assert.deepEqual((await (await call("/assistant")).json()).day, assistant.day);
      assert.equal((await call("/assistant/history?before=bad")).status, 400);
      const schedule = await (await call("/workspace/" + assistant.workspace.id + "/scheduled-tasks", "POST", {
        title: "Morning brief", prompt: "Review open projects", sessionId: assistant.day.sessionId, reuseChat: true, pinSession: true, projectAccess: "project",
        schedule: { kind: "rrule", startAt: "2099-10-08T06:00:00", timeZone: "Europe/Berlin", rrule: "FREQ=DAILY" }
      })).json();
      assert.equal(schedule.task.sessionId, null); assert.equal(schedule.task.reuseChat, false); assert.equal(schedule.task.projectAccess, "all"); assert.equal(schedule.task.pinSession, false);
      const project = await (await call("/assistant/projects", "POST", { name: "Acquisition" })).json();
      assert.equal(project.project.path, await realpath(join(root, "projects", project.project.id)));
      assert.equal(project.project.contentPath, join(project.project.path, "files"));
      assert.deepEqual(project.details.fields, projectFields);
      const metadata = await call("/workspace/" + project.project.id + "/project/metadata", "PATCH", { revision: project.details.revision, values: { our_client: "Nordstern GmbH" } });
      assert.equal(metadata.status, 200);
      assert.equal((await call("/workspace/" + project.project.id + "/project/metadata", "PATCH", { revision: project.details.revision, values: { our_client: "Wrong stale update" } })).status, 409);
      const byClient = await (await call("/assistant/projects?query=Nordstern")).json();
      assert.equal(byClient.projects[0].id, project.project.id); assert.equal(byClient.projects[0].match, "metadata");
      for (const projectId of ["matter", project.project.id]) {
        assert.equal((await call("/workspace/" + projectId + "/tasks", "POST", { title: "Review escrow", projectId, dueDate: "2099-10-08" })).status, 201);
        assert.equal((await call("/workspace/" + projectId + "/calendar", "POST", { title: "Escrow filing", kind: "deadline", start: "2099-10-09", source: "Fixture" })).status, 200);
      }
      const tasks = await (await call("/assistant/tasks?query=ESCROW&limit=1")).json();
      assert.equal(tasks.items.length, 1); assert.ok(tasks.nextCursor); assert.equal(tasks.items[0].dueDate, "2099-10-08");
      const moreTasks = await (await call("/assistant/tasks?query=escrow&limit=1&cursor=" + tasks.nextCursor)).json();
      assert.equal(moreTasks.items.length, 1); assert.notEqual(tasks.items[0].id, moreTasks.items[0].id); assert.equal(moreTasks.nextCursor, null);
      assert.equal((await (await call("/assistant/tasks?query=escrow&projectId=matter")).json()).items.length, 1);
      const calendarQuery = "/assistant/calendar?from=2099-10-01&to=2099-11-01&kind=deadline&query=escrow&limit=1";
      const deadlines = await (await call(calendarQuery)).json();
      assert.equal(deadlines.items.length, 1); assert.equal(deadlines.items[0].verified, false); assert.equal(deadlines.items[0].start, "2099-10-09");
      const moreDeadlines = await (await call(calendarQuery + "&cursor=" + deadlines.nextCursor)).json();
      assert.equal(moreDeadlines.items.length, 1); assert.notEqual(deadlines.items[0].itemId, moreDeadlines.items[0].itemId);
      assert.equal((await call("/assistant/sessions/search?query=escrow&scope=project")).status, 400);
      assert.equal((await call("/assistant/calendar?from=2099-10-01&to=2099-09-01")).status, 400);
      const inbox = await (await call("/workspace/" + assistant.workspace.id + "/tasks", "POST", { title: "General follow-up", dueDate: "2099-10-07" })).json();
      const globalRange = "?from=2099-10-01&to=2099-11-01";
      const uiCalendar = await (await call("/calendar/occurrences" + globalRange)).json();
      const assistantCalendar = await (await call("/assistant/calendar" + globalRange)).json();
      assert.deepEqual(assistantCalendar.items.map(item => item.id).sort(), uiCalendar.occurrences.map(item => item.id).sort());
      assert.ok(assistantCalendar.items.some(item => item.itemId === inbox.task.id && item.projectId === null));
      const scheduleSearch = await (await call("/scheduled-tasks?limit=1")).json();
      assert.equal(scheduleSearch.tasks.length, 1); assert.ok(scheduleSearch.tasks[0].workspaceId);
      assert.equal(scheduleSearch.tasks[0].prompt, undefined);
      const recordingsPage = await (await call("/assistant/recordings?limit=2")).json();
      assert.equal(recordingsPage.items.length, 2); assert.ok(recordingsPage.nextCursor);
      const nextRecordings = await (await call("/assistant/recordings?limit=2&cursor=" + recordingsPage.nextCursor)).json();
      assert.equal(nextRecordings.items[0].id, "rec-2");
      assert.equal((await call("/assistant/recordings?query=changed&cursor=" + recordingsPage.nextCursor)).status, 400);
      const emptySearch = await (await call("/assistant/recordings?query=needle&searchTranscripts=true")).json();
      assert.equal(emptySearch.items.length, 0); assert.ok(emptySearch.nextCursor);
      const foundRecording = await (await call("/assistant/recordings?query=needle&searchTranscripts=true&cursor=" + emptySearch.nextCursor)).json();
      assert.equal(foundRecording.items[0].id, "rec-104");
      const transcript = await (await call("/assistant/recordings/rec-1?limit=50")).json();
      assert.equal(transcript.transcript.length, 50); assert.equal(transcript.nextOffset, 50);
      assert.equal((await call("/assistant/recordings/rec-1", "PATCH", { title: "Client call" })).status, 200);
      assert.equal((await call("/assistant/recordings/rec-1/project", "POST", { projectId: "missing", linked: true })).status, 404);
      const linked = await (await call("/assistant/recordings/rec-1/project", "POST", { projectId: "matter", linked: true })).json();
      assert.deepEqual(linked.recording.projectIds, ["matter"]);
      const filtered = await (await call("/assistant/recordings?projectId=matter")).json();
      assert.equal(filtered.items[0].title, "Client call");
      assert.equal((await call("/assistant/recorder", "GET")).status, 200);
      assert.equal((await call("/assistant/recorder", "POST", { action: "stop" })).status, 400);
      assert.equal((await call("/assistant/recorder", "POST", { action: "start", sources: ["microphone"] })).status, 200);
      assert.deepEqual(recorderCalls.at(-1), { action: "start", sources: ["microphone"] });
      assert.equal((await call("/assistant/recordings/rec-1", "DELETE")).status, 200);
      assert.equal((await call("/assistant/recordings/rec-1")).status, 404);
      assert.equal((await call("/assistant/recordings/..%2Fsecret", "DELETE")).status, 400);

      await writeFile(join(assistant.workspace.contentPath, "request.txt"), "Nordstern GmbH agreement for review");
      const share = { workspaceId: assistant.workspace.id, sessionId: assistant.day.sessionId, path: "request.txt", title: "Agreement" };
      const shared = await call("/assistant/share-file", "POST", share);
      assert.equal(shared.status, 200);
      assert.equal((await shared.json()).file.path, "request.txt");
      await mkdir(join(assistant.workspace.path, ".legalwork"), { recursive: true });
      await writeFile(join(assistant.workspace.path, ".legalwork", "attachment.txt"), "Local attachment");
      const attachment = await call("/assistant/share-file", "POST", { ...share, path: ".legalwork/attachment.txt" });
      assert.equal(attachment.status, 200);
      assert.equal((await attachment.json()).file.path, ".legalwork/attachment.txt");
      assert.equal((await call("/assistant/share-file", "POST", { ...share, path: "missing.md" })).status, 404);
      assert.equal((await call("/assistant/share-file", "POST", { ...share, path: "../outside.md" })).status, 400);
      assert.equal((await call("/assistant/share-file", "POST", { ...share, path: "." })).status, 404);
      assert.equal((await call("/assistant/share-file", "POST", { ...share, workspaceId: project.project.id })).status, 403);
      const reportInput = { version: 1, catalog: "legalwork-1", mode: "report", title: "Morning briefing", queries: {}, program: 'root = Text("Priorities")' };
      const reportArgs = { workspaceId: assistant.workspace.id, sessionId: assistant.day.sessionId, sourceSessionId: assistant.day.sessionId, key: "morning-briefing-2026-10-28", input: reportInput };
      const reportResponse = await call("/assistant/save-report", "POST", reportArgs);
      assert.equal(reportResponse.status, 200);
      const report = await reportResponse.json();
      assert.equal(report.view.owner.id, assistant.workspace.id);
      assert.ok(report.markdown.includes(report.reference));
      assert.equal(JSON.parse(await readFile(join(assistant.workspace.contentPath, report.path), "utf8")).id, report.view.id);
      const reportRetry = await call("/assistant/save-report", "POST", reportArgs);
      assert.deepEqual(await reportRetry.json(), report);
      const reportCard = await call("/assistant/share-file", "POST", { ...share, path: report.path, title: report.view.title });
      assert.equal((await reportCard.json()).file.documentType, "report");
      assert.equal((await call("/assistant/save-report", "POST", { ...reportArgs, workspaceId: project.project.id })).status, 403);
      assert.equal((await call("/assistant/save-report", "POST", { ...reportArgs, sourceSessionId: "other" })).status, 400);
      assert.equal((await call("/assistant/save-report", "POST", { ...reportArgs, input: { ...reportInput, title: "Changed" } })).status, 409);
      await writeFile(join(project.project.contentPath, "review.md"), "Provider-side review");
      const projectShare = { ...share, projectId: project.project.id, path: "review.md", title: "Provider-side review" };
      const projectCard = await call("/assistant/share-file", "POST", projectShare);
      assert.equal(projectCard.status, 200);
      assert.deepEqual((await projectCard.json()).file, { path: "review.md", title: "Provider-side review", size: 20,
        source: { workspaceId: project.project.id, workspaceRoot: await realpath(project.project.contentPath), projectName: project.project.name } });
      await assert.rejects(readFile(join(assistant.workspace.contentPath, "review.md")), { code: "ENOENT" }, "Sharing references the original instead of copying it");
      assert.equal((await call("/assistant/share-file", "POST", { ...projectShare, path: "../private.md" })).status, 400);
      assert.equal((await call("/assistant/share-file", "POST", { ...projectShare, path: "missing.md" })).status, 404);
      assert.equal((await call("/assistant/share-file", "POST", { ...projectShare, projectId: "unknown-project" })).status, 404);
      assert.equal((await call("/assistant/react", "POST", { workspaceId: assistant.workspace.id, sessionId: assistant.day.sessionId, assistantMessageId: "last-reply", emoji: "👍" })).status, 409);

      await writeFile(join(root, "outside.txt"), "Out of scope");
      const input = { files: ["request.txt"], workspaceId: project.project.id, sourceWorkspaceId: assistant.workspace.id, sourceSessionId: assistant.day.sessionId, title: "Review terms", conversationLanguage: "en", prompt: "Compare liability clauses and write the memorandum in German", scope: "Save a draft for partner review. Do not contact the counterparty." };
      assert.equal((await call("/assistant/delegate", "POST", { ...input, sourceWorkspaceId: "matter" })).status, 400);
      assert.equal((await call("/assistant/delegate", "POST", { ...input, workspaceId: assistant.workspace.id })).status, 400);
      const beforeBadFile = sessions.size;
      assert.equal((await call("/assistant/delegate", "POST", { ...input, files: [join(root, "outside.txt")] })).status, 403);
      assert.equal(sessions.size, beforeBadFile);
      const result = await (await call("/assistant/delegate", "POST", input)).json();
      assert.equal(result.files.length, 1);
      assert.equal(await readFile(join(project.project.contentPath, result.files[0].path), "utf8"), "Nordstern GmbH agreement for review");
      assert.ok(deliveries[0].parts[1].text.includes(result.files[0].path));
      assert.ok(deliveries[0].parts[1].text.includes("legalwork_project_set_metadata"), "Metadata discovery is required even without initializeProject");
      assert.ok(deliveries[0].parts[1].text.includes("Fill missing source-supported client and matter metadata"));
      assert.equal(result.ok, true); assert.equal(result.delegation.workspaceId, project.project.id);
      assert.equal(result.delegation.scope, input.scope); assert.equal(result.delegation.status, "started");
      assert.equal(result.resultDelivery, "automatic");
      assert.ok(result.nextAction.includes("finish this turn silently"));
      assert.ok(result.nextAction.includes("do not fill the gap with a late acknowledgement"), "Dispatch must not trigger a second acknowledgement");
      assert.ok(result.nextAction.includes("A first-action bubble reaction is a complete acknowledgement"));
      assert.ok(result.nextAction.includes("no useful authorized work can proceed without the answer or approval"));
      assert.equal(deliveries.length, 1); assert.equal(deliveries[0].directory, project.project.path);
      assert.equal(deliveries[0].agent, "legalwork"); assert.deepEqual(deliveries[0].model, { providerID: "fixture-provider", modelID: "chosen-model" });
      assert.equal(deliveries[0].parts[0].text, input.title + "\\n\\n" + input.scope);
      assert.equal(deliveries[0].parts[1].synthetic, true);
      assert.ok(!deliveries[0].parts[0].text.includes(result.files[0].path));
      assert.deepEqual(deliveries[0].parts[0].metadata.legalworkSharedFiles, [{ name: "request.txt", path: result.files[0].path, bytes: result.files[0].bytes }]);
      assert.equal(result.delegation.conversationLanguage, "en");
      assert.ok(deliveries[0].parts[1].text.includes("Conversation language: en"));
      assert.ok(deliveries[0].parts[1].text.includes("write the memorandum in German"));
      assert.ok(deliveries[0].parts[1].text.includes("Keep requested documents in their separately specified language"));
      assert.equal((await call("/assistant/delegate", "POST", { ...input, conversationLanguage: "" })).status, 400);
      assert.deepEqual(deliveries[0].parts[0].metadata.legalworkAssistantSender, { name: "Momo", icon: "otter" });
      pendingApprovals = [{ id: "approval-1", sessionID: result.delegation.sessionId, permission: "edit", patterns: ["report.docx"], metadata: { description: "Save proposed report edits" } }];
      pendingQuestions = [{ id: "question-1", sessionID: result.delegation.sessionId, questions: [{ header: "Scope", question: "Which agreement?", options: [{ label: "A", description: "First" }], custom: true }] }];
      const attention = await (await call("/assistant/attention")).json();
      assert.equal(attention.items.length, 2); assert.deepEqual(attention.unavailable, []);
      const approval = attention.items.find(item => item.kind === "approval");
      assert.equal(approval.visible, false, "Reading a request must not show it");
      assert.deepEqual((await (await call("/assistant/attention?presented=true")).json()).items, []);
      assert.equal((await call("/assistant/attention/present", "POST", approval)).status, 400, "A card needs a user-facing explanation");
      assert.equal((await call("/assistant/attention/visibility", "POST", { ...approval, visible: true })).status, 409, "Visibility cannot promote an unpresented request");
      const presentation = { ...approval, title: "Approve report edits?", description: "Allow the project to save its proposed changes to report.docx." };
      assert.equal((await call("/assistant/attention/present", "POST", presentation)).status, 200);
      const shown = (await (await call("/assistant/attention?presented=true")).json()).items;
      assert.equal(shown.length, 1, "The unrelated question stays off the panel");
      assert.equal(shown[0].presentation.title, presentation.title);
      assert.equal(shown[0].visible, true);
      assert.equal((await call("/assistant/attention/visibility", "POST", { ...approval, visible: false })).status, 200);
      assert.equal((await call("/assistant/attention/present", "POST", presentation)).status, 200);
      const hidden = (await (await call("/assistant/attention?presented=true")).json()).items;
      assert.equal(hidden.length, 1, "Retries do not duplicate cards");
      assert.equal(hidden[0].visible, false, "Retries do not reopen hidden cards");
      assert.equal(hidden[0].presentedAt, shown[0].presentedAt);
      assert.equal(attentionReplies.length, 0, "Hiding does not approve or reject");
      assert.equal((await (await call("/assistant/attention")).json()).items.find(item => item.id === approval.id).visible, false);
      assert.equal((await call("/assistant/attention/reply", "POST", { ...approval, reply: "once", revision: "old" })).status, 409);
      assert.equal((await call("/assistant/attention/reply", "POST", { ...approval, reply: "once", workspaceId: "matter" })).status, 404);
      assert.equal((await call("/assistant/attention/reply", "POST", { ...approval, reply: "always" })).status, 400);
      assert.equal((await call("/assistant/follow-up", "POST", { workspaceId: approval.workspaceId, sessionId: approval.sessionId, prompt: "Skip this approval" })).status, 409);
      assert.equal(attentionReplies.length, 0);
      assert.equal((await call("/assistant/attention/reply", "POST", { ...approval, reply: "once" })).status, 200);
      assert.deepEqual(attentionReplies, [{ path: "/permission/approval-1/reply", body: { reply: "once" } }]);
      assert.equal((await call("/assistant/attention/reply", "POST", { ...approval, reply: "once" })).status, 409);
      assert.deepEqual((await (await call("/assistant/attention?presented=true")).json()).items, [], "Answered cards disappear");
      const queued = await (await call("/assistant/follow-up", "POST", { workspaceId: approval.workspaceId, sessionId: approval.sessionId, prompt: "Use agreement A" })).json();
      assert.equal(queued.status, "queued", "A busy session must accept a durable follow-up without interruption");
      const control = { workspaceId: approval.workspaceId, sessionId: approval.sessionId, sourceSessionId: assistant.day.sessionId };
      const pending = await (await call("/assistant/session-control", "POST", { ...control, action: "list_queue" })).json();
      assert.equal(pending.messages[0].prompt, "Use agreement A");
      assert.equal((await call("/assistant/session-control", "POST", { ...control, action: "edit_queued", messageId: queued.message.id, prompt: "Use agreement B" })).status, 200);
      assert.equal((await call("/assistant/session-control", "POST", { ...control, action: "cancel_queued", messageId: queued.message.id })).status, 200);
      assert.equal((await call("/assistant/session-control", "POST", { ...control, workspaceId: "matter", action: "stop" })).status, 404);
      // The card opens the project by activating it, then loading the running chat.
      const activated = await fetch(base + "/workspaces/" + project.project.id + "/activate", { method: "POST", headers: { "x-legalwork-host-token": "host" } });
      assert.equal(activated.status, 200);
      assert.deepEqual(disposals, [], "Opening delegated work must not reload its engine");
      const status = await (await call("/assistant/projects/" + project.project.id + "/sessions/" + result.delegation.sessionId)).json();
      assert.equal(status.status.type, "busy"); assert.equal(status.todos[0].content, "Review draft");
      assert.equal((await call("/assistant/projects/matter/sessions/" + assistant.day.sessionId)).status, 404);
      const overviewUrl = "/assistant/projects/" + project.project.id + "/overview";
      const overview = await (await call(overviewUrl)).json();
      assert.equal(overview.project.id, project.project.id);
      assert.equal(overview.tasks.items[0].title, "Review escrow"); assert.equal(overview.tasks.available, true);
      assert.equal(overview.calendar.available, true); assert.ok(overview.calendar.from < overview.today && overview.calendar.to > overview.today);
      assert.equal(overview.sessions.items.length, 1, "Never include chats from the assistant or another project");
      assert.equal(overview.sessions.items[0].status.type, "busy");
      assert.equal(overview.sessions.items[0].todos.items[0].content, "Review draft");
      assert.equal(overview.sessions.items[0].messages.items.at(-1).text, "Draft ready; awaiting partner review.");
      assert.equal(overview.sessions.items[0].messages.items.at(-1).messageId, "last-reply");
      assert.equal((await call(overviewUrl + "?sessionLimit=50")).status, 400);
      const unfinished = await (await call("/assistant/tasks?projectId=" + project.project.id + "&status=unfinished&sort=due")).json();
      assert.equal(unfinished.items[0].id, overview.tasks.items[0].id);
      failReads = true;
      const partial = await (await call(overviewUrl)).json();
      assert.equal(partial.tasks.available, true); assert.equal(partial.sessions.items[0].status.type, "unavailable");
      assert.equal(partial.sessions.items[0].todos.available, false);
      failReads = false;
      assert.equal((await call("/workspace/" + project.project.id + "/tasks", "POST", { title: "Earlier follow-up", projectId: project.project.id, dueDate: "2099-10-07" })).status, 201);
      const bounded = await (await call(overviewUrl + "?taskLimit=1")).json();
      assert.equal(bounded.tasks.items[0].title, "Earlier follow-up");
      const continuation = new URLSearchParams(bounded.tasks.next.arguments);
      const continued = await (await call("/assistant/tasks?" + continuation)).json();
      assert.deepEqual(continued.items.map(task => task.title), ["Review escrow"]);
      rejectSend = true;
      const rejectionResponse = await call("/assistant/delegate", "POST", input);
      assert.equal(rejectionResponse.status, 409);
      const rejection = await rejectionResponse.json();
      assert.equal(rejection.delegation.status, "rejected"); assert.equal(rejection.error, "Register this project first"); assert.match(rejection.delegation.messageId, /^msg_[a-f0-9]{26}$/);
      rejectSend = false;
      failSend = true;
      const unconfirmed = await (await call("/assistant/delegate", "POST", input)).json();
      assert.equal(unconfirmed.ok, false); assert.equal(unconfirmed.delegation.status, "delivery-unconfirmed"); assert.ok(unconfirmed.delegation.sessionId);
      assert.equal(unconfirmed.resultDelivery, undefined);
      assert.equal(unconfirmed.nextAction, undefined);
      failSend = false;
      running.delete(result.delegation.sessionId); finished.add(result.delegation.sessionId);
      const deadline = Date.now() + 18000;
      while (!deliveries.some(item => item.messageID && item.parts?.[0]?.synthetic) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 100));
      const returned = deliveries.find(item => item.messageID && item.parts?.[0]?.synthetic);
      assert.ok(returned, "The background return queue must wake the source Assistant");
      assert.equal(returned.sessionId, assistant.day.sessionId);
      assert.equal(returned.agent, "legalwork"); assert.deepEqual(returned.model, { providerID: "fixture-provider", modelID: "chosen-model" });
      assert.equal(returned.parts[0].synthetic, true);
      assert.ok(returned.parts[0].text.includes("Draft ready; awaiting partner review."));
      assert.ok(!returned.parts[0].text.includes("hidden reminder"));
      // v2 retires shared viewer tokens; they cannot access Assistant data.
      for (const route of ["/assistant/history", "/assistant/recordings", overviewUrl])
        assert.equal((await call(route, "GET", undefined, "retired-viewer-token")).status, 401);
      assert.equal((await call(overviewUrl, "GET", undefined, "wrong")).status, 401);
      running.add(control.sessionId);
      const stopped = await (await call("/assistant/session-control", "POST", { ...control, action: "stop" })).json();
      assert.equal(stopped.stopped, true); assert.equal(running.has(control.sessionId), false);
      const redirected = await (await call("/assistant/session-control", "POST", { ...control, action: "redirect", prompt: "Review from the provider perspective only" })).json();
      assert.equal(redirected.status, "sent");
      assert.equal(deliveries.at(-1).sessionId, control.sessionId);
      assert.equal(deliveries.at(-1).parts[0].text, "Review from the provider perspective only");
      const { projectSyncStore } = await import(${JSON.stringify(new URL("./project-sync-store.ts", import.meta.url).href)});
      (await projectSyncStore(config)).saveLink({ workspaceId: project.project.id, projectId: "shared-project", orgId: "other-firm", origin: "remote", role: "member", ownerUserId: "owner",
        settings: { access: "members", memberIds: [], scope: { documents: true, notes: true, tasks: false, calendar: false, recordings: false, metadata: true, reviews: false } },
        confirmed: true, remoteUpdatedAt: null, filesReconciledAt: null, state: "active", allowDeletions: false, lastSyncAt: null, lastError: null, report: null });
      const restricted = await (await call(overviewUrl)).json();
      assert.equal(restricted.tasks.available, false); assert.equal(restricted.calendar.available, false);
      assert.equal(restricted.tasks.items, undefined); assert.equal(restricted.calendar.items, undefined);
      // Human settings persist without creating/replacing conversations. Agent tools enforce them.
      const hostCall = (path, method = "GET", body) => fetch(base + path, { method, headers: { "x-legalwork-host-token": "host", "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
      const settings = (await (await hostCall("/assistant/settings")).json()).settings;
      assert.equal(settings.projectAccess.mode, "all");
      assert.equal((await call("/assistant/settings", "PATCH", settings)).status, 403, "Agent bearer cannot change its own access");
      assert.equal((await call("/assistant/settings/catalog")).status, 403);
      assert.equal((await call("/assistant/settings", "PATCH", settings, "retired-viewer-token")).status, 401);
      assert.equal((await hostCall("/assistant/settings", "PATCH", { ...settings, projectAccess: { mode: "invalid", projectIds: [] } })).status, 400);
      const skillPath = join(folder, ".opencode", "skills", "selected-resource", "SKILL.md");
      await mkdir(join(folder, ".opencode", "skills", "selected-resource"), { recursive: true });
      await writeFile(skillPath, "---\\nname: selected-resource\\ndescription: Search the evidence with care.\\n---\\nPRIVATE_FULL_SKILL_BODY");
      await mkdir(join(folder, ".opencode", "skills", "workflow-example"), { recursive: true });
      await writeFile(join(folder, ".opencode", "skills", "workflow-example", "SKILL.md"), "---\\nname: workflow-example\\ndescription: Prepare a report.\\nkind: workflow\\n---\\nPRIVATE_FULL_WORKFLOW_BODY");
      const catalog = await (await hostCall("/assistant/settings/catalog")).json();
      const selectedSkill = catalog.resources.find(resource => resource.name === "selected-resource");
      assert.ok(selectedSkill); assert.equal(selectedSkill.projectId, "matter");
      assert.equal(catalog.resources.find(resource => resource.name === "workflow-example").kind, "workflow");
      const sessionCount = sessions.size;
      const custom = { ...settings, systemPromptAddition: "Answer clearly in German.", resourceIds: [selectedSkill.id], projectAccess: { mode: "include", projectIds: ["matter"] } };
      assert.equal((await hostCall("/assistant/settings", "PATCH", custom)).status, 200);
      assert.deepEqual((await (await hostCall("/assistant/settings")).json()).settings, custom);
      const context = (await (await call("/assistant/settings/context")).json()).context;
      assert.ok(context.includes(custom.systemPromptAddition)); assert.ok(context.includes("selected-resource"));
      assert.ok(context.includes("Search the evidence with care.")); assert.ok(!context.includes("PRIVATE_FULL_SKILL_BODY"));
      assert.ok(!context.includes("workflow-example"));
      assert.ok(context.includes('"signedIn":true'));
      const account = { userId: "account-a", userName: "Ada Lovelace", userEmail: "ada@example.test", orgId: "firm-a", orgName: "Analytical LLP" };
      await writeEigenweltConnection(config, { account, platformToken: "identity-private-access-token", refreshToken: "identity-private-refresh-token", platformTokenExpiresAt: Date.now() + 3600000 });
      const signedInContext = (await (await call("/assistant/settings/context")).json()).context;
      for (const value of [account.userName, account.userEmail, account.orgName]) assert.ok(signedInContext.includes(value));
      assert.ok(!signedInContext.includes("identity-private-"));
      await writeEigenweltConnection(config, { account: { ...account, userId: "account-b", userName: "Grace Hopper", userEmail: "grace@example.test", orgId: "firm-b", orgName: "Compiler LLP" } });
      const switchedContext = (await (await call("/assistant/settings/context")).json()).context;
      assert.ok(switchedContext.includes("Grace Hopper")); assert.ok(switchedContext.includes("grace@example.test")); assert.ok(switchedContext.includes("Compiler LLP"));
      assert.ok(!switchedContext.includes("Ada Lovelace")); assert.ok(!switchedContext.includes("ada@example.test")); assert.ok(!switchedContext.includes("Analytical LLP"));
      await writeEigenweltConnection(config, { account: null, platformToken: null, refreshToken: null, entitlements: null });
      const signedOutContext = (await (await call("/assistant/settings/context")).json()).context;
      assert.ok(signedOutContext.includes('"signedIn":false')); assert.ok(!signedOutContext.includes("Grace Hopper"));
      assert.equal((await call("/assistant/current", "POST", {})).status, 403);
      assert.equal((await call("/assistant/history")).status, 200);
      assert.deepEqual((await (await call("/assistant")).json()).day, assistant.day, "Saved history stays available without provisioning or subscription refresh");
      await subscribe();
      assert.equal(sessions.size, sessionCount, "Saving preferences must keep chat history intact");
      assert.equal((await call("/assistant/projects/matter/details")).status, 200);
      assert.equal((await call("/assistant/projects/matter/contents?kind=files")).status, 200);
      assert.equal((await call("/assistant/projects/" + project.project.id + "/details")).status, 403);
      const allowedProjects = await (await call("/assistant/projects")).json();
      assert.deepEqual(new Set(allowedProjects.projects.map(item => item.id)), new Set([assistant.workspace.id, "matter"]));
      assert.deepEqual(allowedProjects.unavailable, []);
      for (const path of [overviewUrl, "/assistant/projects/" + project.project.id + "/calendar/missing", "/assistant/projects/" + project.project.id + "/search/files?q=secret", "/assistant/tasks?projectId=" + project.project.id, "/assistant/calendar?from=2026-10-01&to=2026-11-01&projectId=" + project.project.id,
        "/assistant/sessions/search?query=contract&scope=project&projectId=" + project.project.id, "/assistant/projects/" + project.project.id + "/content?kind=files&id=test.txt"])
        assert.equal((await call(path)).status, 403, path);
      assert.equal((await call("/assistant/delegate", "POST", input)).status, 403);
      assert.equal((await call("/assistant/share-file", "POST", { workspaceId: assistant.workspace.id, sessionId: assistant.day.sessionId, projectId: project.project.id, path: "test.txt", title: "Forbidden file" })).status, 403);
      assert.equal((await call("/assistant/session-control", "POST", { ...control, action: "list_queue" })).status, 403);
      assert.equal((await call("/assistant/projects", "POST", { name: "Must not be created" })).status, 403);
      assert.equal(sessions.size, sessionCount);
      assert.equal((await call("/assistant/access/" + project.project.id)).status, 403);
      // Ordinary desktop project access is unaffected by the Assistant preference.
      assert.equal((await call("/workspace/" + project.project.id + "/project/setup")).status, 200);
      for (const [mode, ids, allowMatter] of [["none", [], false], ["include", [], false], ["exclude", ["matter"], false], ["exclude", [], true], ["all", [], true]]) {
        const changed = { ...custom, projectAccess: { mode, projectIds: ids } };
        assert.equal((await hostCall("/assistant/settings", "PATCH", changed)).status, 200);
        assert.equal((await call("/assistant/projects/matter/details")).status, allowMatter ? 200 : 403);
        const nowContext = (await (await call("/assistant/settings/context")).json()).context;
        assert.equal(nowContext.includes("Search the evidence with care."), allowMatter);
        assert.equal((await call("/assistant/access/" + assistant.workspace.id)).status, 200);
      }
      assert.equal((await hostCall("/assistant/settings", "PATCH", settings)).status, 200);
      // The first request comes from the owner's Assistant. The private chat tab has never opened.
      assert.equal(config.workspaces.some(isTimekeepingProject), false);
      const profile = await activeCaptureProfile(config);
      const nativeToken = await ensureWikiAgentToken(config);
      const nativePost = (workspace, sessionId, path, body) => fetch(base + path, { method: "POST", headers: {
        "content-type": "application/json", "x-legalwork-wiki-agent-token": nativeToken,
        "x-legalwork-wiki-agent-session": sessionId, "x-legalwork-wiki-agent-directory": encodeURIComponent(workspace.path),
      }, body: JSON.stringify(body) });
      const assistantTool = (path, body = {}) => nativePost(assistant.workspace, assistant.day.sessionId, path, { ...body, sourceSessionId: assistant.day.sessionId });
      await grantWikiAgentSession(config, { workspaceId: assistant.workspace.id, directory: assistant.workspace.path, sessionId: assistant.day.sessionId, scope: "owner" });
      assert.equal((await call("/assistant/timekeeping-chat", "POST", {})).status, 403);
      await hostCall("/assistant/settings", "PATCH", { ...settings, projectAccess: { mode: "none", projectIds: [] } });
      assert.equal((await assistantTool("/assistant/timekeeping-chat")).status, 403);
      assert.equal(config.workspaces.some(isTimekeepingProject), false);
      await hostCall("/assistant/settings", "PATCH", settings);
      const results = await Promise.all([assistantTool("/assistant/timekeeping-chat"), assistantTool("/assistant/timekeeping-chat")]);
      for (const response of results) assert.equal(response.status, 200, await response.clone().text());
      const today = await results[0].json();
      assert.deepEqual(await results[1].json(), today);
      const destination = config.workspaces.find(isTimekeepingProject);
      assert.equal(today.workspaceId, destination.id);
      assert.equal(destination.path, await realpath(join(config.projectsDirectory, today.workspaceId)));
      assert.equal(destination.contentPath, join(destination.path, "files"));
      const send = await assistantTool("/assistant/session-control", { ...today, action: "send", prompt: "Draft the billing description for today's recorded time." });
      assert.equal(send.status, 200, await send.clone().text());
      assert.ok(deliveries.some(item => item.sessionId === today.sessionId && item.parts.some(part => part.text?.includes("Draft the billing description"))));
      const chatPath = "/private-timesheet/conversation?profileId=" + profile.profileId;
      const opened = await (await hostCall(chatPath, "POST", {})).json();
      assert.equal(opened.workspace.id, today.workspaceId);
      assert.equal(opened.day.sessionId, today.sessionId);
      const discovery = await (await hostCall("/assistant/projects")).json();
      assert.ok(!discovery.projects.some(project => project.id === today.workspaceId));
      const history = await (await hostCall(chatPath)).json();
      assert.ok(history.days.some(item => item.sessionId === today.sessionId));
      const toolPath = "/workspace/" + today.workspaceId + "/timekeeping/workday";
      const readDay = { date: today.date, action: "read" };
      assert.equal((await call(toolPath, "POST", readDay)).status, 404);
      assert.equal((await hostCall(toolPath, "POST", readDay)).status, 403);
      assert.equal((await nativePost(assistant.workspace, assistant.day.sessionId, toolPath, readDay)).status, 403);
      const nativeDay = await nativePost(destination, today.sessionId, toolPath, readDay);
      assert.equal(nativeDay.status, 200, await nativeDay.clone().text());
      const workdayPath = "/private-timesheet/workday?" + new URLSearchParams({ profileId: profile.profileId, scope: profile.scope, principal: profile.principal, user: profile.user, date: today.date });
      const toggle = value => hostCall(workdayPath, "POST", { type: "settings-patch", change: { field: "enabled", value } });
      const disabled = await toggle(false);
      assert.equal(disabled.status, 200, await disabled.clone().text());
      assert.equal((await assistantTool("/assistant/timekeeping-chat")).status, 403);
      assert.equal((await hostCall(chatPath, "POST", {})).status, 403);
      assert.equal((await hostCall("/workspace/" + destination.id + "/project/setup")).status, 404);
      assert.ok(!(await (await hostCall("/workspaces")).json()).items.some(item => item.id === today.workspaceId));
      assert.equal((await toggle(true)).status, 200);
      assert.equal((await (await hostCall(chatPath, "POST", {})).json()).day.sessionId, today.sessionId);
      await writeEigenweltConnection(config, { account });
      assert.equal((await hostCall("/workspace/" + destination.id + "/project/setup")).status, 404);
      assert.equal((await hostCall(chatPath, "POST", {})).status, 409);
      assert.ok(!(await (await hostCall("/workspaces")).json()).items.some(item => item.id === today.workspaceId));
      await writeEigenweltConnection(config, { account: null });
      config.readOnly = true; assert.equal((await call("/assistant/recordings/rec-2", "DELETE")).status, 403); assert.equal((await call("/assistant/current", "POST", {})).status, 403);
      console.log("assistant HTTP checks passed");
    } finally { await server.stop(); engine.stop(true); }
  `);
  try {
    const child = Bun.spawn([process.execPath, script], { env: { ...process.env, XDG_CONFIG_HOME: root, OPENCODE_DB: join(root, "engine.sqlite"), LEGALWORK_RUNTIME_DB: join(root, "runtime.sqlite"), LEGALWORK_PROJECTS_DIR: join(root, "projects") }, stdout: "pipe", stderr: "pipe" });
    const [exit, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect({ exit, failure: exit === 0 ? "" : stdout + stderr }).toEqual({ exit: 0, failure: "" });
    expect(stdout).toContain("assistant HTTP checks passed");
  } finally { await rm(root, { force: true, recursive: true }); }
}, 30000);
