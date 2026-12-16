import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { db } from "../../../../db/client.ts";
import { calendarFeeds } from "../../../../db/schema.ts";
import { subscriptionCalendar } from "../../../../calendar/feeds.ts";
import { currentMemberRole, firmIsActive, relocatedFirmDataUrl, withServiceRequest } from "../../../../host/index.ts";
export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff" };
async function GETWithDatabase(_req: Request, { params }: { params: Promise<{ token: string }> }) {
  try {
    const { token } = await params;
    if (!/^[a-f0-9]{64}$/.test(token)) return new Response("Not found", { status: 404, headers });
    const [feed] = await db.select({ feed: calendarFeeds }).from(calendarFeeds)
      .where(eq(calendarFeeds.hash, createHash("sha256").update(token).digest("hex")));
    if (!feed) return new Response("Not found", { status: 404, headers });
    // A firm that moved its data to its own data service took its feeds along;
    // subscriptions made before the move follow it there.
    const elsewhere = await relocatedFirmDataUrl(feed.feed.orgId);
    if (elsewhere) return new Response(null, { status: 307, headers: { ...headers, Location: `${elsewhere}/api/calendar/feed/${token}` } });
    if (!await firmIsActive(feed.feed.orgId)) return new Response("Not found", { status: 404, headers });
    if (!await currentMemberRole(feed.feed.orgId, feed.feed.userId)) {
      return new Response("Not found", { status: 404, headers });
    }
    return new Response(await subscriptionCalendar({ orgId: feed.feed.orgId, userId: feed.feed.userId }, feed.feed.projectId, feed.feed.snapshot),
      { headers: { ...headers, "Content-Type": "text/calendar; charset=utf-8" } });
  } catch {
    // Raw errors can contain the request URL or private calendar data. Never
    // hand them to Next's error logger; retain a useful, credential-free event.
    console.error("[calendar] Subscription download failed");
    return new Response("Calendar temporarily unavailable", { status: 503, headers: { ...headers, "Retry-After": "60" } });
  }
}

export const GET = withServiceRequest(GETWithDatabase, "calendar/feed/[token]/route.ts");
