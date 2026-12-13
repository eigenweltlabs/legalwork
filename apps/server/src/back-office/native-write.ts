import { z } from "zod";
import { ApiError } from "../errors.js";
import { scheduleProjectSync } from "../project-sync.js";
import { announceSyncChange } from "../app-sync-events.js";
import type { ServerConfig } from "../types.js";
import { nativeSources } from "./native-links.js";
import type { BackOfficeActor } from "./schema.js";
import type { BackOfficeStore } from "./store.js";
import { backOfficeDirectoryIdentity } from "./access.js";
import { CalendarPatchSchema } from "../calendar/schema.js";

const scalar = z.union([z.string(), z.array(z.string()), z.null()]);
const mutation = z.object({
  action: z.enum(["create", "edit", "archive", "restore"]),
  id: z.uuid(),
  workspaceId: z.string(),
  directoryId: z.string(),
  userId: z.string(),
  fields: z.record(z.string(), scalar).default({}),
  expected: z.record(z.string(), scalar).default({}),
  reason: z.string().trim().optional(),
});
const calendarFields: Record<string, string> = {
  name: "title",
  description: "description",
  due: "start",
  zone: "timeZone",
  status: "status",
  assignee: "assigneeUserId",
  reminders: "reminders",
};
function patchFor(fields: z.infer<typeof mutation>["fields"], mapping: Record<string, string>) {
  const patch: Record<string, unknown> = {};
  for (const [id, value] of Object.entries(fields)) {
    if (!Object.hasOwn(mapping, id)) throw new ApiError(400, "native_field", "This field is read-only.");
    patch[mapping[id]] =
      id === "reminders"
        ? z.array(z.string().regex(/^\d+$/).transform(Number)).parse(value ?? [])
        : id === "description"
          ? (value ?? "")
          : value;
  }
  return patch;
}
function unchanged(current: object, fields: Record<string, unknown>) {
  return Object.entries(fields).every(
    ([key, value]) => JSON.stringify(Reflect.get(current, key)) === JSON.stringify(value),
  );
}
function checkFields(current: object, next: Record<string, unknown>, expected: Record<string, unknown>) {
  for (const field of Object.keys(next))
    if (Object.hasOwn(expected, field)) {
      const value: unknown = Reflect.get(current, field);
      if (
        JSON.stringify(value) !== JSON.stringify(expected[field]) &&
        JSON.stringify(value) !== JSON.stringify(next[field])
      )
        throw new ApiError(409, "native_field_conflict", "Two edits changed this field.", { field, value });
    }
}
export async function writeNative(
  config: ServerConfig,
  store: BackOfficeStore,
  scope: string,
  actor: BackOfficeActor,
  raw: unknown,
) {
  const input = mutation.parse(raw),
    sources = await nativeSources(config);
  if (
    input.directoryId !== (await backOfficeDirectoryIdentity(config, scope, store)) ||
    input.userId !== actor.userId
  )
    throw new ApiError(409, "native_account", "The account changed.");
  store.requireAccount(scope, actor);
  const unavailable = () => new ApiError(404, "native_missing", "This record is unavailable.");
  if (!sources.calendarProjects.some((w) => w.id === input.workspaceId)) throw unavailable();
  let id = input.id;
  if (input.action === "create") {
    const fields = patchFor(input.fields, calendarFields);
    const status = CalendarPatchSchema.shape.status.parse(fields.status);
    const item = sources.calendars.create(
      input.workspaceId,
      { ...fields, kind: "deadline" },
      undefined,
      undefined,
      input.id,
    );
    if (status && status !== item.status)
      sources.calendars.patch(input.workspaceId, item.id, { status, revision: item.revision });
    id = item.id;
  } else {
    const current = sources.calendars.get(input.workspaceId, id);
    if (current.kind !== "deadline") throw unavailable();
    if (input.action === "edit") {
      const patch = patchFor(input.fields, calendarFields);
      checkFields(current, patch, patchFor(input.expected, calendarFields));
      if (!unchanged(current, patch))
        sources.calendars.patch(
          input.workspaceId,
          id,
          CalendarPatchSchema.parse({ ...patch, revision: current.revision, reason: input.reason }),
        );
    } else sources.calendars.remove(input.workspaceId, id, current.revision, input.action === "restore");
  }
  announceSyncChange(config, "projects");
  scheduleProjectSync(config);
  return { id };
}
