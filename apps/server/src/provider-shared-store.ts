/**
 * Custom providers belong to the computer, like their API keys: the engine
 * stores one key per provider ID for every project. Their definitions live in
 * one shared row (GLOBAL_PROVIDERS_ID). A project's own row only keeps a
 * definition that differs from the shared one with the same ID; it wins there.
 */
import { providerBaseURL, readModelRefreshSettings, type CustomProviderModelRefreshStatus } from "./custom-provider-model-refresh.js";
import { EIGENWELT_PROVIDER_ID } from "./eigenwelt-paid-manifest.js";
import { readLegalworkWorkspaceConfig, writeLegalworkWorkspaceConfig } from "./legalwork-workspace-config-store.js";
import { mergePrivateProviderEdits, mergeProviderModelSelection } from "./native-provider-edit.js";
import { GLOBAL_PROVIDERS_ID, readRuntimeOpencodeConfig, writeRuntimeOpencodeConfig, type RuntimeOpencodeConfig } from "./runtime-opencode-config-store.js";
import { validateRuntimeProviders } from "./runtime-provider-validation.js";
import type { ServerConfig, WorkspaceInfo } from "./types.js";

type Providers = NonNullable<RuntimeOpencodeConfig["providers"]>;

const without = <T>(entries: Readonly<Record<string, T>> | undefined, ids: string[]): Record<string, T> =>
  Object.fromEntries(Object.entries(entries ?? {}).filter(([id]) => !ids.includes(id)));

/** A project's saved settings, with the shared providers. */
export async function readProjectRuntimeConfig(config: ServerConfig, workspaceId: string): Promise<RuntimeOpencodeConfig> {
  const [shared, own] = await Promise.all([readRuntimeOpencodeConfig(config, GLOBAL_PROVIDERS_ID), readRuntimeOpencodeConfig(config, workspaceId)]);
  if (!shared.providers) return own;
  return { ...own, providers: { ...shared.providers, ...own.providers },
    providerModelSelection: { ...without(shared.providerModelSelection, Object.keys(own.providers ?? {})), ...own.providerModelSelection } };
}

function editProviders(current: RuntimeOpencodeConfig, updates: Record<string, unknown>): RuntimeOpencodeConfig {
  return { ...current, providers: validateRuntimeProviders(mergePrivateProviderEdits(current.providers, updates)),
    providerModelSelection: mergeProviderModelSelection(current.providerModelSelection, updates) };
}

/** Save provider edits made in one project. `null` disconnects a provider
 * everywhere: its key is gone for every project, so no definition may stay. */
export async function writeProviderEdits(config: ServerConfig, workspaceId: string, updates: Record<string, unknown>): Promise<void> {
  const own = (await readRuntimeOpencodeConfig(config, workspaceId)).providers ?? {};
  const edits = Object.entries(updates);
  const removed = Object.fromEntries(edits.filter(([, update]) => update === null));
  const project = Object.fromEntries(edits.filter(([id, update]) => update !== null && Object.hasOwn(own, id)));
  const shared = Object.fromEntries(edits.filter(([id]) => !Object.hasOwn(project, id)));
  await writeLegalworkWorkspaceConfig(config, GLOBAL_PROVIDERS_ID, current => {
    const settings = readModelRefreshSettings(current.customProviderModelRefresh);
    for (const [id, update] of edits) {
      if (update === null) settings[id] = { ...settings[id], enabled: false, disconnected: true, pendingReload: false };
      else if (settings[id]?.disconnected) settings[id] = { ...settings[id], disconnected: false };
    }
    return { ...current, customProviderModelRefresh: settings };
  });
  if (Object.keys(shared).length) await writeRuntimeOpencodeConfig(config, GLOBAL_PROVIDERS_ID, current => editProviders(current, shared));
  if (Object.keys(project).length) await writeRuntimeOpencodeConfig(config, workspaceId, current => editProviders(current, project));
  for (const workspace of config.workspaces) {
    const saved = (await readRuntimeOpencodeConfig(config, workspace.id)).providers ?? {};
    if (Object.keys(removed).some(id => Object.hasOwn(saved, id))) await writeRuntimeOpencodeConfig(config, workspace.id, current => editProviders(current, removed));
  }
}

