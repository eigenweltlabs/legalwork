/** @jsxImportSource react */
import { useCallback, useEffect, useReducer, useRef } from "react";

import { isAlphaUpdateAllowed, isUpdateAllowed } from "../../../../app/lib/version-gate";
import type { ReleaseChannel } from "../../../../app/types";
import { isElectronRuntime, safeStringify } from "../../../../app/utils";
import { useUpdateCheckRequestStore } from "./update-check-request";
import { appliedOrgPolicy, useOrgPolicyStore } from "../../connections/org-policy";
import {
  useUpdateStatusStore,
  type SettingsUpdateStatus,
} from "./update-status-store";
import { t } from "@/i18n";
import { loadUpdatePreferences } from "./update-preferences";

export type { SettingsUpdateStatus } from "./update-status-store";

type ElectronUpdaterBridge = NonNullable<Window["__LEGALWORK_ELECTRON__"]>["updater"] & {
  onDownloadProgress?: (callback: (data: { transferred: number; total: number; percent: number; bytesPerSecond: number }) => void) => (() => void);
};
type UseElectronUpdaterStateOptions = {
  releaseChannel: ReleaseChannel;
  onReleaseChannelChange: (next: ReleaseChannel) => void;
  updateAutoCheck: boolean;
  updateAutoDownload: boolean;
  desktopConfig?: { allowedDesktopVersions?: string[] } | null;
  setError: (message: string | null) => void;
};

type ElectronUpdaterEnvState = {
  appVersion: string | null;
  updateEnv: { supported?: boolean; reason?: string | null } | null;
};

type ElectronUpdaterEnvAction =
  | { type: "app-version"; appVersion: string | null }
  | { type: "unsupported"; reason: string };

function electronUpdaterEnvReducer(
  state: ElectronUpdaterEnvState,
  action: ElectronUpdaterEnvAction,
): ElectronUpdaterEnvState {
  switch (action.type) {
    case "app-version":
      return { ...state, appVersion: action.appVersion };
    case "unsupported":
      return {
        ...state,
        updateEnv: { supported: false, reason: action.reason },
      };
  }
}

function electronUpdaterBridge(): ElectronUpdaterBridge | null {
  if (typeof window === "undefined") return null;
  return window.__LEGALWORK_ELECTRON__?.updater ?? null;
}

function describeError(error: unknown) {
  if (error instanceof Error) return error.message;
  const serialized = safeStringify(error);
  return serialized && serialized !== "{}" ? serialized : String(error);
}

function releaseNotesToText(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value
      .flatMap((entry) => {
        if (typeof entry === "string") return entry;
        if (entry && typeof entry === "object" && "note" in entry) {
          const note = String((entry as { note?: unknown }).note ?? "");
          return note ? [note] : [];
        }
        return [];
      })
      .join("\n\n") || undefined;
  }
  return undefined;
}

function updateProgress(event: unknown): { downloaded?: number; total?: number } | null {
  if (!event || typeof event !== "object") return null;
  const data = event as { data?: unknown };
  if (!data.data || typeof data.data !== "object") return null;
  const payload = data.data as { chunkLength?: unknown; contentLength?: unknown };
  return {
    downloaded: typeof payload.chunkLength === "number" ? payload.chunkLength : undefined,
    total: typeof payload.contentLength === "number" ? payload.contentLength : undefined,
  };
}

async function readAutoCheckEnabled(): Promise<boolean> {
  if (typeof window === "undefined") return false;
  const firm = appliedOrgPolicy(useOrgPolicyStore.getState().view, "updates.autoCheck");
  if (firm) return firm.value;
  return (await loadUpdatePreferences()).autoCheck;
}

/** The firm's release channel: the updater follows it, the startup check included. */
export async function applyFirmReleaseChannel(channel: ReleaseChannel): Promise<void> {
  const bridge = electronUpdaterBridge();
  if (!bridge?.getChannel || !bridge.setChannel) return;
  if ((await bridge.getChannel()).channel !== channel) await bridge.setChannel(channel);
}

export const BACKGROUND_UPDATE_CHECK_INTERVAL_MS = 60 * 60 * 1_000;

/** Network failures arrive as raw Chromium or Node codes (net::ERR_INTERNET_DISCONNECTED, ENOTFOUND, …). */
const NO_CONNECTION = /net::ERR_|\bE(NOTFOUND|AI_AGAIN|CONNREFUSED|CONNRESET|TIMEDOUT|HOSTUNREACH|NETUNREACH|ACCES)\b|fetch failed|unreachable|timed? ?out|socket hang up/i;

/** An update error the user can read: a missing connection is said in words, anything else stays as reported. */
export function readableUpdateError(reason: string): string {
  return NO_CONNECTION.test(reason) ? t("updater.no_connection") : reason;
}
let backgroundUpdateCheckPending = false;
let lastBackgroundCheckAt = 0;

/**
 * Silent startup and periodic checks driven by the sidebar update badge, so an
 * available update is surfaced without ever visiting the settings page.
 * Uses the channel persisted in the Electron main process, never
 * auto-downloads, and resets the status on failure instead of surfacing
 * errors (the settings page runs its own, louder checks).
 */
