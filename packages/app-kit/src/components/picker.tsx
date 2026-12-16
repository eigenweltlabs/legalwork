import { Autocomplete } from "@base-ui/react/autocomplete";
import { Combobox as BaseCombobox } from "@base-ui/react/combobox";
import { Check, ChevronsUpDown, LoaderCircle, Plus, X } from "lucide-react";
import { type ReactNode, useMemo, useRef, useState } from "react";
import { AgentValueError, useAgentControl } from "../agent/registry";
import { createRequest, pickChoice, pickChoices } from "../agent/values";
import { useStrings } from "../i18n";
import { cn } from "../sdk/format";
import { foldText } from "../sdk/query";
import type { Option } from "../types";
import { type Choice, toChoices, useFieldProps } from "./field";
import { chipClass, fieldActionClass, fieldClass, fieldGroupClass, popupClass, popupEmptyClass, popupItemClass } from "./styles";

// The searchable pickers. One choice and several share the list, the search
// and the offer to create what was typed; the record pickers build on them.

/** The row that offers to create what was typed. No real value contains this character. */
const CREATE = "\u0000create";

/** Choices whose label or description holds every typed word; those starting with the text come first. */
export function matchChoices(choices: readonly Choice[], query: string): Choice[] {
  const words = foldText(query).split(/\s+/).filter(Boolean);
  const first = words[0];
  if (!first) return [...choices];
  const ranked: { choice: Choice; rank: number }[] = [];
  for (const choice of choices) {
    const label = foldText(choice.label), rest = foldText(choice.description ?? "");
    if (!words.every((word) => label.includes(word) || rest.includes(word))) continue;
    ranked.push({ choice, rank: label.startsWith(first) ? 0 : words.every((word) => label.includes(word)) ? 1 : 2 });
  }
  return ranked.sort((left, right) => left.rank - right.rank).map(({ choice }) => choice);
}

type PickerProps = {
  choices: Choice[];
  /** Replaces the search over label and description, for choices that are found by more than they show. */
  search?: (query: string) => Choice[];
  placeholder?: string;
  emptyText?: string;
  disabled?: boolean;
  invalid?: boolean;
  onCreate?: (text: string) => void;
  /** Choices are still being read. */
  loading?: boolean;
  /** Something the user asked for is under way, for example creating a record. */
  busy?: boolean;
  /** The choices are the records of this Back Office object: said to the assistant, which then names a record instead of reading the list. */
  recordsOf?: string;
};

function usePicker({ choices, search, onCreate }: PickerProps, query: string) {
  const typed = query.trim();
  const matches = useMemo(() => (typed ? (search ? search(typed) : matchChoices(choices, typed)) : choices), [typed, search, choices]);
  const wanted = foldText(typed);
  const creatable = onCreate && typed && !choices.some((choice) => foldText(choice.label) === wanted) ? typed : null;
  const byValue = useMemo(() => new Map([...choices, ...matches].map((choice) => [choice.value, choice])), [choices, matches]);
  const shown = useMemo(() => [...matches.map((choice) => choice.value), ...(creatable ? [CREATE] : [])], [matches, creatable]);
  return { creatable, byValue, shown };
}

function ChoiceText({ choice }: { choice: Choice | undefined }) {
  return (
    <span className="flex min-w-0 flex-1 flex-col">
      <span className="truncate">{choice?.label}</span>
      {choice?.description && <span className="truncate text-xs text-muted-foreground">{choice.description}</span>}
    </span>
  );
}

