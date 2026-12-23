import { create } from "zustand";

/**
 * Global updater status shared between the settings Updates page and the
 * home sidebar update badge. `useElectronUpdaterState` and the badge both
 * write here, so a check/download started in one place is visible in the
 * other regardless of which route is mounted.
 */
export type SettingsUpdateStatus = {
  state: "idle" | "checking" | "available" | "downloading" | "ready" | "error";
  lastCheckedAt?: number | null;
  version?: string;
  date?: string;
  notes?: string;
  totalBytes?: number | null;
  downloadedBytes?: number;
  message?: string;
  /** Downloading by itself in the background: the sidebar stays quiet until it is ready. */
  automatic?: boolean;
} | null;

/** An update this version may not run without (`minimumVersion` in the release's manifest). */
export type RequiredUpdate = {
  version: string;
  /** Found while the app was already in use, so the member may finish first. */
  foundInUse: boolean;
  /** The member may go on until then; null before they postponed it. */
  postponedUntil: number | null;
  /** Installing it was tried before and this version still runs: never lock the member out. */
  installFailed: boolean;
};

/** localStorage key for the "check automatically" preference ("1"/"0"). */
export const UPDATE_AUTO_CHECK_STORAGE_KEY = "legalwork.react.settings.update-auto-check";

type UpdateStatusStore = {
  status: SettingsUpdateStatus;
  /** Update version hidden via the sidebar badge's dismiss button. Not persisted: the badge reappears on the next app start or reminder. */
  dismissedVersion: string | null;
  required: RequiredUpdate | null;
  /** The update dialog (UpdatePrompts): opened from the badge, by a reminder, or for a required update. */
  dialog: "reminder" | "required" | null;
  /** The app is restarting to install, or asking about unsaved changes first: no update dialog may cover that. */
  installing: boolean;
  setStatus: (
    next: SettingsUpdateStatus | ((current: SettingsUpdateStatus) => SettingsUpdateStatus),
  ) => void;
  dismissVersion: (version: string | null) => void;
  setRequired: (required: RequiredUpdate | null) => void;
  setDialog: (dialog: "reminder" | "required" | null) => void;
};

export const useUpdateStatusStore = create<UpdateStatusStore>((set) => ({
  status: null,
  dismissedVersion: null,
  required: null,
  dialog: null,
  installing: false,
  setStatus: (next) =>
    set((state) => ({ status: typeof next === "function" ? next(state.status) : next })),
  dismissVersion: (version) => set({ dismissedVersion: version }),
  setRequired: (required) => set((state) => ({ required, dialog: required === null && state.dialog === "required" ? null : state.dialog })),
  setDialog: (dialog) => set({ dialog }),
}));
