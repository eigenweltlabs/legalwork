import { Select as BaseSelect } from "@base-ui/react/select";
import { Check, ChevronDown } from "lucide-react";
import { useMemo } from "react";
import { AgentValueError, useAgentControl } from "../agent/registry";
import { pickChoice } from "../agent/values";
import { useStrings } from "../i18n";
import { cn } from "../sdk/format";
import type { Option } from "../types";
import { toChoices, useFieldProps } from "./field";
import { fieldClass, popupClass, popupItemClass } from "./styles";

/** A dropdown for a short, fixed list of choices. */
export function Select({ value, onChange, options, placeholder, clearable, disabled, invalid, className }: {
  value: string | null; onChange: (value: string | null) => void; options: Option[]; placeholder?: string;
  clearable?: boolean; disabled?: boolean; invalid?: boolean;
  /** For the kit's own compound controls. */
  className?: string;
}) {
  const t = useStrings();
  const field = useFieldProps(invalid);
  const empty = placeholder ?? t.choose;
  const choices = useMemo(() => toChoices(options), [options]);
  // A choice without a value at the top is how a select is emptied again.
  const items = useMemo(
    () => [...(clearable ? [{ value: null, label: empty }] : []), ...choices.map(({ value: item, label }) => ({ value: item, label }))],
    [choices, clearable, empty],
  );
  const agent = useAgentControl({
    kind: "choice", value: value ?? null, options: choices, disabled,
    set: (next) => {
      if (next !== null && next !== "") onChange(pickChoice(next, choices).value);
      else if (clearable) onChange(null);
      else throw new AgentValueError("One of the choices has to be chosen.");
    },
  });
  return (
    <BaseSelect.Root items={items} value={value ?? null} onValueChange={(next) => onChange(typeof next === "string" ? next : null)} disabled={disabled}>
      <BaseSelect.Trigger {...field} {...agent}
        className={cn(fieldClass, "flex h-9 cursor-default items-center justify-between gap-2 text-start select-none data-popup-open:border-ring", className)}>
        <BaseSelect.Value placeholder={empty} className="min-w-0 flex-1 truncate data-placeholder:text-placeholder" />
        <BaseSelect.Icon className="flex shrink-0 text-muted-foreground"><ChevronDown aria-hidden="true" className="size-4" /></BaseSelect.Icon>
      </BaseSelect.Trigger>
      <BaseSelect.Portal>
        <BaseSelect.Positioner side="bottom" align="start" sideOffset={4} alignItemWithTrigger={false} className="isolate z-50 outline-none">
          <BaseSelect.Popup className={popupClass}>
            <BaseSelect.List>
              {clearable && (
                <BaseSelect.Item value={null} className={cn(popupItemClass, "text-muted-foreground")}>
                  <BaseSelect.ItemText className="min-w-0 flex-1 truncate">{empty}</BaseSelect.ItemText>
                </BaseSelect.Item>
              )}
              {choices.map((choice) => (
                <BaseSelect.Item key={choice.value} value={choice.value} className={cn(popupItemClass, "pe-8")}>
                  <span className="flex min-w-0 flex-1 flex-col">
                    <BaseSelect.ItemText className="truncate">{choice.label}</BaseSelect.ItemText>
                    {choice.description && <span className="truncate text-xs text-muted-foreground">{choice.description}</span>}
                  </span>
                  <BaseSelect.ItemIndicator className="absolute end-2 flex items-center"><Check aria-hidden="true" /></BaseSelect.ItemIndicator>
                </BaseSelect.Item>
              ))}
            </BaseSelect.List>
          </BaseSelect.Popup>
        </BaseSelect.Positioner>
      </BaseSelect.Portal>
    </BaseSelect.Root>
  );
}
