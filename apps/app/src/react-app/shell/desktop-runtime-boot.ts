/** @jsxImportSource react */
import { useEffect } from "react";

import {
  engineInfo,
  engineStart,
  legalworkServerInfo,
  legalworkServerRestart,
  resolveWorkspaceListSelectedId,
  runtimeBootstrap,
  workspaceBootstrap,
  workspaceSetRuntimeActive,
  workspaceSetSelected,
  type EngineInfo,
  type LegalworkServerInfo,
  type WorkspaceInfo,
  type WorkspaceList,
} from "../../app/lib/desktop";
import { ingestMigrationSnapshotOnElectronBoot } from "../../app/lib/migration";
import {
  hydrateLegalworkServerSettingsFromEnv,
  readLegalworkServerSettings,
  writeLegalworkServerSettings,
} from "../../app/lib/legalwork-server";
import { isDesktopRuntime, isElectronRuntime, safeStringify } from "../../app/utils";
import { useServer } from "../kernel/server-provider";
import { useBootState } from "./boot-state";
import { t } from "@/i18n";

// Module-scoped latch so React Strict-Mode's "mount-unmount-remount" cycle in
// dev only triggers the boot sequence once per app launch, and the async work
// keeps running across the transient unmount.
let BOOT_STARTED = false;

type BootLegalworkServerInfo = {
  running?: boolean | null;
  baseUrl?: string | null;
  ownerToken?: string | null;
  clientToken?: string | null;
  hostToken?: string | null;
  port?: number | null;
  remoteAccessEnabled?: boolean;
};

function isLegalworkServerInfoLike(info: unknown): info is BootLegalworkServerInfo {
  return typeof info === "object" && info !== null;
}

function isLegalworkServerReady(info?: BootLegalworkServerInfo) {
  return Boolean(
    info?.running === true &&
      info.baseUrl?.trim() &&
      (info.ownerToken?.trim() || info.clientToken?.trim()),
  );
}

type RuntimeBootResult = {
  ok?: boolean;
  skipped?: boolean;
  error?: string;
  engine?: { baseUrl?: string | null };
  legalworkServer?: BootLegalworkServerInfo;
  diagnostics?: unknown;
  logPath?: string | null;
};

function isRuntimeBootResult(value: unknown): value is RuntimeBootResult {
  return typeof value === "object" && value !== null;
}

/** Polls the desktop runtime until the embedded server listens (or `stop()`
 * says the bootstrap finished on its own). */
