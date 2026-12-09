/** @jsxImportSource react */
/**
 * What the navigation rail shows. Asked once: in onboarding as its last step,
 * or, for a member who set LegalWork up before the five fixed entries, once
 * right after that update. LegalWork's own entries start as the rail has
 * them, so Continue changes nothing for someone who does not mind.
 */
import { useEffect, useId, useState } from "react";
import type { AppSummary } from "@legalwork/types/apps";
import type { AssistantIcon } from "@legalwork/types/main-assistant";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { captureAnalyticsEvent } from "@/app/lib/analytics";
import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { isOfficeAddinRuntime } from "@/app/utils";
import { t } from "@/i18n";
import { useLocal } from "@/react-app/kernel/local-provider";
import { isAppPinned, pinApp, unpinApp, useShellConfig, type RailKey, type ShellConfig, type ShellNavKey } from "../../shell/shell-config";
import { AppIcon } from "../apps/app-icon";
import { AppPickerTile, BuiltinAppIcon } from "../apps/app-picker";
import { useApps } from "../apps/app-queries";
import { appRailKey } from "../apps/app-rail";
import { BUILTIN_APPS, useUnavailableBuiltinApps } from "../apps/builtin-apps";

import { CoverBackButton, OnboardingCover, StepDots } from "./onboarding-cover";
import type { OnboardingProgress } from "./onboarding-steps";
import { chooseCloudDictation } from "./cloud-dictation";

type Changes = Partial<Record<RailKey, boolean>>;

/**
 * What Continue saves: the offered entries as chosen, the offered apps pinned
 * or not, and that the member chose. Entries that were not offered stay as
 * they are, and nothing moves.
 */
export function sidebarChoice(config: ShellConfig, changed: Changes, builtins: ShellNavKey[], appIds: string[]): Partial<ShellConfig> {
  const choice: Partial<ShellConfig> = { sidebarChosen: true, sidebarAppsAsked: true };
  for (const key of builtins) choice[key] = changed[key] ?? config[key];
  let rail: Pick<ShellConfig, "navOrder"> = config;
  for (const id of appIds) rail = ((changed[appRailKey(id)] ?? isAppPinned(config, id)) ? pinApp : unpinApp)(rail, id);
  return { ...choice, navOrder: rail.navOrder };
}

/** The list to choose from, and what was chosen. */
function useSidebarPicker(client: LegalworkServerClient | null, offer: (app: AppSummary) => boolean) {
  const { config } = useShellConfig();
  const { apps } = useApps(client);
  // What the firm switched off is not offered: the rail would not show it anyway.
  const unavailable = useUnavailableBuiltinApps(client);
  const builtins = BUILTIN_APPS.filter((app) => !unavailable[app.key]);
  const offered = apps.filter(offer);
  // Only what the member switched here; everything else stays as the rail has it.
  const [changed, setChanged] = useState<Changes>({});
  return {
    config, builtins, apps: offered, changed,
    choose: (key: RailKey) => (checked: boolean) => setChanged((previous) => ({ ...previous, [key]: checked })),
    choice: () => sidebarChoice(config, changed, builtins.map((app) => app.key), offered.map((app) => app.id)),
  };
}

/** One list, as on the rail: LegalWork's own entries, then the apps, the firm's marked as the firm's. */
function SidebarPickerList({ picker, assistantIcon, labelledBy }: { picker: ReturnType<typeof useSidebarPicker>; assistantIcon?: AssistantIcon; labelledBy: string }) {
  const { config, builtins, apps, changed, choose } = picker;
  return (
    <div role="group" aria-labelledby={labelledBy} className="grid gap-2 sm:grid-cols-2">
      {builtins.map((app) => (
        <AppPickerTile key={app.key} icon={<BuiltinAppIcon appKey={app.key} assistantIcon={assistantIcon} />}
          name={t(app.labelKey)} description={t(app.descriptionKey)}
          checked={changed[app.key] ?? config[app.key]} onCheckedChange={choose(app.key)} />
      ))}
      {apps.map((app) => (
        <AppPickerTile key={app.id} icon={<AppIcon app={app} />} name={app.name} note={app.origin === "firm" ? t("onboarding.sidebar_firm") : undefined} description={app.description}
          checked={changed[appRailKey(app.id)] ?? isAppPinned(config, app.id)} onCheckedChange={choose(appRailKey(app.id))} />
      ))}
    </div>
  );
}

/** In onboarding a new member has no apps of their own yet: what can be chosen are LegalWork's and the firm's. */
const firmApps = (app: AppSummary) => app.origin === "firm";

