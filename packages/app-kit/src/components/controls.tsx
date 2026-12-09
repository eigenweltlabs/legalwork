import { Checkbox as BaseCheckbox } from "@base-ui/react/checkbox";
import { NumberField } from "@base-ui/react/number-field";
import { Radio } from "@base-ui/react/radio";
import { RadioGroup as BaseRadioGroup } from "@base-ui/react/radio-group";
import { Switch as BaseSwitch } from "@base-ui/react/switch";
import { Check, LoaderCircle } from "lucide-react";
import { type ReactNode, useMemo, useState } from "react";
import { AgentClaim, AgentValueError, useAgentControl } from "../agent/registry";
import { asBoolean, asDate, asDateTime, asMoney, asNumber, asText, pickChoice } from "../agent/values";
import { useStrings } from "../i18n";
import { appLocale, useAppContext } from "../sdk/context";
import { cn, parseDateValue } from "../sdk/format";
import { currencyDigits, money, moneyAmount } from "../sdk/money";
import type { IconName, Money, Option } from "../types";
import { Detached, toChoices, useFieldProps } from "./field";
import { Icon } from "./icon";
import { Select } from "./select";
import { fieldClass, fieldGroupClass } from "./styles";

const BUTTON_VARIANTS = {
  default: "bg-foreground text-background hover:bg-foreground/85 active:bg-foreground/90",
  outline: "border-border bg-background text-foreground hover:border-foreground/20 hover:bg-muted/60",
  secondary: "bg-secondary text-secondary-foreground hover:bg-brand-soft",
  ghost: "text-muted-foreground hover:bg-foreground/5 hover:text-foreground",
  destructive: "border-destructive/20 bg-background text-destructive hover:border-destructive/35 hover:bg-destructive/10 focus-visible:border-destructive focus-visible:ring-destructive/20",
  link: "h-auto px-0 text-primary underline-offset-4 hover:underline",
};
const BUTTON_SIZES = { sm: "h-8 gap-1 px-3", default: "h-9 gap-1.5 px-3", lg: "h-10 gap-1.5 px-6", icon: "size-9" };

export function Button({ variant = "default", size = "default", icon, label, loading, disabled, type = "button", onClick, className, children, ...rest }: {
  variant?: keyof typeof BUTTON_VARIANTS; size?: keyof typeof BUTTON_SIZES; icon?: IconName; label?: string; loading?: boolean; disabled?: boolean;
  type?: "button" | "submit"; onClick?: () => void; className?: string; children?: ReactNode; title?: string; "aria-label"?: string;
}) {
  return (
    <button title={label} aria-label={label} {...rest} type={type} disabled={disabled || loading} aria-busy={loading || undefined} onClick={onClick && (() => onClick())}
      className={cn(
        "lw-control relative inline-flex shrink-0 items-center justify-center rounded-[var(--lw-radius-lg)] border border-transparent bg-clip-padding text-sm font-medium whitespace-nowrap outline-none select-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30 disabled:pointer-events-none disabled:opacity-45 [&_svg]:pointer-events-none [&_svg]:shrink-0",
        BUTTON_SIZES[size], BUTTON_VARIANTS[variant], className,
      )}>
      {loading ? <LoaderCircle aria-hidden="true" className="size-4 motion-safe:animate-spin" /> : icon ? <Icon name={icon} /> : null}
      {children}
    </button>
  );
}

/** What an app passes as text may be missing: the registry does not check an app's types. */
const text = (value: unknown) => (value === null || value === undefined ? "" : String(value));

export function Input({ value, onChange, type = "text", placeholder, disabled, invalid, autoFocus }: {
  value: string; onChange: (value: string) => void; type?: "text" | "email" | "url" | "tel" | "search" | "password";
  placeholder?: string; disabled?: boolean; invalid?: boolean; autoFocus?: boolean;
}) {
  const agent = useAgentControl({ kind: "text", value: text(value), secret: type === "password", disabled, set: (next) => onChange(asText(next)) });
  return (
    <input {...useFieldProps(invalid)} {...agent} type={type} value={text(value)} onChange={(event) => onChange(event.target.value)}
      placeholder={placeholder} disabled={disabled} autoFocus={autoFocus} className={cn(fieldClass, "h-9 py-1")} />
  );
}

export function Textarea({ value, onChange, rows = 3, placeholder, disabled, invalid }: {
  value: string; onChange: (value: string) => void; rows?: number; placeholder?: string; disabled?: boolean; invalid?: boolean;
}) {
  const agent = useAgentControl({ kind: "text", multiline: true, value: text(value), disabled, set: (next) => onChange(asText(next)) });
  return (
    // It grows with its text; `rows` lines is its least height (field-sizing ignores the attribute).
    <textarea {...useFieldProps(invalid)} {...agent} value={text(value)} onChange={(event) => onChange(event.target.value)} rows={rows}
      placeholder={placeholder} disabled={disabled} style={{ minHeight: `calc(${Math.max(1, Number(rows) || 3)}lh + 1rem + 2px)` }}
      className={cn(fieldClass, "field-sizing-content block resize-none py-2 leading-relaxed")} />
  );
}

