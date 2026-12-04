import type { Plugin } from "@opencode/plugin";
import { z } from "zod";

import { AppListSchema, AppRegisterResultSchema, appUrl, type AppSummary } from "../apps/schema.js";
import { nativeTool, nativeToolSignal } from "./native-tool.js";
import { resolveWorkspaceId, serverToken, serverUrl } from "./office-plugin-shared.js";

/**
 * The agent's side of the app registry (apps/registry.ts). The agent writes an
 * app's folder with its file tools; these tools register it and hand every
 * issue back as an ordinary result, so the agent reads it, fixes it and
 * registers again.
 */

/** How long a registration waits for an open LegalWork window to test-mount the app and report. */
const MOUNT_WAIT_SECONDS = 20;

async function call(path: string, body?: unknown): Promise<unknown> {
  const base = serverUrl();
  const token = serverToken();
  if (!base || !token) throw new Error("The LegalWork server is unavailable.");
  const response = await fetch(`${base}/apps${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: nativeToolSignal(60_000),
  });
  const result: unknown = await response.json();
  if (!response.ok) throw new Error(z.object({ message: z.string() }).parse(result).message);
  return result;
}

const listed = async () => AppListSchema.parse(await call("")).apps;
/** `url` opens the app's page in LegalWork: the link to give the user. */
const brief = (app: AppSummary) => ({ id: app.id, name: app.name, version: app.version, health: app.health, url: appUrl(app.id) });
const pause = (signal: AbortSignal) => new Promise<void>((resolve, reject) => {
  const timer = setTimeout(resolve, 1000);
  signal.addEventListener("abort", () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
});

const NOTES = {
  refused: "Not registered. Fix every issue of severity \"error\" (each hint says how) and call legalwork_app_register again.",
  ok: "Registered, and LegalWork started it without errors. Give the user the app's link as a Markdown link with its name, for example [Deadline tracker](legalwork://app/apps/deadline-tracker), and tell them they can pin it to the sidebar from the app's page or under Customize navigation > \"Add apps…\". Register again after every change to its files.",
  failing: "Registered, but the app reported errors when LegalWork started it. Fix them and call legalwork_app_register again.",
  unchecked: "Registered: the static checks passed. No LegalWork window was open to test-start the app, so whether it runs is not known yet. Give the user the app's link as a Markdown link with its name; call legalwork_app_issues after they opened it.",
};

export function appTools(ctx: Plugin.Context) {
  return [
    nativeTool(ctx, {
      name: "legalwork_app_register",
      permission: "domain",
      save: [],
      description:
        "Register a LegalWork app from a folder in the current project, or register it again after a change. LegalWork checks the folder (app.json, icon, imports, the kit's exports, Back Office objects and fields), compiles it and, when an app window is open, test-starts it. The result lists every issue with file, line and a hint. Fix every error and register again until ok is true: only then can the user open the app, or its new version. On success the result has the app's link (app.url); give it to the user as a Markdown link with the app's name. Register again after every change, because LegalWork runs the registered snapshot, not the folder. Load the legalwork-apps skill before writing an app.",
      schema: z.object({
        path: z.string().min(1).max(4096).describe("The app's folder (the one holding app.json), relative to the current project, for example Apps/deadline-tracker."),
      }),
      outputSchema: z.json(),
      execute: async (args, context) => {
        const workspaceId = await resolveWorkspaceId(context, { requireDirectory: true });
        const result = AppRegisterResultSchema.parse(await call("/register", { path: args.path, workspaceId }));
        if (!result.ok || !result.app) {
          return JSON.stringify({
            ok: false, app: result.app ? brief(result.app) : null, issues: result.issues,
            note: result.app ? `${NOTES.refused} The version registered before stays as it was.` : NOTES.refused,
          });
        }
        // An open LegalWork window mounts a new registration hidden and reports what happened.
        let app = result.app;
        const signal = nativeToolSignal((MOUNT_WAIT_SECONDS + 10) * 1000);
        for (let second = 0; second < MOUNT_WAIT_SECONDS && app.health === "unchecked"; second++) {
          await pause(signal);
          const current = (await listed()).find((each) => each.id === app.id);
          // Registered again or removed meanwhile: this call's snapshot is no longer the app.
          if (!current || current.digest !== app.digest) break;
          app = current;
        }
        return JSON.stringify({ ok: app.health !== "failing", app: brief(app), issues: app.issues, note: NOTES[app.health] });
      },
    }),
    nativeTool(ctx, {
      name: "legalwork_app_list",
      description:
        "List the LegalWork apps registered on this computer: ID, name, version, where each comes from (a local folder or the firm), whether it started without errors (health) and how many issues it has. Use it to see what exists before building an app, and legalwork_app_issues for the details.",
      schema: z.object({}),
      outputSchema: z.json(),
      execute: async () => JSON.stringify({
        apps: (await listed()).map((app) => ({
          ...brief(app), description: app.description, origin: app.origin, sourcePath: app.sourcePath, registeredAt: app.registeredAt,
          errors: app.issues.filter((each) => each.severity === "error").length,
          warnings: app.issues.filter((each) => each.severity === "warning").length,
        })),
      }),
    }),
    nativeTool(ctx, {
      name: "legalwork_app_issues",
      description:
        "Read a registered app's current issues: the warnings from registering it and everything it reported while running (render errors, refused Back Office calls, blocked network use), with file, line and hint where known. Use it when the user says an app does not work.",
      schema: z.object({ id: z.string().min(1).max(100).describe("The app's ID, as in its app.json and in legalwork_app_list.") }),
      outputSchema: z.json(),
      execute: async (args) => {
        const app = (await listed()).find((each) => each.id === args.id);
        return JSON.stringify(app
          ? { ok: true, app: brief(app), issues: app.issues }
          : { ok: false, error: `No app with the ID "${args.id}" is registered. legalwork_app_list shows the registered apps.` });
      },
    }),
  ];
}
