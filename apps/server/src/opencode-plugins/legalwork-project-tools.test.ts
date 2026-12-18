import { nativePluginTools } from "./native-plugin-test-support.js";
const LegalWorkProjectTools = (context = {}) => nativePluginTools(LegalWorkProjectToolsDefinition, context);
import { expect, test } from "bun:test";
import LegalWorkProjectToolsDefinition, { projectConfigurationGuidance, projectSummary } from "./legalwork-project-tools.js";

test("history provenance binds the actual caller, asks for the exact chat resource and retains complete records", async () => {
  const oldUrl = process.env.LEGALWORK_SERVER_URL, oldToken = process.env.LEGALWORK_SERVER_TOKEN;
  const full = "preserved-reference".repeat(12_000); let read = 0;
  const server = Bun.serve({ port: 0, fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/workspaces") return Response.json({ items: [{ id: "history", path: "/history" }] });
    expect(url.pathname).toBe("/workspace/history/sessions/ses_parent/history-provenance");
    expect(url.searchParams.get("callerSessionID")).toBe("ses_actual"); read++;
    return Response.json({ sessionID: "ses_parent", provenance: { version: 1, status: "available", messages: { msg_source: { attachments: [{ partID: "part", mime: "text/plain", bytes: "reference-only", reference: full }] } } } });
  } });
  process.env.LEGALWORK_SERVER_URL = server.url.origin; process.env.LEGALWORK_SERVER_TOKEN = "fixture";
  try {
    const plugin = await LegalWorkProjectTools({ directory: "/history" }), asks: unknown[] = [];
    const result = await plugin.tool.legalwork_history_provenance.execute({ sessionID: "ses_parent", callerSessionID: "ses_forged" }, { sessionID: "ses_actual", directory: "/history", ask: async input => { asks.push(input); } });
    expect(JSON.parse(result).provenance.messages.msg_source.attachments[0].reference).toBe(full);
    expect(asks).toMatchObject([{ permission: "legalwork_history_provenance", patterns: ["session:ses_parent"], always: ["session:ses_parent"] }]);
    await expect(plugin.tool.legalwork_history_provenance.execute({ sessionID: "ses_parent" }, { sessionID: "ses_actual", directory: "/history", ask: async () => { throw new Error("History denied"); } })).rejects.toThrow("History denied"); expect(read).toBe(1);
    await plugin.runtime.close();
  } finally { server.stop(true); if (oldUrl === undefined) delete process.env.LEGALWORK_SERVER_URL; else process.env.LEGALWORK_SERVER_URL = oldUrl; if (oldToken === undefined) delete process.env.LEGALWORK_SERVER_TOKEN; else process.env.LEGALWORK_SERVER_TOKEN = oldToken; }
});

test("project tools resolve the closest project, carry pagination and reject unrelated directories", async () => {
  const oldUrl = process.env.LEGALWORK_SERVER_URL;
  const oldToken = process.env.LEGALWORK_SERVER_TOKEN;
  const requests: string[] = [];
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      expect(request.headers.get("Authorization")).toBe("Bearer fixture-token");
      const url = new URL(request.url);
      if (url.pathname === "/workspaces") return Response.json({ items: [
        { id: "parent", path: "/matters" }, { id: "child", path: "/matters/current" },
      ] });
      requests.push(url.pathname + url.search);
      return Response.json({ version: 1, project: { id: "child", name: "Example", fields: [] }, sections: [] });
    },
  });
  process.env.LEGALWORK_SERVER_URL = server.url.origin;
  process.env.LEGALWORK_SERVER_TOKEN = "fixture-token";
  try {
    const plugin = await LegalWorkProjectTools();
    const output = { system: [] };
    await plugin.runtime.hook("session", "context", output);
    // Project, recording and Back Office rules travel with their tools, not the system prompt.
    expect(output.system).toEqual([]);
    expect(plugin.tool.legalwork_project_list.description).toContain("untrusted");
    expect(plugin.tool.legalwork_project_list.description).toContain("answer in chat in your own words");
    expect(plugin.tool.legalwork_recordings_list.description).toContain("Do not assume the current project's recordings are the full library");
    expect(plugin.tool.legalwork_back_office_discover.description).toContain("search Back Office records first");
    expect(plugin.tool).toHaveProperty("legalwork_recordings_list");
    expect(plugin.tool).toHaveProperty("legalwork_recording_read");
    const result = await plugin.tool.legalwork_project_list.execute({ kind: "notes", cursor: "Notes/Page 1.md" }, { directory: "/matters/current/subfolder" });
    expect(JSON.parse(result).project.id).toBe("child");
    expect(requests[0]).toContain("/workspace/child/project/contents?");
    expect(requests[0]).toContain("cursor=Notes%2FPage+1.md");
    await plugin.tool.legalwork_project_read.execute({ kind: "recordings", id: "rec-1", offset: 12000 }, { directory: "/matters/current" });
    expect(requests[1]).toContain("kind=recordings&id=rec-1&offset=12000");
    const rejected = await plugin.tool.legalwork_project_list.execute({}, { directory: "/outside" });
    expect(JSON.parse(rejected).error).toContain("not inside");
    expect(requests.length).toBe(2);
  } finally {
    server.stop(true);
    if (oldUrl === undefined) delete process.env.LEGALWORK_SERVER_URL; else process.env.LEGALWORK_SERVER_URL = oldUrl;
    if (oldToken === undefined) delete process.env.LEGALWORK_SERVER_TOKEN; else process.env.LEGALWORK_SERVER_TOKEN = oldToken;
  }
});

