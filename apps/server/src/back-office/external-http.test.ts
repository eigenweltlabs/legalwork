import { afterEach, expect, spyOn, test } from "bun:test";
import { createServer, type Server, type Socket } from "node:net";
import { EXTERNAL_LIMITS, ExternalCallError, externalNames, httpJsonConnector } from "./external.js";

// A hostile system on this computer: it answers each connection with `answer`, as raw bytes.
const servers: Server[] = [];
const sockets: Socket[] = [];
afterEach(() => {
  for (const socket of sockets.splice(0)) socket.destroy();
  for (const server of servers.splice(0)) server.close();
  EXTERNAL_LIMITS.ms = 10_000;
});
async function hostile(answer: (socket: Socket) => void) {
  const server = createServer(socket => {
    sockets.push(socket);
    socket.on("error", () => undefined);
    socket.once("data", () => answer(socket));
  });
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  return `http://127.0.0.1:${address.port}/v1`;
}
const PAGE = JSON.stringify({ items: [{ id: "A-1", name: "Muster" }], nextCursor: null });
/** The call's outcome, and how often a timer fired meanwhile (the event loop stayed free). */
async function outcome(address: string) {
  let ticks = 0;
  const timer = setInterval(() => ticks++, 5);
  try {
    const page = await httpJsonConnector({ address }, "made-up-key").search({ type: "matters", limit: 1 });
    return { result: page.items.map(item => item.name).join(","), ticks };
  } catch (error) {
    if (!(error instanceof ExternalCallError)) throw error;
    return { result: error.reason, ticks };
  } finally {
    clearInterval(timer);
  }
}
const head = (lines: string[]) => `HTTP/1.1 200 OK\r\n${lines.map(line => `${line}\r\n`).join("")}\r\n`;

test("a hostile answer ends within the limit with its problem, and the event loop stays free", async () => {
  EXTERNAL_LIMITS.ms = 1500;
  const big = Buffer.alloc(64 * 1024, "x").toString();
  const cases: [string, (socket: Socket) => void, string][] = [
    ["negative chunk size", socket => socket.write(head(["Transfer-Encoding: chunked"]) + "-6\r\n"), "invalid_answer"],
    ["not hex", socket => socket.write(head(["Transfer-Encoding: chunked"]) + "zz\r\nabc\r\n"), "invalid_answer"],
    ["an overflowing chunk size", socket => socket.write(head(["Transfer-Encoding: chunked"]) + "FFFFFFFFFFFFFFFF\r\n"), "invalid_answer"],
    ["a chunk over 2 MB", socket => socket.write(head(["Transfer-Encoding: chunked"]) + "300000\r\n"), "too_large"],
    ["chunks without end", socket => { const send = () => { if (!socket.destroyed) { socket.write("1\r\nx\r\n"); setTimeout(send, 20); } }; socket.write(head(["Transfer-Encoding: chunked"])); send(); }, "timeout"],
    ["more than 2 MB by chunks", socket => { socket.write(head(["Transfer-Encoding: chunked"])); for (let n = 0; n < 40 && !socket.destroyed; n++) socket.write(`10000\r\n${big}\r\n`); }, "too_large"],
    ["more than 2 MB by length", socket => socket.write(head(["Content-Length: 3000000"])), "too_large"],
    ["headers without end", socket => { socket.write("HTTP/1.1 200 OK\r\n"); for (let n = 0; n < 3 && !socket.destroyed; n++) socket.write(`X-Pad: ${big}\r\n`); }, "invalid_answer"],
    ["both length headers", socket => socket.end(head([`Content-Length: ${PAGE.length}`, "Transfer-Encoding: chunked"]) + PAGE), "invalid_answer"],
    ["a negative length", socket => socket.end(head(["Content-Length: -5"]) + PAGE), "invalid_answer"],
    ["103, then 200", socket => socket.end("HTTP/1.1 103 Early Hints\r\nLink: </x>\r\n\r\n" + head([`Content-Length: ${PAGE.length}`]) + PAGE), "Muster"],
    ["a full answer on a socket left open", socket => socket.write(head([`Content-Length: ${PAGE.length}`]) + PAGE), "Muster"],
    ["bytes after the answer", socket => socket.end(head([`Content-Length: ${PAGE.length}`]) + PAGE + "HTTP/1.1 200 OK\r\n\r\ngarbage"), "Muster"],
    ["chunked with trailers", socket => socket.end(head(["Transfer-Encoding: chunked"]) + `${PAGE.length.toString(16)};x=1\r\n${PAGE}\r\n0\r\nX-T: 1\r\n\r\n`), "Muster"],
    ["a complete chunk-size line over 1 KB", socket => socket.end(head(["Transfer-Encoding: chunked"]) + `${PAGE.length.toString(16)};${"e".repeat(1100)}\r\n${PAGE}\r\n0\r\n\r\n`), "invalid_answer"],
    ["endless trailers", socket => { socket.write(head(["Transfer-Encoding: chunked"]) + "0\r\n"); for (let n = 0; n < 3 && !socket.destroyed; n++) socket.write(`X-T: ${"y".repeat(4000)}\r\n`); }, "invalid_answer"],
  ];
  for (const [name, answer, expected] of cases) {
    const { result, ticks } = await outcome(await hostile(answer));
    expect([name, result]).toEqual([name, expected]);
    // Every case ends (by itself or by the limit), and timers keep running while one waits.
    if (expected === "timeout") expect(ticks).toBeGreaterThan(10);
  }
}, 60_000);

test("an answer of a few hundred thousand one-byte chunks is read into one buffer, not one per chunk", async () => {
  // A valid page padded to 200,000 bytes, every byte its own chunk (about 1.2 MB on the wire).
  const body = PAGE + " ".repeat(200_000 - PAGE.length);
  const wire = Array.from(body, char => `1\r\n${char}\r\n`).join("") + "0\r\n\r\n";
  const address = await hostile(socket => socket.end(head(["Transfer-Encoding: chunked"]) + wire));
  // Counted: every Buffer the reader can make (from, concat, alloc). Before the fix it made one per chunk.
  const made = [spyOn(Buffer, "from"), spyOn(Buffer, "concat"), spyOn(Buffer, "alloc")];
  try {
    expect((await outcome(address)).result).toBe("Muster");
    expect(made.reduce((sum, spy) => sum + spy.mock.calls.length, 0)).toBeLessThan(100);
  } finally {
    for (const spy of made) spy.mockRestore();
  }
}, 60_000);

test("the time limit covers the name lookup: one that never answers ends as timeout", async () => {
  EXTERNAL_LIMITS.ms = 200;
  const lookup = spyOn(externalNames, "lookup").mockImplementation(() => new Promise(() => undefined));
  try {
    expect((await outcome("http://records.office.test/v1")).result).toBe("timeout");
    expect(lookup).toHaveBeenCalled();
  } finally {
    lookup.mockRestore();
  }
});
