import { useMemo, useRef } from "react";
import { z } from "@legalwork/types/back-office";

import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { t } from "@/i18n";
import { useControlActions, type LegalworkControlAction } from "../../shell/control/control-provider";
import { useDetachedWindow } from "../../shell/use-detached-window";
import { appPanelTab, usePanelTabStore, workspacePanelKey } from "../session/panel/panel-tab-store";
import { useWindowClient } from "./app-check-runner";
import { liveApp, liveApps, whenLive, type LiveApp } from "./app-live";

// The member's assistant uses the apps that are open in a project. It asks
// the app's own frame what it shows and hands it values and a button to press;
// the kit in the frame does the rest. Nothing here reads the screen.

/** How long an app that was just opened for the assistant may take to come up. */
const OPEN_WAIT_MS = 20_000;

const target = z.object({ workspaceId: z.string().trim().min(1), appId: z.string().trim().min(1) });
const useArgs = target.extend({ set: z.record(z.string(), z.json()).default({}), press: z.string().trim().min(1).optional() });
const brief = (app: LiveApp) => ({ id: app.appId, name: app.name, version: app.version, preview: app.draft });

/**
 * The app as it runs in the project's workbench. One that is not open there
 * is opened beside the chat; `show` also brings an open one to the front, so
 * the member watches what the assistant does in it.
 */
async function running(client: LegalworkServerClient | null, workspaceId: string, appId: string, show: boolean, signal?: AbortSignal): Promise<LiveApp> {
  const scope = workspacePanelKey(workspaceId);
  const open = (name: string) => usePanelTabStore.getState().openTab(scope, appPanelTab(appId, name), undefined, undefined, { besideChat: true });
  const already = liveApp(workspaceId, appId);
  if (already) {
    if (show) open(already.name);
    return already;
  }
  if (!client) throw new Error("LegalWork is not connected to its server right now.");
  const registry = await client.listAppsAndDrafts();
  const app = registry.drafts.find((item) => item.id === appId && item.workspaceId === workspaceId) ?? registry.apps.find((item) => item.id === appId);
  if (!app) throw new Error(`No app "${appId}" is registered. legalwork_app_list shows the apps there are.`);
  const errors = app.issues.filter((issue) => issue.severity === "error");
  if (app.health === "failing" && errors.length)
    throw new Error(`"${app.name}" does not start, so it cannot be used: ${errors.map((issue) => `${issue.message}${issue.file ? ` (${issue.file}${issue.line ? `:${issue.line}` : ""})` : ""}`).join(" / ")}`);
  open(app.name);
  const live = await whenLive(workspaceId, appId, OPEN_WAIT_MS, signal);
  if (!live) throw new Error(`"${app.name}" is not running in this project's window. An app runs while its project is open in LegalWork: the user may be looking at something else. Ask them to open the project, or work with the records through the Back Office tools.`);
  return live;
}

/** Mounted once, in the main window: what the assistant can do with a project's open apps. */
export function AppAgentActions() {
  const detached = useDetachedWindow();
  const client = useWindowClient(!detached);
  const latest = useRef(client);
  latest.current = client;
  const actions = useMemo<LegalworkControlAction[]>(() => detached ? [] : [
    {
      id: "apps.open_list",
      label: t("apps.agent.list_action"),
      description: "The apps that are running in a project's tabs right now.",
      sideEffect: "none",
      background: true,
      requiresArgs: true,
      args: [{ name: "workspaceId", type: "string", required: true, description: "The project." }],
      execute: (args) => {
        const input = target.pick({ workspaceId: true }).parse(args);
        return { apps: liveApps(input.workspaceId).map(brief) };
      },
    },
    {
      id: "apps.view",
      label: t("apps.agent.view_action"),
      description: "Read an app that is open in a project: its headings, text, fields with their values, buttons and tables. Opens the app beside the chat when it is not open.",
      sideEffect: "none",
      background: true,
      requiresArgs: true,
      args: [
        { name: "workspaceId", type: "string", required: true, description: "The project." },
        { name: "appId", type: "string", required: true, description: "The app's ID." },
      ],
      execute: async (args, helpers) => {
        const input = target.parse(args);
        const app = await running(latest.current, input.workspaceId, input.appId, false, helpers.signal);
        return { app: brief(app), view: await app.ask("agent.view", {}) };
      },
    },
    {
      id: "apps.use",
      label: t("apps.agent.use_action"),
      description: "Fill fields of an app that is open in a project and press one of its buttons, as the member would. The app comes to the front so they see it.",
      sideEffect: "mutation",
      background: true,
      requiresArgs: true,
      args: [
        { name: "workspaceId", type: "string", required: true, description: "The project." },
        { name: "appId", type: "string", required: true, description: "The app's ID." },
        { name: "set", type: "object", description: "Field reference or label, and the value for it." },
        { name: "press", type: "string", description: "The reference or name of a button to press afterwards." },
      ],
      execute: async (args, helpers) => {
        const input = useArgs.parse(args);
        const app = await running(latest.current, input.workspaceId, input.appId, true, helpers.signal);
        return { app: brief(app), result: await app.ask("agent.use", { set: input.set, ...(input.press ? { press: input.press } : {}) }) };
      },
    },
  ], [detached]);
  useControlActions(actions);
  return null;
}
