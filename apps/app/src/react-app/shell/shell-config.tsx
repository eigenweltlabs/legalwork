/** @jsxImportSource react */
import { createContext, useCallback, use, useEffect, useMemo, useState, type ReactNode } from "react";

import { appRailKey, type AppRailKey } from "../domains/apps/app-rail";
import { useOrgPolicy } from "../domains/connections/org-policy";

/* ------------------------------------------------------------------ */
/*  Types                                                              */
/* ------------------------------------------------------------------ */

export type ShellNavKey = "navHome" | "navAssistant" | "navScheduled" | "navCalendar" | "navProjects" | "navFiles" | "navTasks" | "navWorkflows" | "navRecorder" | "navWikis" | "navEvaluations" | "navBackOffice" | "navTimeTracking" | "navRequests";
export type ShellWindowNavKey = Exclude<ShellNavKey, "navAssistant" | "navBackOffice" | "navTimeTracking" | "navRequests" | "navFiles">;
/** An entry of the navigation rail: one of LegalWork's own, or an app pinned at that position. */
export type RailKey = ShellNavKey | AppRailKey;

export const DEFAULT_NAV_ORDER: ShellNavKey[] = ["navHome", "navAssistant", "navProjects", "navFiles", "navCalendar", "navTasks", "navScheduled", "navWorkflows", "navRecorder", "navWikis", "navEvaluations", "navTimeTracking", "navBackOffice", "navRequests"];

/**
 * The entries that are always on the rail: the member moves them, and cannot
 * take them off. Everything else of LegalWork's own is an app they choose.
 */
const FIXED_NAV = { navHome: true, navProjects: true, navWorkflows: true, navScheduled: true, navBackOffice: true } as const satisfies Partial<Record<ShellNavKey, true>>;
export type FixedNavKey = keyof typeof FIXED_NAV;
export function isFixedNavKey(key: string): key is FixedNavKey {
  return Object.hasOwn(FIXED_NAV, key);
}

export type ChatSectionKey = "navNewChat" | "sectionPinned" | "sectionPinnedProjects" | "sectionSharedProjects" | "sectionProjects" | "sectionRecent";
export type ProjectNavKey = "projectCalendar" | "projectHome" | "projectReviews" | "projectTasks" | "projectFiles" | "projectSessions";
const DEFAULT_CHAT_ORDER: ChatSectionKey[] = ["navNewChat", "sectionPinned", "sectionPinnedProjects", "sectionSharedProjects", "sectionProjects", "sectionRecent"];
const DEFAULT_PROJECT_ORDER: ProjectNavKey[] = ["projectHome", "projectCalendar", "projectReviews", "projectTasks", "projectFiles", "projectSessions"];