/** One choice from a searchable list. The input shows the chosen label; typing searches. */
export function SinglePicker(props: PickerProps & {
  value: string | null; onChange: (value: string | null) => void; clearable?: boolean;
  /** The label of `value` when it is not among the choices. */
  selectedLabel?: string;
}) {
  const { value, onChange, clearable, selectedLabel, placeholder, emptyText, disabled, invalid, onCreate, loading, busy, choices, search, recordsOf } = props;
  const t = useStrings();
  const field = useFieldProps(invalid);
  // Null while the user is not typing: the input then shows what is chosen.
  const [query, setQuery] = useState<string | null>(null);
  const { creatable, byValue, shown } = usePicker(props, query ?? "");
  const label = value ? byValue.get(value)?.label ?? selectedLabel ?? "" : "";
  const clear = () => {
    onChange(null);
    setQuery(null);
  };
  const agent = useAgentControl({
    kind: recordsOf ? "record" : "choice", value: value ?? null, shown: label, object: recordsOf, options: recordsOf ? undefined : choices,
    creatable: Boolean(onCreate), disabled, busy: Boolean(loading || busy),
    set: (next) => {
      const name = createRequest(next);
      if (name !== null) {
        if (!onCreate) throw new AgentValueError("Nothing can be created from here: choose one of the existing ones.");
        onCreate(name);
      } else if (next !== null && next !== "") onChange(pickChoice(next, choices, search).value);
      else if (clearable) onChange(null);
      else throw new AgentValueError("One has to be chosen.");
      setQuery(null);
    },
  });
  return (
    <Autocomplete.Root items={shown} filter={null} openOnInputClick autoHighlight disabled={disabled} value={query ?? label}
      onOpenChange={(open) => {
        if (open) return;
        // Emptying the text and leaving means "none", where none is allowed.
        if (clearable && value && query !== null && !query.trim()) onChange(null);
        setQuery(null);
      }}
      onValueChange={(next, details) => {
        if (details.reason === "item-press") {
          if (next !== CREATE) onChange(next);
          else if (creatable) onCreate?.(creatable);
          setQuery(null);
        } else if (details.reason === "input-change" || details.reason === "input-clear") setQuery(next);
      }}>
      <div {...agent} className="relative w-full min-w-0">
        <Autocomplete.Input {...field} placeholder={placeholder ?? t.search} onFocus={(event) => event.currentTarget.select()}
          className={cn(fieldClass, "h-9 py-1", clearable && value ? "pe-15" : "pe-9")} />
        <div className="absolute inset-y-0 end-1.5 flex items-center gap-0.5">
          {busy && <LoaderCircle aria-hidden="true" className="size-4 text-muted-foreground motion-safe:animate-spin" />}
          {clearable && value && !disabled && (
            <button type="button" aria-label={t.clear} onClick={clear} className={fieldActionClass}><X aria-hidden="true" /></button>
          )}
          <Autocomplete.Trigger aria-label={placeholder ?? t.choose} className={fieldActionClass}><ChevronsUpDown aria-hidden="true" /></Autocomplete.Trigger>
        </div>
      </div>
      <Autocomplete.Portal>
        <Autocomplete.Positioner align="start" sideOffset={4} className="isolate z-50 outline-none">
          <Autocomplete.Popup className={cn(popupClass, "p-0")}>
            <Autocomplete.Empty className={popupEmptyClass}>{loading ? t.loading : emptyText ?? t.noResults}</Autocomplete.Empty>
            <Autocomplete.List className="p-1 empty:hidden">
              {(item: string) => item === CREATE ? (
                <Autocomplete.Item key={item} value={item} className={popupItemClass}><Plus aria-hidden="true" /><span className="min-w-0 truncate">{t.create(creatable ?? "")}</span></Autocomplete.Item>
              ) : (
                <Autocomplete.Item key={item} value={item} className={cn(popupItemClass, "pe-8")}>
                  <ChoiceText choice={byValue.get(item)} />
                  {item === value && <Check aria-hidden="true" className="absolute end-2" />}
                </Autocomplete.Item>
              )}
            </Autocomplete.List>
          </Autocomplete.Popup>
        </Autocomplete.Positioner>
      </Autocomplete.Portal>
    </Autocomplete.Root>
  );
}

