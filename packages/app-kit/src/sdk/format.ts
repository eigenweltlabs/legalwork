import { clsx } from "clsx";
import { twMerge } from "tailwind-merge";
import type { AppRecord, Money } from "../types";
import { appLocale } from "./context";
import { formatMoneyIn } from "./money";

export type DateStyle = "date" | "datetime" | "relative";

const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;
const DAY: Intl.DateTimeFormatOptions = { day: "numeric", month: "short", year: "numeric" };
const MINUTE = 60, HOUR = 3600, DAY_SECONDS = 86400;

/** A date field's `YYYY-MM-DD` is a calendar day here, wherever the user is; a datetime field's ISO string is an instant. */
export function parseDateValue(value: string): { date: Date; dateOnly: boolean } | null {
  const day = DATE_ONLY.exec(value);
  if (day) {
    const date = new Date(Number(day[1]), Number(day[2]) - 1, Number(day[3]));
    return Number.isFinite(date.getTime()) ? { date, dateOnly: true } : null;
  }
  const time = Date.parse(value);
  return Number.isFinite(time) ? { date: new Date(time), dateOnly: false } : null;
}

function startOfDay(date: Date): number {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

function relative(locale: string, date: Date, dateOnly: boolean, now: Date): string {
  const format = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
  const days = Math.round((startOfDay(date) - startOfDay(now)) / (DAY_SECONDS * 1000));
  const seconds = Math.round((date.getTime() - now.getTime()) / 1000);
  const distance = Math.abs(seconds);
  if (!dateOnly && distance < MINUTE) return format.format(0, "second");
  if (!dateOnly && distance < HOUR) return format.format(Math.trunc(seconds / MINUTE), "minute");
  if (!dateOnly && distance < DAY_SECONDS) return format.format(Math.trunc(seconds / HOUR), "hour");
  if (Math.abs(days) < 30) return format.format(days, "day");
  if (Math.abs(days) < 365) return format.format(Math.trunc(days / 30), "month");
  return format.format(Math.trunc(days / 365), "year");
}

export function formatDateIn(locale: string, value: string | null | undefined, style: DateStyle = "date", now = new Date()): string {
  if (!value) return "";
  const parsed = parseDateValue(value);
  if (!parsed) return value;
  if (style === "relative") return relative(locale, parsed.date, parsed.dateOnly, now);
  return new Intl.DateTimeFormat(locale, style === "datetime" && !parsed.dateOnly ? { ...DAY, hour: "2-digit", minute: "2-digit" } : DAY).format(parsed.date);
}

/** A date (YYYY-MM-DD) or date-time (ISO) field value in the app's locale. */
export function formatDate(value: string | null | undefined, style: DateStyle = "date"): string {
  return formatDateIn(appLocale(), value, style);
}

/** The amount in the app's locale; an empty string for no value. */
export function formatMoney(value: Money | null | undefined): string {
  return formatMoneyIn(appLocale(), value);
}

export function recordName(record: AppRecord | null | undefined): string {
  const name = record?.values.name;
  return typeof name === "string" ? name : "";
}

export function cn(...classes: (string | false | null | undefined)[]): string {
  return twMerge(clsx(classes));
}