export type ShellConfig = {
  newWindowBehavior: "ask" | "empty" | "copy";
  navHome: boolean;
  navCalendar: boolean;
  navScheduled: boolean;
  navProjects: boolean;
  /** The Files page: the firm's documents and connected storage. */
  navFiles: boolean;
  chatSectionOrder: ChatSectionKey[];
  sectionPinned: boolean;
  sectionPinnedProjects: boolean;
  sectionProjects: boolean;
  sectionSharedProjects: boolean;
  sectionRecent: boolean;
  projectNavOrder: ProjectNavKey[];
  projectCalendar: boolean;
  projectHome: boolean;
  projectReviews: boolean;
  projectTasks: boolean;
  projectFiles: boolean;
  /** Retained for saved config compatibility; sessions are always enabled. */
  projectSessions: true;
  collapseProjectSessions: boolean;
  /** List projects A–Z instead of in the member's dragged order. */
  sortProjectsByName: boolean;
  /** The rail from top to bottom. An `app:<id>` key is an app pinned at that position. */
  navOrder: RailKey[];
  /** The member chose their rail entries in onboarding. Profiles from before that step count as having chosen. */
  sidebarChosen: boolean;
  /** The member was asked once which apps to keep in the sidebar, in onboarding or right after the update that made the five fixed entries. */
  sidebarAppsAsked: boolean;
  navNewChat: boolean;
  navAssistant: boolean;
  navTasks: boolean;
  navWorkflows: boolean;
  navRecorder: boolean;
  navWikis: boolean;
  navEvaluations: boolean;
  navBackOffice: boolean;
  navTimeTracking: boolean;
  navRequests: boolean;
  /** Display name shown in the title bar, sidebar, and welcome page. */
  appName: string;
  /** Brand name shown at the top of the left sidebar. */
  sidebarBrandName: string;
  /** Optional user-uploaded brand logo (data URL) for the left sidebar. */
  sidebarBrandLogoDataUrl: string;
  /** Show the left sidebar with workspace/session list. */
  sidebar: boolean;
  /** Show the Cloud sign-in button when not signed in. */
  cloudSignin: boolean;
  /** Show the welcome/onboarding page for new users. */
  welcomePage: boolean;
  /** Show starter task cards in empty sessions. */
  starterCards: boolean;
  /** Show the model picker / model change UI. */
  modelPicker: boolean;
  /** Show the built-in browser panel. */
  browser: boolean;
  /** Show the "Add workspace" button. */
  addWorkspace: boolean;
  /** Show the notification bell in the header. */
  notifications: boolean;
  /** Show the right-hand panel rail (browser, voice, artifacts, extensions). */
  panelRail: boolean;
};

/* ------------------------------------------------------------------ */
/*  Defaults                                                           */
/* ------------------------------------------------------------------ */

export const DEFAULT_SHELL_CONFIG: ShellConfig = {
  newWindowBehavior: "ask",
  navOrder: DEFAULT_NAV_ORDER,
  sidebarChosen: false,
  sidebarAppsAsked: false,
  navHome: true,
  navCalendar: true,
  navScheduled: true,
  navProjects: true,
  navFiles: true,
  chatSectionOrder: DEFAULT_CHAT_ORDER,
  sectionPinned: true,
  sectionPinnedProjects: true,
  sectionProjects: true,
  sectionSharedProjects: true,
  sectionRecent: true,
  projectNavOrder: DEFAULT_PROJECT_ORDER,
  projectCalendar: true,
  projectHome: true,
  projectReviews: true,
  projectTasks: true,
  projectFiles: true,
  projectSessions: true,
  collapseProjectSessions: true,
  sortProjectsByName: false,
  navNewChat: true,
  navAssistant: true,
  navTasks: true,
  navWorkflows: true,
  navRecorder: true,
  navWikis: true,
  navBackOffice: true,
  navTimeTracking: true,
  navRequests: true,
  // Few members compare models; it is one switch away in the App library.
  navEvaluations: false,
  appName: "LegalWork",
  sidebarBrandName: "LegalWork",
  sidebarBrandLogoDataUrl: "",
  sidebar: true,
  cloudSignin: true,
  welcomePage: true,
  starterCards: true,
  modelPicker: true,
  browser: true,
  addWorkspace: true,
  notifications: false,
  panelRail: true,
};

/* ------------------------------------------------------------------ */
/*  Persistence                                                        */
/* ------------------------------------------------------------------ */

export const SHELL_CONFIG_STORAGE_KEY = "legalwork.shell-config";
const STORAGE_KEY = SHELL_CONFIG_STORAGE_KEY;

