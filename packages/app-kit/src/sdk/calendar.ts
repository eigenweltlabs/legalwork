import { request } from "../bridge";
import { strings } from "../i18n";
import type { CalendarDeadlineInput, CalendarEntry, CalendarEntryInput, CalendarEntryValues, CalendarRange, DeadlineCalculation, DeadlineInput, DeadlineRule } from "../types";
import { AppError } from "./errors";
import { store } from "./store";
import type { CalendarTarget } from "./wire";
import { given } from "./tasks";
import { uuid } from "./uuid";

/**
 * LegalWork's deadline calculator: the tested rules the Calendar and the
 * assistant use. It calculates and stores nothing; `calendar.addDeadline`
 * enters a calculated deadline.
 */
export const deadlines = {
  rules(): Promise<DeadlineRule[]> {
    return store.deadlineRules.load();
  },
  /** Rejects with AppError "invalid" when a fact is missing or no rule covers the case; `message` says which. */
  async calculate(input: DeadlineInput): Promise<DeadlineCalculation> {
    return (await request("deadlines.calculate", { input: given(input) })).calculation;
  },
};

/** What names the entry a change is made to, as the app last read it. A due task is no calendar entry: it is changed as a task. */
function target(entry: CalendarEntry): CalendarTarget {
  if (entry.kind === "task" || entry.revision === null || entry.projectId === null) throw new AppError("invalid", strings().dueTask);
  return { itemId: entry.itemId, projectId: entry.projectId, revision: entry.revision };
}

/**
 * The member's calendar: the calendars of their projects and the entries that
 * belong to no project. An entry goes to the project of the app's tab unless
 * `projectId` names another (null: no project); on a page of its own it
 * belongs to no project unless `projectId` names one.
 */
export const calendar = {
  list(range: CalendarRange): Promise<CalendarEntry[]> {
    return store.calendar(range).load();
  },
  /** An entry the app gives the date of. */
  async add(entry: CalendarEntryInput): Promise<CalendarEntry> {
    const added = (await request("calendar.add", { id: uuid(), ...given(entry) })).entry;
    store.changed(["calendar"]);
    return added;
  },
  /** A deadline the calculator calculates from `input` and enters with its calculation. */
  async addDeadline(deadline: CalendarDeadlineInput): Promise<CalendarEntry> {
    const added = (await request("calendar.addDeadline", { id: uuid(), ...given({ ...deadline, input: given(deadline.input) }) })).entry;
    store.changed(["calendar"]);
    return added;
  },
  /**
   * Changes the entry the app read: only the fields passed. With `input` the
   * calculator calculates the deadline again. Rejects with AppError "conflict"
   * when the entry was saved since the app read it.
   */
  async update(entry: CalendarEntry, values: CalendarEntryValues): Promise<CalendarEntry> {
    const saved = (await request("calendar.update", { ...target(entry), values: given(values.input ? { ...values, input: given(values.input) } : values) })).entry;
    store.changed(["calendar"]);
    return saved;
  },
  /** The member confirms the entry: it no longer needs review. */
  async confirm(entry: CalendarEntry): Promise<CalendarEntry> {
    const saved = (await request("calendar.confirm", target(entry))).entry;
    store.changed(["calendar"]);
    return saved;
  },
  /** Moves the entry to the Calendar's trash, where the member can restore it. */
  async remove(entry: CalendarEntry): Promise<void> {
    await request("calendar.remove", target(entry));
    store.changed(["calendar"]);
  },
};
