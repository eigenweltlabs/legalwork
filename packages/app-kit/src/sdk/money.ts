import type { Money } from "../types";

// Back Office money (packages/types/src/back-office-money.ts), without zod.
// `amountMinor` counts 100 units per whole amount in every currency; a
// currency with more decimals carries its full value in `exactAmount`.
// money.test.ts compares these with the functions Back Office itself uses.

const BASE_SCALE = 100;
const EXACT_SCALES = [1, 10, 100, 1000, 10000];

type ExactMoney = Money & { exactAmount?: { amountMinor: number; minorUnitScale: number } };

function exactOf(value: Money): ExactMoney["exactAmount"] {
  const exact: unknown = "exactAmount" in value ? value.exactAmount : undefined;
  if (typeof exact !== "object" || exact === null || !("amountMinor" in exact) || !("minorUnitScale" in exact)) return undefined;
  const { amountMinor, minorUnitScale } = exact;
  return typeof amountMinor === "number" && typeof minorUnitScale === "number" ? { amountMinor, minorUnitScale } : undefined;
}

function currencyScale(currency: string): number {
  return 10 ** (new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions().maximumFractionDigits ?? 2);
}

/** A currency value from an amount in major units. */
export function money(amount: number, currency = "EUR"): Money {
  const code = currency.toUpperCase();
  const scale = Math.max(BASE_SCALE, currencyScale(code));
  const minor = Math.round(amount * scale);
  if (scale === BASE_SCALE) return { amountMinor: minor, currency: code };
  if (!Number.isSafeInteger(minor) || !EXACT_SCALES.includes(scale)) throw new RangeError(`${amount} is not an amount of ${code}.`);
  const step = scale / BASE_SCALE;
  const rounded = Math.round(minor / step);
  const value: ExactMoney = minor % step === 0
    ? { amountMinor: rounded, currency: code }
    : { amountMinor: rounded, currency: code, exactAmount: { amountMinor: minor, minorUnitScale: scale } };
  return value;
}

/** The amount in major units; 0 for no value. */
export function moneyAmount(value: Money | null | undefined): number {
  if (!value) return 0;
  const exact = exactOf(value);
  return exact ? exact.amountMinor / exact.minorUnitScale : value.amountMinor / BASE_SCALE;
}

export function isMoney(value: unknown): value is Money {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    && "amountMinor" in value && typeof value.amountMinor === "number"
    && "currency" in value && typeof value.currency === "string";
}

/** How many decimals the currency is written with (2 for EUR, 0 for JPY, 3 for KWD). */
export function currencyDigits(currency: string): number {
  try {
    return new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions().maximumFractionDigits ?? 2;
  } catch {
    return 2;
  }
}

export function formatMoneyIn(locale: string, value: Money | null | undefined): string {
  if (!value) return "";
  const amount = moneyAmount(value);
  try {
    return new Intl.NumberFormat(locale, { style: "currency", currency: value.currency }).format(amount);
  } catch {
    return `${amount} ${value.currency}`;
  }
}