/** `app:` followed by an app ID as the registry accepts it (AppIdSchema). */
const PINNED_APP_KEY = /^app:[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/;

function readOrder<K extends string>(value: unknown, defaults: K[], keep?: RegExp): K[] {
  const saved = Array.isArray(value)
    ? value.filter((key): key is K => defaults.some((item) => item === key) || (typeof key === "string" && keep?.test(key) === true))
    : [];
  return [...new Set([...saved, ...defaults])];
}

export function isAppPinned(config: Pick<ShellConfig, "navOrder">, id: string): boolean {
  return config.navOrder.includes(appRailKey(id));
}

/** The change that puts an app at the end of the rail. Nothing changes when it is there already or `id` is no app ID. */
export function pinApp(config: Pick<ShellConfig, "navOrder">, id: string): Pick<ShellConfig, "navOrder"> {
  const key = appRailKey(id);
  return { navOrder: config.navOrder.includes(key) || !PINNED_APP_KEY.test(key) ? config.navOrder : [...config.navOrder, key] };
}

/** The change that takes an app off the rail. */
export function unpinApp(config: Pick<ShellConfig, "navOrder">, id: string): Pick<ShellConfig, "navOrder"> {
  return { navOrder: config.navOrder.filter((key) => key !== appRailKey(id)) };
}

/**
 * The rail order after the entries a list shows were rearranged to `shown`.
 * Entries the list does not show (an app pinned here that this computer does
 * not have right now) keep their place.
 */
export function reorderRail(order: RailKey[], shown: RailKey[]): RailKey[] {
  const next = [...shown];
  return order.map((key) => (shown.includes(key) ? next.shift() ?? key : key));
}

function readChatOrder(value: unknown): ChatSectionKey[] {
  const order = readOrder(value, DEFAULT_CHAT_ORDER);
  // Saved defaults follow the new default; explicit custom arrangements stay put.
  if (Array.isArray(value) && value.join(",") === "navNewChat,sectionPinned,sectionProjects,sectionSharedProjects,sectionRecent")
    return [...DEFAULT_CHAT_ORDER];
  if (Array.isArray(value) && !value.includes("sectionSharedProjects")) {
    const existing: ChatSectionKey[] = order.filter((key) => key !== "sectionSharedProjects");
    existing.splice(existing.indexOf("sectionProjects"), 0, "sectionSharedProjects");
    return existing;
  }
  return order;
}

export function readShellConfig(): ShellConfig {
  if (typeof window === "undefined") return DEFAULT_SHELL_CONFIG;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_SHELL_CONFIG;
    const parsed = JSON.parse(raw);
    const next = { ...DEFAULT_SHELL_CONFIG, ...parsed };
    const savedNavOrder = Array.isArray(next.navOrder) ? next.navOrder.flatMap((key: unknown) => key === "navNewChat" ? ["navHome", "navProjects"] : [key]) : next.navOrder;
    const navOrder = readOrder<RailKey>(savedNavOrder, DEFAULT_NAV_ORDER, PINNED_APP_KEY);
    // Place newly available items beside their default neighbors, preserving saved ordering.
    if (Array.isArray(savedNavOrder) && !savedNavOrder.includes("navAssistant")) {
      navOrder.splice(navOrder.indexOf("navAssistant"), 1);
      navOrder.splice(navOrder.indexOf("navHome") + 1, 0, "navAssistant");
    }
    if (Array.isArray(savedNavOrder) && !savedNavOrder.includes("navCalendar")) {
      navOrder.splice(navOrder.indexOf("navCalendar"), 1);
      navOrder.splice(navOrder.indexOf("navProjects") + 1, 0, "navCalendar");
    }
    if (Array.isArray(savedNavOrder) && !savedNavOrder.includes("navFiles")) {
      navOrder.splice(navOrder.indexOf("navFiles"), 1);
      navOrder.splice(navOrder.indexOf("navProjects") + 1, 0, "navFiles");
    }
    if (Array.isArray(savedNavOrder) && !savedNavOrder.includes("navScheduled")) {
      navOrder.splice(navOrder.indexOf("navScheduled"), 1);
      navOrder.splice(navOrder.indexOf("navTasks") + 1, 0, "navScheduled");
    }
    if (Array.isArray(savedNavOrder) && !savedNavOrder.includes("navWikis")) {
      navOrder.splice(navOrder.indexOf("navWikis"), 1);
      navOrder.splice(navOrder.indexOf("navRecorder") + 1, 0, "navWikis");
    }
    const chatSectionOrder = readChatOrder(next.chatSectionOrder);
    if (Array.isArray(next.chatSectionOrder) && !next.chatSectionOrder.includes("sectionPinnedProjects")) {
      chatSectionOrder.splice(chatSectionOrder.indexOf("sectionPinnedProjects"), 1);
      chatSectionOrder.splice(chatSectionOrder.indexOf("sectionPinned") + 1, 0, "sectionPinnedProjects");
    }
    return {
      ...next,
      // A profile that switched one of them off before they became fixed gets it back.
      ...FIXED_NAV,
      newWindowBehavior: next.newWindowBehavior === "empty" || next.newWindowBehavior === "copy" ? next.newWindowBehavior : "ask",
      navOrder,
      // A config saved before onboarding asked belongs to someone who already uses LegalWork.
      sidebarChosen: parsed?.sidebarChosen !== false,
      sidebarAppsAsked: parsed?.sidebarAppsAsked === true,
      // Evaluations starts off for new members only: a saved config from before keeps it as it was.
      navEvaluations: parsed?.navEvaluations !== false,
      chatSectionOrder,
      projectNavOrder: readOrder(next.projectNavOrder, DEFAULT_PROJECT_ORDER),
      projectSessions: true,
      // The notifications bell has no UI toggle anymore, so force it off even if
      // an older persisted config had it enabled.
      notifications: false,
      sidebarBrandName: String(next.sidebarBrandName ?? DEFAULT_SHELL_CONFIG.sidebarBrandName).trim() || DEFAULT_SHELL_CONFIG.sidebarBrandName,
      sidebarBrandLogoDataUrl: String(next.sidebarBrandLogoDataUrl ?? "").trim(),
    };
  } catch {
    return DEFAULT_SHELL_CONFIG;
  }
}

