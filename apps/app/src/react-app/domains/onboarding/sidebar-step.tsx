/** @jsxImportSource react */
/**
 * Onboarding: what the navigation rail shows. LegalWork's own entries start
 * as the rail has them, so Continue changes nothing for someone who does not
 * mind. Last in the flow: by then the member is signed in, the firm's policy
 * is known, and the firm's apps have had time to arrive.
 */
import { useEffect, useId, useState } from "react";
import type { AssistantIcon } from "@legalwork/types/main-assistant";

import { Button } from "@/components/ui/button";
import { captureAnalyticsEvent } from "@/app/lib/analytics";
import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { t } from "@/i18n";
import { isAppPinned, pinApp, unpinApp, useShellConfig, type RailKey, type ShellConfig, type ShellNavKey } from "../../shell/shell-config";
import { AppIcon } from "../apps/app-icon";
import { AppPickerTile, BuiltinAppIcon } from "../apps/app-picker";
import { useApps } from "../apps/app-queries";
import { appRailKey } from "../apps/app-rail";
import { BUILTIN_APPS, useUnavailableBuiltinApps } from "../apps/builtin-apps";

import { CoverBackButton, OnboardingCover, StepDots } from "./onboarding-cover";

type Changes = Partial<Record<RailKey, boolean>>;

/**
 * What Continue saves: the offered entries as chosen, the firm's apps pinned
 * or not, and that the member chose. Entries that were not offered stay as
 * they are, and nothing moves.
 */
export function sidebarChoice(config: ShellConfig, changed: Changes, builtins: ShellNavKey[], firmAppIds: string[]): Partial<ShellConfig> {
  const choice: Partial<ShellConfig> = { sidebarChosen: true };
  for (const key of builtins) choice[key] = changed[key] ?? config[key];
  let rail: Pick<ShellConfig, "navOrder"> = config;
  for (const id of firmAppIds) rail = ((changed[appRailKey(id)] ?? isAppPinned(config, id)) ? pinApp : unpinApp)(rail, id);
  return { ...choice, navOrder: rail.navOrder };
}

export function SidebarStep(props: {
  client: LegalworkServerClient | null;
  assistantIcon?: AssistantIcon;
  totalSteps: number;
  onBack?: () => void;
  /** The chosen entries as a change to the shell config. */
  onDone: (choice: Partial<ShellConfig>) => void;
}) {
  const { config } = useShellConfig();
  const { apps } = useApps(props.client);
  // What the firm switched off is not offered: the rail would not show it anyway.
  const unavailable = useUnavailableBuiltinApps(props.client);
  const builtins = BUILTIN_APPS.filter((app) => !unavailable[app.key]);
  const firmApps = apps.filter((app) => app.origin === "firm");
  // Only what the member switched here; everything else stays as the rail has it.
  const [changed, setChanged] = useState<Changes>({});
  const choose = (key: RailKey) => (checked: boolean) => setChanged((previous) => ({ ...previous, [key]: checked }));
  const titleId = useId();

  useEffect(() => {
    captureAnalyticsEvent("onboarding_sidebar_viewed");
  }, []);

  return (
    <OnboardingCover
      compact
      wide
      footerLeft={props.onBack ? <CoverBackButton label={t("onboarding.back")} onClick={props.onBack} /> : null}
      footerRight={<Button size="sm" onClick={() => props.onDone(sidebarChoice(config, changed, builtins.map((app) => app.key), firmApps.map((app) => app.id)))}>{t("onboarding.continue")}</Button>}
    >
      <div className="flex w-full flex-col gap-7" data-testid="onboarding-sidebar">
        <div>
          <StepDots step={props.totalSteps} total={props.totalSteps} />
          <h1 id={titleId} className="text-[32px] font-medium leading-[1.15] tracking-[-0.04em] text-foreground">{t("onboarding.sidebar_title")}</h1>
          <p className="mt-3 max-w-md text-[14px] leading-[1.6] text-dls-secondary">{t("onboarding.sidebar_subtitle")}</p>
        </div>
        {/* One list, as on the rail: LegalWork's own entries, then the firm's apps, marked as the firm's. */}
        <div role="group" aria-labelledby={titleId} className="grid gap-2 sm:grid-cols-2">
          {builtins.map((app) => (
            <AppPickerTile key={app.key} icon={<BuiltinAppIcon appKey={app.key} assistantIcon={props.assistantIcon} />}
              name={t(app.labelKey)} description={t(app.descriptionKey)}
              checked={changed[app.key] ?? config[app.key]} onCheckedChange={choose(app.key)} />
          ))}
          {firmApps.map((app) => (
            <AppPickerTile key={app.id} icon={<AppIcon svg={app.icon} />} name={app.name} note={t("onboarding.sidebar_firm")} description={app.description}
              checked={changed[appRailKey(app.id)] ?? isAppPinned(config, app.id)} onCheckedChange={choose(appRailKey(app.id))} />
          ))}
        </div>
      </div>
    </OnboardingCover>
  );
}
