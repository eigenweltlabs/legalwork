import { test } from "node:test";
import assert from "node:assert/strict";

import { listenServerSyncEvents, sseParser } from "./server-sync-events.mjs";

test("sse parser hands on each event's data and skips comments", () => {
  const events = [];
  const feed = sseParser((value) => events.push(value));
  feed(": ping\n\ndata: {\"resync\":true}\n");
  feed("\ndata: {\"stopwatch\":true,\"rev\":3}\n\n");
  assert.deepEqual(events, [{ resync: true }, { stopwatch: true, rev: 3 }]);
});

test("the main process hears the server's announcements and reconnects after the stream ends", async () => {
  const encoder = new TextEncoder();
  let connections = 0;
  const fetch = async (url, init) => {
    connections++;
    assert.equal(url, "http://127.0.0.1:1/sync/events");
    assert.equal(init.headers.Authorization, "Bearer client");
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ resync: true, connection: String(connections) })}\n\n`));
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ stopwatch: true })}\n\n`));
        if (connections === 1) controller.close();
      },
    });
    return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
  };
  const pokes = [], live = [];
  const stop = listenServerSyncEvents(async () => ({ running: true, baseUrl: "http://127.0.0.1:1", clientToken: "client" }), (poke) => pokes.push(poke), {
    fetch, onLive: (value) => live.push(value), sleep: () => Promise.resolve(),
  });
  await new Promise((resolve) => setTimeout(resolve, 30));
  stop();
  assert.equal(connections, 2);
  assert.deepEqual(pokes.filter((poke) => poke.stopwatch).length, 2);
  assert.deepEqual(live.slice(0, 3), [true, false, true]);
});