export async function checkForUpdatesInBackground(): Promise<void> {
  if (backgroundUpdateCheckPending || !isElectronRuntime()) return;
  backgroundUpdateCheckPending = true;
  let previous: SettingsUpdateStatus = null;
  try {
    if (!(await readAutoCheckEnabled())) return;
    const bridge = electronUpdaterBridge();
    if (!bridge?.check) return;
    const store = useUpdateStatusStore.getState();
    previous = store.status;
    if (previous?.state === "checking" || previous?.state === "downloading" || previous?.state === "ready") return;
    const lastCheck = Math.max(lastBackgroundCheckAt, previous?.lastCheckedAt ?? 0);
    if (Date.now() - lastCheck < BACKGROUND_UPDATE_CHECK_INTERVAL_MS) return;
    lastBackgroundCheckAt = Date.now();
    store.setStatus({ state: "checking" });
    const channel = bridge.getChannel ? (await bridge.getChannel()).channel : undefined;
    const result = await bridge.check(channel);
    if (result.reason) {
      store.setStatus(previous);
      return;
    }
    const checkedChannel = result.channel ?? channel ?? "stable";
    const availableAllowed = result.available && result.latestVersion
      ? checkedChannel === "alpha"
        ? await isAlphaUpdateAllowed(result.latestVersion)
        : await isUpdateAllowed(result.latestVersion)
      : result.available;
    store.setStatus({
      state: availableAllowed ? "available" : "idle",
      lastCheckedAt: Date.now(),
      version: result.latestVersion ?? undefined,
      date: result.releaseDate ?? undefined,
      notes: releaseNotesToText(result.releaseNotes),
    });
  } catch {
    useUpdateStatusStore.getState().setStatus((current) => (current?.state === "checking" ? previous : current));
  } finally {
    backgroundUpdateCheckPending = false;
  }
}