/** Several choices from a searchable list, shown as removable chips. */
export function MultiPicker(props: PickerProps & {
  values: string[]; onChange: (values: string[]) => void;
  /** The text of a chosen value that is not among the choices. */
  labelOf?: (value: string) => string;
  /** What a chip shows, where that is more than the label. */
  renderChip?: (value: string) => ReactNode;
}) {
  const { values, onChange, labelOf, renderChip, choices, search, placeholder, emptyText, disabled, invalid, onCreate, loading, busy, recordsOf } = props;
  const t = useStrings();
  const field = useFieldProps(invalid);
  const anchor = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState("");
  const { creatable, byValue, shown } = usePicker(props, query);
  const selected = useMemo(() => (Array.isArray(values) ? values : []), [values]);
  const all = useMemo(() => [...new Set([...choices.map((choice) => choice.value), ...selected, ...shown, CREATE])], [choices, selected, shown]);
  const label = (item: string) => byValue.get(item)?.label ?? labelOf?.(item) ?? item;
  const agent = useAgentControl({
    kind: recordsOf ? "records" : "choices", value: selected, shown: selected.map(label).join(", "), object: recordsOf, options: recordsOf ? undefined : choices,
    creatable: Boolean(onCreate), disabled, busy: Boolean(loading || busy),
    set: (next) => {
      const name = createRequest(next);
      if (name === null) onChange(pickChoices(next, choices, search).map((choice) => choice.value));
      else if (onCreate) onCreate(name);
      else throw new AgentValueError("Nothing can be created from here: choose from the existing ones.");
      setQuery("");
    },
  });
  return (
    <BaseCombobox.Root multiple items={all} filteredItems={shown} filter={null} value={selected} inputValue={query} disabled={disabled}
      onInputValueChange={(next) => setQuery(next)}
      onValueChange={(next: string[]) => {
        if (!next.includes(CREATE)) onChange(next);
        else if (creatable) {
          onCreate?.(creatable);
          setQuery("");
        }
      }}
      // Picking several from one search: the list stays open until the user leaves it.
      onOpenChange={(open, details) => {
        if (!open && details.reason === "item-press") details.cancel();
      }}>
      <div ref={anchor} {...agent} className={cn(fieldGroupClass, "flex min-h-9 cursor-text items-center gap-1 py-1 ps-1.5 pe-2")}>
        <BaseCombobox.Chips className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
          {selected.map((item) => (
            <BaseCombobox.Chip key={item} aria-label={label(item)} className={chipClass}>
              <span className="min-w-0 truncate">{renderChip ? renderChip(item) : label(item)}</span>
              <BaseCombobox.ChipRemove aria-label={t.remove(label(item))} className={cn(fieldActionClass, "size-5")}><X aria-hidden="true" /></BaseCombobox.ChipRemove>
            </BaseCombobox.Chip>
          ))}
          <BaseCombobox.Input {...field} placeholder={selected.length ? undefined : placeholder ?? t.search}
            className="h-6 min-w-16 flex-1 bg-transparent px-1.5 text-sm outline-none placeholder:text-placeholder" />
        </BaseCombobox.Chips>
        {busy && <LoaderCircle aria-hidden="true" className="size-4 shrink-0 text-muted-foreground motion-safe:animate-spin" />}
      </div>
      <BaseCombobox.Portal>
        <BaseCombobox.Positioner anchor={anchor} align="start" sideOffset={4} className="isolate z-50 outline-none">
          <BaseCombobox.Popup className={cn(popupClass, "p-0")}>
            <BaseCombobox.Empty className={popupEmptyClass}>{loading ? t.loading : emptyText ?? t.noResults}</BaseCombobox.Empty>
            <BaseCombobox.List className="p-1 empty:hidden">
              {(item: string) => item === CREATE ? (
                <BaseCombobox.Item key={item} value={item} className={popupItemClass}><Plus aria-hidden="true" /><span className="min-w-0 truncate">{t.create(creatable ?? "")}</span></BaseCombobox.Item>
              ) : (
                <BaseCombobox.Item key={item} value={item} className={cn(popupItemClass, "pe-8")}>
                  <ChoiceText choice={byValue.get(item) ?? { value: item, label: label(item) }} />
                  <BaseCombobox.ItemIndicator className="absolute end-2 flex items-center"><Check aria-hidden="true" /></BaseCombobox.ItemIndicator>
                </BaseCombobox.Item>
              )}
            </BaseCombobox.List>
          </BaseCombobox.Popup>
        </BaseCombobox.Positioner>
      </BaseCombobox.Portal>
    </BaseCombobox.Root>
  );
}

/** A dropdown with a search field, for longer lists. */
export function Combobox({ value, onChange, options, placeholder, emptyText, clearable, disabled, invalid, onCreate }: {
  value: string | null; onChange: (value: string | null) => void; options: Option[]; placeholder?: string; emptyText?: string;
  clearable?: boolean; disabled?: boolean; invalid?: boolean; onCreate?: (text: string) => void;
}) {
  const choices = useMemo(() => toChoices(options), [options]);
  return (
    <SinglePicker value={value} onChange={onChange} choices={choices} selectedLabel={value ?? undefined} placeholder={placeholder}
      emptyText={emptyText} clearable={clearable} disabled={disabled} invalid={invalid} onCreate={onCreate} />
  );
}

/** Several choices from a searchable list, shown as removable chips. */
export function MultiSelect({ values, onChange, options, placeholder, emptyText, disabled, invalid, onCreate }: {
  values: string[]; onChange: (values: string[]) => void; options: Option[]; placeholder?: string; emptyText?: string;
  disabled?: boolean; invalid?: boolean; onCreate?: (text: string) => void;
}) {
  const choices = useMemo(() => toChoices(options), [options]);
  return (
    <MultiPicker values={values} onChange={onChange} choices={choices} placeholder={placeholder} emptyText={emptyText}
      disabled={disabled} invalid={invalid} onCreate={onCreate} />
  );
}
