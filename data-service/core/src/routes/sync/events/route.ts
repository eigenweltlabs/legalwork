import { subscribeToSyncPokes, type PokeKind } from "../../../sync/events.ts";
import { firmDataServedHere, withTenantRequest, resolveIntakeCaller } from "../../../host/index.ts";
import { enforceIntakeRateLimit, intakeErrorResponse } from "../../../http/errors.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Pokes close together go as one: a burst of uploads wakes a machine once. */
const COALESCE_MS = 250;
/** Keeps proxies from closing a quiet stream. */
const PING_MS = 25_000;
/**
 * A stream ends before the token it was opened with does, and before Cloud
 * Run's request timeout: the machine connects again, with a fresh token, and
 * membership is checked again.
 */
const STREAM_MS = 14 * 60_000;
/**
 * Each stream ends up to this much earlier, at random: machines that connected
 * together (after a restart here) would otherwise all come back in the same
 * second, every quarter of an hour.
 */
const STREAM_SPREAD_MS = 2 * 60_000;
/**
 * How often a stream checks that the firm's data is still served here. Once
 * the firm moves, or its data service is disconnected, the stream ends: the
 * machine connects again wherever the data is then, and the first poke there
 * (resync) catches up on what it holds. An open stream would otherwise keep
 * the machine waiting for pokes that never come.
 */
const PLACEMENT_CHECK_MS = 10_000;

/**
 * Server-sent events for a LegalWork machine: `data: {"projects":true}` when
 * a project of the caller's firm changed, `{"wikis":true}` for wikis,
 * `{"tasks":true}` for tasks,
 * `{"policy":true}` for the firm's policy (GET /api/desktop/policy),
 * `{"models":true}`, `{"entitlements":true}`, `{"settings":true}` and
 * `{"storage":true}` for those parts of the desktop state (the platform's
 * GET /api/desktop/state; old desktops ignore kinds they do not know),
 * `{"resync":true}` first, once pokes are sure to come, and whenever some may
 * have been missed. With `backOffice`, `backOfficeContainers` names the Back
 * Office containers that changed, when known (`core`, any other as the first 16
 * hex digits of the SHA-256 of its name): a protocol 2 computer pulls those it
 * holds; older ones ignore it. A poke only says to pull; what changed, and whether the
 * caller may see it, the pull tells.
 */
async function GETWithDatabase(req: Request) {
  try {
    const caller = await resolveIntakeCaller(req);
    enforceIntakeRateLimit(`${caller.orgId}:${caller.userId}`, "read");
    const encoder = new TextEncoder();
    let stop: (closed?: boolean) => void = () => {};
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        let open = true;
        let pending = new Set<PokeKind>();
        // The Back Office containers named; null: any.
        let named: Set<string> | null = new Set();
        let flush: ReturnType<typeof setTimeout> | null = null;
        const write = (text: string) => {
          if (open) controller.enqueue(encoder.encode(text));
        };
        const unsubscribe = subscribeToSyncPokes(caller.orgId, (kind, containers) => {
          pending.add(kind);
          if (kind === "backOffice") named = containers && named ? new Set([...named, ...containers]) : null;
          flush ??= setTimeout(() => {
            flush = null;
            const poke: { [kind: string]: boolean | string[] } = Object.fromEntries([...pending].map((each) => [each, true]));
            if (pending.has("backOffice") && named) poke.backOfficeContainers = [...named];
            write(`data: ${JSON.stringify(poke)}\n\n`);
            pending = new Set();
            named = new Set();
          }, COALESCE_MS);
        });
        const ping = setInterval(() => write(": ping\n\n"), PING_MS);
        const placement = setInterval(() => {
          void firmDataServedHere(caller.orgId).then((here) => { if (!here) stop(); }, () => undefined);
        }, PLACEMENT_CHECK_MS);
        const end = setTimeout(() => stop(), STREAM_MS - Math.random() * STREAM_SPREAD_MS);
        stop = (closed = false) => {
          if (!open) return;
          open = false;
          unsubscribe();
          clearInterval(ping);
          clearInterval(placement);
          clearTimeout(end);
          if (flush) clearTimeout(flush);
          // A stream the machine cancelled is closed already.
          if (!closed) controller.close();
        };
        req.signal.addEventListener("abort", () => stop());
        write("retry: 5000\n\n");
      },
      cancel() {
        stop(true);
      },
    });
    return new Response(stream, {
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      },
    });
  } catch (err) {
    return intakeErrorResponse(err);
  }
}

export const GET = withTenantRequest(GETWithDatabase, "member");
