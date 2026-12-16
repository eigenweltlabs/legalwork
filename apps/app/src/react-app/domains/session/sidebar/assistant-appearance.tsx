import { useId } from "react";
import { Check } from "lucide-react";
import { AssistantAvatarIconSchema, DEFAULT_ASSISTANT_PROFILE, type AssistantAvatarIcon, type AssistantIcon, type AssistantProfile } from "@legalwork/types/main-assistant";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { cn } from "@/lib/utils";
import { t } from "@/i18n";
import { assistantAvatarAnimations } from "./assistant-avatar-animation";
import { assistantAvatarIcon, assistantAvatarImages } from "./assistant-avatar-assets";

export function AssistantAvatar({ icon = DEFAULT_ASSISTANT_PROFILE.icon, className = "", motion }: { icon?: AssistantIcon; className?: string; motion?: "idle" | "thinking" }) {
  const avatar = assistantAvatarIcon(icon);
  // The flower and the circles are still marks; only the animals animate and need room to scale.
  const still = avatar === "flower" || avatar === "dot";
  const animation = still ? undefined : assistantAvatarAnimations[avatar];
  return <span aria-hidden="true" className={cn("inline-flex size-5 shrink-0 items-center justify-center", className)}>
    {motion && animation ? <picture className="block size-full scale-125" data-assistant-avatar-motion={motion}>
      <source media="(prefers-reduced-motion: reduce)" srcSet={animation.idle} />
      <img src={animation[motion]} alt="" draggable={false} width={256} height={256} className="size-full object-contain" />
    </picture> : <img src={assistantAvatarImages[avatar]} alt="" draggable={false} className={cn("size-full object-contain", !still && "scale-125")} />}
  </span>;
}

export function AssistantAppearanceFields({ profile, compact, onChange, onNameBlur }: { profile: AssistantProfile; compact?: boolean; onChange: (profile: AssistantProfile) => void; onNameBlur?: () => void }) {
  const id = useId();
  return <>
    <div className="space-y-2"><Label htmlFor={id} className={compact ? "text-sm" : "text-xs"}>{t("assistant.name")}</Label><Input id={id} value={profile.name ?? ""} placeholder={t("assistant.title")} maxLength={60} className={compact ? "h-9" : "h-8"} onChange={event => onChange({ ...profile, name: event.target.value })} onBlur={onNameBlur} /></div>
    <fieldset><legend className={cn("mb-2", compact ? "text-sm font-medium" : "text-xs")}>{t("assistant.icon")}</legend><AssistantAvatarPicker compact={compact} selected={profile.icon} onSelect={icon => onChange({ ...profile, icon })} /></fieldset>
  </>;
}

export function AssistantAvatarPicker({ selected, disabled, large, compact, onSelect }: { selected: AssistantIcon; disabled?: boolean; large?: boolean; compact?: boolean; onSelect: (icon: AssistantAvatarIcon) => void }) {
  const labels: Record<AssistantAvatarIcon, string> = {
    flower: t("assistant.icon_flower"),
    dot: t("assistant.icon_dot"),
    professional_owl: t("assistant.icon_professional_owl"),
    professional_fox: t("assistant.icon_professional_fox"),
    professional_bear: t("assistant.icon_professional_bear"),
    cat: t("assistant.icon_cat"),
    dog: t("assistant.icon_dog"),
    rabbit: t("assistant.icon_rabbit"),
    bear: t("assistant.icon_bear"),
    fox: t("assistant.icon_fox"),
    bird: t("assistant.icon_bird"),
  };
  return <div className={cn("grid", compact ? "grid-cols-6 gap-2 @min-[640px]/settings:grid-cols-11" : ["grid-cols-3", large ? "gap-3" : "gap-2"])}>
    {AssistantAvatarIconSchema.options.map(icon => {
      const chosen = assistantAvatarIcon(selected) === icon;
      // The two marks take a full row with their name; animals sit three to a row.
      const labelled = !compact && (icon === "flower" || icon === "dot");
      return <Button key={icon} type="button" disabled={disabled} variant={chosen ? "secondary" : "ghost"} aria-label={labels[icon]} title={labels[icon]} aria-pressed={chosen} onClick={() => onSelect(icon)} className={cn("relative rounded-xl p-2", compact ? ["h-14 min-w-0 border", chosen ? "border-foreground/35 bg-muted hover:bg-muted" : "border-border/70 bg-background hover:bg-muted/50"] : ["aria-pressed:ring-2 aria-pressed:ring-ring", labelled ? "col-span-3 h-12 gap-3" : large ? "h-20" : "h-16"])}>
        <AssistantAvatar icon={icon} className={labelled ? "size-7" : compact ? "size-9" : large ? "size-16" : "size-12"} />
        {compact && chosen && <Check aria-hidden="true" className="absolute right-1 top-1 size-3 text-foreground" />}
      </Button>;
    })}
  </div>;
}
