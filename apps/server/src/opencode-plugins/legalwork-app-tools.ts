import type { Plugin } from "@opencode/plugin";
import { z } from "zod";

import { AppListSchema, AppRegisterResultSchema, appUrl, type AppSummary } from "../apps/schema.js";
import { nativeTool, nativeToolSignal } from "./native-tool.js";
import { resolveWorkspaceId, serverToken, serverUrl } from "./office-plugin-shared.js";

/**
 * The agent's side of the app registry (apps/registry.ts). The agent writes an
 * app's folder with its file tools; these tools have it checked and hand every
 * issue back as an ordinary result, so the agent reads it, fixes it and
 * registers again. What passes is a preview: LegalWork shows it to the user in
 * a tab beside the chat, and only the user saves it to their App library.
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

const registry = async () => AppListSchema.parse(await call(""));
/** `url` opens the app's page in LegalWork: the link to give the user. */
const brief = (app: AppSummary) => ({ id: app.id, name: app.name, version: app.version, health: app.health, url: appUrl(app.id) });
const pause = (signal: AbortSignal) => new Promise<void>((resolve, reject) => {
  const timer = setTimeout(resolve, 1000);
  signal.addEventListener("abort", () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
});

const SAVE = "The user now sees it as a preview in a tab beside this chat. It is not in their App library yet: tell them to look at it and choose Save in that tab when they like it (you cannot save it for them), or to say what to change. Also give them the app's link as a Markdown link with its name, for example [Deadline tracker](legalwork://app/apps/deadline-tracker). Register again after every change to its files: the preview follows.";
const NOTES = {
  refused: "Not accepted. Fix every issue of severity \"error\" (each hint says how) and call legalwork_app_register again.",
  ok: `Checked, and LegalWork started it without errors. ${SAVE}`,
  failing: "Checked, but the app reported errors when LegalWork started it. Fix them and call legalwork_app_register again.",
  unchecked: `The static checks passed. No LegalWork window was open to start the app, so whether it runs is not known yet; call legalwork_app_issues after the user opened it. ${SAVE}`,
  unchanged: "The folder is exactly what the user's App library already has: there is nothing new to preview. Give them the app's link as a Markdown link with its name.",
};

export function appTools(ctx: Plugin.Context) {
  return [
    nativeTool(ctx, {
      name: "legalwork_app_register",
      permission: "domain",
      save: [],
      description:
        "Have LegalWork check an app folder of the current project and show it to the user as a preview, for a new app and after every change to one. LegalWork checks the folder (app.json, icon, imports, the kit's exports, Back Office objects and fields), compiles it, opens it in a tab beside the chat and starts it. The result lists every issue with file, line and a hint. Fix every error and call this again until ok is true. The preview is not in the user's App library: they save it there themselves with Save in the preview tab, as a new app or as the new version of one, and until then the saved version stays as it is. Call this again after every change, because LegalWork runs the snapshot it checked, not the folder. On success the result has the app's link (app.url); give it to the user as a Markdown link with the app's name. Load the legalwork-apps skill before writing an app.",
      schema: z.object({
        path: z.string().min(1).max(4096).describe("The app's folder (the one holding app.json), relative to the current project, for example Apps/deadline-tracker."),
      }),
      outputSchema: z.json(),
      execute: async (args, context) => {
        const workspaceId = await resolveWorkspaceId(context, { requireDirectory: true });
        const result = AppRegisterResultSchema.parse(await call("/register", { path: args.path, workspaceId, preview: true }));
        if (!result.ok || !result.app) {
          return JSON.stringify({
            ok: false, app: result.app ? brief(result.app) : null, issues: result.issues,
            note: result.app ? `${NOTES.refused} What the user had before stays as it was.` : NOTES.refused,
          });
        }
        if (!result.preview) return JSON.stringify({ ok: true, saved: true, app: brief(result.app), issues: result.issues, note: NOTES.unchanged });
        // An open LegalWork window shows the preview (or starts it hidden) and reports what happened.
        let app = result.app;
        const signal = nativeToolSignal((MOUNT_WAIT_SECONDS + 10) * 1000);
        for (let second = 0; second < MOUNT_WAIT_SECONDS && app.health === "unchecked"; second++) {
          await pause(signal);
          const current = (await registry()).drafts.find((each) => each.id === app.id);
          // Checked again, saved or dropped meanwhile: this call's snapshot is no longer the preview.
          if (!current || current.digest !== app.digest) break;
          app = current;
        }
        return JSON.stringify({ ok: app.health !== "failing", saved: false, app: brief(app), issues: app.issues, note: NOTES[app.health] });
      },
    }),
    nativeTool(ctx, {
      name: "legalwork_app_list",
      description:
        "List the LegalWork apps on this computer: ID, name, version, where each comes from (a local folder or the firm), whether it started without errors (health) and how many issues it has; and under previews, the apps and new versions the user has not saved to their App library yet. Use it to see what exists before building an app, and legalwork_app_issues for the details.",
      schema: z.object({}),
      outputSchema: z.json(),
      execute: async () => {
        const row = (app: AppSummary) => ({
          ...brief(app), description: app.description, origin: app.origin, sourcePath: app.sourcePath, registeredAt: app.registeredAt,
          errors: app.issues.filter((each) => each.severity === "error").length,
          warnings: app.issues.filter((each) => each.severity === "warning").length,
        });
        const { apps, drafts } = await registry();
        return JSON.stringify({ apps: apps.map(row), previews: drafts.map(row) });
      },
    }),
    nativeTool(ctx, {
      name: "legalwork_app_issues",
      description:
        "Read an app's current issues: the warnings from checking it and everything it reported while running (render errors, refused Back Office calls, blocked network use), with file, line and hint where known. With a preview that is not saved yet, these are the preview's issues. Use it when the user says an app does not work.",
      schema: z.object({ id: z.string().min(1).max(100).describe("The app's ID, as in its app.json and in legalwork_app_list.") }),
      outputSchema: z.json(),
      execute: async (args) => {
        const { apps, drafts } = await registry();
        const preview = drafts.find((each) => each.id === args.id);
        const app = preview ?? apps.find((each) => each.id === args.id);
        return JSON.stringify(app
          ? { ok: true, saved: !preview, app: brief(app), issues: app.issues }
          : { ok: false, error: `No app with the ID "${args.id}" is registered. legalwork_app_list shows the registered apps.` });
      },
    }),
  ];
}
