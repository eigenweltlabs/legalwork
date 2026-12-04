import { foldText } from "../sdk/query";
import { isMoney, money } from "../sdk/money";
import type { Link, Money } from "../types";
import { type AgentChoice, AgentValueError } from "./registry";

// What the assistant may hand a control, turned into what the control holds.
// Each function takes the plain value of a tool call and either returns the
// control's value or says, in one sentence, what the control takes.

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const show = (value: unknown) => JSON.stringify(value) ?? String(value);
const empty = (value: unknown) => value === null || value === undefined || value === "";

export function asText(value: unknown): string {
  if (empty(value)) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  throw new AgentValueError(`Takes text, not ${show(value)}.`);
}

export function asNumber(value: unknown): number | null {
  if (empty(value)) return null;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && /^\s*[-+]?(\d+\.?\d*|\.\d+)\s*$/.test(value)) return Number(value);
  throw new AgentValueError(`Takes a number such as 12 or 12.5, not ${show(value)}.`);
}

export function asBoolean(value: unknown): boolean {
  if (typeof value === "boolean") return value;
  if (value === "true" || value === "yes") return true;
  if (value === "false" || value === "no") return false;
  throw new AgentValueError(`Takes true or false, not ${show(value)}.`);
}

/** A calendar date, YYYY-MM-DD. */
export function asDate(value: unknown): string | null {
  if (empty(value)) return null;
  const match = typeof value === "string" ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim()) : null;
  if (match) {
    const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
    const date = new Date(Date.UTC(year, month - 1, day));
    if (date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day) return `${match[1]}-${match[2]}-${match[3]}`;
  }
  throw new AgentValueError(`Takes a date as YYYY-MM-DD, for example 2026-03-31, not ${show(value)}.`);
}

/** A moment, as an ISO date-time. Without a time zone it is the user's own clock. */
export function asDateTime(value: unknown): string | null {
  if (empty(value)) return null;
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(value.trim())) {
    const date = new Date(value.trim().replace(" ", "T"));
    if (Number.isFinite(date.getTime())) return date.toISOString();
  }
  throw new AgentValueError(`Takes a date and time such as 2026-03-31T14:30, not ${show(value)}.`);
}

/** An amount: a number in the control's currency, or { amount, currency }. */
export function asMoney(value: unknown, currency: string): Money | null {
  if (empty(value)) return null;
  if (isMoney(value)) return value;
  const amount = isRecord(value) ? value.amount : value;
  const code = isRecord(value) && typeof value.currency === "string" && value.currency ? value.currency.toUpperCase() : currency;
  let parsed: number | null = null;
  try {
    parsed = asNumber(amount);
  } catch {
    parsed = null;
  }
  if (parsed === null) throw new AgentValueError(`Takes an amount such as 1250.5, or {"amount": 1250.5, "currency": "EUR"}, not ${show(value)}.`);
  try {
    return money(parsed, code);
  } catch (error) {
    throw new AgentValueError(error instanceof Error ? error.message : `${show(value)} is not an amount in ${code}.`);
  }
}

const quoted = (choices: readonly AgentChoice[]) => choices.map((choice) => show(choice.label)).join(", ");

/**
 * The one choice a text names: by its value, by its label, or as the only
 * choice whose label holds the text. Never a guess between several.
 */
export function pickChoice(value: unknown, options: readonly AgentChoice[], search?: (text: string) => readonly AgentChoice[]): AgentChoice {
  if (typeof value !== "string" && typeof value !== "number") throw new AgentValueError(`Takes the name of one choice, not ${show(value)}.`);
  const text = String(value).trim();
  const exact = options.find((option) => option.value === text);
  if (exact) return exact;
  const wanted = foldText(text);
  const named = options.filter((option) => foldText(option.label) === wanted);
  if (named.length === 1 && named[0]) return named[0];
  if (named.length > 1) throw new AgentValueError(`${named.length} choices are called ${show(text)}. Give the value of one: ${named.map((option) => show(option.value)).join(", ")}.`);
  const found = search ? search(text) : options.filter((option) => foldText(option.label).includes(wanted));
  if (found.length === 1 && found[0]) return found[0];
  if (found.length > 1) throw new AgentValueError(`${show(text)} fits several choices: ${quoted(found)}. Give one of them in full.`);
  throw new AgentValueError(options.length
    ? `There is no choice ${show(text)}. The choices are: ${quoted(options)}.`
    : `There is no choice ${show(text)}: nothing can be chosen here yet.`);
}

export function pickChoices(value: unknown, options: readonly AgentChoice[], search?: (text: string) => readonly AgentChoice[]): AgentChoice[] {
  if (empty(value)) return [];
  const items: unknown[] = Array.isArray(value) ? value : [value];
  const picked = items.map((item) => pickChoice(item, options, search));
  return picked.filter((choice, index) => picked.findIndex((other) => other.value === choice.value) === index);
}

export function asTextList(value: unknown): string[] {
  if (empty(value)) return [];
  const items: unknown[] = Array.isArray(value) ? value : [value];
  return items.map((item) => {
    if (typeof item === "string" || typeof item === "number") return String(item);
    throw new AgentValueError(`Takes a list of texts, not ${show(value)}.`);
  });
}

export function asLinks(value: unknown): Link[] {
  if (empty(value)) return [];
  const items: unknown[] = Array.isArray(value) ? value : [value];
  return items.map((item) => {
    if (typeof item === "string") return { label: item, url: item };
    if (isRecord(item) && typeof item.url === "string") return { label: typeof item.label === "string" && item.label ? item.label : item.url, url: item.url };
    throw new AgentValueError(`Takes a list of links such as [{"label": "Register", "url": "https://…"}], not ${show(value)}.`);
  });
}

/** `{ "create": "Name" }`: the assistant asks for a new record of that name. */
export function createRequest(value: unknown): string | null {
  return isRecord(value) && typeof value.create === "string" && value.create.trim() ? value.create.trim() : null;
}
