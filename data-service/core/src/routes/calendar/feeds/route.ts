import { createHash, randomBytes } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "../../../db/client.ts";
import { calendarFeeds } from "../../../db/schema.ts";
import { loadVisibleProject, toScope } from "../../../projects/wire.ts";
import { FeedSnapshotSchema, subscriptionCalendar, validateFeedSnapshot } from "../../../calendar/feeds.ts";
import { withTenantRequest, resolveIntakeCaller, placeCalendarFeed } from "../../../host/index.ts";
import { enforceIntakeRateLimit, IntakeError, intakeErrorResponse, intakeJson } from "../../../http/errors.ts";
import { parseOrThrow, readIntakeJson } from "../../../http/request.ts";

export const dynamic = "force-dynamic";
const hashOf = (token: string) => createHash("sha256").update(token).digest("hex");
const TokenSchema = z.string().regex(/^[a-f0-9]{64}$/);
const FeedInput = z.strictObject({ projectId: z.uuid().nullable().default(null), snapshot: FeedSnapshotSchema.optional() });

async function GETWithDatabase(req: Request) {
  try {
    const caller = await resolveIntakeCaller(req);
    enforceIntakeRateLimit(`${caller.orgId}:${caller.userId}`, "read");
    const feeds = await db.select({ id: calendarFeeds.hash, updatedAt: calendarFeeds.updatedAt }).from(calendarFeeds)
      .where(and(eq(calendarFeeds.userId, caller.userId), eq(calendarFeeds.orgId, caller.orgId)));
    return intakeJson({ entitled: caller.plan.entitled, feeds });
  } catch (error) { return intakeErrorResponse(error); }
}

async function validateInput(caller: Awaited<ReturnType<typeof resolveIntakeCaller>>, input: z.infer<typeof FeedInput>) {
  if (!caller.plan.entitled) throw new IntakeError(403, "not_entitled", "Calendar subscriptions require an active subscription.");
  enforceIntakeRateLimit(`${caller.orgId}:${caller.userId}`, "write");
  if (input.projectId) {
    const project = await loadVisibleProject(caller, input.projectId);
    if (!project || !toScope(project.scope).calendar) throw new IntakeError(404, "not_found", "no shared calendar");
  }
  if (input.snapshot) {
    if (input.snapshot.scope === "all" && input.projectId) throw new IntakeError(400, "invalid_request", "An all-projects feed cannot select one project.");
    await validateFeedSnapshot(caller, input.snapshot);
    await subscriptionCalendar(caller, input.projectId, input.snapshot);
  }
}
async function POSTWithDatabase(req: Request) {
  try {
    const caller = await resolveIntakeCaller(req);
    const input = parseOrThrow(FeedInput, await readIntakeJson(req, 8 * 1024 * 1024), "calendar feed");
    await validateInput(caller, input);
    const token = randomBytes(32).toString("hex"), hash = hashOf(token);
    await db.insert(calendarFeeds).values({ hash, userId: caller.userId, orgId: caller.orgId, projectId: input.projectId, snapshot: input.snapshot ?? null });
    const { origin } = await placeCalendarFeed(req, { hash, orgId: caller.orgId });
    return intakeJson({ token, url: `${origin}/api/calendar/feed/${token}` }, 201);
  } catch (error) { return intakeErrorResponse(error); }
}
/**
 * Update a subscription link's calendar. With `restore`, a link this server
 * does not have is made again under the member's token: LegalWork does so for
 * the links its members gave their calendar apps when the firm's data service
 * starts on a new database, so those links keep working. A token stays the
 * member's own; one another member holds is never taken over.
 */
async function PUTWithDatabase(req: Request) {
  try {
    const caller = await resolveIntakeCaller(req);
    const { token, restore, ...input } = parseOrThrow(FeedInput.extend({ token: TokenSchema, restore: z.boolean().optional() }), await readIntakeJson(req, 8 * 1024 * 1024), "calendar feed");
    await validateInput(caller, input);
    const hash = hashOf(token);
    const updated = await db.update(calendarFeeds).set({ projectId: input.projectId, snapshot: input.snapshot ?? null, updatedAt: new Date() })
      .where(and(eq(calendarFeeds.hash, hash), eq(calendarFeeds.userId, caller.userId), eq(calendarFeeds.orgId, caller.orgId))).returning({ id: calendarFeeds.hash });
    if (!updated.length && restore) {
      const restored = await db.insert(calendarFeeds).values({ hash, userId: caller.userId, orgId: caller.orgId, projectId: input.projectId, snapshot: input.snapshot ?? null })
        .onConflictDoNothing({ target: calendarFeeds.hash }).returning({ id: calendarFeeds.hash });
      if (restored.length) {
        await placeCalendarFeed(req, { hash, orgId: caller.orgId });
        return intakeJson({ ok: true, restored: true });
      }
    }
    if (!updated.length) throw new IntakeError(404, "not_found", "Calendar subscription no longer exists.");
    return intakeJson({ ok: true });
  } catch (error) { return intakeErrorResponse(error); }
}
async function DELETEWithDatabase(req: Request) {
  try {
    const caller = await resolveIntakeCaller(req), input = parseOrThrow(z.strictObject({ token: TokenSchema }), await readIntakeJson(req), "calendar feed");
    await db.delete(calendarFeeds).where(and(eq(calendarFeeds.hash, hashOf(input.token)), eq(calendarFeeds.userId, caller.userId), eq(calendarFeeds.orgId, caller.orgId)));
    return intakeJson({ ok: true });
  } catch (error) { return intakeErrorResponse(error); }
}

export const GET = withTenantRequest(GETWithDatabase, "member");
export const POST = withTenantRequest(POSTWithDatabase, "member");
export const PUT = withTenantRequest(PUTWithDatabase, "member");
export const DELETE = withTenantRequest(DELETEWithDatabase, "member");
