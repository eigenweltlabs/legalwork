import { useId, type ReactNode } from "react";
import type { AssistantIcon } from "@legalwork/types/main-assistant";

import { Checkbox } from "@/components/ui/checkbox";
import { cn } from "@/lib/utils";
import type { ShellNavKey } from "../../shell/shell-config";
import { AssistantAvatar } from "../session/sidebar/assistant-appearance";
import { SIDEBAR_ITEMS } from "../session/sidebar/sidebar-customization";

/** A built-in entry's icon as the rail draws it. The Assistant shows its avatar. */
export function BuiltinAppIcon({ appKey, assistantIcon, className = "size-[18px]" }: { appKey: ShellNavKey; assistantIcon?: AssistantIcon; className?: string }) {
  if (appKey === "navAssistant") return <AssistantAvatar icon={assistantIcon} className={className} />;
  const Icon = SIDEBAR_ITEMS[appKey].icon;
  return <Icon className={cn("shrink-0", className)} strokeWidth={1.5} />;
}

/** One app in a list to choose from. The whole tile toggles its checkbox. */
export function AppPickerTile(props: {
  icon: ReactNode;
  name: string;
  description?: string;
  /** Where the app comes from, beside its name (for example the member's firm). */
  note?: string;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
}) {
  const id = useId();
  return (
    <label className={cn(
      "flex cursor-pointer items-start gap-3 rounded-xl border px-3.5 py-2.5 transition-colors hover:bg-muted/40 has-focus-visible:border-ring",
      props.checked ? "border-foreground/25 bg-muted/40" : "border-border",
    )}>
      <span className={cn("mt-px flex size-[18px] shrink-0 items-center justify-center", !props.checked && "text-muted-foreground")}>{props.icon}</span>
      <span className="min-w-0 flex-1">
        <span id={`${id}-name`} className="block text-sm font-medium leading-5">
          {props.name}{props.note ? <span className="ml-1.5 text-xs font-normal text-muted-foreground">{props.note}</span> : null}
        </span>
        {props.description ? <span id={`${id}-description`} className="block text-xs leading-[18px] text-muted-foreground">{props.description}</span> : null}
      </span>
      <Checkbox className="mt-0.5" aria-labelledby={`${id}-name`} aria-describedby={props.description ? `${id}-description` : undefined}
        checked={props.checked} onCheckedChange={props.onCheckedChange} />
    </label>
  );
}
