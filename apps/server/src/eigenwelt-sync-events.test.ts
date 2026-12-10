import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { serverSentEvents, type SyncPoke } from "@legalwork/types/sync-events";

import { writeEigenweltConnection } from "./eigenwelt-connection-store.js";
import { followFirmData, resyncGate, startSyncEvents, wakeSyncEvents } from "./eigenwelt-sync-events.js";
import type { ServerConfig } from "./types.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
});

describe("pokes from the firm", () => {
  test("server-sent events are read across chunks, line endings and comments", () => {
    const seen: string[] = [];
    const feed = serverSentEvents((data) => seen.push(data));
    feed("retry: 5000\n\n: ping\n\ndata: {\"pro");
    feed("jects\":true}\r\n\r\ndata: a\ndata: b\n\n");
    expect(seen).toEqual(['{"projects":true}', "a\nb"]);
  });

  test("a signed-in computer keeps the stream open, hands on each poke, and connects again when it ends", async () => {
    const dir = await mkdtemp(join(tmpdir(), "legalwork-pokes-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const config = { configPath: join(dir, "server.json"), workspaces: [] } as unknown as ServerConfig;
    await writeEigenweltConnection(config, {
      platformToken: "tok_anna",
      account: { userId: "user_anna", userName: "Anna", userEmail: "anna@kanzlei.test", orgId: "org_kanzlei", orgName: "Kanzlei" },
    });
    const requests: Array<{ url: string; authorization: string | null }> = [];
    const pokes: SyncPoke[] = [];
    const gaps: Array<number | undefined> = [];
    const stream = (text: string) =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(text));
          controller.close();
        },
      });
    const fakeFetch = Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        requests.push({ url: String(input), authorization: new Headers(init?.headers).get("authorization") });
        const body = requests.length === 1 ? 'retry: 5000\n\ndata: {"resync":true}\n\ndata: {"projects":true,"tasks":true}\n\n' : 'data: {"resync":true}\n\n';
        return new Response(stream(body), { headers: { "Content-Type": "text/event-stream" } });
      },
      { preconnect: fetch.preconnect },
    );
    const stop = startSyncEvents(config, { fetch: fakeFetch, onPoke: (poke, gapMs) => { pokes.push(poke); gaps.push(gapMs); } });
    cleanups.push(stop);
    for (let waited = 0; pokes.length < 3 && waited < 5_000; waited += 50) await Bun.sleep(50);
    expect(pokes).toEqual([{ resync: true }, { projects: true, tasks: true }, { resync: true }]);
    // The platform ended the first stream itself: the next resync says how soon after it came.
    expect(gaps.slice(0, 2)).toEqual([Infinity, undefined]);
    expect(gaps[2]).toBeLessThan(5_000);
    expect(requests[0]).toMatchObject({ authorization: "Bearer tok_anna" });
    expect(requests[0]?.url.endsWith("/api/sync/events")).toBe(true);
  });

  test("when the firm's data moves, everything catches up and the stream connects again at once", async () => {
    const dir = await mkdtemp(join(tmpdir(), "legalwork-pokes-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const config = { configPath: join(dir, "server.json"), workspaces: [] } as unknown as ServerConfig;
    await writeEigenweltConnection(config, {
      platformToken: "tok_anna",
      account: { userId: "user_anna", userName: "Anna", userEmail: "anna@kanzlei.test", orgId: "org_kanzlei", orgName: "Kanzlei" },
    });
    const sent: number[] = [];
    const pokes: SyncPoke[] = [];
    const fakeFetch = Object.assign(
      async (_input: RequestInfo | URL, init?: RequestInit) => {
        sent.push(Date.now());
        // The old place refuses: the stream backs off for two seconds.
        if (sent.length === 1) return new Response("moved", { status: 409 });
        // The new place keeps its stream open until this computer drops it.
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('data: {"resync":true}\n\n'));
            init?.signal?.addEventListener("abort", () => controller.error(init.signal?.reason), { once: true });
          },
        });
        return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
      },
      { preconnect: fetch.preconnect },
    );
    const until = async (done: () => boolean, ms: number) => {
      for (let waited = 0; !done() && waited < ms; waited += 20) await Bun.sleep(20);
    };
    cleanups.push(startSyncEvents(config, { fetch: fakeFetch, onPoke: (poke) => pokes.push(poke) }));
    await until(() => sent.length === 1, 5_000);
    await Bun.sleep(50);

    followFirmData(config);
    await until(() => pokes.length === 2, 1_000);
    expect(sent).toHaveLength(2);
    expect((sent[1] ?? 0) - (sent[0] ?? 0)).toBeLessThan(1_000);

    // An open stream to the old place is dropped for the new one too.
    followFirmData(config);
    await until(() => pokes.length === 4, 1_000);
    expect(sent).toHaveLength(3);
    expect(pokes).toEqual([{ resync: true }, { resync: true }, { resync: true }, { resync: true }]);
  });

  test("a stream that goes silent is dropped and opened again; comment pings keep it open", async () => {
    const dir = await mkdtemp(join(tmpdir(), "legalwork-pokes-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const config = { configPath: join(dir, "server.json"), workspaces: [] } as unknown as ServerConfig;
    await writeEigenweltConnection(config, {
      platformToken: "tok_anna",
      account: { userId: "user_anna", userName: "Anna", userEmail: "anna@kanzlei.test", orgId: "org_kanzlei", orgName: "Kanzlei" },
    });
    const opened: number[] = [];
    const dropped: number[] = [];
    const gaps: Array<number | undefined> = [];
    const fakeFetch = Object.assign(
      async (_input: RequestInfo | URL, init?: RequestInit) => {
        const index = opened.push(Date.now()) - 1;
        // The first connection dies without closing; the second gets the platform's comment line every 40 ms.
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('data: {"resync":true}\n\n'));
            const ping = index === 0 ? undefined : setInterval(() => controller.enqueue(new TextEncoder().encode(": ping\n\n")), 40);
            init?.signal?.addEventListener("abort", () => { clearInterval(ping); dropped.push(index); controller.error(init.signal?.reason); }, { once: true });
          },
        });
        return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
      },
      { preconnect: fetch.preconnect },
    );
    cleanups.push(startSyncEvents(config, { fetch: fakeFetch, onPoke: (_poke, gapMs) => gaps.push(gapMs), silenceMs: 150 }));
    for (let waited = 0; opened.length < 2 && waited < 5_000; waited += 20) await Bun.sleep(20);
    expect(dropped).toEqual([0]);
    await Bun.sleep(600);
    expect(opened).toHaveLength(2);
    expect(dropped).toEqual([0]);
    // A silent stream may have missed pokes: its successor's resync is no seamless one.
    expect(gaps).toEqual([Infinity, Infinity]);
  });

  test("a resync right after the platform ended the stream leaves the projects out; a dropping connection gets two catch-ups in ten minutes", () => {
    let now = 1_000_000;
    const gate = resyncGate(() => now);
    // The first connection.
    expect(gate(Infinity)).toEqual({ projects: true });
    // A quarter of an hour later the platform ends the stream; the next one is open two seconds after.
    now += 14 * 60_000;
    expect(gate(2_000)).toEqual({ projects: false });
    // The connection starts dropping: one more catches up, the next ones wait for the window's end.
    now += 60_000;
    expect(gate(Infinity)).toEqual({ projects: true });
    now += 60_000;
    expect(gate(Infinity)).toEqual({ wait: 8 * 60_000 });
    expect(gate(2_000)).toEqual({ wait: 8 * 60_000 });
    // The firm's data moved (no stream's resync): everything, now.
    expect(gate()).toEqual({ projects: true });
    now += 10 * 60_000;
    expect(gate(Infinity)).toEqual({ projects: true });
  });

  test("back online: a stream waiting out its backoff connects at once; an open one is left alone", async () => {
    const dir = await mkdtemp(join(tmpdir(), "legalwork-pokes-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const config = { configPath: join(dir, "server.json"), workspaces: [] } as unknown as ServerConfig;
    await writeEigenweltConnection(config, {
      platformToken: "tok_anna",
      account: { userId: "user_anna", userName: "Anna", userEmail: "anna@kanzlei.test", orgId: "org_kanzlei", orgName: "Kanzlei" },
    });
    const sent: number[] = [];
    const pokes: SyncPoke[] = [];
    const fakeFetch = Object.assign(
      async (_input: RequestInfo | URL, init?: RequestInit) => {
        sent.push(Date.now());
        // Offline: refused, so the stream backs off for two seconds.
        if (sent.length === 1) throw new TypeError("fetch failed");
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('data: {"resync":true}\n\n'));
            init?.signal?.addEventListener("abort", () => controller.error(init.signal?.reason), { once: true });
          },
        });
        return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
      },
      { preconnect: fetch.preconnect },
    );
    const until = async (done: () => boolean, ms: number) => {
      for (let waited = 0; !done() && waited < ms; waited += 20) await Bun.sleep(20);
    };
    cleanups.push(startSyncEvents(config, { fetch: fakeFetch, onPoke: (poke) => pokes.push(poke) }));
    await until(() => sent.length === 1, 5_000);
    await Bun.sleep(50);

    wakeSyncEvents(config);
    await until(() => pokes.length === 1, 1_000);
    expect(sent).toHaveLength(2);
    expect((sent[1] ?? 0) - (sent[0] ?? 0)).toBeLessThan(1_000);

    wakeSyncEvents(config);
    await Bun.sleep(200);
    expect(sent).toHaveLength(2);
    expect(pokes).toEqual([{ resync: true }]);
  });

  test("a stream the firm refuses as too many requests (429) waits the time it names before it connects again", async () => {
    const dir = await mkdtemp(join(tmpdir(), "legalwork-pokes-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const config = { configPath: join(dir, "server.json"), workspaces: [] } as unknown as ServerConfig;
    await writeEigenweltConnection(config, {
      platformToken: "tok_anna",
      account: { userId: "user_anna", userName: "Anna", userEmail: "anna@kanzlei.test", orgId: "org_kanzlei", orgName: "Kanzlei" },
    });
    const sent: number[] = [];
    const fakeFetch = Object.assign(
      async (_input: RequestInfo | URL, init?: RequestInit) => {
        sent.push(Date.now());
        // Without the time named, the second attempt would follow after two seconds.
        if (sent.length === 1) return new Response(null, { status: 429, headers: { "Retry-After": "4" } });
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            init?.signal?.addEventListener("abort", () => controller.error(init.signal?.reason), { once: true });
          },
        });
        return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
      },
      { preconnect: fetch.preconnect },
    );
    cleanups.push(startSyncEvents(config, { fetch: fakeFetch, onPoke: () => {} }));
    for (let waited = 0; sent.length < 2 && waited < 8_000; waited += 50) await Bun.sleep(50);
    expect(sent).toHaveLength(2);
    expect((sent[1] ?? 0) - (sent[0] ?? 0)).toBeGreaterThanOrEqual(3_900);
  }, 15_000);
});
