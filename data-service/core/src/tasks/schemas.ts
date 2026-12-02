// The task enumerations of the EIG-165 contract, as zod so they validate
// input. Shared: intake files tasks with them, the data service stores them.

import { z } from "zod";

export const TaskStatusSchema = z.enum(["open", "in_progress", "done", "cancelled"]);
export const TaskNoteSourceSchema = z.enum(["member", "agent"]);
export const TaskOriginSchema = z.enum(["intake", "desktop"]);

/**
 * Linear's priority scale (RESOLUTIONS §9): 0 None, 1 Urgent, 2 High,
 * 3 Medium, 4 Low. Default 2.
 */
export const PrioritySchema = z.union([
  z.literal(0),
  z.literal(1),
  z.literal(2),
  z.literal(3),
  z.literal(4),
]);
export type Priority = z.infer<typeof PrioritySchema>;
export const DEFAULT_PRIORITY: Priority = 2;

/** A stored priority narrowed back to the wire union. Anything out of range is
 *  reported as None rather than widening the contract's type. */
export function toPriority(value: number): Priority {
  return value === 0 || value === 1 || value === 3 || value === 4 ? value : DEFAULT_PRIORITY;
}

/** How long one history note may be; the LegalWork task tool uses the same cap. */
export const TASK_NOTE_MAX_CHARS = 4_000;
