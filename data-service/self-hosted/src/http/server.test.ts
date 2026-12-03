import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, expect, it } from "vitest";

let server: import("node:http").Server;
beforeAll(async () => {
  process.env.DATA_SERVICE_PUBLIC_URL ??= "https://data.firm.test";
  const { startServer } = await import("./server");
  server = startServer(0);
  await new Promise((resolve) => server.once("listening", resolve));
});
afterAll(() => new Promise((resolve) => server.close(resolve)));

it("refuses a body larger than any route takes before reading it, and bounds how long a request may take to arrive", async () => {
  const { port } = server.address() as AddressInfo;
  const status = await new Promise<number | undefined>((resolve, reject) => {
    const req = request({ port, method: "POST", path: "/api/hub", headers: { "content-length": String(65 * 1024 * 1024) } }, (res) => resolve(res.statusCode));
    req.on("error", reject);
    req.end();
  });
  expect(status).toBe(413);
  expect(server.requestTimeout).toBe(5 * 60_000);
});