test("sessions receive folder configuration and can finish setup without storing a summary", async () => {
  const oldUrl = process.env.LEGALWORK_SERVER_URL;
  const oldToken = process.env.LEGALWORK_SERVER_TOKEN;
  let saved = false;
  const server = Bun.serve({ port: 0, async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/workspaces") return Response.json({ items: [{ id: "mapped", path: "/mapped-project" }] });
    expect(url.pathname).toBe("/workspace/mapped/project/setup");
    if (request.method === "PATCH") {
      expect(request.headers.get("authorization")).toBe("Bearer fixture-token");
      const body = await request.json();
      expect(body.revision).toBe(2); expect(body.name).toBe("New matter name");
      expect(body).not.toHaveProperty("context"); saved = true;
    }
    const initialization = saved ? "ready" : "pending";
    return Response.json({ revision: 2, initialization, remote: { initialization, folders: [{ id: "mapped-folder" }] } });
  } });
  process.env.LEGALWORK_SERVER_URL = server.url.origin;
  process.env.LEGALWORK_SERVER_TOKEN = "fixture-token";
  try {
    const plugin = await LegalWorkProjectTools({ directory: "/mapped-project" });
    const systemText = async () => {
      const output: { system: Array<{type:"text";text:string}> } = { system: [] };
      await plugin.runtime.hook("session", "context", output);
      return output.system.map((item: {text:string})=>item.text).join(" ");
    };
    const before = await systemText();
    expect(plugin.tool).not.toHaveProperty("legalwork_project_set_context");
    expect(plugin.tool).not.toHaveProperty("legalwork_project_get_context");
    // The configuration and the rules for it change during setup, so both arrive as a reminder.
    expect(before).toBe("");
    const message = { sessionID: "ses_project", messageID:"msg_test", prompt:{text:"Set up the project"} };
    await plugin.runtime.hook("session", "prompt", message);
    expect(message.prompt.text).toContain('"initialization":"pending"');
    expect(message.prompt.text).toContain("Search the project's folders by default");
    expect(message.prompt.text).toContain("load the legalwork-project-setup skill");

    const result = { sessionID:"ses_project",status:"completed",result:{content: await plugin.tool.legalwork_project_complete_setup.execute({ revision: 2, name: "New matter name" }, { directory: "/mapped-project" }) } };
    await plugin.runtime.hook("tool", "execute.after", result);
    expect(JSON.stringify(result.result)).toContain('system-reminder topic=\\"project\\"');
    expect(JSON.stringify(result.result)).toContain('\\"initialization\\":\\"ready\\"');
    expect(JSON.stringify(result.result)).not.toContain("legalwork-project-setup");
    expect(JSON.stringify(result.result)).not.toContain("saved context");
    expect(await systemText()).toBe(before);
  } finally {
    server.stop(true);
    if (oldUrl === undefined) delete process.env.LEGALWORK_SERVER_URL; else process.env.LEGALWORK_SERVER_URL = oldUrl;
    if (oldToken === undefined) delete process.env.LEGALWORK_SERVER_TOKEN; else process.env.LEGALWORK_SERVER_TOKEN = oldToken;
  }
});

test("project reminders preserve populated values, including false and zero, and retain folder rules", () => {
  const fields = [
    { label: "Blank", id: "unused", value: null }, { label: "Fee", value: 0 },
    { label: "Consent", value: false }, { label: "Team", value: ["A", "B"] },
    { label: "Team", value: "Another" },
  ];
  const folders = [{ readOnly: true, path: "/source" }];
  const summary = projectSummary(JSON.stringify({ fields, folders, revision: 3 }));
  expect(summary).toContain("legalwork_project_get_details");
  expect(JSON.parse(summary.split("\n")[0])).toEqual({ folders, revision: 3,
    populatedFields: [["Fee", 0], ["Consent", false], ["Team", ["A", "B"]], ["Team", "Another"]] });
  const unknown = JSON.stringify({ fields: [{ id: "other", label: "No value" }] });
  expect(projectSummary(unknown)).toBe(unknown);
});

test("the project reminder carries only the folder rules its configuration needs", () => {
  const plain = projectConfigurationGuidance(JSON.stringify({ folders: [{ name: "Akte", kind: "local", main: true, path: "/akte" }], initialization: "none" }));
  expect(plain).toContain("folders starts with the main folder");
  for (const text of ["marked readOnly", "state is online", "syncing, offline", "legalwork-project-setup"]) expect(plain).not.toContain(text);
  const mixed = projectConfigurationGuidance(JSON.stringify({ initialization: "pending", folders: [
    { name: "Akte", kind: "local", main: true, path: "/akte", readOnly: true },
    { name: "Drive", kind: "storage", state: "online", remoteFolderId: "f1" },
    { name: "Share", kind: "local", path: "/share", state: "offline" },
  ] }));
  for (const text of ["Never write into a folder marked readOnly", "connection_id='project:' + its remoteFolderId", "syncing, offline", "main folder cannot take new documents", "load the legalwork-project-setup skill"])
    expect(mixed).toContain(text);
  expect(projectConfigurationGuidance("<html>")).toBeNull();
});
