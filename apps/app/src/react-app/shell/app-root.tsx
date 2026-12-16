import { LegalMemoryPermissions } from "../domains/connections/legalmemory-permissions";
import { DocumentRuntimeProvider } from "../domains/session/artifacts/document-runtime";
/** @jsxImportSource react */

import { useEffect } from "react";
import { DocumentDiscardDialog } from "../domains/session/artifacts/document-discard-dialog";
import { Navigate, Route, Routes } from "react-router-dom";

import { useLocale } from "../../i18n/use-locale";
import { initLocale, LANGUAGE_PREF_KEY } from "../../i18n";
import { captureAnalyticsEvent, initAnalytics } from "../../app/lib/analytics";
import { captureRelayedAppError, initErrorAnalytics } from "../../app/lib/app-error";
import { AppAgentActions } from "../domains/apps/app-agent";
import { AppCheckRunner } from "../domains/apps/app-check-runner";
import { AppErrorBoundary } from "./app-error-boundary";
import { NewProvidersListener } from "./new-providers-listener";
import { OrgPolicyRoot } from "../domains/connections/org-policy-ui";
import { useDesktopFontZoomBehavior } from "./font-zoom";
import { LoadingOverlay } from "./loading-overlay";
import { ServerStoppedNotice } from "./server-stopped-notice";
import { useEngineStartup } from "./engine-startup";
import { EngineReconnectNotice } from "./engine-reconnect-notice";
import { DevProfiler, DevProfilerOverlay } from "./dev-profiler";
import { ReactRenderWatchdogOverlay } from "./react-render-watchdog-overlay";
import { AppMenuProvider } from "./app-menu";
import { LegalworkControlProvider, LegalworkRouteControlActions } from "./control/control-provider";
import { SessionRoute } from "./session-route";
import { SettingsRoute } from "./settings-route";
import { ShellConfigProvider } from "./shell-config";
import { StealthMode } from "./stealth-mode";
import { DesktopTimeActivityListener } from "./desktop-time-activity";
import { BackgroundWorkListener } from "./background-work";
import { RequestNotificationsListener } from "./request-notifications-listener";
import { TaskNotificationsListener } from "./task-notifications-listener";
import { AssistantNotificationsListener } from "./assistant-notifications-listener";
import { SupportTicketDialog } from "./support-ticket-dialog";
import { WelcomeRoute } from "./welcome-route";
import { LauncherRoute } from "../launcher/launcher-route";
import { DesktopNavigateListener } from "../launcher/desktop-navigate-listener";


let appOpenedCaptured = false;

