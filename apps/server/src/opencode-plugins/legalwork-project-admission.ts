import { Plugin } from "@opencode/plugin";
import { nativeEngineLocationApproved, nativeEngineLocationApprovedSync } from "../native-engine-project-registry.js";
import { watch, type FSWatcher } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { homedir } from "node:os";

const diagnostic = "Open this project in LegalWork before running its agent.";

/** This guard also covers internally created native Locations and recovered
 * Jobs, which never cross the LegalWork HTTP proxy. It must be restored by
 * the app-owned final plugin directives, after authored project directives. */
export const LegalWorkProjectAdmission = Plugin.define({
  id: "legalwork.project-admission",
  async setup(ctx) {
    const registryPath = ctx.options.registryPath;
    if (typeof registryPath !== "string") throw new Error("LegalWork project admission registry is required.");
    const allowed = () => nativeEngineLocationApproved(registryPath, ctx.location.directory).catch(() => false);
    const assert = async () => { if (!await allowed()) throw new Error(diagnostic); };
    // A location the engine opened before LegalWork published it (projects are
    // published on first use, while the app may already stream the project's
    // events) starts without its connectors, and admitting the project later
    // reloads nothing. Restore them as soon as the registry admits the
    // location, and let the first admitted prompt wait for them to connect:
    // the engine lists only connected servers' tools to the model. Failed,
    // disabled and sign-in-pending servers end the wait at once; one still
    // starting after 3 s joins from a later request, as the engine does anyway.
    // Only a location whose connectors were withheld waits, and only once.
    let withheld = false, restored: Promise<void> | undefined, watcher: FSWatcher | undefined;
    const settle = async () => {
      const deadline = Date.now() + 3_000;
      // The reload and the status read may themselves wait for a server that is starting.
      const startup = (async () => {
        await ctx.mcp.reload();
        while (Date.now() < deadline && (await ctx.mcp.list()).data.some(server => server.status.status === "pending")) await new Promise(done => setTimeout(done, 50));
      })();
      startup.catch(() => {});
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([startup, new Promise<void>(done => { timer = setTimeout(done, Math.max(0, deadline - Date.now())); })]).finally(() => clearTimeout(timer));
    };
    const restore = () => {
      if (!withheld || !nativeEngineLocationApprovedSync(registryPath, ctx.location.directory)) return restored;
      watcher?.close(); watcher = undefined;
      restored ??= settle().catch(() => { restored = undefined; });
      return restored;
    };
    const watchRegistry = () => {
      try {
        const registry = basename(registryPath);
        const created = watch(dirname(registryPath), { persistent: false }, (_event, name) => { if (!name || name.toString() === registry) void restore(); });
        created.on("error", () => { created.close(); if (watcher === created) watcher = undefined; });
        return created;
      } catch { return undefined; } // The first admitted prompt still restores them.
    };
    await ctx.mcp.transform(editor => {
      withheld = !nativeEngineLocationApprovedSync(registryPath, ctx.location.directory);
      if (!withheld) return;
      restored = undefined;
      for (const [name] of editor.list()) editor.remove(name);
      watcher ??= watchRegistry();
    });
    const admit = async () => { await assert(); await restore(); };
    await ctx.permission.hook("evaluate", async event => {
      if (await allowed()) return;
      event.effect = "deny"; event.message = diagnostic;
    });
    await ctx.tool.hook("execute.before", async event => {
      await assert();
      if (!/(?:^|[._])session_move$/.test(event.tool)) return;
      if (!event.input || typeof event.input !== "object" || !("directory" in event.input) || typeof event.input.directory !== "string") throw new Error("A destination directory is required before moving this chat.");
      const directory = event.input.directory;
      const target = directory.startsWith("~/") ? resolve(homedir(), directory.slice(2)) : resolve(ctx.location.directory, directory);
      if (!await nativeEngineLocationApproved(registryPath, target).catch(() => false)) throw new Error("Open the destination project in LegalWork before moving this chat there. " + diagnostic);
    });
    await ctx.shell.hook("create.before", () => {
      if (ctx.options.protectedHostExecution === true) throw new Error("Use legalwork_shell for command execution.");
      return assert();
    });
    await ctx.session.hook("prompt", admit);
    await ctx.session.hook("model.request", admit);
    return async () => { watcher?.close(); watcher = undefined; };
  },
});
export default LegalWorkProjectAdmission;
