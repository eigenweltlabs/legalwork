import { useSyncExternalStore } from "react";


import { t } from "../../../i18n";
import {
  getMcpServerName,
  isBuiltInLegalWorkExtension,
  MCP_QUICK_CONNECT,
  type McpDirectoryInfo,
} from "../../../app/constants";
import { extensionResource } from "../../../app/extensions";
import { captureAnalyticsEvent } from "../../../app/lib/analytics";
import { captureAppError } from "../../../app/lib/app-error";
import {
  isLegalMemoryMcpName,
  notifyLegalMemoryConnectionChanged,
} from "../../../app/lib/legalmemory-connection";
import { createClient } from "../../../app/lib/opencode";
import { detectReconnectWithoutAuth, type McpStatusSnapshot } from "../../../app/mcp-auth-state";
import { mcpAuthEntryFromServer, mcpConnectOutcome } from "../../../app/mcp-connect-state";
import { getMcpOAuthErrorMessage } from "../../../app/mcp-oauth-errors";
import { finishPerf, perfNow, recordPerfLog } from "../../../app/lib/perf-log";

import { toSessionTransportDirectory } from "../../../app/lib/session-scope";
import {
  validateMcpServerName,
} from "../../../app/mcp";
import { buildLegalworkWorkspaceBaseUrl, isLoopbackLegalworkServerUrl } from "../../../app/lib/legalwork-server";
import type {
  Client,
  McpServerEntry,
  McpStatusMap,
  ReloadReason,
  ReloadTrigger,
} from "../../../app/types";
import { isDesktopRuntime, normalizeDirectoryPath, safeStringify } from "../../../app/utils";
import { getReactQueryClient } from "../../infra/query-client";

import type { LegalworkServerStore } from "./legalwork-server-store";
import { orgPolicyAllows } from "./org-policy";
import { readConfiguredMcpServers, readMcpStatuses, removeMcpCredentials } from "./native-mcp";

type SetStateAction<T> = T | ((current: T) => T);

export type ConnectionsStoreSnapshot = {
  mcpServers: McpServerEntry[];
  mcpStatus: string | null;
  mcpLastUpdatedAt: number | null;
  mcpStatuses: McpStatusMap;
  mcpConnectingName: string | null;
  selectedMcp: string | null;
  mcpAuthModalOpen: boolean;
  mcpAuthEntry: McpDirectoryInfo | null;
  mcpAuthNeedsReload: boolean;
};

type MutableState = ConnectionsStoreSnapshot;

export type ConnectionsStore = ReturnType<typeof createConnectionsStore>;