export function AppRoot() {
  useDesktopFontZoomBehavior();
  // `t()` reads a module variable, so subscribing here is what makes a language
  // change in Settings repaint the app instead of waiting for a reload.
  useLocale();
  useEffect(() => {
    const refresh = () => { initLocale(); };
    const storage = (event: StorageEvent) => { if (event.key === LANGUAGE_PREF_KEY || event.key === null) refresh(); };
    window.addEventListener("storage", storage);
    window.addEventListener("languagechange", refresh);
    window.addEventListener("focus", refresh);
    return () => { window.removeEventListener("storage", storage); window.removeEventListener("languagechange", refresh); window.removeEventListener("focus", refresh); };
  }, []);
  const startup = useEngineStartup();

  // Module-level dedupe keeps StrictMode double-mounts from double-counting.
  useEffect(() => {
    if (appOpenedCaptured) return;
    appOpenedCaptured = true;
    initAnalytics();
    initErrorAnalytics();
    // Relay main-process / sidecar errors (content-free) into app_error.
    const electron = (
      window as Window & {
        __LEGALWORK_ELECTRON__?: {
          onAppError?: (cb: (d: Parameters<typeof captureRelayedAppError>[0]) => void) => () => void;
        };
      }
    ).__LEGALWORK_ELECTRON__;
    electron?.onAppError?.((data) => captureRelayedAppError(data));
    captureAnalyticsEvent("app_opened", {});
  }, []);

  return (
    <AppErrorBoundary>
    <>
      {startup.status === "ready" ? <>
      <DocumentDiscardDialog />
      <EngineReconnectNotice />
      <DevProfiler id="AppRoot">
        <ShellConfigProvider>
        <AppMenuProvider>
        <LegalworkControlProvider>
          <DocumentRuntimeProvider>
          <LegalworkRouteControlActions />
          <LegalMemoryPermissions />
          <DesktopTimeActivityListener />
          <BackgroundWorkListener />
          <Routes>
              <Route
                path="/welcome"
                element={
                  <DevProfiler id="WelcomeRoute">
                    <WelcomeRoute />
                  </DevProfiler>
                }
              />
              {/* Tasks is GLOBAL only: intake is org-level, while workspaces
                  are folders on this machine, so there is no
                  /workspace/:id/tasks sibling. */}
              <Route
                path="/tasks"
                element={
                  <DevProfiler id="SessionRoute">
                    <SessionRoute />
                  </DevProfiler>
                }
              />
              <Route path="/wikis" element={<DevProfiler id="SessionRoute"><SessionRoute /></DevProfiler>} />
              <Route path="/wikis/:workspaceId" element={<DevProfiler id="SessionRoute"><SessionRoute /></DevProfiler>} />
              <Route path="/wikis/:workspaceId/session/:sessionId" element={<DevProfiler id="SessionRoute"><SessionRoute /></DevProfiler>} />
              <Route path="/apps" element={<DevProfiler id="SessionRoute"><SessionRoute /></DevProfiler>} />
              <Route path="/apps/:appId" element={<DevProfiler id="SessionRoute"><SessionRoute /></DevProfiler>} />
              <Route
                path="/evals"
                element={
                  <DevProfiler id="SessionRoute">
                    <SessionRoute />
                  </DevProfiler>
                }
              />
              <Route
                path="/workspace/:workspaceId/evals"
                element={
                  <DevProfiler id="SessionRoute">
                    <SessionRoute />
                  </DevProfiler>
                }
              />
              <Route
                path="/session"
                element={
                  <DevProfiler id="SessionRoute">
                    <SessionRoute />
                  </DevProfiler>
                }
              />
              <Route path="/home" element={<DevProfiler id="SessionRoute"><SessionRoute /></DevProfiler>} />
              {/* The quick panel window: the app's connection, theme and i18n without the workspace shell. */}
              <Route path="/launcher" element={<DevProfiler id="LauncherRoute"><LauncherRoute /></DevProfiler>} />
              <Route
                path="/session/:sessionId"
                element={
                  <DevProfiler id="SessionRoute">
                    <SessionRoute />
                  </DevProfiler>
                }
              />
              <Route path="/requests" element={<DevProfiler id="SessionRoute"><SessionRoute /></DevProfiler>} />
              <Route path="/scheduled" element={<DevProfiler id="SessionRoute"><SessionRoute /></DevProfiler>} />
              <Route path="/calendar" element={<DevProfiler id="SessionRoute"><SessionRoute /></DevProfiler>} />
              <Route path="/files" element={<DevProfiler id="SessionRoute"><SessionRoute /></DevProfiler>} />
              <Route path="/workspace/:workspaceId/calendar" element={<DevProfiler id="SessionRoute"><SessionRoute /></DevProfiler>} />
              <Route path="/time/*" element={<DevProfiler id="SessionRoute"><SessionRoute /></DevProfiler>} />
              <Route path="/back-office/*" element={<DevProfiler id="SessionRoute"><SessionRoute /></DevProfiler>} />
              <Route path="/projects" element={<DevProfiler id="SessionRoute"><SessionRoute /></DevProfiler>} />
              <Route path="/workflows" element={<DevProfiler id="SessionRoute"><SessionRoute /></DevProfiler>} />
              <Route path="/recorder" element={<DevProfiler id="SessionRoute"><SessionRoute /></DevProfiler>} />
              <Route path="/workspace/:workspaceId/project" element={<DevProfiler id="SessionRoute"><SessionRoute /></DevProfiler>} />
              <Route path="/workspace/:workspaceId/dashboards" element={<DevProfiler id="SessionRoute"><SessionRoute /></DevProfiler>} />
              <Route path="/workspace/:workspaceId/reviews" element={<DevProfiler id="SessionRoute"><SessionRoute /></DevProfiler>} />
              <Route path="/workspace/:workspaceId/tasks" element={<DevProfiler id="SessionRoute"><SessionRoute /></DevProfiler>} />
              <Route path="/workspace/:workspaceId/files" element={<DevProfiler id="SessionRoute"><SessionRoute /></DevProfiler>} />
              <Route path="/workspace/:workspaceId/sessions" element={<DevProfiler id="SessionRoute"><SessionRoute /></DevProfiler>} />
              <Route
                path="/workspace/:workspaceId/session"
                element={
                  <DevProfiler id="SessionRoute">
                    <SessionRoute />
                  </DevProfiler>
                }
              />
              <Route
                path="/workspace/:workspaceId/session/:sessionId"
                element={
                  <DevProfiler id="SessionRoute">
                    <SessionRoute />
                  </DevProfiler>
                }
              />
              <Route
                path="/workspace/:workspaceId/settings/*"
                element={
                  <DevProfiler id="SettingsRoute">
                    <SettingsRoute />
                  </DevProfiler>
                }
              />
              <Route
                path="/settings/*"
                element={
                  <DevProfiler id="SettingsRoute">
                    <SettingsRoute />
                  </DevProfiler>
                }
              />
              <Route path="/" element={<Navigate to="/home" replace />} />
              <Route path="*" element={<Navigate to="/home" replace />} />
          </Routes>
          <AppAgentActions />
          </DocumentRuntimeProvider>
        </LegalworkControlProvider>
        </AppMenuProvider>
        </ShellConfigProvider>
      </DevProfiler>
      {/*
        DevProfilerOverlay sits OUTSIDE the AppRoot <Profiler> zone on
        purpose. The overlay re-renders on every emit() to refresh its
        table, and any commit inside a <Profiler> is recorded as a
        commit on that zone. Mounting the overlay inside AppRoot would
        inflate AppRoot's commit count by hundreds of overlay
        self-renders for every real user-visible commit, masking the
        true app-level signal.
      */}
      <NewProvidersListener />
      <AppCheckRunner />
      <TaskNotificationsListener />
      <RequestNotificationsListener />
      <OrgPolicyRoot />
      <AssistantNotificationsListener />
      <DesktopNavigateListener />
      <SupportTicketDialog />
      <StealthMode />
      <DevProfilerOverlay />
      <ReactRenderWatchdogOverlay />
      </> : null}
      <LoadingOverlay startup={startup} />
      <ServerStoppedNotice />
    </>
    </AppErrorBoundary>
  );
}