/** A single failed check proves little: earlier builds could check before the
 * engine had the key. */
const neverWorked = (status: CustomProviderModelRefreshStatus | undefined) => Boolean(status?.lastError && !status.lastUpdatedAt);

/** Everything about a connection except its name and model list. */
const connection = ({ name: _name, models: _models, ...provider }: Providers[string]) =>
  JSON.stringify({ ...provider, settings: { ...provider.settings, baseURL: providerBaseURL(provider) } });

function shareable(id: string, provider: Providers[string]): boolean {
  // The account provider has its own shared source, and {file:...} references
  // resolve inside the project that wrote them.
  if (id === EIGENWELT_PROVIDER_ID || JSON.stringify(provider).includes("{file:")) return false;
  try { validateRuntimeProviders({ [id]: provider }); return true; } catch { return false; }
}

/**
 * Earlier builds saved a custom provider only in the project it was added in.
 * Move those into the shared row, so each project gets them. The same
 * connection saved in several projects becomes one with all their models. A
 * different connection under the same ID stays with its project.
 */
export async function foldProvidersIntoSharedRow(config: ServerConfig, workspaces: WorkspaceInfo[] = config.workspaces): Promise<string[]> {
  if (config.readOnly) return [];
  const rows = await Promise.all(workspaces.map(async ({ id }) => ({ id, runtime: await readRuntimeOpencodeConfig(config, id),
    refresh: readModelRefreshSettings((await readLegalworkWorkspaceConfig(config, id)).customProviderModelRefresh) })));
  const candidates = rows.flatMap(row => Object.entries(row.runtime.providers ?? {}).filter(([id, provider]) => shareable(id, provider))
    .map(([id, provider]) => ({ id, provider, workspaceId: row.id, selection: row.runtime.providerModelSelection?.[id], status: row.refresh[id] })))
    // A connection that never worked must not take the ID from a working one.
    .sort((left, right) => Number(neverWorked(left.status)) - Number(neverWorked(right.status)));
  if (!candidates.length) return [];
  const { providers: saved, providerModelSelection } = await readRuntimeOpencodeConfig(config, GLOBAL_PROVIDERS_ID);
  const providers: Record<string, Providers[string]> = { ...saved }, selection = { ...providerModelSelection };
  const statuses = readModelRefreshSettings((await readLegalworkWorkspaceConfig(config, GLOBAL_PROVIDERS_ID)).customProviderModelRefresh);
  const moved: typeof candidates = [];
  for (const candidate of candidates) {
    const { id, provider, status } = candidate, shared = providers[id];
    if (!shared) {
      // Disconnected in another project, which deleted its key, and never
      // working here: a leftover to remove in its own project, not to spread.
      if (neverWorked(status) && rows.some(row => row.refresh[id]?.disconnected)) continue;
      providers[id] = provider;
      if (candidate.selection) selection[id] = candidate.selection;
      if (status) statuses[id] = status;
    } else if (connection(shared) === connection(provider)) {
      providers[id] = { ...shared, models: { ...provider.models, ...shared.models } };
      if (selection[id] && candidate.selection) selection[id] = [...new Set([...selection[id], ...candidate.selection])];
      else delete selection[id];
    } else continue;
    moved.push(candidate);
  }
  if (!moved.length) return [];
  await writeLegalworkWorkspaceConfig(config, GLOBAL_PROVIDERS_ID, current => ({ ...current, customProviderModelRefresh: statuses }));
  await writeRuntimeOpencodeConfig(config, GLOBAL_PROVIDERS_ID, current => ({ ...current, providers, providerModelSelection: selection }));
  // Save the destination first: a crash leaves a duplicate, never a loss.
  for (const row of rows) {
    const ids = moved.filter(item => item.workspaceId === row.id).map(item => item.id);
    if (ids.length) await writeRuntimeOpencodeConfig(config, row.id, current => ({ ...current,
      providers: without(current.providers, ids), providerModelSelection: without(current.providerModelSelection, ids) }));
  }
  return [...new Set(moved.map(item => item.id))];
}
