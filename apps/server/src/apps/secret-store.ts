import { z } from "zod";

import { OAuthVault, oauthVaultPath, vaultLock } from "../file-storage/oauth/vault.js";
import type { ServerConfig } from "../types.js";
import { AppSecretHostSchema, AppSecretNameSchema } from "./schema.js";

/**
 * The values of app secrets the member entered on this computer, by app and
 * name, with the addresses each may be sent to. A namespace of its own in the
 * encrypted vault that also keeps the browser passwords and storage sign-ins
 * of Settings > Credentials (one key, AES-256-GCM): never the environment
 * variables there, which every process of the assistant gets. Read only by the
 * server when it sends a request an app makes (secrets.ts) or publishes a
 * value the member shares with the firm (firm.ts). No route answers with a value.
 */

const StoredSecretSchema = z.strictObject({
  value: z.string().min(1),
  hosts: z.array(AppSecretHostSchema).min(1),
  updatedAt: z.string(),
});
export type StoredSecret = z.infer<typeof StoredSecretSchema>;
const EntrySchema = z.record(z.string(), z.record(AppSecretNameSchema, StoredSecretSchema));
type Entry = z.infer<typeof EntrySchema>;
const ENTRY = "app-secrets";

export class AppSecretStore {
  constructor(readonly vault: OAuthVault) {}

  private async all(): Promise<Entry> {
    return (await this.vault.getEntry(ENTRY, EntrySchema)) ?? {};
  }

  /** One change at a time: read, change, write. */
  private change<T>(run: (all: Entry) => T): Promise<T> {
    return vaultLock(`${this.vault.path}:${ENTRY}`, async () => {
      const all = await this.all();
      const result = run(all);
      await this.vault.setEntry(ENTRY, EntrySchema, all);
      return result;
    });
  }

  /** The member's own values for the app, by name. */
  async own(appId: string): Promise<Record<string, StoredSecret>> {
    return (await this.all())[appId] ?? {};
  }

  /**
   * Adds or changes a value, or only where it may be sent. False when only
   * the addresses were given and there is no value to change them for.
   */
  set(appId: string, name: string, input: { value?: string; hosts: string[] }): Promise<boolean> {
    return this.change((all) => {
      const current = all[appId]?.[name];
      const value = input.value ?? current?.value;
      if (value === undefined) return false;
      all[appId] = { ...all[appId], [name]: { value, hosts: [...new Set(input.hosts)], updatedAt: new Date().toISOString() } };
      return true;
    });
  }

  /** Removes a value. False when there was none. */
  remove(appId: string, name: string): Promise<boolean> {
    return this.change((all) => {
      const secrets = all[appId];
      if (!secrets?.[name]) return false;
      const { [name]: _removed, ...rest } = secrets;
      if (Object.keys(rest).length) all[appId] = rest;
      else delete all[appId];
      return true;
    });
  }

  /** Removes every value of an app: the member removed the app. */
  forget(appId: string): Promise<void> {
    return this.change((all) => {
      delete all[appId];
    });
  }
}

const stores = new Map<string, AppSecretStore>();

/** This computer's app secrets, in its credentials vault. */
export function appSecretStore(config: Pick<ServerConfig, "configPath">): AppSecretStore {
  const path = oauthVaultPath(config);
  let store = stores.get(path);
  if (!store) {
    store = new AppSecretStore(new OAuthVault(path));
    stores.set(path, store);
  }
  return store;
}
