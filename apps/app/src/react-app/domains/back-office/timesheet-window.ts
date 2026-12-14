import { TimesheetWindowSchema, type TimesheetState, type TimesheetWindow } from "@legalwork/types/timesheet";
import type { CaptureProposal } from "@legalwork/types/time-capture";

const digests = (proposal: CaptureProposal) => [proposal.digest, ...proposal.versions ?? []].filter(digest => /^[a-f\d]{64}$/.test(digest));

/**
 * The bookings a daily view checks beyond its period: its proposals (by request id and digest), its drafts and
 * the bookings just made. Null: nothing to check; undefined: too many to name, so the whole timesheet.
 */
export function bookingsWindow(proposals: readonly CaptureProposal[], ids: readonly string[]): TimesheetWindow | null | undefined {
  const groupIds = [...new Set([...proposals.map(proposal => proposal.key), ...ids])].sort();
  const proposalDigests = [...new Set(proposals.flatMap(digests))].sort();
  if (!groupIds.length && !proposalDigests.length) return null;
  return TimesheetWindowSchema.safeParse({ groupIds: groupIds.length ? groupIds : undefined,
    proposalDigests: proposalDigests.length ? proposalDigests : undefined }).data;
}

/** The window with a booking just made; undefined: the whole timesheet. */
export function withBooking(window: TimesheetWindow | undefined, groupId: string) {
  return window && TimesheetWindowSchema.safeParse({ ...window, groupIds: [...new Set([...window.groupIds ?? [], groupId])].sort() }).data;
}

/** Whether a read of these bookings answers for a proposal (undefined: the whole timesheet did). */
export function bookingsCover(window: TimesheetWindow | undefined, proposal: CaptureProposal) {
  return !window || (Boolean(window.groupIds?.includes(proposal.key)) &&
    digests(proposal).every(digest => window.proposalDigests?.includes(digest)));
}

/** A period's timesheet with the entries of its bookings beyond the period. */
export function withBookings(state: TimesheetState, bookings?: TimesheetState): TimesheetState {
  if (!bookings) return state;
  const entries = new Set(state.entries.map(entry => entry.id)), adjustments = new Set(state.adjustments?.map(adjustment => adjustment.id));
  return { ...state, entries: [...state.entries, ...bookings.entries.filter(entry => !entries.has(entry.id))],
    adjustments: [...state.adjustments ?? [], ...bookings.adjustments?.filter(adjustment => !adjustments.has(adjustment.id)) ?? []] };
}

/** Keep the last answer while another one of the same reads loads, never one of another account. */
export const keepWithin = (prefix: readonly unknown[]) =>
  <T,>(previous: T | undefined, query?: { queryKey: readonly unknown[] }) =>
    query && JSON.stringify(query.queryKey.slice(0, prefix.length)) === JSON.stringify(prefix) ? previous : undefined;