function writeShellConfig(config: ShellConfig): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(config));
  } catch {
    // Ignore storage errors.
  }
}

/* ------------------------------------------------------------------ */
/*  Context                                                            */
/* ------------------------------------------------------------------ */

type ShellConfigContextValue = {
  config: ShellConfig;
  update: (patch: Partial<ShellConfig>) => void;
  reset: () => void;
};

const ShellConfigContext = createContext<ShellConfigContextValue | undefined>(undefined);

export function ShellConfigProvider({ children }: { children: ReactNode }) {
  const [config, setConfig] = useState<ShellConfig>(readShellConfig);
  useEffect(() => {
    const changed = (event: StorageEvent) => { if (event.key === STORAGE_KEY) setConfig(readShellConfig()); };
    window.addEventListener("storage", changed);
    return () => window.removeEventListener("storage", changed);
  }, []);

  const update = useCallback((patch: Partial<ShellConfig>) => {
    setConfig((prev) => {
      const next: ShellConfig = { ...prev, ...patch, ...FIXED_NAV, projectSessions: true };
      writeShellConfig(next);
      return next;
    });
  }, []);

  const reset = useCallback(() => {
    setConfig(DEFAULT_SHELL_CONFIG);
    writeShellConfig(DEFAULT_SHELL_CONFIG);
  }, []);

  // The firm's branding shows over the member's own while it applies.
  const branding = useOrgPolicy("branding")?.value;
  const value = useMemo<ShellConfigContextValue>(
    () => ({
      config: branding
        ? {
            ...config,
            ...(branding.appName ? { appName: branding.appName } : {}),
            ...(branding.sidebarBrandName ? { sidebarBrandName: branding.sidebarBrandName } : {}),
            ...(branding.logoDataUrl ? { sidebarBrandLogoDataUrl: branding.logoDataUrl } : {}),
          }
        : config,
      update,
      reset,
    }),
    [config, branding, update, reset],
  );

  return (
    <ShellConfigContext.Provider value={value}>
      {children}
    </ShellConfigContext.Provider>
  );
}

export function useShellConfig(): ShellConfigContextValue {
  const ctx = use(ShellConfigContext);
  if (!ctx) {
    throw new Error("useShellConfig must be used within a ShellConfigProvider");
  }
  return ctx;
}