export function useElectronUpdaterState(options: UseElectronUpdaterStateOptions) {
  const { releaseChannel, onReleaseChannelChange, updateAutoCheck, updateAutoDownload, desktopConfig, setError } = options;
  const updateStatus = useUpdateStatusStore((state) => state.status);
  const setUpdateStatus = useUpdateStatusStore((state) => state.setStatus);
  const [envState, dispatchEnvState] = useReducer(electronUpdaterEnvReducer, {
    appVersion: null,
    updateEnv: null,
  });
  const { appVersion, updateEnv } = envState;
  const autoCheckKeyRef = useRef<string | null>(null);

  useEffect(() => {
    if (!isElectronRuntime()) return;
    const bridge = electronUpdaterBridge();
    if (!bridge?.getChannel) {
      dispatchEnvState({ type: "unsupported", reason: t("updater.bridge_unavailable") });
      return;
    }
    let cancelled = false;
    void bridge
      .getChannel()
      .then(async (state) => {
        if (cancelled) return;
        dispatchEnvState({ type: "app-version", appVersion: state.currentVersion ?? null });
        if (state.channel && state.channel !== releaseChannel && bridge.setChannel) {
          const nextState = await bridge.setChannel(releaseChannel);
          if (cancelled) return;
          dispatchEnvState({ type: "app-version", appVersion: nextState.currentVersion ?? null });
          if (nextState.channel && nextState.channel !== releaseChannel) {
            onReleaseChannelChange(nextState.channel);
          }
        }
      })
      .catch(() => {
        if (!cancelled) {
          dispatchEnvState({ type: "unsupported", reason: t("updater.bridge_unavailable") });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [onReleaseChannelChange, releaseChannel]);

  const downloadUpdate = useCallback(async (channelOverride?: ReleaseChannel) => {
    const bridge = electronUpdaterBridge();
    if (!bridge?.download) {
      const message = t("updater.downloads_electron_only");
      setUpdateStatus({ state: "error", message });
      setError(message);
      return;
    }

    // Subscribe to incremental progress events from the main process so
    // the UI updates in real time instead of staying stuck at 0 bytes.
    let unsubProgress: (() => void) | null = null;
    if (bridge.onDownloadProgress) {
      unsubProgress = bridge.onDownloadProgress((data) => {
        setUpdateStatus((current) => ({
          ...(current ?? {}),
          state: "downloading",
          downloadedBytes: data.transferred ?? 0,
          totalBytes: data.total ?? current?.totalBytes ?? null,
        }));
      });
    }

    setUpdateStatus((current) => ({
      ...(current ?? {}),
      state: "downloading",
      downloadedBytes: current?.downloadedBytes ?? 0,
      totalBytes: current?.totalBytes ?? null,
    }));
    try {
      const result = await bridge.download();
      if (!result?.ok) {
        setUpdateStatus({ state: "error", message: result?.reason ? readableUpdateError(result.reason) : t("updater.download_failed") });
        return;
      }
      setUpdateStatus((current) => ({
        ...(current ?? {}),
        state: "ready",
      }));
    } finally {
      unsubProgress?.();
    }
  }, [desktopConfig, releaseChannel, setError]);

  const checkForUpdates = useCallback(async (channelOverride?: ReleaseChannel) => {
    // Never clobber an in-flight or completed download: the status is
    // shared app-wide (sidebar badge), and mounting the settings page
    // auto-checks. The downloaded binary stays valid regardless of what
    // a re-check would report.
    const current = useUpdateStatusStore.getState().status;
    if (current?.state === "downloading" || current?.state === "ready") return;
    const activeReleaseChannel = channelOverride ?? releaseChannel;
    const bridge = electronUpdaterBridge();
    if (!bridge?.check) {
      const message = t("updater.checks_electron_only");
      setUpdateStatus({ state: "error", message });
      setError(message);
      return;
    }

    setUpdateStatus({ state: "checking" });
    try {
      const result = await bridge.check(activeReleaseChannel);
      dispatchEnvState({ type: "app-version", appVersion: result.currentVersion ?? null });
      if (result.channel && result.channel !== releaseChannel) {
        onReleaseChannelChange(result.channel);
      }
      if (result.reason === "unavailable") {
        setUpdateStatus({
          state: "idle",
          message: t("updater.packaged_only"),
        });
        return;
      }
      if (result.reason) {
        setUpdateStatus({ state: "error", message: readableUpdateError(result.reason) });
        return;
      }

      const checkedReleaseChannel = result.channel ?? activeReleaseChannel;
      const availableAllowed = result.available && result.latestVersion
        ? checkedReleaseChannel === "alpha"
          ? await isAlphaUpdateAllowed(result.latestVersion, desktopConfig)
          : await isUpdateAllowed(result.latestVersion, desktopConfig)
        : result.available;
      const nextStatus: Exclude<SettingsUpdateStatus, null> = availableAllowed
        ? {
            state: "available",
            lastCheckedAt: Date.now(),
            version: result.latestVersion ?? undefined,
            date: result.releaseDate ?? undefined,
            notes: releaseNotesToText(result.releaseNotes),
          }
        : {
            state: "idle",
            lastCheckedAt: Date.now(),
            version: result.latestVersion ?? undefined,
            date: result.releaseDate ?? undefined,
            notes: releaseNotesToText(result.releaseNotes),
          };
      setUpdateStatus(nextStatus);
      if (availableAllowed && updateAutoDownload) {
        await downloadUpdate(checkedReleaseChannel);
      }
    } catch (error) {
      setUpdateStatus({ state: "error", message: readableUpdateError(describeError(error)) });
    }
  }, [desktopConfig, downloadUpdate, onReleaseChannelChange, releaseChannel, setError, updateAutoDownload]);

  useEffect(() => {
    if (!updateAutoCheck || updateEnv?.supported === false) return;
    const key = `${releaseChannel}:${appVersion ?? "unknown"}`;
    if (autoCheckKeyRef.current === key) return;
    autoCheckKeyRef.current = key;
    // An update is already known to be available (e.g. found by the
    // sidebar badge's background check); keep that result so Download is
    // immediately actionable instead of flashing through "checking".
    if (useUpdateStatusStore.getState().status?.state === "available") return;
    void checkForUpdates();
  }, [appVersion, checkForUpdates, releaseChannel, updateAutoCheck, updateEnv?.supported]);

  // Run a check when the native "Check for Updates..." menu item was used.
  const updateCheckRequestedAt = useUpdateCheckRequestStore((state) => state.requestedAt);
  useEffect(() => {
    if (updateCheckRequestedAt == null) return;
    useUpdateCheckRequestStore.getState().clearUpdateCheckRequest();
    void checkForUpdates();
  }, [checkForUpdates, updateCheckRequestedAt]);

  const installUpdateAndRestart = useCallback(async () => {
    const bridge = electronUpdaterBridge();
    if (!bridge?.installAndRestart) {
      const message = t("updater.install_electron_only");
      setUpdateStatus({ state: "error", message });
      setError(message);
      return;
    }
    const result = await bridge.installAndRestart();
    if (!result?.ok) {
      setUpdateStatus({ state: "error", message: result?.reason ?? t("updater.install_failed") });
    }
  }, [setError]);

  const setReleaseChannel = useCallback(
    async (next: ReleaseChannel) => {
      setUpdateStatus(null);
      onReleaseChannelChange(next);
      const bridge = electronUpdaterBridge();
      if (!bridge?.setChannel) return;
      try {
        const state = await bridge.setChannel(next);
        setUpdateStatus(null);
        dispatchEnvState({ type: "app-version", appVersion: state.currentVersion ?? null });
        if (state.channel && state.channel !== next) {
          onReleaseChannelChange(state.channel);
        }
        await checkForUpdates(state.channel ?? next);
      } catch (error) {
        setUpdateStatus({ state: "error", message: describeError(error) });
      }
    },
    [checkForUpdates, onReleaseChannelChange, setUpdateStatus],
  );

  return {
    appVersion,
    updateEnv,
    updateStatus,
    checkForUpdates,
    downloadUpdate,
    installUpdateAndRestart,
    setReleaseChannel,
  };
}
