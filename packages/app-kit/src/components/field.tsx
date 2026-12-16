import { type ReactNode, createContext, useContext, useId, useMemo } from "react";
import type { Option } from "../types";

type FieldState = { id: string; describedBy: string | undefined; invalid: boolean; required: boolean };
const FieldContext = createContext<FieldState | null>(null);

/**
 * What a control takes from the Field around it: the id its label points at,
 * the text that describes it and whether it is in error. Empty outside a Field.
 */
export function useFieldProps(invalid?: boolean): { id?: string; "aria-describedby"?: string; "aria-invalid"?: true; "aria-required"?: true } {
  const field = useContext(FieldContext);
  return {
    ...(field ? { id: field.id } : {}),
    ...(field?.describedBy ? { "aria-describedby": field.describedBy } : {}),
    ...(invalid || field?.invalid ? { "aria-invalid": true } : {}),
    ...(field?.required ? { "aria-required": true } : {}),
  };
}

/** For the second control of a compound one (a currency next to its amount): the label belongs to the first. */
export function Detached({ children }: { children: ReactNode }) {
  return <FieldContext.Provider value={null}>{children}</FieldContext.Provider>;
}

/** Label, hint and error around one control. */
export function Field({ label, hint, error, required, children }: { label: string; hint?: string; error?: string; required?: boolean; children?: ReactNode }) {
  const id = useId();
  const state = useMemo(
    () => ({ id, describedBy: error ? `${id}-error` : hint ? `${id}-hint` : undefined, invalid: Boolean(error), required: Boolean(required) }),
    [id, error, hint, required],
  );
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <label htmlFor={id} className="flex w-fit max-w-full items-center gap-1 text-sm leading-snug font-medium text-foreground select-none">
        <span className="min-w-0 truncate">{label}</span>
        {required && <span aria-hidden="true" className="text-muted-foreground">*</span>}
      </label>
      <FieldContext.Provider value={state}>{children}</FieldContext.Provider>
      {error
        ? <p id={`${id}-error`} role="alert" className="text-sm leading-normal text-danger-ink">{error}</p>
        : hint ? <p id={`${id}-hint`} className="text-sm leading-normal text-muted-foreground">{hint}</p> : null}
    </div>
  );
}

export function Label({ htmlFor, children }: { htmlFor?: string; children?: ReactNode }) {
  return <label htmlFor={htmlFor} className="flex w-fit items-center gap-2 text-sm leading-snug font-medium text-foreground select-none">{children}</label>;
}

export type Choice = { value: string; label: string; description?: string };

/**
 * Options as the kit works with them: a plain string is its own label. An
 * app's types are not checked when it is registered, so a missing list or
 * label is taken as it comes.
 */
export function toChoices(options: readonly Option[] | null | undefined): Choice[] {
  return (options ?? []).map((option) => (typeof option === "string" ? { value: option, label: option } : { ...option, label: option.label ?? option.value }));
}