export function SidebarStep(props: {
  client: LegalworkServerClient | null;
  assistantIcon?: AssistantIcon;
  progress: OnboardingProgress;
  onBack?: () => void;
  /** The chosen entries as a change to the shell config. */
  onDone: (choice: Partial<ShellConfig>) => void;
}) {
  const picker = useSidebarPicker(props.client, firmApps);
  const titleId = useId();

  useEffect(() => {
    captureAnalyticsEvent("onboarding_sidebar_viewed");
  }, []);

  return (
    <OnboardingCover
      compact
      wide
      footerLeft={props.onBack ? <CoverBackButton label={t("onboarding.back")} onClick={props.onBack} /> : null}
      footerRight={<Button size="sm" onClick={() => props.onDone(picker.choice())}>{t("onboarding.continue")}</Button>}
    >
      <div className="flex w-full flex-col gap-7" data-testid="onboarding-sidebar">
        <div>
          <StepDots step={props.progress.step} total={props.progress.total} />
          <h1 id={titleId} className="text-[32px] font-medium leading-[1.15] tracking-[-0.04em] text-foreground">{t("onboarding.sidebar_title")}</h1>
          <p className="mt-3 max-w-md text-[14px] leading-[1.6] text-dls-secondary">{t("onboarding.sidebar_subtitle")}</p>
        </div>
        <SidebarPickerList picker={picker} assistantIcon={props.assistantIcon} labelledBy={titleId} />
      </div>
    </OnboardingCover>
  );
}

/** After the update every app the rail can hold is offered, the member's own too: one with a page of its own. */
export const sidebarSetupOffers = (app: AppSummary) => app.surfaces.includes("page");

/** Asked once, of a member past onboarding, and never in Word or Outlook. */
export function sidebarSetupDue({ ready, onboardingStage, asked, officeAddin }: { ready: boolean; onboardingStage: string | undefined; asked: boolean; officeAddin: boolean }): boolean {
  return ready && onboardingStage === "done" && !asked && !officeAddin;
}

/** The question itself, open. Its parent decides when it is asked. */
export function SidebarSetupModal({ open, client, assistantIcon, onClose }: {
  open: boolean;
  client: LegalworkServerClient | null;
  assistantIcon?: AssistantIcon;
  /** With the choice when the member saved one; without, when they kept the sidebar as it is. */
  onClose: (choice?: Partial<ShellConfig>) => void;
}) {
  const picker = useSidebarPicker(client, sidebarSetupOffers);
  const titleId = useId();
  return (
    <Dialog open={open} onOpenChange={(value) => { if (!value) onClose(); }}>
      <DialogContent className="gap-6 p-7 sm:max-w-2xl" data-testid="sidebar-setup">
        <DialogHeader>
          <DialogTitle id={titleId} className="text-2xl tracking-[-0.03em]">{t("sidebar_setup.title")}</DialogTitle>
          <DialogDescription className="text-sm leading-relaxed">{t("sidebar_setup.description")}</DialogDescription>
        </DialogHeader>
        <div className="-mx-1 max-h-[min(28rem,60vh)] overflow-y-auto px-1">
          <SidebarPickerList picker={picker} assistantIcon={assistantIcon} labelledBy={titleId} />
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={() => onClose()}>{t("sidebar_setup.keep")}</Button>
          <Button onClick={() => onClose(picker.choice())}>{t("sidebar_setup.save")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Asks once, after the update, a member who set LegalWork up before: which
 * apps to keep in the sidebar. However it is closed, it is not asked again.
 */
export function SidebarSetupDialog({ ready, client, assistantIcon }: { ready: boolean; client: LegalworkServerClient | null; assistantIcon?: AssistantIcon }) {
  const local = useLocal();
  const { config, update } = useShellConfig();
  const [open, setOpen] = useState(false);
  const due = sidebarSetupDue({ ready, onboardingStage: local.prefs.onboardingStage, asked: config.sidebarAppsAsked, officeAddin: isOfficeAddinRuntime() });
  useEffect(() => {
    if (!due) return;
    // A moment after the window settles, not over the first paint.
    const timer = window.setTimeout(() => {
      setOpen(true);
      captureAnalyticsEvent("sidebar_setup_viewed");
    }, 1200);
    return () => window.clearTimeout(timer);
  }, [due]);
  return (
    <SidebarSetupModal open={open} client={client} assistantIcon={assistantIcon} onClose={(choice) => {
      captureAnalyticsEvent(choice ? "sidebar_setup_saved" : "sidebar_setup_kept");
      update({ ...choice, sidebarAppsAsked: true });
      // Without the Recorder, chat dictation still works: it uses the cloud unless a transcription is set up.
      if (choice?.navRecorder === false) void chooseCloudDictation();
      setOpen(false);
    }} />
  );
}