export function createConnectionsStore(options: {
  client: () => Client | null;
  setClient: (value: Client | null) => void;
  projectDir: () => string;
  selectedWorkspaceId: () => string;
  selectedWorkspaceRoot: () => string;
  workspaceType: () => "local";
  legalworkServer: LegalworkServerStore;
  legalworkServerConnection?: () => Pick<ReturnType<LegalworkServerStore["getSnapshot"]>, "legalworkServerClient" | "legalworkServerStatus" | "legalworkServerCapabilities">;
  runtimeWorkspaceId: () => string | null;
  ensureRuntimeWorkspaceId?: () => Promise<string | null | undefined>;
  setProjectDir?: (value: string) => void;
  developerMode: () => boolean;
  markReloadRequired?: (reason: ReloadReason, trigger?: ReloadTrigger) => void;
}) {
  const listeners = new Set<() => void>();

  let started = false;
  let disposed = false;
  let mcpRefreshVersion = 0;
  let lastWorkspaceContextKey = "";
  let lastProjectDir = "";
  let pendingMcpAuthGeneration = 0;
  let connectingMcpGeneration = 0;
  // The engine reload connectMcp owes once its sign-in is over (see there).
  let pendingReloadTrigger: ReloadTrigger | null = null;
  let snapshot: ConnectionsStoreSnapshot;

  let state: MutableState = {
    mcpServers: [],
    mcpStatus: null,
    mcpLastUpdatedAt: null,
    mcpStatuses: {},
    mcpConnectingName: null,
    selectedMcp: null,
    mcpAuthModalOpen: false,
    mcpAuthEntry: null,
    mcpAuthNeedsReload: false,
  };

  const emitChange = () => {
    for (const listener of listeners) listener();
  };

  const refreshSnapshot = () => {
    snapshot = {
      mcpServers: state.mcpServers,
      mcpStatus: state.mcpStatus,
      mcpLastUpdatedAt: state.mcpLastUpdatedAt,
      mcpStatuses: state.mcpStatuses,
      mcpConnectingName: state.mcpConnectingName,
      selectedMcp: state.selectedMcp,
      mcpAuthModalOpen: state.mcpAuthModalOpen,
      mcpAuthEntry: state.mcpAuthEntry,
      mcpAuthNeedsReload: state.mcpAuthNeedsReload,
    };
  };

  const mutateState = (updater: (current: MutableState) => MutableState) => {
    state = updater(state);
    refreshSnapshot();
    emitChange();
  };

  const setStateField = <K extends keyof MutableState>(key: K, value: MutableState[K]) => {
    if (Object.is(state[key], value)) return;
    mutateState((current) => ({ ...current, [key]: value }));
  };

  const applyStateAction = <T,>(current: T, next: SetStateAction<T>) =>
    typeof next === "function" ? (next as (value: T) => T)(current) : next;

  const getWorkspaceContextKey = () => {
    const workspaceId = options.selectedWorkspaceId().trim();
    const root = normalizeDirectoryPath(options.selectedWorkspaceRoot().trim());
    const runtimeWorkspaceId = (options.runtimeWorkspaceId() ?? "").trim();
    const workspaceType = options.workspaceType();
    return `${workspaceType}:${workspaceId}:${root}:${runtimeWorkspaceId}`;
  };

  // Runtime workspace IDs can appear during ordinary engine initialization.
  // Only a change to the selected workspace invalidates its sign-in request.
  const getMcpAuthWorkspaceKey = () =>
    `${options.workspaceType()}:${options.selectedWorkspaceId().trim()}:${normalizeDirectoryPath(options.selectedWorkspaceRoot().trim())}`;

  function cancelPendingMcpAuth() {
    pendingMcpAuthGeneration += 1;
  }

  const getLegalworkSnapshot = () => {
    const snapshot = options.legalworkServer.getSnapshot();
    const connection = options.legalworkServerConnection?.();
    return connection?.legalworkServerClient ? { ...snapshot, ...connection } : snapshot;
  };

  const resolveLegalworkWorkspaceId = async () => {
    const current = options.runtimeWorkspaceId()?.trim();
    if (current) return current;
    const legalworkSnapshot = getLegalworkSnapshot();
    if (legalworkSnapshot.legalworkServerStatus !== "connected" || !legalworkSnapshot.legalworkServerClient) {
      return null;
    }
    const ensured = (await options.ensureRuntimeWorkspaceId?.())?.trim();
    if (ensured) return ensured;
    return options.selectedWorkspaceId().trim() || null;
  };

  const resolveMcpLegalworkTarget = async (mode: "read" | "write") => {
    const legalworkSnapshot = getLegalworkSnapshot();
    const legalworkClient = legalworkSnapshot.legalworkServerClient;
    const legalworkWorkspaceId = await resolveLegalworkWorkspaceId();
    const hasLegalworkTarget =
      legalworkSnapshot.legalworkServerStatus === "connected" &&
      Boolean(legalworkClient && legalworkWorkspaceId);
    const canUseLegalworkServer =
      hasLegalworkTarget &&
      legalworkSnapshot.legalworkServerCapabilities?.mcp?.[mode] !== false;
    return {
      legalworkClient,
      legalworkWorkspaceId,
      hasLegalworkTarget,
      canUseLegalworkServer,
    };
  };

  const filterConfiguredStatuses = (status: McpStatusMap, entries: McpServerEntry[]) => {
    const configured = new Set(entries.map((entry) => entry.name));
    return Object.fromEntries(
      Object.entries(status).filter(([name]) => configured.has(name)),
    ) as McpStatusMap;
  };

  const ensureActiveClient = async () => {
    let activeClient = options.client();
    if (activeClient) {
      return activeClient;
    }

    const legalworkSnapshot = getLegalworkSnapshot();
    const legalworkBaseUrl = legalworkSnapshot.legalworkServerBaseUrl.trim();
    const token = legalworkSnapshot.legalworkServerAuth.token?.trim();
    if (!legalworkBaseUrl || !token) {
      return null;
    }

    const mountedBaseUrl =
      buildLegalworkWorkspaceBaseUrl(legalworkBaseUrl, await resolveLegalworkWorkspaceId()) ?? legalworkBaseUrl;
    activeClient = createClient(`${mountedBaseUrl.replace(/\/+$/, "")}/opencode`, undefined, {
      token,
      mode: "legalwork",
    });
    options.setClient(activeClient);
    return activeClient;
  };

  const resolveWritableLegalworkTarget = async () => {
    return resolveMcpLegalworkTarget("write");
  };

  const resolveProjectDir = async (activeClient: Client | null, currentProjectDir: string) => {
    let resolvedProjectDir = currentProjectDir;
    if (!resolvedProjectDir && activeClient) {
      try {
        const pathInfo = await activeClient.location.get();
        const discoveredRaw = toSessionTransportDirectory(pathInfo.directory ?? "");
        const discovered = discoveredRaw.replace(/^\/private\/tmp(?=\/|$)/, "/tmp");
        if (discovered) {
          resolvedProjectDir = discovered;
          options.setProjectDir?.(discovered);
        }
      } catch {
        // ignore
      }
    }

    return resolvedProjectDir;
  };

  const listMcpFromLegalworkServer = async (projectDir: string, isCurrent: () => boolean, includeStatus: boolean) => {
    const legalworkSnapshot = getLegalworkSnapshot();
    const { legalworkClient, legalworkWorkspaceId, hasLegalworkTarget, canUseLegalworkServer } =
      await resolveMcpLegalworkTarget("read");
    const canTryLegalworkServer = canUseLegalworkServer;

    recordPerfLog(options.developerMode(), "mcp.refresh", "server-path-check", {
      workspaceType: options.workspaceType(),
      projectDir: projectDir || null,
      legalworkStatus: legalworkSnapshot.legalworkServerStatus,
      hasLegalworkClient: Boolean(legalworkClient),
      legalworkWorkspaceId: legalworkWorkspaceId ?? null,
      canReadMcp: legalworkSnapshot.legalworkServerCapabilities?.mcp?.read ?? null,
      canTryLegalworkServer,
    });

    if (hasLegalworkTarget && !canTryLegalworkServer) {
      throw new Error(t("mcp.config_read_failed"));
    }

    if (!canTryLegalworkServer || !legalworkClient || !legalworkWorkspaceId) return null;

    const response = await legalworkClient.listMcp(legalworkWorkspaceId);
    if (!isCurrent()) return null;
    const next = response.items.map((entry) => ({
      name: entry.name,
      config: entry.config,
      source: entry.source,
      configured: entry.configured,
      editable: entry.editable,
    }));
    const engineSync = response.engineSync ?? null;

    // Saved configuration exists independently of the engine's connection check.
    // Publish it now so imported components can be opened during engine startup.
    const knownStatuses = filterConfiguredStatuses(state.mcpStatuses, next);
    mutateState(current => ({ ...current, mcpServers: next, mcpStatuses: knownStatuses, mcpLastUpdatedAt: Date.now() }));
    let nextStatuses: McpStatusMap = knownStatuses;
    const activeClient = options.client();
    if (includeStatus && activeClient && projectDir) {
      try {
        const status = await readMcpStatuses(activeClient, projectDir);
        nextStatuses = filterConfiguredStatuses(status as McpStatusMap, next);
      } catch {
        nextStatuses = {};
      }
    }

    recordPerfLog(options.developerMode(), "mcp.refresh", "server-path-result", {
      count: next.length,
      names: next.map((entry) => entry.name),
      sources: next.map((entry) => entry.source ?? "unknown"),
      engineSyncStatus: engineSync?.status ?? null,
    });

    return { next, nextStatuses, engineSync };
  };

  const resolveDesktopCommand = async (commandName: "getLegalworkUiMcpCommand" | "getActaportMcpCommand" | "getChromeMcpCommand", fallbackOnError = true) => {
    try {
      const command = await window.__LEGALWORK_ELECTRON__?.invokeDesktop?.(commandName);
      if (Array.isArray(command) && command.every((part) => typeof part === "string") && command.length > 0) {
        return command;
      }
    } catch (error) {
      if (!fallbackOnError) throw error;
      // Fall through to the published package command in the manifest/catalog.
    }
    return null;
  };

  const resolveLocalMcpCommand = async (entry: McpDirectoryInfo) => {
    const mcpResource = extensionResource(entry.extensionManifest, "mcp");
    if (mcpResource?.localCommandRef === "legalwork.actaportMcp") {
      const command = await resolveDesktopCommand("getActaportMcpCommand", false);
      if (!command) throw new Error(t("actaport.desktop_required"));
      return command;
    }
    if (mcpResource?.localCommandRef === "legalwork.uiMcp" || entry.serverName === "legalwork-ui") {
      const command = await resolveDesktopCommand("getLegalworkUiMcpCommand");
      return command ?? entry.command;
    }
    return entry.command;
  };

  const resolveLocalMcpEnvironment = async (entry: McpDirectoryInfo) => {
    if (entry.serverName === "actaport") {
      const environment = await window.__LEGALWORK_ELECTRON__?.invokeDesktop?.("getActaportMcpEnvironment");
      if (!environment) throw new Error(t("actaport.desktop_required"));
      return environment;
    }
    if (entry.environment) return entry.environment;
    if (entry.serverName !== "legalwork-ui") return undefined;
    try {
      const environment = await window.__LEGALWORK_ELECTRON__?.invokeDesktop?.("getLegalworkUiMcpEnvironment");
      if (environment && typeof environment === "object" && !Array.isArray(environment)) {
        return Object.fromEntries(
          Object.entries(environment).filter((entry): entry is [string, string] =>
            typeof entry[0] === "string" && typeof entry[1] === "string"
          ),
        );
      }
    } catch {
      // Discovery fallback in legalwork-ui-mcp still handles normal launches.
    }
    return undefined;
  };

  async function refreshMcpServers(refreshOptions?: { includeStatus?: boolean }) {
    if (disposed) return;
    const version = ++mcpRefreshVersion;
    const workspaceKey = getMcpAuthWorkspaceKey();
    const isCurrent = () => !disposed && version === mcpRefreshVersion && workspaceKey === getMcpAuthWorkspaceKey();
    const includeStatus = refreshOptions?.includeStatus !== false;

    const projectDir = options.projectDir().trim();

    // Desktop included: the LegalWork server owns the connector list (its shared
    // row plus the user's config files), so every workspace reads the same list.
    // The file-based fallback below only serves the moment before the embedded
    // server is reachable.
    try {
      setStateField("mcpStatus", null);
      const serverResult = await listMcpFromLegalworkServer(projectDir, isCurrent, includeStatus);
      if (!isCurrent()) return;
      if (serverResult) {
        // Surface engine registration failures instead of leaving users
        // staring at an MCP that silently shows as disconnected. A server the
        // engine reports on anyway made it in through a later registration,
        // so a stale failure for it is not worth a warning.
        const failedNames = serverResult.engineSync?.status === "failed"
          ? serverResult.engineSync.failures
              .map((failure) => failure.name)
              .filter((name) => !(name in serverResult.nextStatuses))
              .join(", ")
          : "";
        mutateState((current) => ({
          ...current,
          mcpServers: serverResult.next,
          mcpLastUpdatedAt: Date.now(),
          mcpStatuses: serverResult.nextStatuses,
          mcpStatus: failedNames
            ? t("mcp.registration_failed", { names: failedNames })
            : null,
        }));
        return;
      }
    } catch (error) {
      if (!isCurrent()) return;
      recordPerfLog(options.developerMode(), "mcp.refresh", "server-path-error", {
        message: error instanceof Error ? error.message : String(error),
      });
      const serverTarget = await resolveMcpLegalworkTarget("read").catch(() => null);
      if (!isCurrent()) return;
      if (serverTarget?.hasLegalworkTarget) {
        mutateState((current) => ({
          ...current,
          mcpServers: [],
          mcpStatuses: {},
          mcpStatus: error instanceof Error ? error.message : t("mcp.load_servers_failed"),
        }));
        return;
      }
    }

    const activeClient = options.client();
    if (!activeClient || !projectDir) {
      mutateState(current => ({ ...current, mcpServers: [], mcpStatuses: {}, mcpStatus: null }));
      return;
    }
    try {
      const [next, statuses] = await Promise.all([
        readConfiguredMcpServers(activeClient, projectDir),
        includeStatus ? readMcpStatuses(activeClient, projectDir) : Promise.resolve(state.mcpStatuses),
      ]);
      if (!isCurrent()) return;
      mutateState(current => ({ ...current, mcpServers: next, mcpStatuses: statuses, mcpLastUpdatedAt: Date.now(), mcpStatus: null }));
    } catch (error) {
      if (!isCurrent()) return;
      setStateField("mcpStatus", getMcpOAuthErrorMessage(error, t("mcp.load_servers_failed")));
    }
  }

  async function connectMcp(entry: McpDirectoryInfo): Promise<boolean> {
    // LegalWork's own connectors aside, the firm may allow no connectors of the member's own.
    if (!isBuiltInLegalWorkExtension(entry) && entry.kind !== "ui-control" && !(await orgPolicyAllows("connectors.allowCustom"))) return false;
    const authGeneration = ++pendingMcpAuthGeneration;
    const authWorkspaceKey = getMcpAuthWorkspaceKey();
    const authRequestIsCurrent = () =>
      !disposed && authGeneration === pendingMcpAuthGeneration && authWorkspaceKey === getMcpAuthWorkspaceKey();
    const startedAt = perfNow();
    const legalworkSnapshot = getLegalworkSnapshot();
    const isRemoteWorkspace =
      (!isDesktopRuntime() && legalworkSnapshot.legalworkServerStatus === "connected");
    const projectDir = options.projectDir().trim();
    const entryType = entry.type ?? "remote";

    // This integration controls the desktop running LegalWork, so its native
    // command must never be written into a remote worker's configuration.
    if (entry.id === "open-computer-use" && (isRemoteWorkspace || !isDesktopRuntime())) {
      setStateField("mcpStatus", t("open_computer_use.local_only"));
      return false;
    }

    recordPerfLog(options.developerMode(), "mcp.connect", "start", {
      name: entry.name,
      type: entryType,
      workspaceType: isRemoteWorkspace ? "remote" : "local",
      projectDir: projectDir || null,
    });

    const { legalworkClient, legalworkWorkspaceId, hasLegalworkTarget, canUseLegalworkServer } =
      await resolveWritableLegalworkTarget();

    if (entry.desktopCommand && (!isDesktopRuntime() || !legalworkClient || !isLoopbackLegalworkServerUrl(legalworkClient.baseUrl))) {
      setStateField("mcpStatus", t("mcp.chrome_local_only"));
      return false;
    }

    if (isRemoteWorkspace && !canUseLegalworkServer) {
      setStateField("mcpStatus", t("connections.mcp_readonly"));
      finishPerf(options.developerMode(), "mcp.connect", "blocked", startedAt, {
        reason: "legalwork-server-unavailable",
      });
      return false;
    }

    if (hasLegalworkTarget && !canUseLegalworkServer) {
      setStateField("mcpStatus", t("mcp.settings_readonly"));
      finishPerf(options.developerMode(), "mcp.connect", "blocked", startedAt, {
        reason: "legalwork-server-read-only",
      });
      return false;
    }

    if (!canUseLegalworkServer && !isDesktopRuntime()) {
      setStateField("mcpStatus", t("mcp.desktop_required"));
      finishPerf(options.developerMode(), "mcp.connect", "blocked", startedAt, {
        reason: "desktop-required",
      });
      return false;
    }

    if (!isRemoteWorkspace && !projectDir && !canUseLegalworkServer) {
      setStateField("mcpStatus", t("mcp.pick_workspace_first"));
      finishPerf(options.developerMode(), "mcp.connect", "blocked", startedAt, {
        reason: "missing-workspace",
      });
      return false;
    }

    const activeClient = canUseLegalworkServer ? options.client() ?? await ensureActiveClient().catch(() => null) : await ensureActiveClient();
    if (!activeClient && !canUseLegalworkServer) {
      setStateField("mcpStatus", t("mcp.connect_server_first"));
      finishPerf(options.developerMode(), "mcp.connect", "blocked", startedAt, {
        reason: "no-active-client",
      });
      return false;
    }

    const resolvedProjectDir = activeClient ? await resolveProjectDir(activeClient, projectDir) : projectDir;
    if (!resolvedProjectDir && !canUseLegalworkServer) {
      setStateField("mcpStatus", t("mcp.pick_workspace_first"));
      finishPerf(options.developerMode(), "mcp.connect", "blocked", startedAt, {
        reason: "missing-workspace-after-discovery",
      });
      return false;
    }

    const slug = entry.id ?? getMcpServerName(entry);
    const action = snapshot.mcpServers.some((server) => server.name === slug) ? "updated" : "added";

    try {
      connectingMcpGeneration = authGeneration;
      mutateState((current) => ({ ...current, mcpStatus: null, mcpConnectingName: entry.name }));
      if (entry.serverName === "actaport" && isRemoteWorkspace) throw new Error(t("actaport.local_worker_required"));

      // Resolve dynamic URLs for built-in MCPs
      let resolvedUrl = entry.url;
      // User-supplied auth headers (e.g. an Authorization: Bearer token) connect
      // header-authed servers like iManage that reject the engine's loopback OAuth.
      let resolvedHeaders: Record<string, string> | undefined =
        entry.headers && Object.keys(entry.headers).length > 0 ? entry.headers : undefined;
      if (!resolvedUrl && entry.serverName === "legalwork-ui") {
        try {
          const bridgeInfo = await window.__LEGALWORK_ELECTRON__?.invokeDesktop?.("getUiControlBridgeInfo");
          if (bridgeInfo?.baseUrl) {
            resolvedUrl = `${bridgeInfo.baseUrl}/mcp`;
            if (bridgeInfo.token) {
              resolvedHeaders = { Authorization: `Bearer ${bridgeInfo.token}` };
            }
          }
        } catch {
          // Bridge not available
        }
      }

      const mcpEntryConfig: import("@/app/types").McpServerConfig = {
        ...entry.existingConfig,
        type: entryType,
        enabled: true,
        ...(entry.timeout !== undefined ? { timeout: entry.timeout } : {}),
      };

      if (entryType === "remote") {
        if (!resolvedUrl && !entry.configured?.url) {
          throw new Error(t("mcp.missing_url"));
        }
        if (resolvedUrl) mcpEntryConfig["url"] = resolvedUrl;
        if (resolvedHeaders) mcpEntryConfig["headers"] = resolvedHeaders;
        // Header-authed entries must not trigger OAuth auto-detection (opencode
        // would report "needs_auth" despite valid headers) unless the entry asks
        // for OAuth explicitly, in which case the headers ride along with it.
        const wantsOauth = entry.oauth === true || Boolean(entry.oauthConfig);
        if (entry.oauth === false || (resolvedHeaders && !wantsOauth)) {
          mcpEntryConfig["oauth"] = false;
        } else if (entry.oauthConfig) {
          mcpEntryConfig["oauth"] = entry.oauthConfig;
        } else if (entry.oauth) {
          mcpEntryConfig["oauth"] = {};
        }
      }

      let openComputerUseEnvironment: Record<string, string> | undefined;
      if (entryType === "local") {
        if (entry.desktopCommand && !entry.existingConfig) {
          const command = await resolveDesktopCommand(entry.desktopCommand, false);
          if (!command) throw new Error(t("mcp.missing_command"));
          mcpEntryConfig.command = command;
        } else if (!entry.command?.length && !entry.configured?.command) {
          throw new Error(t("mcp.missing_command"));
        } else if (extensionResource(entry.extensionManifest, "mcp")?.localCommandRef === "legalwork.openComputerUseMcp") {
          const config = await window.__LEGALWORK_ELECTRON__?.invokeDesktop?.("getOpenComputerUseMcpConfig");
          if (!config) throw new Error(t("open_computer_use.local_only"));
          mcpEntryConfig["command"] = config.command;
          mcpEntryConfig["environment"] = config.environment;
          openComputerUseEnvironment = config.environment;
        } else if (entry.command?.length) {
          mcpEntryConfig["command"] = await resolveLocalMcpCommand(entry);
          if (entry.cwd) mcpEntryConfig.cwd = entry.cwd;
          const environment = await resolveLocalMcpEnvironment(entry);
          if (environment) {
            mcpEntryConfig["environment"] = environment;
          }
        }
      }

      // One store for every workspace: the LegalWork server's shared connector
      // row (its default scope), which the engine config file and the hot-add
      // sync are built from. Earlier desktop builds also wrote the user's global
      // opencode config and merged into the engine config file directly; the
      // engine reads the first once per process and the server rebuilds the
      // second from its DB, so neither made a connector visible everywhere.
      if (canUseLegalworkServer && legalworkClient && legalworkWorkspaceId) {
        if (entry.editable !== false) await legalworkClient.addMcp(legalworkWorkspaceId, { name: slug, config: mcpEntryConfig, ...(entry.existingConfig ? { preserveScope: true } : {}), ...entry.configEdit });
        else if (activeClient) await activeClient.mcp.connect({ location: { directory: resolvedProjectDir }, server: slug });
      } else {
        throw new Error(t("mcp.connect_server_first"));
      }

      // The typed settings endpoint persists and refreshes native domains.
      // The client observes the result; it never writes another MCP definition.
      // Saving remains authorized after the setup dialog closes. Its eventual
      // completion must not reopen sign-in or attach it to a different workspace.
      if (!authRequestIsCurrent()) return true;
      await refreshMcpServers();

      let outcome = mcpConnectOutcome(entry, snapshot.mcpStatuses[slug], Boolean(resolvedHeaders));
      for (let attempt = 0; outcome === "pending" && attempt < 4; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 500));
        await refreshMcpServers();
        outcome = mcpConnectOutcome(entry, snapshot.mcpStatuses[slug], Boolean(resolvedHeaders));
      }
      const engineHasMcp = Boolean(snapshot.mcpStatuses[slug]);
      if (!authRequestIsCurrent()) return true;

      if (!engineHasMcp) {
        const trigger: ReloadTrigger = { type: "mcp", name: slug, action };
        if (outcome === "auth") pendingReloadTrigger = trigger;
        else options.markReloadRequired?.("mcp", trigger);
      }

      if (outcome === "auth") {
        mutateState((current) => ({
          ...current,
          mcpAuthEntry: { ...entry, id: slug, serverName: slug, url: resolvedUrl },
          mcpAuthNeedsReload: !engineHasMcp,
          mcpAuthModalOpen: true,
        }));
      } else if (outcome === "connected") {
        setStateField("mcpStatus", t("mcp.connected"));
        captureAnalyticsEvent("integration_connected", {});
      } else {
        const status = snapshot.mcpStatuses[slug];
        throw new Error(
          status && "error" in status && status.error
            ? status.error
            : outcome === "pending"
              ? "Connection saved, but the engine has not confirmed it. Reload the engine and try again."
              : "Connection saved, but the server is not connected. Check its settings and try again.",
        );
      }

      finishPerf(options.developerMode(), "mcp.connect", outcome === "auth" ? "awaiting-auth" : "done", startedAt, {
        name: entry.name,
        type: entryType,
        slug,
      });
      return true;
    } catch (error) {
      captureAppError("integration_connect", error);
      console.error("[mcp.connect] failed", entry.name, error);
      await refreshMcpServers();
      setStateField(
        "mcpStatus",
        getMcpOAuthErrorMessage(error, t("mcp.connect_failed")),
      );
      finishPerf(options.developerMode(), "mcp.connect", "error", startedAt, {
        name: entry.name,
        type: entryType,
        error: error instanceof Error ? error.message : safeStringify(error),
      });
      return false;
    } finally {
      if (authGeneration === connectingMcpGeneration) {
        setStateField("mcpConnectingName", null);
      }
    }
  }

  /** Ask the server how a remote MCP server signs in, before saving anything. */
  async function probeMcp(url: string, headers?: Record<string, string>) {
    const { legalworkClient, legalworkWorkspaceId, canUseLegalworkServer } = await resolveMcpLegalworkTarget("read");
    if (!canUseLegalworkServer || !legalworkClient || !legalworkWorkspaceId) {
      throw new Error(t("mcp.connect_server_first"));
    }
    return legalworkClient.probeMcp(legalworkWorkspaceId, { url, ...(headers ? { headers } : {}) });
  }

  /** Register LegalWork with a remote MCP server's sign-in provider, before saving anything. */
  async function registerMcpClient(url: string, headers?: Record<string, string>) {
    const { legalworkClient, legalworkWorkspaceId, canUseLegalworkServer } = await resolveMcpLegalworkTarget("read");
    if (!canUseLegalworkServer || !legalworkClient || !legalworkWorkspaceId) {
      throw new Error(t("mcp.connect_server_first"));
    }
    return legalworkClient.registerMcpClient(legalworkWorkspaceId, { url, ...(headers ? { headers } : {}) });
  }

  /** The callback a connector's own OAuth client must allow, for this person. */
  async function mcpOAuthRedirectUri() {
    const { legalworkClient, legalworkWorkspaceId, canUseLegalworkServer } = await resolveMcpLegalworkTarget("read");
    if (!canUseLegalworkServer || !legalworkClient || !legalworkWorkspaceId) throw new Error(t("mcp.connect_server_first"));
    return legalworkClient.mcpOAuthRedirectUri(legalworkWorkspaceId);
  }

  async function authorizeMcp(entry: McpServerEntry) {
    if (entry.config.type !== "remote" || entry.config.oauth === false) {
      setStateField("mcpStatus", t("mcp.login_unavailable"));
      return;
    }

    cancelPendingMcpAuth();
    const generation = pendingMcpAuthGeneration;
    const workspaceKey = getMcpAuthWorkspaceKey();
    if (entry.config.enabled === false) {
      if (!(await updateMcpEnabled(entry.name, true))) return;
      if (disposed || generation !== pendingMcpAuthGeneration || workspaceKey !== getMcpAuthWorkspaceKey()) return;
    }
    mutateState((current) => ({
      ...current,
      mcpAuthEntry: mcpAuthEntryFromServer(entry),
      mcpAuthNeedsReload: false,
      mcpAuthModalOpen: true,
    }));
  }

  /**
   * Did the server come back "connected" on its own after its credentials were
   * dropped? See app/mcp-auth-state.ts for why that is the signal.
   */
  async function didReconnectWithoutAuth(
    serverName: string,
    activeClient: Client | null,
    projectDir: string,
  ): Promise<boolean> {
    if (!activeClient || !projectDir) return false;

    return detectReconnectWithoutAuth({
      serverName,
      reconnect: () => activeClient.mcp.connect({ location: { directory: projectDir }, server: serverName }),
      readStatus: async () =>
        await readMcpStatuses(activeClient, projectDir) as McpStatusSnapshot,
      onStatus: (statuses) => setStateField("mcpStatuses", statuses as McpStatusMap),
      isCancelled: () => disposed,
    });
  }

  async function logoutMcpAuth(name: string) {
    const legalworkSnapshot = getLegalworkSnapshot();
    const isRemoteWorkspace =
      (!isDesktopRuntime() && legalworkSnapshot.legalworkServerStatus === "connected");
    const projectDir = options.projectDir().trim();

    const { legalworkClient, legalworkWorkspaceId, hasLegalworkTarget, canUseLegalworkServer } =
      await resolveWritableLegalworkTarget();

    if (isRemoteWorkspace && !canUseLegalworkServer) {
      setStateField("mcpStatus", t("connections.mcp_readonly"));
      return;
    }

    if (hasLegalworkTarget && !canUseLegalworkServer) {
      setStateField("mcpStatus", t("mcp.settings_readonly"));
      return;
    }


    const activeClient = canUseLegalworkServer ? options.client() : await ensureActiveClient();
    if (!activeClient && !canUseLegalworkServer) {
      setStateField("mcpStatus", t("mcp.connect_server_first"));
      return;
    }

    const resolvedProjectDir = activeClient ? await resolveProjectDir(activeClient, projectDir) : projectDir;
    if (!resolvedProjectDir && !canUseLegalworkServer) {
      setStateField("mcpStatus", t("mcp.pick_workspace_first"));
      return;
    }

    const safeName = validateMcpServerName(name);
    setStateField("mcpStatus", null);

    try {
      if (canUseLegalworkServer && legalworkClient && legalworkWorkspaceId) {
        await legalworkClient.logoutMcpAuth(legalworkWorkspaceId, safeName);
      } else {
        if (!activeClient || !resolvedProjectDir) {
          throw new Error(t("mcp.connect_server_first"));
        }
        await removeMcpCredentials(activeClient, safeName, resolvedProjectDir);
      }

      try {
        if (activeClient && resolvedProjectDir) {
          const status = await readMcpStatuses(activeClient, resolvedProjectDir);
          setStateField("mcpStatuses", status as McpStatusMap);
        }
      } catch {
        // ignore
      }

      await refreshMcpServers();

      // A server that accepts the unauthenticated MCP handshake reconnects on
      // its own moments after the credentials are dropped, and reports
      // "connected" again — it never needed them. Claiming "Logged out" there
      // is a lie the next restart exposes: the connector is back to Ready and
      // reads as a session that survived the logout (issue #86). Ask what
      // actually happened before saying anything.
      const reconnectedWithoutAuth = await didReconnectWithoutAuth(
        safeName,
        activeClient,
        resolvedProjectDir,
      );
      setStateField(
        "mcpStatus",
        (reconnectedWithoutAuth
          ? t("mcp.logout_no_credentials")
          : t("mcp.logout_success")
        ).replace("{server}", safeName),
      );
    } catch (error) {
      setStateField(
        "mcpStatus",
        error instanceof Error ? error.message : t("mcp.logout_failed"),
      );
    }
  }

  async function removeMcp(name: string): Promise<void | false> {
    try {
      setStateField("mcpStatus", null);

      const { legalworkClient, legalworkWorkspaceId, canUseLegalworkServer } =
        await resolveWritableLegalworkTarget();

      if (canUseLegalworkServer && legalworkClient && legalworkWorkspaceId) {
        // The same operation removes runtime and file entries before dropping
        // live clients. A surviving project file would reconnect on reload.
        await legalworkClient.removeMcp(legalworkWorkspaceId, name);
      } else {
        setStateField("mcpStatus", t("mcp.settings_readonly"));
        return false;
      }

      await refreshMcpServers();
      if (snapshot.selectedMcp === name) {
        setStateField("selectedMcp", null);
      }
      if (isLegalMemoryMcpName(name)) {
        const queryClient = getReactQueryClient();
        await Promise.all([
          queryClient.resetQueries({ queryKey: ["legalmemory-tree-roots"] }),
          queryClient.resetQueries({ queryKey: ["legalmemory-tree-search"] }),
        ]);
        notifyLegalMemoryConnectionChanged(name);
      }
      setStateField("mcpStatus", null);
      captureAnalyticsEvent("integration_disconnected", {});
    } catch (error) {
      setStateField(
        "mcpStatus",
        error instanceof Error ? error.message : t("mcp.remove_failed"),
      );
      return false;
    }
  }

  function notifyMcpReloading() {
    setStateField("mcpStatus", t("mcp.reloading_status"));
  }

  // Native domain refresh may leave connectors pending briefly. Poll on
  // a backoff until every enabled MCP reaches a terminal status, with the
  // banner up the whole time so users see continuous feedback.
  async function pollMcpServersAfterReload(): Promise<void> {
    if (disposed) return;
    notifyMcpReloading();
    await refreshMcpServers();

    const settled = (statuses: McpStatusMap, servers: McpServerEntry[]) => {
      const expected = servers.filter((s) => s.config.enabled !== false);
      if (expected.length === 0) return true;
      return expected.every((server) => {
        const status = statuses[server.name]?.status;
        return status === "connected" || status === "needs_auth" || status === "needs_client_registration" || status === "failed";
      });
    };

    const delays = [400, 800, 1500, 2500, 4000];
    for (const delay of delays) {
      if (disposed) return;
      if (settled(snapshot.mcpStatuses, snapshot.mcpServers)) break;
      await new Promise((resolve) => setTimeout(resolve, delay));
      await refreshMcpServers();
    }

    if (disposed) return;
    // Only clear the reloading banner if it's still ours. refreshMcpServers
    // may have already replaced it with a connection error.
    if (snapshot.mcpStatus === t("mcp.reloading_status")) {
      setStateField("mcpStatus", null);
    }
  }

  // Server-only path. Local fallback would rewrite opencode.jsonc whole and
  // clobber inline comments — settings-route.tsx already gates the prop so
  // this never gets called when the server is unavailable. Reload UX comes
  // from the existing reload-required popup; no extra banner here.
  async function updateMcpEnabled(name: string, enabled: boolean): Promise<boolean> {
    try {
      const { legalworkClient, legalworkWorkspaceId, canUseLegalworkServer } =
        await resolveWritableLegalworkTarget();

      if (!canUseLegalworkServer || !legalworkClient || !legalworkWorkspaceId) {
        setStateField("mcpStatus", t("mcp.toggle_requires_server"));
        return false;
      }

      await legalworkClient.setMcpEnabled(legalworkWorkspaceId, name, enabled);
      await refreshMcpServers();
      return true;
    } catch (error) {
      setStateField(
        "mcpStatus",
        error instanceof Error ? error.message : t("mcp.toggle_failed"),
      );
      return false;
    }
  }

  async function setMcpEnabled(name: string, enabled: boolean) {
    if (await updateMcpEnabled(name, enabled)) options.markReloadRequired?.("mcp", { type: "mcp", name, action: "updated" });
  }

  function closeMcpAuthModal() {
    cancelPendingMcpAuth();
    mutateState((current) => ({
      ...current,
      mcpAuthModalOpen: false,
      mcpAuthEntry: null,
      mcpAuthNeedsReload: false,
    }));
    // Sign-in is over, finished or not; the connector is saved either way.
    const trigger = pendingReloadTrigger;
    pendingReloadTrigger = null;
    if (trigger) options.markReloadRequired?.("mcp", trigger);
  }

  async function completeMcpAuthModal() {
    // Only the modal's verified authorization result completes a pending sign-in.
    // Closing/cancelling the dialog or receiving a duplicate callback cannot
    // manufacture a successful integration event.
    if (!snapshot.mcpAuthModalOpen || !snapshot.mcpAuthEntry) return;
    closeMcpAuthModal();
    captureAnalyticsEvent("integration_connected", {});
    await refreshMcpServers();
    setStateField("mcpStatus", t("mcp.connected"));
  }

  /** Import completion means its saved connectors are available to open, not just a finished request. */
  async function refreshImportedConnectors(names: readonly string[]) {
    // An empty list follows removal: still invalidate older reads and load the
    // saved list so deleted connectors cannot survive as unowned UI entries.
    const workspaceKey = getMcpAuthWorkspaceKey();
    for (let attempt = 0; attempt < 10; attempt += 1) {
      if (disposed || workspaceKey !== getMcpAuthWorkspaceKey()) break;
      await refreshMcpServers({ includeStatus: false });
      if (disposed || workspaceKey !== getMcpAuthWorkspaceKey()) break;
      if (state.mcpStatus) throw new Error(state.mcpStatus);
      if (names.every(name => state.mcpServers.some(entry => entry.name === name))) return;
      if (attempt < 9) await new Promise<void>(resolve => setTimeout(resolve, 200));
    }
    throw new Error(t("extensions.import_library_failed"));
  }

  const syncFromOptions = () => {
    const workspaceContextKey = getWorkspaceContextKey();
    const projectDir = options.projectDir().trim();
    const changed =
      workspaceContextKey !== lastWorkspaceContextKey || projectDir !== lastProjectDir;

    lastWorkspaceContextKey = workspaceContextKey;
    lastProjectDir = projectDir;

    if (!started || disposed || !changed) {
      return;
    }

    if (!isDesktopRuntime() && getLegalworkSnapshot().legalworkServerStatus !== "connected") {
      return;
    }

    void refreshMcpServers();
  };

  const start = () => {
    if (started) return;
    // StrictMode double-mount re-arms after dispose.
    disposed = false;
    started = true;
    syncFromOptions();
  };

  const dispose = () => {
    cancelPendingMcpAuth();
    mcpRefreshVersion += 1;
    disposed = true;
    started = false;
  };

  refreshSnapshot();

  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  const getSnapshot = () => snapshot;

  return {
    subscribe,
    getSnapshot,
    start,
    dispose,
    syncFromOptions,
    get mcpServers() {
      return snapshot.mcpServers;
    },
    get mcpStatus() {
      return snapshot.mcpStatus;
    },
    get mcpLastUpdatedAt() {
      return snapshot.mcpLastUpdatedAt;
    },
    get mcpStatuses() {
      return snapshot.mcpStatuses;
    },
    get mcpConnectingName() {
      return snapshot.mcpConnectingName;
    },
    get selectedMcp() {
      return snapshot.selectedMcp;
    },
    setSelectedMcp(value: SetStateAction<string | null>) {
      const resolved = applyStateAction(state.selectedMcp, value);
      setStateField("selectedMcp", resolved);
    },
    quickConnect: MCP_QUICK_CONNECT,
    refreshMcpServers,
    refreshImportedConnectors,
    connectMcp,
    probeMcp,
    registerMcpClient,
    mcpOAuthRedirectUri,
    cancelPendingMcpAuth,
    authorizeMcp,
    logoutMcpAuth,
    removeMcp,
    setMcpEnabled,
    notifyMcpReloading,
    pollMcpServersAfterReload,
    get mcpAuthModalOpen() {
      return snapshot.mcpAuthModalOpen;
    },
    get mcpAuthEntry() {
      return snapshot.mcpAuthEntry;
    },
    get mcpAuthNeedsReload() {
      return snapshot.mcpAuthNeedsReload;
    },
    closeMcpAuthModal,
    completeMcpAuthModal,
  };
}

export function useConnectionsStoreSnapshot(store: ConnectionsStore) {
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
}
