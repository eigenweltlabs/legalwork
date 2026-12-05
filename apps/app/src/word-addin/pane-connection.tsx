/** @jsxImportSource react */
import { useSyncExternalStore } from "react";
import { onlineManager } from "@tanstack/react-query";

import { t } from "@/i18n";
import { openLegalworkApp } from "./office";
import { createServerReachability, type ServerReachability } from "./server-reachability";

let connection: ServerReachability | null = null;

/**
 * Route the pane's requests through the reachability check (see
 * server-reachability.ts) and let TanStack Query pause and resume with it.
 * The local server keeps working without internet, so the browser's own
 * online flag no longer pauses queries.
 */
export function installPaneConnection(): void {
  if (connection) return;
  const current = createServerReachability({ fetch: window.fetch.bind(window), origin: window.location.origin });
  connection = current;
  window.fetch = current.fetch;
  onlineManager.setEventListener((setOnline) => current.subscribe(() => setOnline(current.reachable())));
}

const subscribeReachable = (listener: () => void) => connection?.subscribe(listener) ?? (() => undefined);
const readReachable = () => connection?.reachable() ?? true;

const subscribeBrowserOnline = (listener: () => void) => {
  window.addEventListener("online", listener);
  window.addEventListener("offline", listener);
  return () => {
    window.removeEventListener("online", listener);
    window.removeEventListener("offline", listener);
  };
};
const readBrowserOnline = () => navigator.onLine;
// Rendered outside a browser (tests, server rendering): connected and online.
const connected = () => true;

/**
 * LegalWork not running: a full-pane notice with "Open LegalWork" over the
 * current screen, which comes back by itself once the app answers. No
 * internet: a slim notice; local work (projects, chats, the document)
 * keeps working, only model answers need the connection.
 */
export function PaneConnectionNotice() {
  const reachable = useSyncExternalStore(subscribeReachable, readReachable, connected);
  const online = useSyncExternalStore(subscribeBrowserOnline, readBrowserOnline, connected);
  if (!reachable) {
    return (
      <div
        role="alert"
        data-testid="pane-not-running"
        className="fixed inset-0 z-[100] flex flex-col items-center justify-center gap-3 bg-dls-surface px-6 text-center"
      >
        <p className="text-sm font-medium text-dls-text">{t("word_addin.not_running_title")}</p>
        <p className="max-w-xs text-xs leading-relaxed text-dls-secondary">{t("word_addin.not_running_body")}</p>
        <button
          type="button"
          className="mt-1 rounded-full bg-dls-accent px-4 py-1.5 text-xs font-medium text-[var(--dls-accent-fg)] transition-colors hover:bg-[var(--dls-accent-hover)]"
          onClick={() => openLegalworkApp()}
        >
          {t("word_addin.open_legalwork")}
        </button>
      </div>
    );
  }
  if (!online) {
    return (
      <div
        role="status"
        data-testid="pane-offline"
        className="pointer-events-none fixed inset-x-0 top-0 z-[90] border-b border-dls-border bg-dls-surface/95 px-3 py-1 text-center text-[11px] text-dls-secondary"
      >
        {t("word_addin.offline_notice")}
      </div>
    );
  }
  return null;
}
