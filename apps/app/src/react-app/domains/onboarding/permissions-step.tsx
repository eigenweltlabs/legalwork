/** @jsxImportSource react */
/**
 * Onboarding: tool permissions. Renders the SAME panel as Settings -> Tool
 * Permissions, so whatever is chosen here is exactly what settings shows
 * later. In its "quick" variant: sandbox defaults and the file-editing switch.
 * Command approval defaults off and can be changed later in Settings.
 * Per-tool and pattern rules also remain in Settings.
 */
import { useEffect } from "react";

import { Button } from "@/components/ui/button";
import { captureAnalyticsEvent } from "@/app/lib/analytics";
import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { t } from "@/i18n";
import { ToolPermissionsPanel } from "../settings/panels/tool-permissions-panel";
import { ROUTE_LEGALWORK_CAPABILITIES } from "../../shell/legalwork-capabilities";

import { CoverBackButton, OnboardingCover, StepDots } from "./onboarding-cover";
import type { OnboardingProgress } from "./onboarding-steps";

export type PermissionsStepProps = {
  progress?: OnboardingProgress;
  legalworkClient: LegalworkServerClient | null;
  /** Server-side workspace id — the transport for the shared config. */
  runtimeWorkspaceId: string | null;
  /** Permissions only bite once the engine rebuilds its config. */
  onConfigUpdated: () => void;
  onDone: () => void;
  /** Absent on non-desktop, where this is the first in-session step. */
  onBack?: () => void;
};

export function PermissionsStep(props: PermissionsStepProps) {
  useEffect(() => {
    captureAnalyticsEvent("onboarding_permissions_viewed");
  }, []);

  return (
    <OnboardingCover
      compact
      footerLeft={
        props.onBack ? (
          <CoverBackButton label={t("onboarding.back")} onClick={props.onBack} />
        ) : null
      }
      footerRight={
        <Button size="sm" onClick={props.onDone}>
          {t("onboarding.continue")}
        </Button>
      }
    >
      <div className="flex w-full max-w-md flex-col gap-7">
        <div>
          {props.progress ? <StepDots step={props.progress.step} total={props.progress.total} /> : null}
          <h1 className="text-[32px] font-medium leading-[1.15] tracking-[-0.04em] text-foreground">
            {t("onboarding_permissions.title")}
          </h1>
          <p className="mt-3 max-w-sm text-[14px] leading-[1.6] text-dls-secondary">
            {t("onboarding_permissions.subtitle")}
          </p>
        </div>

        <ToolPermissionsPanel
          variant="quick"
          className="p-0"
          legalworkServerClient={props.legalworkClient}
          legalworkServerStatus={props.legalworkClient ? "connected" : "disconnected"}
          legalworkServerCapabilities={props.legalworkClient ? ROUTE_LEGALWORK_CAPABILITIES : null}
          runtimeWorkspaceId={props.runtimeWorkspaceId}
          onConfigUpdated={props.onConfigUpdated}
        />
      </div>
    </OnboardingCover>
  );
}
