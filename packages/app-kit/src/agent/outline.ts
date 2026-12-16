import { moneyAmount, isMoney } from "../sdk/money";
import { foldText } from "../sdk/query";
import { AGENT_CONTROL_ATTRIBUTE, type AgentChoice, type AgentControl, AgentValueError, agentControl } from "./registry";
import { asBoolean, asText, pickChoice, pickChoices } from "./values";

// The app as the assistant reads it: one line per thing that matters, in the
// order of the document. Headings, text, messages, every field with what it
// takes and what it holds, every button, tables row by row. A field or button
// carries a reference ([f3], [b2]) that stays the same while it is on screen.
//
// The kit's controls describe themselves (registry.tsx). What an app builds
// from plain elements is read from the document: its inputs, selects, buttons,
// links, and anything that shows a pointer to be clicked.

export type FieldTarget = {
  ref: string;
  label: string;
  /** The heading it stands under, to tell apart fields of one name. */
  section: string;
  /** The control as it is now; null once it has left the document. */
  read: () => AgentControl | null;
};

export type ButtonTarget = {
  ref: string;
  name: string;
  section: string;
  element: HTMLElement;
  disabled: boolean;
  /** A question the app puts to the member (ui.confirm): the assistant does not answer it. */
  memberOnly: boolean;
};

export type Outline = { text: string; fields: FieldTarget[]; buttons: ButtonTarget[]; alerts: string[] };

/** On the buttons of a question only the member answers. */
export const MEMBER_ONLY_ATTRIBUTE = "data-lw-member-only";

const SKIPPED = new Set(["script", "style", "template", "noscript", "svg", "head", "meta", "link", "title", "datalist", "option", "optgroup"]);
const TEXT_INPUTS = new Set(["text", "email", "url", "tel", "search", "password", "date", "datetime-local", "time", "month", "week", "color"]);
const NATIVE = "input, textarea, select, [contenteditable]:not([contenteditable='false'])";
const LABELLED = "input, textarea, select, [role='combobox'], [role='checkbox'], [role='switch'], [role='radiogroup'], [role='spinbutton'], [role='textbox']";
const ROLE_BUTTONS = new Set(["button", "tab", "menuitem", "menuitemcheckbox", "menuitemradio", "option", "switch", "checkbox", "radio", "link", "treeitem"]);

const squeeze = (text: string) => text.replace(/\s+/g, " ").trim();
const quote = (text: string) => JSON.stringify(text);

// --- References -------------------------------------------------------------------------------

const references = new WeakMap<Element, string>();
const counters = { n: 1, b: 1 };

function reference(element: Element, prefix: "n" | "b"): string {
  const known = references.get(element);
  if (known) return known;
  const made = `${prefix}${counters[prefix]++}`;
  references.set(element, made);
  return made;
}

// --- Text of an element -----------------------------------------------------------------------

/** What an element says to a reader, without what is hidden from one and without `except`. */
export function visibleText(element: Element, except?: Element): string {
  const parts: string[] = [];
  const read = (node: Node) => {
    if (node.nodeType === 3) parts.push(node.nodeValue ?? "");
    if (!(node instanceof Element) || node === except) return;
    if (SKIPPED.has(node.localName) || node.hasAttribute("hidden") || node.getAttribute("aria-hidden") === "true") return;
    for (const child of node.childNodes) read(child);
  };
  for (const child of element.childNodes) read(child);
  return squeeze(parts.join(" "));
}

function textOfIds(ids: string | null): string {
  if (!ids) return "";
  return squeeze(ids.split(/\s+/).map((id) => {
    const target = id ? document.getElementById(id) : null;
    return target ? visibleText(target) : "";
  }).join(" "));
}

