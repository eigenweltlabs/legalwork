import { Plugin } from "@opencode/plugin";
import { ManagedSettingsWorkspaceMissingError, managedSettingsRpc, readManagedEngineSettings } from "../managed-engine-settings.js";
import { registerManagedFolderPermissions } from "./managed-folder-permissions.js";
import { registerNativeAgents } from "./managed-native-agents.js";

/** Native files supply configuration. This hook enforces LegalWork's narrower
 * project permission boundary when the engine groups several folders together. */
export const LegalWorkManagedConfig = Plugin.define({
  id: "legalwork.managed-config",
  async setup(ctx) {
    const settingsPath = ctx.options.settingsPath;
    if (typeof settingsPath !== "string") throw new Error("LegalWork project settings path is required");
    const read = async () => {
      try { return await readManagedEngineSettings(settingsPath, ctx.location.directory); }
      catch (error) { if (error instanceof ManagedSettingsWorkspaceMissingError) return undefined; throw error; }
    };
    // The project's agents come from the server. Stopping here when they cannot be read would
    // take the permission hook down with it and leave the project to the engine's stock agents,
    // so the plug-in loads without them and keeps the project closed until a refresh gets them.
    let agents: Awaited<ReturnType<typeof registerNativeAgents>> | undefined, closed: string | undefined;
    const loadAgents = async (settings: Awaited<ReturnType<typeof read>>) => {
      if (ctx.options.agentDefinitions !== true || !settings) return false;
      try { agents = await registerNativeAgents(ctx, settings.id); closed = undefined; return true; }
      catch (error) {
        closed = "LegalWork could not load this project's rules, so nothing is allowed here for now. Reopen the project or restart LegalWork.";
        console.warn("[legalwork.managed-config] agents unavailable, project closed", error instanceof Error ? error.message : "Unknown error");
        return false;
      }
    };
    const permissions = await registerManagedFolderPermissions(ctx, read, () => closed);
    // One read of the settings for both start-up decisions.
    const atStart = await read();
    await loadAgents(atStart);
    let selections = atStart?.providerModelSelection ?? {};
    // Preserve this project's selected inventory, including when a custom
    // provider reuses a built-in ID. Prune both source definitions and the
    // effective catalog so inherited models cannot reappear in project chats.
    const providers = await ctx.provider.transform(editor => {
      for (const [id, allowed] of Object.entries(selections)) {
        for (const model of editor.get(id)?.models.keys() ?? []) if (!allowed.includes(model)) editor.models.remove(id, model);
      }
    });
    const models = await ctx.model.transform(editor => {
      for (const [id, allowed] of Object.entries(selections)) {
        // Removing an override leaves an explicitly configured model available.
        // Disable it so both catalog and authored definitions stay restricted.
        for (const model of editor.list(id)) if (!allowed.includes(model.id)) editor.update(id, model.id, value => { value.enabled = false; });
      }
    });
    const refresh = await ctx.rpc.register(managedSettingsRpc, { async permissionScope() {
      const settings = await read();
      if (!settings) throw new Error("This engine location has no LegalWork project permission scope.");
      return { version: 2, directory: settings.directory, remembered: "legalwork-project" };
    }, async refresh() {
      // Native file watching owns configuration invalidation. Reloading the
      // whole location here would cancel a permission request being answered.
      const settings = await read();
      if (closed && await loadAgents(settings)) await ctx.agent.reload();
      const next = settings?.providerModelSelection ?? {};
      if (JSON.stringify(next) !== JSON.stringify(selections)) {
        selections = next;
        await ctx.provider.reload();
        await ctx.model.reload();
      }
      return { refreshed: !closed };
    } });
    return async () => { await refresh.dispose(); await models.dispose(); await providers.dispose(); await agents?.(); await permissions.dispose(); };
  },
});
export default LegalWorkManagedConfig;
