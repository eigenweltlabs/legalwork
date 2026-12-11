/** @jsxImportSource react */
import { useDocumentControlSessions } from "./document-control-sessions";
import { createControlOperations, type ControlOperation } from "./control-operations";
import {
  createContext,
  useCallback,
  use,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { integrationsRoute } from "../workspace-routes";

export type LegalworkControlSideEffect = "none" | "navigation" | "mutation" | "external";

export type LegalworkControlActionArg = {
  name: string;
  type?: "string" | "number" | "boolean" | "object" | "array" | "unknown";
  required?: boolean;
  description?: string;
};

export type LegalworkControlActionMetadata = {
  id: string;
  label: string;
  description?: string;
  sideEffect: LegalworkControlSideEffect;
  requiresConfirmation: boolean;
  requiresArgs: boolean;
  hasPreviewArgs: boolean;
  previewArgs?: unknown;
  args?: LegalworkControlActionArg[];
  disabled: boolean;
  busy: boolean;
};

export type LegalworkControlSnapshot = {
  version: number;
  enabled: boolean;
  route: string;
  status: "off" | "ready" | "acting";
  busyActionId: string | null;
  narration: string;
  activeSurface: LegalworkControlSurface | null;
  openFiles: LegalworkOpenFile[];
  actions: LegalworkControlActionMetadata[];
};

export type LegalworkOpenFile = { id: string; sessionId: string; sessionIds?: readonly string[]; name: string; path: string; active: boolean; workspaceId?: string; projectId?: string };

export type LegalworkControlSurface = {
  id: string;
  kind: "document";
  format: "docx" | "xlsx" | "pptx" | "md" | "pdf";
  sessionId: string;
  sessionIds?: readonly string[];
  workspaceId: string;
  name: string;
  path: string;
  editable: boolean;
  agentEditsTracked: boolean;
};

export type LegalworkControlResult =
  | { ok: true; actionId: string; result?: unknown }
  | { ok: false; actionId: string; error: string };

export type LegalworkControlHelpers = {
  callerSessionId?: string;
  signal?: AbortSignal;
  deadline?: number;
  setNarration: (text: string) => void;
};

export type LegalworkControlTargetRef = {
  readonly current: HTMLElement | null;
};

export type LegalworkControlAction = {
  id: string;
  label: string;
  description?: string;
  sideEffect?: LegalworkControlSideEffect;
  requiresConfirmation?: boolean;
  requiresArgs?: boolean;
  args?: LegalworkControlActionArg[];
  previewArgs?: unknown;
  disabled?: boolean;
  targetRef?: LegalworkControlTargetRef;
  /** Data/document operations never animate, focus, or lock the visible UI. */
  background?: boolean;
  execute: (args: unknown, helpers: LegalworkControlHelpers) => unknown | Promise<unknown>;
};

type ControlActionRef = {
  readonly current: LegalworkControlAction | null;
};

type RegisteredAction = {
  id: string;
  order: number;
  token: symbol;
  ref: ControlActionRef;
};

type SpotlightState = {
  visible: boolean;
  phase: "target" | "press";
  rect: { x: number; y: number; width: number; height: number } | null;
};

type LegalworkControlContextValue = {
  enabled: boolean;
  setEnabled: (enabled: boolean) => void;
  route: string;
  narration: string;
  busyActionId: string | null;
  actions: LegalworkControlActionMetadata[];
  registerAction: (actionId: string, actionRef: ControlActionRef) => () => void;
  registerOpenFiles: (files: LegalworkOpenFile[]) => () => void;
  registerSurface: (surface: LegalworkControlSurface) => () => void;
  executeAction: (actionId: string, args?: unknown, callerSessionId?: string) => Promise<LegalworkControlResult>;
  snapshot: () => LegalworkControlSnapshot;
};

type LegalworkControlAPI = {
  version: number;
  snapshot: () => LegalworkControlSnapshot;
  listActions: () => LegalworkControlActionMetadata[];
  execute: (actionId: string, args?: unknown, callerSessionId?: string, operation?: ControlOperation) => Promise<LegalworkControlResult>;
  cancel: (requestId: string) => void;
  setEnabled: (enabled: boolean) => void;
  subscribe: (listener: (snapshot: LegalworkControlSnapshot) => void) => () => void;
};

declare global {
  interface Window {
    __legalworkControl?: LegalworkControlAPI;
  }
}

const CONTROL_API_VERSION = 1;
const LegalworkControlContext = createContext<LegalworkControlContextValue | null>(null);
type ControlRegistry = Pick<LegalworkControlContextValue, "registerAction" | "registerOpenFiles" | "registerSurface">;
/** The register functions never change: components that only register actions do not
 * re-render when an action, the route or the open files change (that re-rendered the app shell). */
const ControlRegistryContext = createContext<ControlRegistry | null>(null);
const SPOTLIGHT_TIMING_MS = Object.freeze({
  missingTarget: 80,
  scrollIntoView: 180,
  target: 260,
  press: 130,
  release: 80,
  done: 280,
});

const wait = (ms: number) => new Promise((resolve) => window.setTimeout(resolve, ms));

function describeError(error: unknown) {
  return error instanceof Error ? error.message : String(error || t("control.unknown_error"));
}

function returnedActionError(result: unknown) {
  if (!result || typeof result !== "object") return null;
  const payload = result as { ok?: unknown; error?: unknown };
  if (payload.ok !== false) return null;
  return typeof payload.error === "string" && payload.error.trim()
    ? payload.error
    : t("control.action_error");
}

function isBrowser() {
  return typeof window !== "undefined" && typeof document !== "undefined";
}

function metadataForAction(registered: RegisteredAction, busyActionId: string | null): LegalworkControlActionMetadata {
  const action = registered.ref.current;
  return {
    id: registered.id,
    label: action?.label ?? registered.id,
    description: action?.description,
    sideEffect: action?.sideEffect ?? "none",
    requiresConfirmation: action?.requiresConfirmation === true,
    requiresArgs: action?.requiresArgs === true,
    hasPreviewArgs: action?.previewArgs !== undefined,
    previewArgs: action?.previewArgs,
    args: action?.args,
    disabled: action?.disabled === true,
    busy: busyActionId === registered.id,
  };
}

function ControlModeSpotlight({ spotlight }: { spotlight: SpotlightState }) {
  const rect = spotlight.rect;
  if (!spotlight.visible || !rect) return null;

  const pad = spotlight.phase === "press" ? 8 : 12;
  return (
    <div
      className="pointer-events-none fixed z-[9998] rounded-[18px] bg-[rgba(var(--dls-accent-rgb),0.1)] shadow-[0_0_0_9999px_rgba(7,10,18,0.08),0_0_36px_rgba(var(--dls-accent-rgb),0.32),inset_0_0_0_1px_rgba(var(--dls-accent-rgb),0.24)] transition-all duration-[var(--lw-duration-base)] ease-[var(--lw-ease-out)]"
      style={{
        left: `${rect.x - pad}px`,
        top: `${rect.y - pad}px`,
        width: `${rect.width + pad * 2}px`,
        height: `${rect.height + pad * 2}px`,
        transform: spotlight.phase === "press" ? "scale(0.985)" : "scale(1)",
      }}
    />
  );
}

export function LegalworkControlProvider({ children }: { children: ReactNode }) {
  const location = useLocation();
  const actionsRef = useRef(new Map<string, RegisteredAction>());
  const listenersRef = useRef(new Set<(snapshot: LegalworkControlSnapshot) => void>());
  const nextOrderRef = useRef(1);
  const [version, setVersion] = useState(0);
  const [enabledState, setEnabledState] = useState(false);
  const [busyActionId, setBusyActionId] = useState<string | null>(null);
  const [narration, setNarration] = useState("Control mode is off.");
  const [openFiles, setOpenFiles] = useState<LegalworkOpenFile[]>([]);
  const openFilesToken = useRef<symbol | null>(null);
  const [activeSurface, setActiveSurface] = useState<LegalworkControlSurface | null>(null);
  const [spotlight, setSpotlight] = useState<SpotlightState>({ visible: false, phase: "target", rect: null });
  const busyActionIdRef = useRef<string | null>(null);
  const activeSurfaceTokenRef = useRef<symbol | null>(null);
  const spotlightRunRef = useRef(0);

  const route = `${location.pathname}${location.search}${location.hash}`;
  const enabled = enabledState;
  const status: LegalworkControlSnapshot["status"] = !enabled ? "off" : busyActionId ? "acting" : "ready";

  const setEnabled = useCallback((nextEnabled: boolean) => {
    setEnabledState(nextEnabled);
  }, []);

  const listActionMetadata = useCallback((nextBusyActionId = busyActionId) => {
    return Array.from(actionsRef.current.values())
      .sort((left, right) => left.order - right.order)
      .map((action) => metadataForAction(action, nextBusyActionId));
  }, [busyActionId, version]);

  const actions = useMemo(() => {
    return listActionMetadata();
  }, [listActionMetadata]);

  const snapshot = useCallback((): LegalworkControlSnapshot => ({
    version: CONTROL_API_VERSION,
    enabled,
    route,
    status,
    busyActionId,
    narration,
    activeSurface,
    openFiles,
    actions: listActionMetadata(),
  }), [openFiles, activeSurface, busyActionId, enabled, listActionMetadata, narration, route, status]);

  const registerAction = useCallback((actionId: string, actionRef: ControlActionRef) => {
    const token = Symbol(actionId);
    const previous = actionsRef.current.get(actionId);
    actionsRef.current.set(actionId, {
      id: actionId,
      order: previous?.order ?? nextOrderRef.current++,
      token,
      ref: actionRef,
    });
    setVersion((current) => current + 1);

    return () => {
      const current = actionsRef.current.get(actionId);
      if (current?.token === token) {
        actionsRef.current.delete(actionId);
        setVersion((value) => value + 1);
      }
    };
  }, []);

  const registerOpenFiles = useCallback((files: LegalworkOpenFile[]) => {
    const token = Symbol("openFiles");
    openFilesToken.current = token;
    setOpenFiles(files);
    return () => { if (openFilesToken.current === token) { openFilesToken.current = null; setOpenFiles([]); } };
  }, []);

  const registerSurface = useCallback((surface: LegalworkControlSurface) => {
    const token = Symbol(surface.id);
    activeSurfaceTokenRef.current = token;
    setActiveSurface(surface);

    return () => {
      if (activeSurfaceTokenRef.current !== token) return;
      activeSurfaceTokenRef.current = null;
      setActiveSurface(null);
    };
  }, []);

  const playTargetChoreography = useCallback(async (action: LegalworkControlAction, runId: number) => {
    if (!isBrowser()) return;
    const stillCurrent = () => spotlightRunRef.current === runId;
    const target = action.targetRef?.current;
    if (!target) {
      await wait(SPOTLIGHT_TIMING_MS.missingTarget);
      return;
    }

    target.scrollIntoView({ block: "center", inline: "nearest", behavior: "smooth" });
    await wait(SPOTLIGHT_TIMING_MS.scrollIntoView);
    if (!stillCurrent() || !target.isConnected) return;
    const rect = target.getBoundingClientRect();
    setSpotlight({
      visible: true,
      phase: "target",
      rect: {
        x: rect.left,
        y: rect.top,
        width: rect.width,
        height: rect.height,
      },
    });
    await wait(SPOTLIGHT_TIMING_MS.target);
    if (!stillCurrent()) return;
    setSpotlight((current) => ({ ...current, phase: "press" }));
    await wait(SPOTLIGHT_TIMING_MS.press);
    if (!stillCurrent()) return;
    setSpotlight((current) => ({ ...current, phase: "target" }));
    await wait(SPOTLIGHT_TIMING_MS.release);
  }, []);

  const [operations] = useState(createControlOperations);
  const executeAction = useCallback(async (actionId: string, args?: unknown, callerSessionId?: string, operation?: ControlOperation): Promise<LegalworkControlResult> => operations.run(operation, async execution => {
    const registered = actionsRef.current.get(actionId);
    const action = registered?.ref.current;
    if (!registered || !action) return { ok: false, actionId, error: `Unknown action: ${actionId}` };
    if (action.disabled) return { ok: false, actionId, error: t("control.action_disabled", { label: action.label }) };
    if (action.background) {
      try {
        const result = await action.execute(args, { setNarration: () => {}, callerSessionId, ...execution });
        const error = returnedActionError(result);
        return error ? { ok: false, actionId, error } : { ok: true, actionId, result };
      } catch (error) { return { ok: false, actionId, error: describeError(error) }; }
    }
    if (busyActionIdRef.current) return { ok: false, actionId, error: `Already acting: ${busyActionIdRef.current}` };

    if (action.requiresConfirmation && isBrowser()) {
      const confirmed = window.confirm(t("control.confirm_allow", { label: action.label }));
      if (!confirmed) return { ok: false, actionId, error: t("control.user_cancelled") };
    }

    const runId = spotlightRunRef.current + 1;
    spotlightRunRef.current = runId;
    busyActionIdRef.current = action.id;
    setEnabled(true);
    setBusyActionId(action.id);
    setNarration(t("control.narration_moving", { label: action.label }));

    try {
      await playTargetChoreography(action, runId);
      setNarration(t("control.narration_running", { label: action.label }));
      const effectiveArgs = args === undefined ? action.previewArgs : args;
      execution.signal?.throwIfAborted();
      const result = await action.execute(effectiveArgs, { setNarration, callerSessionId, ...execution });
      const resultError = returnedActionError(result);
      if (resultError) {
        setNarration(t("control.narration_could_not", { label: action.label, error: resultError }));
        if (spotlightRunRef.current === runId) {
          setSpotlight({ visible: false, phase: "target", rect: null });
        }
        return { ok: false, actionId, error: resultError };
      }
      setNarration(t("control.narration_done", { label: action.label }));
      await wait(SPOTLIGHT_TIMING_MS.done);
      if (spotlightRunRef.current === runId) {
        setSpotlight({ visible: false, phase: "target", rect: null });
      }
      return { ok: true, actionId, result };
    } catch (error) {
      const message = describeError(error);
      setNarration(t("control.narration_could_not", { label: action.label, error: message }));
      if (spotlightRunRef.current === runId) {
        setSpotlight({ visible: false, phase: "target", rect: null });
      }
      return { ok: false, actionId, error: message };
    } finally {
      if (busyActionIdRef.current === action.id) busyActionIdRef.current = null;
      setBusyActionId(null);
    }
  }), [operations, playTargetChoreography, setEnabled]);

  const value = useMemo<LegalworkControlContextValue>(() => ({
    enabled,
    setEnabled,
    route,
    narration,
    busyActionId,
    actions,
    registerAction,
    registerSurface,
    registerOpenFiles,
    executeAction,
    snapshot,
  }), [actions, busyActionId, enabled, executeAction, narration, registerAction, registerSurface, registerOpenFiles, route, setEnabled, snapshot]);

  useEffect(() => {
    if (!enabled) {
      setNarration("Control mode is off.");
    } else if (narration === "Control mode is off.") {
      setNarration("Ready. A controller can inspect and run visible actions.");
    }
  }, [enabled, narration]);

  useEffect(() => {
    if (!isBrowser()) return;

    const api: LegalworkControlAPI = {
      version: CONTROL_API_VERSION,
      snapshot,
      listActions: () => snapshot().actions,
      execute: executeAction,
      cancel: operations.cancel,
      setEnabled,
      subscribe(listener) {
        listenersRef.current.add(listener);
        listener(snapshot());
        return () => {
          listenersRef.current.delete(listener);
        };
      },
    };

    window.__legalworkControl = api;
    return () => {
      if (window.__legalworkControl === api) {
        delete window.__legalworkControl;
      }
    };
  }, [executeAction, operations, setEnabled, snapshot]);

  useEffect(() => {
    busyActionIdRef.current = busyActionId;
  }, [busyActionId]);

  const registry = useMemo<ControlRegistry>(() => ({ registerAction, registerOpenFiles, registerSurface }), [registerAction, registerOpenFiles, registerSurface]);

  useEffect(() => {
    const next = snapshot();
    listenersRef.current.forEach((listener) => listener(next));
  }, [snapshot, version]);

  return (
    <LegalworkControlContext.Provider value={value}>
      <ControlRegistryContext value={registry}>{children}</ControlRegistryContext>
      <ControlModeSpotlight spotlight={spotlight} />
    </LegalworkControlContext.Provider>
  );
}

export function useLegalworkControl() {
  return use(LegalworkControlContext);
}

const ControlActionScopeContext = createContext(true);
/** With multiple visible editors, route unqualified agent commands only to
 * the selected document instead of whichever editor registered last. */
export function ControlActionScope({ active, children }: { active: boolean; children: ReactNode }) {
  return <ControlActionScopeContext value={active}>{children}</ControlActionScopeContext>;
}

export function useControlScope() { return use(ControlActionScopeContext); }

export function useControlAction(action: LegalworkControlAction | null | false | undefined) {
  const control = use(ControlRegistryContext);
  const active = use(ControlActionScopeContext);
  const registerAction = active ? control?.registerAction : undefined;
  const latestActionRef = useRef<LegalworkControlAction | null>(action || null);
  latestActionRef.current = action || null;
  const actionId = action ? action.id : null;

  useEffect(() => {
    if (!registerAction || !actionId) return undefined;
    return registerAction(actionId, latestActionRef);
  }, [actionId, registerAction]);
}

export function useControlSurface(surface: LegalworkControlSurface | null | false | undefined) {
  const control = use(ControlRegistryContext);
  const active = use(ControlActionScopeContext);
  const registerSurface = active ? control?.registerSurface : undefined;
  const sessionIds = useDocumentControlSessions(surface ? surface.sessionId : "");

  useEffect(() => {
    if (!registerSurface || !surface) return undefined;
    return registerSurface({ ...surface, sessionIds });
  }, [registerSurface, surface, sessionIds]);
}

/**
 * Register a dynamic list of control actions. Unlike calling useControlAction
 * per item, this scales to an arbitrary, changing number of actions without
 * violating the rules of hooks. Each action is tracked by its stable id; the
 * latest closure for that id is always used, and removed ids are unregistered.
 */
export function useControlActions(actions: readonly LegalworkControlAction[]) {
  const control = use(ControlRegistryContext);
  const active = use(ControlActionScopeContext);
  const registerAction = active ? control?.registerAction : undefined;

  // One ref per action id, so executeAction always sees the freshest closure.
  const refsById = useRef<Map<string, { current: LegalworkControlAction | null }>>(new Map());
  for (const action of actions) {
    const existing = refsById.current.get(action.id);
    if (existing) {
      existing.current = action;
    } else {
      refsById.current.set(action.id, { current: action });
    }
  }

  const ids = actions.map((action) => action.id).join("\u0000");

  useEffect(() => {
    if (!registerAction) return undefined;
    const liveIds = new Set(actions.map((action) => action.id));
    // Drop refs for ids that no longer exist.
    for (const id of Array.from(refsById.current.keys())) {
      if (!liveIds.has(id)) refsById.current.delete(id);
    }
    const cleanups = actions.map((action) => {
      const ref = refsById.current.get(action.id);
      return ref ? registerAction(action.id, ref) : undefined;
    });
    return () => {
      for (const cleanup of cleanups) cleanup?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [registerAction, ids]);
}

import { SETTINGS_TAB_VALUES } from "../../../app/types";
import { t } from "@/i18n";

const SETTINGS_TABS: ReadonlySet<string> = new Set<string>(SETTINGS_TAB_VALUES);

export function LegalworkRouteControlActions() {
  const navigate = useNavigate();

  const actions = useMemo<LegalworkControlAction[]>(() => [
    {
      id: "route.session",
      label: t("control.open_sessions"),
      description: "Navigate to Home to start a chat.",
      sideEffect: "navigation",
      execute: () => navigate("/home"),
    },
    {
      id: "route.settings.general",
      label: t("control.open_general_settings"),
      description: "Navigate to general settings.",
      sideEffect: "navigation",
      execute: () => navigate("/settings/general"),
    },
    {
      id: "route.settings.extensions",
      label: t("control.open_mcp_settings"),
      description: "Navigate to extension and MCP settings.",
      sideEffect: "navigation",
      execute: () => navigate(integrationsRoute()),
    },
    {
      id: "route.settings.skills",
      label: t("control.open_skills_settings"),
      description: "Navigate to skills settings.",
      sideEffect: "navigation",
      execute: () => navigate("/settings/skills"),
    },
    {
      id: "route.settings.providers",
      label: t("control.open_provider_settings"),
      description: "Navigate to AI provider settings.",
      sideEffect: "navigation",
      execute: () => navigate("/settings/ai"),
    },
    {
      id: "route.settings.authorized_folders",
      label: t("control.open_folder_settings"),
      description: "Navigate to authorized folders and file access settings.",
      sideEffect: "navigation",
      execute: () => navigate("/settings/permissions"),
    },
    {
      id: "route.settings.appearance",
      label: t("control.open_appearance_settings"),
      description: "Navigate to appearance settings.",
      sideEffect: "navigation",
      execute: () => navigate("/settings/appearance"),
    },
    {
      id: "settings.panel.open",
      label: t("control.open_settings_panel"),
      description: "Navigate to a specific settings panel by tab id.",
      sideEffect: "navigation",
      requiresArgs: true,
      args: [
        {
          name: "panel",
          type: "string",
          required: true,
          description:
            "Settings tab: general | ai | preferences | permissions | shell | extensions | skills | environment | advanced | appearance | updates | recovery | debug | cloud-account | cloud-workers | cloud-providers | cloud-marketplaces",
        },
      ],
      previewArgs: { panel: "ai" },
      execute: (args) => {
        const requested = (args as { panel?: unknown } | undefined)?.panel;
        const panel = typeof requested === "string" ? requested.trim() : "";
        if (!SETTINGS_TABS.has(panel)) {
          return {
            ok: false,
            error: `Unknown settings panel: ${panel || "(empty)"}. Expected one of ${Array.from(SETTINGS_TABS).join(", ")}.`,
          };
        }
        navigate(`/settings/${panel}`);
        return { ok: true, panel };
      },
    },
    {
      id: "route.back",
      label: t("control.go_back"),
      description: "Navigate back one entry in history.",
      sideEffect: "navigation",
      execute: () => navigate(-1),
    },
    {
      id: "route.forward",
      label: t("control.go_forward"),
      description: "Navigate forward one entry in history.",
      sideEffect: "navigation",
      execute: () => navigate(1),
    },
    {
      id: "help.capabilities",
      label: t("control.capabilities"),
      description: "List the main capabilities of LegalWork.",
      sideEffect: "none",
      execute: () => ({
        capabilities: [
          { id: "browse", label: "Browse the web", description: "Control a browser to navigate, scrape, and automate web tasks." },
          { id: "providers", label: "AI model providers", description: "Connect Anthropic, OpenAI, Google, OpenRouter, Ollama, or other LLM providers." },
          { id: "extensions", label: "MCP extensions", description: "Add MCP servers for Google Workspace, GitHub, databases, and more." },
          { id: "voice", label: "Voice mode", description: "Talk to LegalWork with real-time voice using OpenAI Realtime." },
          { id: "files", label: "File management", description: "Read, write, and organize files in your workspace." },
          { id: "code", label: "Write and run code", description: "Generate, edit, and execute code with full tool access." },
          { id: "open-computer-use", label: "Open Computer Use", description: "Control your computer with screenshots and mouse/keyboard actions." },
          { id: "skills", label: "Skills", description: "Install specialized skill packs for specific workflows." },
          { id: "automations", label: "Automations", description: "Schedule recurring tasks and background agents." },
        ],
        hint: "Use settings.panel.open to configure any of these. For example: settings.panel.open({panel:'ai'}) for providers, settings.panel.open({panel:'extensions'}) for MCPs.",
      }),
    },
  ], [navigate]);

  useControlActions(actions);
  return null;
}

export function useControlOpenFiles(files: LegalworkOpenFile[]) {
  const control = use(ControlRegistryContext);
  const register = control?.registerOpenFiles;
  const sessionIds = useDocumentControlSessions(files[0]?.sessionId ?? "");
  useEffect(() => register?.(files.map(file => ({ ...file, sessionIds }))), [register, files, sessionIds]);
}