async function waitForListeningServer(stop: () => boolean): Promise<BootLegalworkServerInfo | null> {
  while (!stop()) {
    const info = await legalworkServerInfo().catch(() => null);
    if (isLegalworkServerInfoLike(info) && isLegalworkServerReady(info)) return info;
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  return null;
}

/**
 * On desktop (Tauri) startup:
 *   1) bootstrap the workspace list
 *   2) if a local workspace is selected, restart the embedded LegalWork server
 *   3) start the OpenCode engine pointed at the workspace
 *   4) activate the workspace on the running LegalWork server
 *   5) notify React routes that fresh desktop runtime info is available. Electron
 *      routes read live runtime info directly instead of persisting ephemeral
 *      localhost ports/tokens into LegalWork settings.
 *
 * Safe to call multiple times — gated by a `didBoot` ref so it runs once per mount.
 */
export function useDesktopRuntimeBoot() {
  const { setPhase, setError, markReady } = useBootState();
  const { setActive } = useServer();

  useEffect(() => {
    if (!isDesktopRuntime()) {
      // Web/headless: nothing to spawn, we're instantly "ready".
      markReady();
      return;
    }
    if (BOOT_STARTED) return;
    BOOT_STARTED = true;

    void (async () => {
      try {
        // On Electron specifically: if the previous Tauri install dropped
        // a migration snapshot, fold it into localStorage before any of
        // the boot code reads workspace preferences. Idempotent across
        // launches (the helper only writes keys that are still empty
        // and acks the file after ingestion).
        if (isElectronRuntime()) {
          const hydrated = await ingestMigrationSnapshotOnElectronBoot();
          if (hydrated > 0) {
            // eslint-disable-next-line no-console -- valuable one-time signal
            console.info(`[migration] hydrated ${hydrated} localStorage keys from Tauri snapshot`);
          }
        }
        hydrateLegalworkServerSettingsFromEnv();
        const preferredRemoteAccess = readLegalworkServerSettings().remoteAccessEnabled === true;

        const publishLegalworkServerInfo = (serverInfo: BootLegalworkServerInfo | null | undefined) => {
          if (!serverInfo?.baseUrl) return;
          writeLegalworkServerSettings({
            urlOverride: serverInfo.baseUrl,
            token:
              serverInfo.ownerToken?.trim() ||
              serverInfo.clientToken?.trim() ||
              undefined,
            hostToken: serverInfo.hostToken?.trim() || undefined,
            portOverride: serverInfo.port ?? undefined,
            remoteAccessEnabled: serverInfo.remoteAccessEnabled === true,
          });
          try {
            window.dispatchEvent(new CustomEvent("legalwork-server-settings-changed"));
          } catch {
            /* ignore */
          }
        };

        const startServerWithoutDesktopWorkspace = async () => {
          setPhase("starting-engine", "Starting LegalWork server");
          const serverInfo = await legalworkServerRestart({ remoteAccessEnabled: preferredRemoteAccess }).catch((error) => {
            console.warn("[desktop-boot] legalworkServerRestart failed:", error);
            return null;
          });
          if (!isLegalworkServerInfoLike(serverInfo) || !isLegalworkServerReady(serverInfo)) {
            // Log a token-free view of why the server isn't ready so the cause
            // shows up in the console instead of only the generic message.
            const info = serverInfo as (BootLegalworkServerInfo & Record<string, unknown>) | null;
            console.error("[desktop-boot] LegalWork server did not finish starting:", {
              running: info?.running ?? null,
              baseUrl: info?.baseUrl ?? null,
              port: info?.port ?? null,
              managedOpencodeBinPath: info?.managedOpencodeBinPath ?? null,
              managedOpencodeBinSource: info?.managedOpencodeBinSource ?? null,
              lastStdout: info?.lastStdout ?? null,
              lastStderr: info?.lastStderr ?? null,
            });
            setError("LegalWork server did not finish starting. Please restart LegalWork.");
            return;
          }
          publishLegalworkServerInfo(serverInfo);
          markReady();
        };

        setPhase("bootstrapping-workspaces");
        const list = await workspaceBootstrap().catch(() => null) as WorkspaceList | null;
        if (!list) {
          await startServerWithoutDesktopWorkspace();
          return;
        }

        const selectedId = resolveWorkspaceListSelectedId(list);
        const workspace = selectedId
          ? list.workspaces.find((w) => w.id === selectedId)
          : undefined;
        if (!workspace) {
          await startServerWithoutDesktopWorkspace();
          return;
        }

        const workspaceRoot = workspace.path?.trim();
        if (!workspaceRoot) {
          await startServerWithoutDesktopWorkspace();
          return;
        }

        if (isElectronRuntime()) {
          setPhase("starting-engine", "Starting your workspace");
          const bootRequest: Promise<RuntimeBootResult> = runtimeBootstrap().then(
            (result) => isRuntimeBootResult(result) ? result : {},
            (error) => ({ ok: false, error: error instanceof Error ? error.message : safeStringify(error) }),
          );
          // The runtime bootstrap resolves only when the engine is ready. Routes
          // need just the server: publish it as soon as it listens, and let the
          // engine finish starting behind the open app (engine-readiness).
          const bootDone = { value: false };
          void bootRequest.finally(() => { bootDone.value = true; });
          const listening = await waitForListeningServer(() => bootDone.value);
          if (listening) {
            publishLegalworkServerInfo(listening);
            markReady();
          }
          const boot = await bootRequest;

          if (boot.ok === false) {
            // The generic message hides the real cause; dump the full runtime
            // diagnostics (embedded server + managed OpenCode stderr, resolved
            // binary paths, OpenCode doctor) so the console shows why it failed.
            console.error("[desktop-boot] runtime bootstrap failed:", boot.error);
            if (boot.diagnostics) console.error("[desktop-boot] diagnostics:", boot.diagnostics);
            if (boot.logPath) console.error("[desktop-boot] failure log written to:", boot.logPath);
            setError(boot.error || t("desktop.runtime_start_failed"));
            return;
          }

          if (!boot.skipped && !isLegalworkServerReady(boot.legalworkServer)) {
            console.error(
              "[desktop-boot] LegalWork server did not finish starting; runtime info:",
              boot,
            );
            if (boot.diagnostics) console.error("[desktop-boot] diagnostics:", boot.diagnostics);
            setError("LegalWork server did not finish starting. Please restart LegalWork.");
            return;
          }

          if (boot.engine?.baseUrl) {
            setActive(boot.engine.baseUrl);
          }
          let serverInfo = boot.legalworkServer;
          if (preferredRemoteAccess && serverInfo?.remoteAccessEnabled !== true) {
            const restarted = await legalworkServerRestart({ remoteAccessEnabled: true }).catch((error) => {
              console.warn("[desktop-boot] legalworkServerRestart failed:", error);
              return null;
            });
            if (isLegalworkServerInfoLike(restarted)) serverInfo = restarted;
          }
          const alreadyPublished = listening && serverInfo?.baseUrl === listening.baseUrl
            && serverInfo?.clientToken === listening.clientToken && serverInfo?.ownerToken === listening.ownerToken;
          if (!alreadyPublished) publishLegalworkServerInfo(serverInfo);
          markReady();
          return;
        }

        // FAST PATH ─────────────────────────────────────────────────────
        // Cheap status probe: if engine is already running just publish the
        // current legalwork-server base URL + token and finish in <1s.
        // This mirrors Solid's bootstrap at context/workspace.ts:3883-3907
        // ("localAttachExisting"), which never restarts a running stack.
        try {
          const engine = await engineInfo() as EngineInfo | null;
          if (engine?.running && engine.baseUrl) {
            setActive(engine.baseUrl);
            const fresh = await legalworkServerInfo().catch(() => null) as LegalworkServerInfo | null;
            if (fresh?.baseUrl) {
              writeLegalworkServerSettings({
                urlOverride: fresh.baseUrl,
                token:
                  fresh.ownerToken?.trim() ||
                  fresh.clientToken?.trim() ||
                  undefined,
                hostToken: fresh.hostToken?.trim() || undefined,
                portOverride: fresh.port ?? undefined,
                remoteAccessEnabled: fresh.remoteAccessEnabled === true,
              });
              try {
                window.dispatchEvent(
                  new CustomEvent("legalwork-server-settings-changed"),
                );
              } catch {
                /* ignore */
              }
            }
            markReady();
            return;
          }
        } catch {
          // engineInfo is best-effort; fall through to the slow path.
        }

        // SLOW PATH ─────────────────────────────────────────────────────
        // No running engine. Tauri now mirrors Electron: engine_start boots
        // legalwork-server and lets that server manage OpenCode.
        const localPaths = list.workspaces.flatMap((entry: WorkspaceInfo) => {
          const path = entry.path?.trim() ?? "";
          return path ? [path] : [];
        });
        const workspacePathsFor = (root: string) => {
          const paths = [root];
          const pathSet = new Set(paths);
          for (const path of localPaths) {
            if (pathSet.has(path)) continue;
            paths.push(path);
            pathSet.add(path);
          }
          return paths;
        };

        setPhase("starting-engine", "Starting your workspace");
        let engineStartResult = await engineStart(workspaceRoot, {
          runtime: "direct",
          workspacePaths: workspacePathsFor(workspaceRoot),
          legalworkRemoteAccess: readLegalworkServerSettings().remoteAccessEnabled === true,
        }).catch((error) => {
          console.warn("[desktop-boot] engineStart failed:", error);
          return null;
        }) as EngineInfo | null;

        if (!engineStartResult) {
          const fallback = list.workspaces.find((entry) => {
            const path = entry.path?.trim() ?? "";
            return path && path !== workspaceRoot;
          });
          const fallbackRoot = fallback?.path?.trim() ?? "";
          if (fallback && fallbackRoot) {
            console.warn("[desktop-boot] selected workspace failed; trying fallback workspace", {
              selectedWorkspaceId: workspace.id,
              fallbackWorkspaceId: fallback.id,
            });
            setPhase("starting-engine", "Starting another workspace");
            engineStartResult = await engineStart(fallbackRoot, {
              runtime: "direct",
              workspacePaths: workspacePathsFor(fallbackRoot).filter((path) => path !== workspaceRoot),
              legalworkRemoteAccess: readLegalworkServerSettings().remoteAccessEnabled === true,
            }).catch((error) => {
              console.warn("[desktop-boot] fallback engineStart failed:", error);
              setError(error instanceof Error ? error.message : safeStringify(error));
              return null;
            }) as EngineInfo | null;
            if (engineStartResult) {
              void workspaceSetSelected(fallback.id).catch(() => undefined);
              void workspaceSetRuntimeActive(fallback.id).catch(() => undefined);
            }
          } else {
            setError("Failed to start the selected workspace.");
          }
        }

        if (engineStartResult) {
          if (engineStartResult.baseUrl) {
            setActive(engineStartResult.baseUrl);
          }
          try {
            const freshInfo = await legalworkServerInfo() as LegalworkServerInfo | null;
            if (freshInfo?.baseUrl) {
              writeLegalworkServerSettings({
                urlOverride: freshInfo.baseUrl,
                token:
                  freshInfo.ownerToken?.trim() ||
                  freshInfo.clientToken?.trim() ||
                  undefined,
                hostToken: freshInfo.hostToken?.trim() || undefined,
                portOverride: freshInfo.port ?? undefined,
                remoteAccessEnabled: freshInfo.remoteAccessEnabled === true,
              });
              try {
                window.dispatchEvent(new CustomEvent("legalwork-server-settings-changed"));
              } catch {
                /* ignore */
              }
            }
          } catch (error) {
            console.warn("[desktop-boot] post-engineStart legalworkServerInfo failed:", error);
          }
        }

        markReady();
      } catch (error) {
        console.warn("[desktop-boot] fatal:", error);
        setError(error instanceof Error ? error.message : safeStringify(error));
      }
    })();
  }, [markReady, setActive, setError, setPhase]);
}

/**
 * Component wrapper that must be rendered inside <BootStateProvider>. It runs
 * the boot hook exactly once per app mount so callers don't have to think
 * about React Strict-Mode double-invocation.
 */
export function DesktopRuntimeBoot(): null {
  useDesktopRuntimeBoot();
  return null;
}