export function NumberInput({ value, onChange, min, max, step, placeholder, disabled, invalid }: {
  value: number | null; onChange: (value: number | null) => void; min?: number; max?: number; step?: number;
  placeholder?: string; disabled?: boolean; invalid?: boolean;
}) {
  const { id, ...field } = useFieldProps(invalid);
  useAppContext();
  const held = typeof value === "number" && Number.isFinite(value) ? value : null;
  const agent = useAgentControl({
    kind: "number", value: held, disabled,
    set: (next) => {
      const number = asNumber(next);
      if (number !== null && ((typeof min === "number" && number < min) || (typeof max === "number" && number > max)))
        throw new AgentValueError(`Takes a number${typeof min === "number" ? ` from ${min}` : ""}${typeof max === "number" ? ` up to ${max}` : ""}, not ${number}.`);
      onChange(number);
    },
  });
  return (
    <NumberField.Root id={id} {...agent} value={held} onValueChange={(next) => onChange(next)}
      min={min} max={max} step={step} locale={appLocale()} format={{ maximumFractionDigits: 6 }} disabled={disabled} className="w-full min-w-0">
      <NumberField.Input {...field} placeholder={placeholder} className={cn(fieldClass, "h-9 py-1 tabular-nums")} />
    </NumberField.Root>
  );
}

/** An amount with its currency. */
export function MoneyInput({ value, onChange, currency = "EUR", currencies, disabled, invalid }: {
  value: Money | null; onChange: (value: Money | null) => void; currency?: string; currencies?: string[]; disabled?: boolean; invalid?: boolean;
}) {
  const t = useStrings();
  const { id, ...field } = useFieldProps(invalid);
  useAppContext();
  // A currency picked before any amount is typed.
  const [picked, setPicked] = useState<string | null>(null);
  const code = (value?.currency ?? picked ?? currency).toUpperCase();
  const digits = currencyDigits(code);
  const format = useMemo(() => ({ minimumFractionDigits: digits, maximumFractionDigits: digits }), [digits]);
  const choices = currencies?.length ? [...new Set([...currencies.map((item) => item.toUpperCase()), code])] : [];
  const set = (amount: number | null, next: string) => {
    try {
      onChange(amount === null ? null : money(amount, next));
    } catch {
      // Not an amount this currency can hold; what was there stays.
    }
  };
  const agent = useAgentControl({
    kind: "money", value: value ? { amount: moneyAmount(value), currency: code } : null, shown: code, disabled,
    options: choices.map((choice) => ({ value: choice, label: choice })),
    set: (next) => {
      const amount = asMoney(next, code);
      if (amount && amount.currency !== code) {
        if (!choices.includes(amount.currency)) throw new AgentValueError(`Takes an amount in ${choices.length > 1 ? choices.join(", ") : code}, not in ${amount.currency}.`);
        setPicked(amount.currency);
      }
      onChange(amount);
    },
  });
  return (
    <div {...agent} className={cn(fieldGroupClass, "flex h-9 items-stretch")}>
      <NumberField.Root id={id} value={value ? moneyAmount(value) : null} onValueChange={(next) => set(next, code)}
        locale={appLocale()} format={format} disabled={disabled} className="min-w-0 flex-1">
        <NumberField.Input {...field} aria-label={id ? undefined : t.amount} placeholder={(0).toLocaleString(appLocale(), format)}
          className="size-full rounded-[inherit] bg-transparent px-3 tabular-nums outline-none placeholder:text-placeholder" />
      </NumberField.Root>
      {choices.length > 1 ? (
        <Detached><AgentClaim>
          <div className="flex w-22 shrink-0 border-s border-border">
            <Select value={code} options={choices} disabled={disabled}
              onChange={(next) => {
                if (!next) return;
                setPicked(next);
                if (value) set(moneyAmount(value), next);
              }}
              className="h-full rounded-s-none border-0 bg-transparent px-2.5 text-muted-foreground shadow-none focus-visible:ring-0" />
          </div>
        </AgentClaim></Detached>
      ) : <span className="flex shrink-0 items-center border-s border-border px-3 text-muted-foreground select-none">{code}</span>}
    </div>
  );
}

export function DateInput({ value, onChange, min, max, disabled, invalid }: {
  value: string | null; onChange: (value: string | null) => void; min?: string; max?: string; disabled?: boolean; invalid?: boolean;
}) {
  const agent = useAgentControl({ kind: "date", value: text(value).slice(0, 10) || null, disabled, set: (next) => onChange(asDate(next)) });
  return (
    <input {...useFieldProps(invalid)} {...agent} type="date" value={text(value).slice(0, 10)} min={min} max={max} disabled={disabled}
      onChange={(event) => onChange(event.target.value || null)} className={cn(fieldClass, "h-9 py-1 tabular-nums")} />
  );
}

const two = (part: number) => String(part).padStart(2, "0");

