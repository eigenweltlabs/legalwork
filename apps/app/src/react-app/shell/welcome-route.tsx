/** @jsxImportSource react */
import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";

import { t } from "../../i18n";
import { workspaceSetRuntimeActive, workspaceSetSelected } from "../../app/lib/desktop";
import { isDesktopRuntime } from "../../app/utils";
import { useLocal } from "../kernel/local-provider";
import { WelcomePage } from "../domains/onboarding/welcome-page";
import { onboardingProgress } from "../domains/onboarding/onboarding-steps";
import { resolveLegalworkConnection } from "./legalwork-connection";
import { analyticsSurface, captureAnalyticsEvent, discardPendingAnalytics, getStoredAnalyticsConsent } from "../../app/lib/analytics";
import { captureAppError } from "../../app/lib/app-error";
import { createLegalworkServerClient, type LegalworkServerClient } from "../../app/lib/legalwork-server";
import { writeActiveWorkspaceId } from "./session-memory";
import { homeRoute } from "./workspace-routes";
import { ensureDesktopLocalLegalworkConnection } from "./desktop-local-legalwork";
import { useBootState } from "./boot-state";

/**
 * First launch: the welcome screen, then the in-app setup. Setup runs in the
 * Assistant's project, which every member has: signing in and the shared
 * settings need a project's engine, and the member's own first project is
 * made at the end of setup.
 */
export function WelcomeRoute() {
  const navigate = useNavigate();
  const local = useLocal();
  const { markRouteReady } = useBootState();
  const starting = useRef(false);
  const [client, setClient] = useState<LegalworkServerClient | null>(null);
  const [connectionAttempt, setConnectionAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    // The welcome screen can open while its server connection is being resolved.
    markRouteReady();
    let cancelled = false;
    const connect = () => {
      void resolveLegalworkConnection().then(({ normalizedBaseUrl, resolvedToken, resolvedHostToken }) => {
        if (cancelled) return;
        if (!normalizedBaseUrl || !(resolvedToken || resolvedHostToken)) throw new Error("Project server unavailable.");
        setClient(createLegalworkServerClient({ baseUrl: normalizedBaseUrl, token: resolvedToken || undefined, hostToken: resolvedHostToken || undefined }));
        setError(null);
      }).catch(() => { if (!cancelled) setError(t("welcome.project_server_unavailable")); });
    };
    connect();
    window.addEventListener("legalwork-server-settings-changed", connect);
    return () => { cancelled = true; window.removeEventListener("legalwork-server-settings-changed", connect); };
  }, [connectionAttempt, markRouteReady]);
  const started = useRef(false);
  // Commit consent only once setup starts; preserve a previous opt-out.
  const [analyticsEnabled, setAnalyticsEnabled] = useState(() => getStoredAnalyticsConsent() ?? true);

  useEffect(() => {
    // React Router may commit navigation after the preferences update. Do not
    // replace the setup's destination with the returning-user redirect.
    if (local.prefs.hasCompletedOnboarding && !started.current) {
      navigate("/home", { replace: true });
    }
  }, [local.prefs.hasCompletedOnboarding, navigate]);

  useEffect(() => {
    if (local.prefs.hasCompletedOnboarding) return;
    captureAnalyticsEvent("onboarding_welcome_viewed", { surface: analyticsSurface() });
    // Mount-only: one view event per visit to the screen.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleStart = useCallback(async () => {
    if (starting.current) return;
    starting.current = true;
    setError(null);
    setBusy(true);
    captureAnalyticsEvent("onboarding_started", { surface: analyticsSurface() });
    try {
      if (!client) throw new Error(t("welcome.project_server_unavailable"));
      const { workspace: assistant } = await client.mainAssistantWorkspace();
      const list = await client.listWorkspaces();
      const workspaces = list.workspaces ?? [];
      const workspace = workspaces.find((item) => item.id === assistant.id);
      if (!workspace) throw new Error("Assistant project missing from server response");
      writeActiveWorkspaceId(workspace.id);
      if (isDesktopRuntime()) {
        await workspaceSetSelected(workspace.id).catch(() => undefined);
        await workspaceSetRuntimeActive(workspace.id).catch(() => undefined);
        // Startup can be retried by the session route.
        await ensureDesktopLocalLegalworkConnection({ route: "session", workspace, allWorkspaces: workspaces }).catch(() => undefined);
      }
      if (!analyticsEnabled) discardPendingAnalytics();
      started.current = true;
      local.setPrefs((prev) => ({
        ...prev,
        analyticsEnabled,
        hasCompletedOnboarding: true,
        onboardingStage: "ai",
      }));
      navigate(homeRoute(workspace.id), { replace: true });
    } catch (error) {
      captureAppError("workspace_create", error);
      setError(client ? t("welcome.start_failed") : t("welcome.project_server_unavailable"));
    } finally {
      starting.current = false;
      setBusy(false);
    }
  }, [analyticsEnabled, client, local, navigate]);

  return (
    <WelcomePage
      connected={client !== null}
      onRetryConnection={() => setConnectionAttempt((attempt) => attempt + 1)}
      onStart={handleStart}
      busy={busy}
      error={error}
      progress={onboardingProgress("welcome", { desktop: isDesktopRuntime(), recorder: true })}
      analyticsEnabled={analyticsEnabled}
      onAnalyticsChange={setAnalyticsEnabled}
    />
  );
}
