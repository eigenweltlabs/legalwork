import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { readEigenweltConnection, type EigenweltConnection } from "../../eigenwelt-connection-store.js";
import { eigenweltConnectionIdentityUrl } from "../../eigenwelt-endpoints.js";
import { requireIntakeClient } from "../../eigenwelt-intake.js";
import { ensureFreshPlatformToken } from "../../eigenwelt-refresh.js";
import { ApiError } from "../../errors.js";
import { runtimeDbPath } from "../../runtime-db.js";
import type { ServerConfig } from "../../types.js";
import { dmsClient } from "../client.js";
import { nativeVolume, type NativeSession } from "./volume.js";
import { finderHost, runFinder, startFinder } from "./finder.js";
import { removeExplorer, startExplorer } from "./explorer.js";

export function principal(connection: Pick<EigenweltConnection, "account" | "platformURL" | "platformToken">, profile: string) {
  if (!connection.account || !connection.platformToken) return null;
  const { orgId, userId } = connection.account;
  if (!orgId || !userId) return null;
  const id = createHash("sha256").update(JSON.stringify([profile, eigenweltConnectionIdentityUrl(connection), orgId, userId])).digest("hex");
  return { id, userId };
}

/** One global location per signed-in desktop. Neither a workspace nor an HTTP caller
 * can select a folder, the account, or the credentials used for native access. */
export function startNativeLocation(config: ServerConfig) {
  const resources: unknown = Reflect.get(process, "resourcesPath");
  if (!process.versions.electron || typeof resources !== "string" || config.readOnly) return;
  const desktopResources = resources;
  const finder = process.platform === "darwin" ? finderHost(resources) : null;
  if (finder ? !existsSync(finder) : process.platform !== "win32") return;
  const directory = dirname(runtimeDbPath(config));
  const registration = join(directory, "legalstorage-location");
  let session: NativeSession | null = null;
  let active: string | null = null;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: Promise<void>;
  let failures = 0;

  async function update() {
    const account = principal(await readEigenweltConnection(config), directory);
    if (!active && existsSync(registration)) {
      const previous = await readFile(registration, "utf8");
      if (/^[a-f0-9]{64}$/.test(previous)) active = previous;
    }
    if (active && account?.id !== active) {
      if (session) await session.stop(true);
      else if (finder) await runFinder(finder, "remove", active);
      else await removeExplorer(directory, active);
      session = null;
      active = null;
      await rm(registration, { force: true });
    }
    if (!account || stopped) return;
    if (session) return session.refresh();

    const connect = async () => {
      await ensureFreshPlatformToken(config);
      const current = await readEigenweltConnection(config);
      if (stopped || principal(current, directory)?.id !== account.id || config.readOnly) {
        throw new ApiError(401, "storage_signed_out", "LegalStorage is signed out.");
      }
      return dmsClient(requireIntakeClient(current));
    };
    const volume = nativeVolume(connect, account.userId);
    await volume.list("root");
    if (stopped) return;
    await writeFile(registration, account.id, { mode: 0o600 });
    active = account.id;
    session = finder ? await startFinder(finder, account.id, volume) : await startExplorer(directory, account.id, volume, desktopResources);
  }

  function tick() {
    pending = update().then(() => { failures = 0; }, () => {
      if (failures++ === 0 && !stopped) console.warn("[legalstorage] Native location unavailable. Will retry.");
    }).finally(() => {
      if (!stopped) {
        timer = setTimeout(tick, Math.min(300_000, 30_000 * (1 + failures)));
        timer.unref();
      }
    });
  }
  tick();
  return async () => {
    stopped = true;
    clearTimeout(timer);
    await pending;
    await session?.stop(false).catch(() => undefined);
  };
}
