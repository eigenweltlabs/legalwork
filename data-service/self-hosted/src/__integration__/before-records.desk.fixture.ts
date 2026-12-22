// One computer of before-records.fixture.ts, in its own process: the server of the LegalWork checkout at `source`
// (released or this one), signed in to the firm, on 127.0.0.1. Prints its ports; ends when its input does.
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

const settings = z.object({
  source: z.string(), records: z.boolean(), home: z.string(), url: z.string().url(), orgId: z.string(), user: z.string(), label: z.string(), role: z.string(), token: z.string(),
}).parse(JSON.parse(process.env.LEGALWORK_TEST_DESK ?? "{}"));
const { home } = settings;
process.env.HOME = home;
process.env.EIGENWELT_PLATFORM_URL = settings.url;
delete process.env.LEGALWORK_RUNTIME_DB;
await mkdir(home, { recursive: true });
const load = (path: string) => import(join(settings.source, "apps/server/src", path));

const { resolveServerConfig } = await load("config.ts");
const config = await resolveServerConfig({ workspaces: [], configPath: join(home, "server.json"), host: "127.0.0.1", port: 0, token: "desk", hostToken: "desk-host", approvalMode: "auto" });
config.projectsDirectory = join(home, "Projects");
config.authorizedRoots = [home];
const { writeEigenweltConnection, readEigenweltConnection } = await load("eigenwelt-connection-store.ts");
if (!(await readEigenweltConnection(config)).account)
  await writeEigenweltConnection(config, {
    account: { userId: settings.user, orgId: settings.orgId, orgName: "Integration firm", userName: settings.label, userEmail: null, orgRole: settings.role },
    platformURL: settings.url, platformToken: settings.token, accessTokenExpiresAt: Date.now() + 30 * 86_400_000,
  });
const { scheduleOrgPolicySync } = await load("org-policy.ts");
await scheduleOrgPolicySync(config, { force: true });
const { backOfficeAccess } = await load("back-office/access.ts");
const { backOfficeStore } = await load("back-office/store.ts");
await backOfficeAccess(config, true);
(await backOfficeStore(config)).setSync(settings.orgId, true);
const { startServer } = await load("server.ts");
const server = await startServer(config);

const { runProjectSync } = await load("project-sync.ts");
const { syncBackOffice, cancelScheduledBackOfficeSync } = await load("back-office/sync.ts");
/** Everything the app syncs, once, as its timers do. */
const round = settings.records
  ? await (async () => {
      const { syncProjectRecords } = await load("back-office/project-records.ts");
      const { syncTaskRecords } = await load("task-records.ts");
      const { syncCalendarRecords } = await load("calendar/records.ts");
      const { syncProjectItemRecords } = await load("project-item-records.ts");
      return async () => {
        const projects = await runProjectSync(config);
        await syncProjectRecords(config);
        for (let pass = 0; pass < 2; pass++) {
          cancelScheduledBackOfficeSync(config);
          await syncBackOffice(config);
          await syncTaskRecords(config, { complete: true });
          await syncCalendarRecords(config, { complete: true });
          await syncProjectItemRecords(config, { complete: true, now: () => Date.now() + 60_000 });
        }
        return { projects: projects.error, tasks: null };
      };
    })()
  : await (async () => {
      const { runTaskSync } = await load("task-sync.ts");
      const { syncNativeLinks } = await load("back-office/native-links.ts");
      return async () => {
        const projects = await runProjectSync(config);
        const tasks = await runTaskSync(config);
        await syncBackOffice(config);
        const { scope, actor } = await backOfficeAccess(config, true);
        await syncNativeLinks(config, await backOfficeStore(config), scope, actor);
        return { projects: projects.error, tasks: tasks.error };
      };
    })();
const { registerLocalProject } = await load("routes/workspaces.ts");
const control = Bun.serve({
  hostname: "127.0.0.1", port: 0, idleTimeout: 250,
  async fetch(request) {
    try {
      if (new URL(request.url).pathname === "/round") return Response.json(await round());
      // A project of the older layout: its folder is the project (a new one is layout 2 in either version).
      const { name } = z.object({ name: z.string() }).parse(await request.json());
      const folderPath = join(home, "Akten", name);
      await mkdir(folderPath, { recursive: true });
      const { workspace } = await registerLocalProject(config, { folderPath, name, preset: "starter" });
      const { workspaceContentPath } = await load("project-storage.ts");
      return Response.json({ id: workspace.id, content: workspaceContentPath(workspace) });
    } catch (error) {
      return new Response(error instanceof Error ? error.stack : String(error), { status: 500 });
    }
  },
});
console.log(`desk ${JSON.stringify({ port: server.port, control: control.port })}`);
for await (const _ of process.stdin);
await server.stop();
process.exit(0);
