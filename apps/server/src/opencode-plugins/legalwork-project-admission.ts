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
    // Connectors and the first turn. The engine starts a location's connectors
    // asynchronously when it opens the location and builds each request's tool
    // catalog from the servers connected at that moment. With projects
    // published on first use, the first chat often opens the location itself,
    // so its first request would race the start-up (before, the location was
    // open long before). The first admitted prompt of a location therefore
    // waits until its connectors have settled: connected, failed, disabled or
    // waiting for sign-in. A server still starting after 3 s joins from a later
    // request, as the engine does anyway. Later prompts never wait.
    //
    // A location opened before LegalWork admitted it starts without its
    // connectors (withheld below), and admitting it later reloads nothing:
    // they are restored once the registry admits it (a registry watch, or at
    // the latest that first prompt). A reload returns before the servers are
    // even listed, so the wait also requires every withheld one to be listed.
    let withheld: string[] = [], restored: Promise<void> | undefined, firstPrompt: Promise<void> | undefined, watcher: FSWatcher | undefined;
    const settle = async (names: readonly string[], reload: boolean) => {
      const deadline = Date.now() + 3_000;
      const settled = (servers: readonly { name: string; status: { status: string } }[]) =>
        !servers.some(server => server.status.status === "pending") && names.every(name => servers.some(server => server.name === name));
      // The reload and the status read may themselves wait for a server that is starting.
      const startup = (async () => {
        if (reload) await ctx.mcp.reload();
        while (Date.now() < deadline && !settled((await ctx.mcp.list()).data)) await new Promise(done => setTimeout(done, 25));
      })();
      startup.catch(() => {});
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([startup, new Promise<void>(done => { timer = setTimeout(done, Math.max(0, deadline - Date.now())); })]).finally(() => clearTimeout(timer));
    };
    const restore = () => {
      if (!withheld.length || !nativeEngineLocationApprovedSync(registryPath, ctx.location.directory)) return restored;
      watcher?.close(); watcher = undefined;
      restored ??= settle(withheld, true).catch(() => { restored = undefined; });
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
      if (nativeEngineLocationApprovedSync(registryPath, ctx.location.directory)) { withheld = []; return; }
      withheld = editor.list().map(([name]) => name);
      restored = undefined;
      for (const name of withheld) editor.remove(name);
      if (withheld.length) watcher ??= watchRegistry();
    });
    const admit = async () => {
      await assert();
      await (restore() ?? (firstPrompt ??= settle([], false).catch(() => {})));
    };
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
    // A missing sandbox must not fall through to a stored provider. The
    // sandbox can register before or after this mandatory guard.
    if (ctx.options.protectedHostExecution === true) await ctx.websearch.transform(editor => {
      if (editor.default.get() !== "legalwork") editor.default.set(false);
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
