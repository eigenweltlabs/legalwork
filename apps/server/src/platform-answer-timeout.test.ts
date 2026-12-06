import { afterEach, describe, expect, test } from "bun:test";
import { createServer, type RequestListener } from "node:http";

import { fetchAnswerWithin } from "./platform-answer-timeout.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()?.(); });

async function serve(handler: RequestListener): Promise<string> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  cleanups.push(() => { server.closeAllConnections(); return new Promise<void>((resolve) => server.close(() => resolve())); });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no server address");
  return `http://127.0.0.1:${address.port}`;
}

describe("platform calls that get no answer", () => {
  test("give up at the deadline instead of waiting for the operating system", async () => {
    const url = await serve((req) => { req.resume(); });
    const started = Date.now();
    const error = await fetchAnswerWithin(url, {}, 100).then(() => null, (reason: unknown) => reason);
    expect(error).toBeInstanceOf(DOMException);
    expect(error instanceof DOMException && error.name).toBe("TimeoutError");
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  test("a long download after a timely answer is not cut off", async () => {
    const url = await serve((req, res) => {
      req.resume();
      res.writeHead(200);
      res.write("first part ");
      setTimeout(() => res.end("second part"), 250);
    });
    const response = await fetchAnswerWithin(url, {}, 100);
    expect(await response.text()).toBe("first part second part");
  });

  test("the caller's own signal still cancels", async () => {
    const url = await serve((req) => { req.resume(); });
    const cancel = new AbortController();
    const pending = fetchAnswerWithin(url, { signal: cancel.signal }, 5_000);
    cancel.abort(new Error("signed out"));
    await expect(pending).rejects.toThrow("signed out");
  });
});
