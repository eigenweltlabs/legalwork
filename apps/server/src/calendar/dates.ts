import { ApiError } from "../errors.js";

export function dayOf(date: Date): string { return date.toISOString().slice(0, 10); }
export function dayDate(day: string): Date {
  const date = new Date(`${day}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(date.getTime()) || dayOf(date) !== day)
    throw new ApiError(400, "invalid_calendar_date", "Use a valid calendar date.");
  return date;
}
// Calendar expansion asks for the same few shifted days for every entry; remember recent answers.
const shiftedDays = new Map<string, string>();
export function addDays(day: string, count: number): string {
  const key = `${day}|${count}`, known = shiftedDays.get(key);
  if (known) return known;
  const date = dayDate(day); date.setUTCDate(date.getUTCDate() + count);
  if (shiftedDays.size >= 5000) shiftedDays.clear();
  shiftedDays.set(key, dayOf(date)); return dayOf(date);
}
export function weekday(day: string): number { return dayDate(day).getUTCDay(); }
// Creating an Intl.DateTimeFormat costs far more than formatting with it, and
// recurring series format every occurrence: keep one formatter per zone.
const wallClocks = new Map<string, Intl.DateTimeFormat | null>();
function wallClock(zone: string): Intl.DateTimeFormat | null {
  let format = wallClocks.get(zone);
  if (format === undefined) {
    try { format = new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }); }
    catch { format = null; }
    // Zone names come from imported calendars: do not let odd input grow the cache without bound.
    if (wallClocks.size >= 1000) wallClocks.clear();
    wallClocks.set(zone, format);
  }
  return format;
}
export function zoneValid(zone: string): boolean { return wallClock(zone) !== null; }
// Expansion converts the same occurrence instants on every request and every claim.
const wallTimes = new Map<string, string>();
function localAt(instant: number, zone: string): string {
  const key = `${zone}|${instant}`, known = wallTimes.get(key);
  if (known !== undefined) return known;
  const value = formatWallTime(instant, zone);
  if (wallTimes.size >= 50000) wallTimes.clear();
  wallTimes.set(key, value); return value;
}
function formatWallTime(instant: number, zone: string): string {
  const format = wallClock(zone);
  if (!format) throw new RangeError(`Invalid time zone specified: ${zone}`);
  let year = "", month = "", day = "", hour = "", minute = "", second = "";
  for (const part of format.formatToParts(instant)) {
    switch (part.type) {
      case "year": year = part.value; break;
      case "month": month = part.value; break;
      case "day": day = part.value; break;
      case "hour": hour = part.value; break;
      case "minute": minute = part.value; break;
      case "second": second = part.value; break;
    }
  }
  return `${year}-${month}-${day}T${hour}:${minute}:${second}`;
}
/** Reject gaps and folds; an explicit ISO offset resolves an ambiguous wall time. */
export function zonedInstant(value: string, zone: string): string {
  if (!zoneValid(zone)) throw new ApiError(400, "invalid_calendar_zone", "Use a valid IANA time zone.");
  if (/Z$|[+-]\d\d:\d\d$/.test(value)) {
    const date = new Date(value);
    if (!Number.isFinite(date.getTime())) throw new ApiError(400, "invalid_calendar_date", "Invalid date and time.");
    return date.toISOString();
  }
  const local = value.length === 10 ? `${value}T00:00:00` : value;
  dayDate(local.slice(0, 10));
  const nominal = Date.parse(`${local}Z`);
  if (!Number.isFinite(nominal)) throw new ApiError(400, "invalid_calendar_date", "Invalid date and time.");
  const candidates = new Set<number>();
  for (const delta of [-86400000, 0, 86400000]) {
    const sample = nominal + delta;
    const offset = Date.parse(`${localAt(sample, zone)}Z`) - sample;
    const candidate = nominal - offset;
    if (localAt(candidate, zone) === local) candidates.add(candidate);
  }
  if (candidates.size !== 1) throw new ApiError(400, "ambiguous_calendar_time", "This local time is missing or ambiguous. Provide a date and time with an explicit UTC offset.");
  return new Date([...candidates][0]).toISOString();
}
export function dayInZone(instant: string, zone: string): string { return localAt(Date.parse(instant), zone).slice(0, 10); }