const escapeId = (id: string) => (typeof CSS !== "undefined" && CSS.escape ? CSS.escape(id) : id.replace(/["\\]/g, "\\$&"));

function labelFor(id: string): string {
  if (!id) return "";
  const label = document.querySelector(`label[for="${escapeId(id)}"]`);
  return label ? visibleText(label) : "";
}

/** The parts of a control that carry its name and its state: the element itself and the inputs inside it. */
function carriers(element: Element): Element[] {
  return [element, ...element.querySelectorAll(LABELLED)];
}

/** A field's name: what its label says, however the app attached one. */
function fieldLabel(element: Element, own: string | undefined): string {
  if (own) return squeeze(own);
  for (const part of [element, ...element.querySelectorAll("[id]")]) {
    const text = labelFor(part.id);
    if (text) return text;
  }
  for (const part of carriers(element)) {
    const text = textOfIds(part.getAttribute("aria-labelledby")) || squeeze(part.getAttribute("aria-label") ?? "");
    if (text) return text;
  }
  const wrapping = element.closest("label");
  if (wrapping) {
    const text = visibleText(wrapping, element);
    if (text) return text;
  }
  for (const part of carriers(element)) {
    const text = squeeze(part.getAttribute("placeholder") ?? "") || squeeze(part.getAttribute("title") ?? "");
    if (text) return text;
  }
  return squeeze(element.getAttribute("name") ?? "");
}

type Facts = { required: boolean; invalid: boolean; note: string };

function fieldFacts(element: Element): Facts {
  const parts = carriers(element);
  return {
    required: parts.some((part) => part.getAttribute("aria-required") === "true" || part.hasAttribute("required")),
    invalid: parts.some((part) => part.getAttribute("aria-invalid") === "true"),
    note: squeeze(parts.map((part) => textOfIds(part.getAttribute("aria-describedby"))).filter(Boolean).join(" ")),
  };
}

// --- Controls an app built from plain elements ------------------------------------------------

/** Sets a value the way typing does, so the app's own handlers hear it. */
function typeInto(element: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const prototype = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
  if (setter) setter.call(element, value);
  else element.value = value;
  element.dispatchEvent(new Event("input", { bubbles: true }));
  element.dispatchEvent(new Event("change", { bubbles: true }));
}

const TEXT_FORMATS: Record<string, [RegExp, string]> = {
  date: [/^\d{4}-\d{2}-\d{2}$/, "a date as YYYY-MM-DD"],
  "datetime-local": [/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/, "a date and time as YYYY-MM-DDTHH:MM"],
  time: [/^\d{2}:\d{2}(:\d{2})?$/, "a time as HH:MM"],
  month: [/^\d{4}-\d{2}$/, "a month as YYYY-MM"],
  week: [/^\d{4}-W\d{2}$/, "a week as YYYY-Www"],
  color: [/^#[0-9a-fA-F]{6}$/, "a colour as #rrggbb"],
};

function optionChoices(select: HTMLSelectElement): AgentChoice[] {
  return [...select.options].filter((option) => !option.disabled).map((option) => ({ value: option.value, label: squeeze(option.label || option.text) || option.value }));
}

/** A plain form element as a control; null for what is no field (a button, a hidden input). */
function nativeControl(element: Element): AgentControl | "file" | null {
  if (element instanceof HTMLTextAreaElement)
    return { kind: "text", multiline: true, value: element.value, disabled: element.disabled || element.readOnly, set: (value) => typeInto(element, asText(value)) };
  if (element instanceof HTMLSelectElement) {
    const options = optionChoices(element);
    if (element.multiple)
      return {
        kind: "choices", options, disabled: element.disabled, value: [...element.selectedOptions].map((option) => option.value),
        set: (value) => {
          const wanted = new Set(pickChoices(value, options).map((choice) => choice.value));
          for (const option of element.options) option.selected = wanted.has(option.value);
          element.dispatchEvent(new Event("change", { bubbles: true }));
        },
      };
    return {
      kind: "choice", options, disabled: element.disabled, value: element.value || null,
      set: (value) => {
        const next = value === null || value === "" ? "" : pickChoice(value, options).value;
        if (next === "" && !options.some((option) => option.value === "")) throw new AgentValueError("One of the choices has to be chosen.");
        const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
        if (setter) setter.call(element, next);
        else element.value = next;
        element.dispatchEvent(new Event("change", { bubbles: true }));
      },
    };
  }
  if (element instanceof HTMLInputElement) {
    const type = element.type;
    const disabled = element.disabled || element.readOnly;
    if (type === "hidden" || type === "button" || type === "submit" || type === "reset" || type === "image") return null;
    if (type === "file") return "file";
    if (type === "checkbox" || type === "radio")
      return {
        kind: "boolean", value: element.checked, disabled,
        set: (value) => {
          const wanted = asBoolean(value);
          if (type === "radio" && !wanted) throw new AgentValueError("A radio button is switched off by choosing another one of its group.");
          if (element.checked !== wanted) element.click();
        },
      };
    if (type === "number" || type === "range")
      return {
        kind: "number", value: element.value === "" ? null : Number(element.value), disabled,
        set: (value) => {
          const text = asText(value).trim();
          if (text !== "" && !Number.isFinite(Number(text))) throw new AgentValueError(`Takes a number such as 12 or 12.5, not ${quote(text)}.`);
          typeInto(element, text);
        },
      };
    if (!TEXT_INPUTS.has(type)) return null;
    const format = TEXT_FORMATS[type];
    return {
      kind: "text", value: element.value, secret: type === "password", disabled,
      set: (value) => {
        const text = asText(value);
        if (format && text !== "" && !format[0].test(text)) throw new AgentValueError(`Takes ${format[1]}, not ${quote(text)}.`);
        typeInto(element, text);
      },
    };
  }
  if (element instanceof HTMLElement && element.isContentEditable)
    return {
      kind: "text", multiline: true, value: element.innerText,
      set: (value) => {
        element.textContent = asText(value);
        element.dispatchEvent(new InputEvent("input", { bubbles: true }));
      },
    };
  return null;
}

// --- A field as one line ----------------------------------------------------------------------

const NATIVE_HINTS: Record<string, string> = { date: "date YYYY-MM-DD", "datetime-local": "date and time YYYY-MM-DDTHH:MM", time: "time HH:MM", month: "month YYYY-MM", week: "week YYYY-Www", color: "colour #rrggbb", email: "email", url: "address", tel: "phone" };

function kindText(control: AgentControl, element: Element | null): string {
  const options = (control.options ?? []).map((option) => quote(option.label)).join(" | ");
  switch (control.kind) {
    case "text": {
      const type = element instanceof HTMLInputElement ? element.type : "";
      return control.multiline ? "long text" : NATIVE_HINTS[type] ?? "text";
    }
    case "number": return "number";
    case "money": return `amount in ${control.shown ?? "EUR"}${(control.options?.length ?? 0) > 1 ? `, or {"amount": …, "currency": ${options}}` : ""}`;
    case "date": return "date YYYY-MM-DD";
    case "datetime": return "date and time YYYY-MM-DDTHH:MM";
    case "boolean": return "yes/no";
    case "choice": return `one of: ${options || "(no choices yet)"}`;
    case "choices": return `any of: ${options || "(no choices yet)"}`;
    case "record": return `a record of ${quote(control.object ?? "")}, by its name${control.creatable ? ', or {"create": "name"} for a new one' : ""}`;
    case "records": return `records of ${quote(control.object ?? "")}, as a list of names${control.creatable ? ', or {"create": "name"} to add a new one' : ""}`;
    case "list": return "list of texts";
    case "links": return "list of links {label, url}";
  }
}

/** What a control holds, as the assistant reads it. */
export function valueText(control: AgentControl): string {
  const { value } = control;
  if (control.secret) return value ? "(filled, not shown)" : "(empty)";
  if (value === null || value === undefined || value === "" || (Array.isArray(value) && !value.length)) return "(empty)";
  switch (control.kind) {
    case "boolean": return value === true ? "yes" : "no";
    case "money": {
      if (isMoney(value)) return `${moneyAmount(value)} ${value.currency}`;
      const amount = typeof value === "object" && "amount" in value ? value.amount : value;
      return `${String(amount)} ${control.shown ?? ""}`.trim();
    }
    case "choice": return quote(control.options?.find((option) => option.value === value)?.label ?? control.shown ?? String(value));
    case "choices": return (Array.isArray(value) ? value : [value]).map((item) => quote(control.options?.find((option) => option.value === item)?.label ?? String(item))).join(", ");
    case "record":
    case "records": return quote(control.shown || String(value));
    case "datetime": return control.shown || String(value);
    default: return typeof value === "string" ? quote(value) : JSON.stringify(value) ?? String(value);
  }
}

function fieldLine(ref: string, label: string, control: AgentControl, element: Element | null, facts: Facts): string {
  const states = [facts.required ? "required" : "", control.disabled ? "read-only" : "", control.busy ? "loading" : ""].filter(Boolean);
  const note = facts.note ? ` — ${facts.invalid ? "error" : "note"}: ${facts.note}` : facts.invalid ? " — marked as not valid" : "";
  return `[${ref}] ${label ? quote(label) : "(no label)"}${states.length ? ` (${states.join(", ")})` : ""} · ${kindText(control, element)} = ${valueText(control)}${note}`;
}

// --- Buttons ----------------------------------------------------------------------------------

function buttonKind(element: Element): string | null {
  const tag = element.localName;
  const role = element.getAttribute("role") ?? "";
  if (tag === "button" || tag === "summary") return role === "tab" ? "tab" : "button";
  if (element instanceof HTMLInputElement) {
    const type = element.type;
    return type === "button" || type === "submit" || type === "reset" || type === "image" ? "button" : null;
  }
  if (tag === "a" && element.hasAttribute("href")) return "link";
  if (ROLE_BUTTONS.has(role)) return role === "tab" || role === "link" ? role : "button";
  return null;
}

function buttonName(element: Element): string {
  if (element instanceof HTMLInputElement) return squeeze(element.value || element.getAttribute("aria-label") || element.title || "");
  return squeeze(element.getAttribute("aria-label") ?? "") || textOfIds(element.getAttribute("aria-labelledby")) || visibleText(element)
    || squeeze(element.getAttribute("title") ?? "") || squeeze(element.querySelector("img[alt]")?.getAttribute("alt") ?? "");
}

function buttonStates(element: Element, disabled: boolean): string {
  const states = [
    disabled ? "disabled" : "",
    element.getAttribute("aria-selected") === "true" || element.getAttribute("aria-current") ? "selected" : "",
    element.getAttribute("aria-pressed") === "true" || element.getAttribute("aria-checked") === "true" ? "on" : "",
    element.getAttribute("aria-expanded") === "true" ? "open" : "",
    element.getAttribute("aria-busy") === "true" ? "busy" : "",
  ].filter(Boolean);
  return states.length ? ` (${states.join(", ")})` : "";
}

const isDisabled = (element: Element) => (element instanceof HTMLButtonElement || element instanceof HTMLInputElement ? element.disabled : false)
  || element.getAttribute("aria-disabled") === "true" || element.hasAttribute("data-disabled");

// --- The walk ---------------------------------------------------------------------------------

type Walk = {
  lines: string[];
  buffer: string[];
  indent: number;
  /** Inside a message of the app: its lines are marked. */
  alert: number;
  bullet: boolean;
  /** Text is not collected (inside a label whose text names its control). */
  mute: number;
  /** Inside a table row: fields and buttons become part of the row's line. */
  inline: number;
  section: string;
  described: Set<string>;
  fields: FieldTarget[];
  buttons: ButtonTarget[];
  alerts: string[];
};

function line(walk: Walk, text: string): void {
  walk.lines.push(`${"  ".repeat(walk.indent)}${walk.bullet ? "- " : ""}${text}`);
  walk.bullet = false;
}

function take(walk: Walk): string {
  // Text nodes join as they stand: "of <b>2025</b>." reads "of 2025.".
  const text = squeeze(walk.buffer.join(""));
  walk.buffer = [];
  return text;
}

function flush(walk: Walk): void {
  const text = take(walk);
  if (!text) return;
  if (walk.alert) walk.alerts.push(text);
  line(walk, walk.alert ? `! ${text}` : text);
}

/** A field or button: a line of its own, or a piece of the row it stands in. */
function emit(walk: Walk, text: string): void {
  if (walk.inline) walk.buffer.push(` ${text} `);
  else {
    flush(walk);
    line(walk, text);
  }
}

function isHidden(element: Element, style: CSSStyleDeclaration): boolean {
  return element.hasAttribute("hidden") || element.hasAttribute("inert") || element.getAttribute("aria-hidden") === "true"
    || style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse";
}

function addField(walk: Walk, element: Element, ref: string, read: () => AgentControl | null): void {
  const control = read();
  if (!control) return;
  const label = fieldLabel(element, control.label);
  walk.fields.push({ ref, label, section: walk.section, read });
  emit(walk, fieldLine(ref, label, control, element, fieldFacts(element)));
}

function addButton(walk: Walk, element: HTMLElement, kind: string, name: string): string {
  const ref = reference(element, "b");
  const disabled = isDisabled(element);
  const memberOnly = element.closest(`[${MEMBER_ONLY_ATTRIBUTE}]`) !== null;
  walk.buttons.push({ ref, name, section: walk.section, element, disabled, memberOnly });
  return `[${ref}] ${kind} ${name ? quote(name) : "(no name)"}${buttonStates(element, disabled)}${memberOnly ? " (the member answers this)" : ""}`;
}

const INTERACTIVE = `${NATIVE}, [${AGENT_CONTROL_ATTRIBUTE}], button, a[href], summary, [role='button'], [role='tab'], [role='link']`;

function table(walk: Walk, element: Element): void {
  flush(walk);
  const caption = element.querySelector("caption");
  line(walk, caption ? `table ${quote(visibleText(caption))}` : "table");
  walk.indent++;
  for (const row of element.querySelectorAll("tr")) {
    if (row.closest("table") !== element) continue;
    const style = getComputedStyle(row);
    if (isHidden(row, style)) continue;
    const cells = [...row.children].filter((cell) => cell.localName === "td" || cell.localName === "th");
    walk.inline++;
    const texts = cells.map((cell) => {
      children(walk, cell, style.cursor);
      return take(walk);
    });
    walk.inline--;
    if (!texts.some(Boolean)) continue;
    const heading = cells.every((cell) => cell.localName === "th") || row.parentElement?.localName === "thead";
    const pressable = !heading && row instanceof HTMLElement && (style.cursor === "pointer" || row.tabIndex >= 0);
    const lead = pressable ? `${addButton(walk, row, "row", "")} ` : heading ? "columns: " : "";
    line(walk, `${lead}${texts.join(" | ")}`);
  }
  walk.indent--;
}

function children(walk: Walk, element: Element, cursor: string): void {
  for (const child of element.childNodes) {
    if (child.nodeType === 3) {
      if (!walk.mute) walk.buffer.push(child.nodeValue ?? "");
    } else if (child instanceof Element) visit(walk, child, cursor);
  }
}

function visit(walk: Walk, element: Element, parentCursor: string): void {
  const tag = element.localName;
  if (SKIPPED.has(tag)) return;
  const style = getComputedStyle(element);
  if (isHidden(element, style)) return;
  if (element.id && walk.described.has(element.id)) return;

  const key = element.getAttribute(AGENT_CONTROL_ATTRIBUTE);
  if (key) {
    addField(walk, element, key, () => (element.isConnected ? agentControl(key) : null));
    return;
  }
  if (element.matches(NATIVE)) {
    const native = nativeControl(element);
    if (native === "file") {
      emit(walk, `file field ${quote(fieldLabel(element, undefined))}: only the member can add a file here`);
      return;
    }
    if (native) {
      addField(walk, element, reference(element, "n"), () => {
        const current = element.isConnected ? nativeControl(element) : null;
        return current === "file" ? null : current;
      });
      return;
    }
  }
  if (tag === "label") {
    const target = element instanceof HTMLLabelElement && element.htmlFor ? document.getElementById(element.htmlFor) : null;
    if (target && (target.matches(NATIVE) || target.closest(`[${AGENT_CONTROL_ATTRIBUTE}]`))) return;
    if (element.querySelector(`${NATIVE}, [${AGENT_CONTROL_ATTRIBUTE}]`)) {
      walk.mute++;
      children(walk, element, style.cursor);
      walk.mute--;
      return;
    }
  }

  const kind = buttonKind(element);
  if (kind && element instanceof HTMLElement) {
    emit(walk, addButton(walk, element, kind, buttonName(element)));
    return;
  }

  const role = element.getAttribute("role") ?? "";
  const level = /^h[1-6]$/.test(tag) ? Number(tag.slice(1)) : role === "heading" ? Number(element.getAttribute("aria-level")) || 2 : tag === "legend" ? 3 : 0;
  if (level && !walk.inline) {
    flush(walk);
    const text = visibleText(element);
    if (text) {
      line(walk, `${"#".repeat(level)} ${text}`);
      walk.section = text;
    }
    return;
  }
  if (tag === "table" && !walk.inline) {
    table(walk, element);
    return;
  }
  if (tag === "img") {
    const alt = squeeze(element.getAttribute("alt") ?? "");
    if (alt && !walk.mute) walk.buffer.push(` (image: ${alt}) `);
    return;
  }
  if (tag === "canvas") {
    if (!walk.mute) walk.buffer.push(` (drawing${element.getAttribute("aria-label") ? `: ${squeeze(element.getAttribute("aria-label") ?? "")}` : ""}) `);
    return;
  }
  if (tag === "br") {
    if (walk.inline) walk.buffer.push(" ");
    else flush(walk);
    return;
  }

  // Something that asks to be clicked without being a button: a card, a list entry.
  if (style.cursor === "pointer" && parentCursor !== "pointer" && tag !== "label" && element instanceof HTMLElement && !walk.inline) {
    flush(walk);
    if (!element.querySelector(INTERACTIVE)) {
      line(walk, addButton(walk, element, "button", buttonName(element)));
      return;
    }
    line(walk, `${addButton(walk, element, "clickable", squeeze(element.getAttribute("aria-label") ?? ""))}, holding:`);
    walk.indent++;
    children(walk, element, style.cursor);
    flush(walk);
    walk.indent--;
    return;
  }

  const dialog = role === "dialog" || role === "alertdialog" || (tag === "dialog" && element.hasAttribute("open"));
  if (dialog && !walk.inline) {
    flush(walk);
    const title = textOfIds(element.getAttribute("aria-labelledby")) || squeeze(element.getAttribute("aria-label") ?? "");
    line(walk, `dialog${title ? ` ${quote(title)}` : ""} (in front of everything else):`);
    walk.indent++;
    children(walk, element, style.cursor);
    flush(walk);
    walk.indent--;
    return;
  }

  const boxed = !style.display.startsWith("inline") && style.display !== "contents";
  const block = boxed && !walk.inline;
  const alert = role === "alert" && !walk.inline;
  if (block) flush(walk);
  else if (boxed) walk.buffer.push(" ");
  if (alert) walk.alert++;
  if (tag === "li" && !walk.inline) walk.bullet = true;
  children(walk, element, style.cursor);
  if (block) flush(walk);
  else if (boxed) walk.buffer.push(" ");
  if (alert) walk.alert--;
  if (tag === "li") walk.bullet = false;
}

/** Reads the document as it is now. */
export function scan(root: Element = document.body): Outline {
  const described = new Set<string>();
  for (const element of root.querySelectorAll("[aria-describedby]"))
    for (const id of (element.getAttribute("aria-describedby") ?? "").split(/\s+/)) if (id) described.add(id);
  const walk: Walk = { lines: [], buffer: [], indent: 0, alert: 0, bullet: false, mute: 0, inline: 0, section: "", described, fields: [], buttons: [], alerts: [] };
  children(walk, root, "auto");
  flush(walk);
  return { text: walk.lines.join("\n"), fields: walk.fields, buttons: walk.buttons, alerts: walk.alerts };
}

/** How people compare names: case, accents, a trailing colon or asterisk and extra spaces do not count. */
export const foldName = (text: string) => squeeze(foldText(text).replace(/[\s:*]+$/, ""));
