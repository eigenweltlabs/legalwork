import { ApiError } from "./errors.js";
import { activateEngineProject, writeLegalworkRuntimeConfigFile } from "./legalwork-runtime-config.js";
import type { ServerConfig, WorkspaceInfo } from "./types.js";

const publications = new WeakMap<ServerConfig, Promise<void>>();
/** The last publication failed: the next admission publishes this project again. */
const failedPublications = new WeakMap<ServerConfig, { workspace?: WorkspaceInfo }>();

/** Initial engine startup builds the registry. Later project mutations must
 * publish their native configuration before their first task can be admitted. */
export function commitRegisteredEngineProjects<T>(config: ServerConfig, save: () => Promise<T>, workspace?: WorkspaceInfo): Promise<T> {
  const previous = publications.get(config);
  const operation = (async () => {
    await previous?.catch(() => {});
    const result = await save();
    try {
      if (config.engineConfigurationMode && config.opencodeBaseUrl) {
        await writeLegalworkRuntimeConfigFile(config, workspace?.id ?? config.workspaces[0]?.id ?? "", workspace);
        if (!workspace || workspace.previousPath) await config.migrateProjectStorageSessions?.(workspace);
      }
    }
    catch (cause) {
      const error = new ApiError(503, "project_engine_setup_failed", "The project was saved, but its AI configuration could not be applied. Retry project setup before sending a task.");
      error.cause = cause;
      throw error;
    }
    return result;
  })();
  const pending = operation.then(() => {});
  publications.set(config, pending);
  void pending.then(() => {
    if (publications.get(config) !== pending) return;
    publications.delete(config); failedPublications.delete(config);
  }, (error: unknown) => {
    console.warn(`[project-engine] publication failed${workspace ? ` for ${workspace.id}` : ""}: ${error instanceof Error && error.cause instanceof Error ? error.cause.message : String(error)}`);
    if (publications.get(config) !== pending) return;
    publications.delete(config); failedPublications.set(config, { workspace });
  });
  return operation;
}

export const publishRegisteredEngineProjects = (config: ServerConfig) => commitRegisteredEngineProjects(config, async () => {});

/** Wait for registry changes. A failed publication is not remembered as a
 * permanent error: the next admission retries it, so one failure does not
 * block every later request until a project is saved again. With a project,
 * also publish its engine configuration if this is its first use; a failed
 * publication leaves the project unadmitted and is retried on the next request. */
export async function awaitRegisteredEngineProjects(config: ServerConfig, workspace?: WorkspaceInfo): Promise<void> {
  let pending: Promise<void> | undefined;
  while (pending !== publications.get(config)) {
    pending = publications.get(config);
    await pending;
  }
  const failed = failedPublications.get(config);
  if (failed) await commitRegisteredEngineProjects(config, async () => {}, failed.workspace);
  if (!workspace || !config.engineConfigurationMode || !config.opencodeBaseUrl) return;
  try { await activateEngineProject(config, workspace); }
  catch (cause) {
    const error = new ApiError(503, "project_engine_setup_failed", "This project's AI configuration could not be applied. Retry before sending a task.");
    error.cause = cause;
    throw error;
  }
}
