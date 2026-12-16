/** @jsxImportSource react */
/**
 * Compact transcription-model picker for the Recorder pane. Shows the
 * lawyer-facing tiers instead of raw model ids, with a "recommended for your
 * device" hint. Only installed models are selectable inline; tiers that aren't
 * downloaded yet are greyed and route to Settings > Recorder to install them
 * (no silent download). The premium/device gate lives there too.
 */
import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { Check, ChevronsUpDown, Cloud, Cpu, Download, Loader2, Sparkles } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import { formatBytes } from "../../../app/utils";
import { t } from "@/i18n";

import {
  MODEL_TIERS,
  isPremiumEntitled,
  usePremiumEntitled,
  tierForModelId,
  tierName,
  tierTagline,
  type ModelTier,
} from "./model-tiers";
import { usePremiumUpsell } from "./premium-upsell-context";
import { useRecorderStore } from "./recorder-store";
import { cloudModelName } from "./cloud-model-list";

/**
 * Gate shown when a locked tier is picked. `reason` chooses the copy: "premium"
 * (needs a paid plan) or "device" (needs a powerful machine). Until auth exists,
 * confirming dismisses the gate so the model stays testable — see `onConfirm`.
 */
export function PremiumUpgradeDialog(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  reason?: "premium" | "device";
  onConfirm?: () => void;
}) {
  const device = props.reason === "device";
  const Icon = device ? Cpu : Sparkles;
  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Icon className="size-4 text-brand" />
            {device ? t("recorder.tier_device_title") : t("recorder.tier_premium_unlock")}
          </DialogTitle>
        </DialogHeader>
        <p className="text-sm leading-relaxed text-subtext">
          {device ? t("recorder.tier_device_hint") : t("recorder.tier_premium_unlock_hint")}
        </p>
        <div className="flex justify-end gap-2">
          <Button variant="outline" onClick={() => props.onOpenChange(false)}>
            {t("recorder.model_cancel")}
          </Button>
          <Button
            onClick={() => {
              props.onConfirm?.();
              props.onOpenChange(false);
            }}
          >
            {t("recorder.tier_test_continue")}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Warn before offering a model this computer cannot run in real time, by the
 * speed measured (or estimated from another model measured) on this machine.
 */
export function ModelSpeedWarning(props: { modelId: string }) {
  const speed = useRecorderStore((state) => state.bootstrap?.device?.modelSpeeds?.[props.modelId]);
  if (!speed || speed.realTimeFactor <= 1) return null;
  return (
    <div className="mt-1 text-xs text-warning">
      {t(speed.measured ? "recorder.model_slow_measured" : "recorder.model_slow_estimated", { factor: speed.realTimeFactor.toFixed(1) })}
    </div>
  );
}

function TierRow(props: {
  tier: ModelTier;
  selected: boolean;
  recommended: boolean;
  onSelect: () => void;
}) {
  const { tier } = props;
  const store = useRecorderStore();
  const premiumEntitled = usePremiumEntitled();
  const model = store.bootstrap?.models.find((entry) => entry.id === tier.modelId);
  const installed = model?.state === "installed";
  const downloading = model?.state === "downloading";
  const size = formatBytes(model?.installedSizeBytes ?? model?.approxSizeBytes ?? 0);

  return (
    <button
      type="button"
      onClick={props.onSelect}
      className={cn(
        "flex w-full items-start gap-3 rounded-xl px-2.5 py-2 text-left transition-colors hover:bg-hover",
        props.selected && "bg-sunken",
        // Not-yet-downloaded tiers read as unavailable; clicking one routes to
        // Settings to install it rather than downloading inline.
        !installed && !downloading && "opacity-55",
      )}
    >
      <span className="mt-0.5 w-4 shrink-0">
        {props.selected ? <Check className="size-4 text-brand" /> : null}
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="text-sm font-medium text-ink">{tierName(tier.key)}</span>
          {tier.premium && !premiumEntitled ? (
            <Badge className="gap-1 text-2xs">
              <Sparkles className="size-2.5" />
              {t("recorder.tier_premium_locked")}
            </Badge>
          ) : null}
          {tier.requiresFastDevice ? (
            <Badge variant="outline" className="gap-1 text-2xs">
              <Cpu className="size-2.5" />
              {t("recorder.tier_device_badge")}
            </Badge>
          ) : null}
        </div>
        <div className="mt-0.5 text-xs text-subtext">{tierTagline(tier.key)}</div>
        <ModelSpeedWarning modelId={tier.modelId} />
      </div>
      <span className="mt-0.5 flex shrink-0 items-center gap-1.5 text-2xs text-subtext">
        {downloading ? (
          <Loader2 className="size-3.5 animate-spin text-brand" />
        ) : installed ? (
          <span className="inline-flex items-center gap-1 text-success">
            <Check className="size-3" />
            {t("recorder.model_installed_short")}
          </span>
        ) : (
          <span className="inline-flex items-center gap-1">
            <Download className="size-3" />
            {size}
          </span>
        )}
      </span>
    </button>
  );
}

export function ModelTierSelect(props: { disabled?: boolean; className?: string }) {
  const store = useRecorderStore();
  const navigate = useNavigate();
  const upsell = usePremiumUpsell();
  const [open, setOpen] = useState(false);
  const recommendedId = store.bootstrap?.device?.recommendedModelId;
  // null when the user hasn't picked a model yet — the trigger shows a
  // "choose a model" placeholder and recording stays disabled until they do.
  const selectedTier = store.transcriptionSource === "local" ? tierForModelId(store.modelId) : null;
  const cloudModels = (store.bootstrap?.cloud?.models ?? []).filter(model => model.enabled && model.available);
  const selectedCloud = cloudModels.find(model => model.model === store.cloudModelId);
  const busy = Boolean(store.recording || store.starting || store.finalizing || store.importing);
  const currentModel = selectedTier
    ? store.bootstrap?.models.find((entry) => entry.id === selectedTier.modelId)
    : undefined;
  const currentInstalled = currentModel?.state === "installed";

  const pick = (tier: ModelTier) => {
    const model = store.bootstrap?.models.find((entry) => entry.id === tier.modelId);
    // Premium tiers need an active subscription — picking one without a sub
    // (and no test-unlock) opens the upsell instead of selecting/installing.
    if (tier.premium && !isPremiumEntitled() && !store.unlockedModels.includes(tier.modelId)) {
      setOpen(false);
      upsell.open();
      return;
    }
    // Only installed models switch inline. Anything not downloaded yet sends the
    // user to Settings > Recorder to install it (and clear any gate) — never a
    // silent background download from here.
    if (model?.state !== "installed") {
      setOpen(false);
      navigate("/settings/recorder");
      return;
    }
    store.setModelId(tier.modelId);
    setOpen(false);
  };

  return (
    <DropdownMenu open={open} onOpenChange={value => {
      setOpen(value);
      if (value) void store.refreshBootstrap();
    }}>
        <DropdownMenuTrigger
          disabled={props.disabled || busy}
          render={
            <Button variant="outline" size="sm" className={cn("h-8 min-w-[180px] justify-between", props.className)}>
              <span className="flex min-w-0 items-center gap-2">
                {store.transcriptionSource === "cloud" ? (
                  <span className="truncate font-medium text-ink">
                    {selectedCloud ? cloudModelName(selectedCloud.region) : t("recorder.transcription_cloud_unavailable")}
                  </span>
                ) : selectedTier ? (
                  <>
                    <span className="font-medium text-ink">{tierName(selectedTier.key)}</span>
                    {!currentInstalled ? (
                      <span className="text-2xs text-subtext">
                        {currentModel?.state === "downloading" ? "…" : t("recorder.model_download_short")}
                      </span>
                    ) : null}
                  </>
                ) : (
                  <span className="font-medium text-subtext">
                    {t("recorder.model_select_placeholder")}
                  </span>
                )}
              </span>
              <ChevronsUpDown className="size-3.5 opacity-60" />
            </Button>
          }
        />
        <DropdownMenuContent align="start" className="w-80 max-w-[calc(100vw-2rem)] rounded-2xl p-1.5">
          <div className="px-2 pb-1 pt-1 text-2xs font-semibold uppercase tracking-wide text-tertiary">
            {t("recorder.model_select_label")}
          </div>
          {MODEL_TIERS.map((tier) => (
            <TierRow
              key={tier.key}
              tier={tier}
              selected={store.transcriptionSource === "local" && tier.modelId === store.modelId}
              recommended={tier.modelId === recommendedId}
              onSelect={() => pick(tier)}
            />
          ))}
          {cloudModels.map(model => (
            <button
              key={model.model} type="button"
              onClick={() => { store.setTranscriptionSource("cloud", model.model); setOpen(false); }}
              className={cn(
                "flex w-full items-start gap-3 rounded-xl px-2.5 py-2 text-left transition-colors hover:bg-hover",
                store.transcriptionSource === "cloud" && model.model === store.cloudModelId && "bg-sunken",
              )}
            >
              <span className="mt-0.5 w-4 shrink-0">
                {store.transcriptionSource === "cloud" && model.model === store.cloudModelId ? <Check className="size-4 text-brand" /> : null}
              </span>
              <div className="min-w-0 flex-1">
                <div className="text-sm font-medium text-ink">{cloudModelName(model.region)}</div>
                <div className="mt-0.5 text-xs text-subtext">{t("recorder.transcription_cloud_tagline")}</div>
              </div>
              <Cloud className="mt-0.5 size-3.5 shrink-0 text-subtext" />
            </button>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
  );
}
