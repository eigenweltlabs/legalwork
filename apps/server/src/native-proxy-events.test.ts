import { describe, expect, test } from "bun:test";
import { OpenCode } from "@opencode/client";

import { scopedNativeEvents } from "./native-proxy-events.js";

/** A fake engine: one SSE stream per GET /api/event (counted), events pushed by the test. */
function fakeEngine() {
  const streams: Array<ReadableStreamDefaultController<Uint8Array>> = [];
  let eventRequests = 0;
  const encoder = new TextEncoder();
  const fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname === "/api/event") {
      eventRequests++;
      const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          streams.push(controller);
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: "server.connected", data: {} })}\n\n`));
          signal?.addEventListener("abort", () => { try { controller.close(); } catch {} }, { once: true });
        },
      });
      return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
    }
    return Response.json({ error: "not found" }, { status: 404 });
  }, { preconnect: globalThis.fetch.preconnect });
  return {
    client: OpenCode.make({ baseUrl: "http://engine.test", fetch }),
    push: (event: unknown) => { for (const stream of streams) stream.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`)); },
    eventRequests: () => eventRequests,
  };
}

async function reader(response: Response) {
  const body = response.body;
  if (!body) throw new Error("no body");
  const stream = body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  void (async () => {
    try { for (let chunk = await stream.read(); !chunk.done; chunk = await stream.read()) text += decoder.decode(chunk.value, { stream: true }); }
    catch { /* cancelled */ }
  })();
  return { text: () => text, cancel: () => stream.cancel() };
}

const settle = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

describe("proxied engine event stream", () => {
  test("windows share one engine subscription, get pings while quiet, and see a project once it becomes visible without a reconnect", async () => {
    const engine = fakeEngine();
    let visibleDirectory = "/projects/a";
    const resets = new Set<() => void>();
    const open = (signal: AbortSignal) => scopedNativeEvents(engine.client, async directory => directory === visibleDirectory, signal,
      reset => { resets.add(reset); return () => { resets.delete(reset); }; }, { events: engine.client, pingMs: 30 });
    const first = new AbortController(), second = new AbortController();
    const one = await reader(open(first.signal));
    const two = await reader(open(second.signal));
    await settle(80);
    expect(engine.eventRequests()).toBe(1);
    // Both windows got the engine's connected event (replayed for the later one) and keep-alive comments.
    for (const stream of [one, two]) {
      expect(stream.text()).toContain("server.connected");
      expect(stream.text()).toContain(": ping");
    }

    engine.push({ type: "config.updated", location: { directory: "/projects/b" }, data: {} });
    await settle(30);
    expect(one.text()).not.toContain("config.updated");

    // A project became visible (projects/policy change): the same stream now passes its events.
    visibleDirectory = "/projects/b";
    for (const reset of resets) reset();
    engine.push({ type: "model.updated", location: { directory: "/projects/b" }, data: {} });
    await settle(30);
    expect(one.text()).toContain("model.updated");
    expect(two.text()).toContain("model.updated");
    expect(engine.eventRequests()).toBe(1);

    first.abort(); second.abort();
    await one.cancel(); await two.cancel();
  });
});