/** The instant as the user's own clock shows it, in the form a date-time input takes. */
function localInput(value: string | null): string {
  const parsed = value ? parseDateValue(value) : null;
  if (!parsed) return "";
  const { date } = parsed;
  return `${String(date.getFullYear()).padStart(4, "0")}-${two(date.getMonth() + 1)}-${two(date.getDate())}T${two(date.getHours())}:${two(date.getMinutes())}`;
}

export function DateTimeInput({ value, onChange, disabled, invalid }: {
  value: string | null; onChange: (value: string | null) => void; disabled?: boolean; invalid?: boolean;
}) {
  const agent = useAgentControl({ kind: "datetime", value: value || null, shown: localInput(value), disabled, set: (next) => onChange(asDateTime(next)) });
  return (
    <input {...useFieldProps(invalid)} {...agent} type="datetime-local" value={localInput(value)} disabled={disabled} className={cn(fieldClass, "h-9 py-1 tabular-nums")}
      onChange={(event) => {
        const date = new Date(event.target.value);
        onChange(event.target.value && Number.isFinite(date.getTime()) ? date.toISOString() : null);
      }} />
  );
}

const toggleLabelClass = "flex w-fit max-w-full items-center gap-2.5 text-sm leading-snug text-foreground select-none has-data-disabled:opacity-50";

export function Checkbox({ checked, onChange, label, disabled }: { checked: boolean; onChange: (checked: boolean) => void; label?: string; disabled?: boolean }) {
  const agent = useAgentControl({ kind: "boolean", value: checked === true, label, disabled, set: (next) => onChange(asBoolean(next)) });
  const control = (
    <BaseCheckbox.Root {...useFieldProps()} {...agent} checked={checked === true} onCheckedChange={(next) => onChange(next)} disabled={disabled}
      className="relative flex size-4 shrink-0 items-center justify-center rounded-[5px] border border-strong bg-background outline-none transition-[background-color,border-color,box-shadow] focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30 aria-invalid:border-destructive data-checked:border-primary data-checked:bg-primary data-checked:text-primary-foreground data-disabled:cursor-not-allowed">
      <BaseCheckbox.Indicator className="flex items-center justify-center text-current"><Check aria-hidden="true" className="size-3" strokeWidth={3} /></BaseCheckbox.Indicator>
    </BaseCheckbox.Root>
  );
  return label ? <label className={toggleLabelClass}>{control}<span className="min-w-0">{label}</span></label> : control;
}

export function Switch({ checked, onChange, label, disabled }: { checked: boolean; onChange: (checked: boolean) => void; label?: string; disabled?: boolean }) {
  const agent = useAgentControl({ kind: "boolean", value: checked === true, label, disabled, set: (next) => onChange(asBoolean(next)) });
  const control = (
    <BaseSwitch.Root {...useFieldProps()} {...agent} checked={checked === true} onCheckedChange={(next) => onChange(next)} disabled={disabled}
      className="relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border-2 border-transparent bg-strong outline-none transition-[background-color,box-shadow] focus-visible:ring-2 focus-visible:ring-ring/30 data-checked:bg-brand data-disabled:cursor-not-allowed">
      <BaseSwitch.Thumb className="pointer-events-none block size-4 rounded-full bg-background shadow-sm transition-transform data-checked:translate-x-4 data-checked:bg-brand-fg" />
    </BaseSwitch.Root>
  );
  return label ? <label className={toggleLabelClass}>{control}<span className="min-w-0">{label}</span></label> : control;
}

export function RadioGroup({ value, onChange, options, orientation = "vertical", disabled }: {
  value: string | null; onChange: (value: string) => void; options: Option[]; orientation?: "vertical" | "horizontal"; disabled?: boolean;
}) {
  const { id, ...field } = useFieldProps();
  const choices = toChoices(options);
  const agent = useAgentControl({
    kind: "choice", value: value ?? null, options: choices, disabled,
    set: (next) => {
      if (next === null || next === "") throw new AgentValueError("One of the choices has to be chosen.");
      onChange(pickChoice(next, choices).value);
    },
  });
  return (
    <BaseRadioGroup id={id} {...field} {...agent} value={value ?? null} onValueChange={(next) => typeof next === "string" && onChange(next)} disabled={disabled}
      className={cn("flex min-w-0", orientation === "horizontal" ? "flex-row flex-wrap gap-x-5 gap-y-2" : "flex-col gap-2.5")}>
      {choices.map((choice) => (
        <label key={choice.value} className={cn(toggleLabelClass, choice.description && "items-start")}>
          <Radio.Root value={choice.value}
            className={cn("relative flex size-4 shrink-0 items-center justify-center rounded-full border border-strong bg-background outline-none transition-[background-color,border-color,box-shadow] focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30 data-checked:border-primary data-checked:bg-primary data-disabled:cursor-not-allowed", choice.description && "mt-0.5")}>
            <Radio.Indicator className="size-1.5 rounded-full bg-primary-foreground" />
          </Radio.Root>
          <span className="flex min-w-0 flex-col">
            <span>{choice.label}</span>
            {choice.description && <span className="text-sm text-muted-foreground">{choice.description}</span>}
          </span>
        </label>
      ))}
    </BaseRadioGroup>
  );
}
