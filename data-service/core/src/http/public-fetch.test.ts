/** What our servers fetch for an admin: public HTTPS hosts only, checked when
 *  connecting. DNS and the HTTPS connection are substituted. */
import { beforeEach, describe, expect, it, vi } from "vitest";

type Answer = { status: number; headers?: Record<string, string>; body?: string[] };
const net = vi.hoisted(() => {
  const state: { addresses: { address: string; family: number }[]; answer: Answer; requests: { host: string; headers: Record<string, string> }[] } = {
    addresses: [],
    answer: { status: 200 },
    requests: [],
  };
  return state;
});
vi.mock("node:dns", () => ({
  lookup: (_host: string, _options: object, callback: (error: Error | null, addresses: typeof net.addresses) => void) =>
    callback(null, net.addresses),
}));
// Connects like Node does: asks `lookup` for every address, then answers.
vi.mock("node:https", async () => {
  const { EventEmitter } = await import("node:events");
  const { Readable } = await import("node:stream");
  type Options = {
    host: string;
    headers: Record<string, string>;
    lookup: (host: string, options: { all: true }, callback: (error: Error | null) => void) => void;
  };
  return {
    request: (options: Options, onResponse: (res: unknown) => void) => {
      net.requests.push({ host: options.host, headers: options.headers });
      const req = Object.assign(new EventEmitter(), {
        destroyed: false,
        destroy(error?: Error) {
          if (req.destroyed) return;
          req.destroyed = true;
          if (error) req.emit("error", error);
          req.emit("close");
        },
        end() {
          options.lookup(options.host, { all: true }, (error) => {
            if (error) return req.destroy(error);
            const { status, headers = {}, body = [] } = net.answer;
            onResponse(Object.assign(Readable.from(body.map((chunk) => Buffer.from(chunk))), { statusCode: status, headers }));
          });
        },
      });
      return req;
    },
  };
});

import { fetchPublicJson, isPublicAddress, PublicFetchError } from "./public-fetch.ts";

async function reason(promise: Promise<unknown>) {
  const error = await promise.then(() => null, (cause: unknown) => cause);
  return error instanceof PublicFetchError ? error.reason : error;
}
const models = new URL("https://llm.kanzlei.example/v1/models");

beforeEach(() => {
  net.addresses = [{ address: "93.184.216.34", family: 4 }];
  net.answer = { status: 200, body: ['{"data":[{"id":"gpt-firm"}]}'] };
  net.requests = [];
});

describe("isPublicAddress", () => {
  it.each([
    "10.1.2.3", "172.20.0.1", "192.168.1.1", "127.0.0.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.251", "255.255.255.255",
    "::", "::1", "fd00::1", "fe80::1", "fe80::1%eth0", "ff02::1",
    "::ffff:127.0.0.1", "::ffff:a9fe:a9fe", "::10.0.0.1", "64:ff9b::192.168.0.1", "not an address",
    // 6to4, NAT64 for local use, Teredo, IPv4-translated, the 6to4 relay anycast.
    "2002:7f00:1::", "2002:a9fe:a9fe::", "2002:5db8:d822::1", "64:ff9b:1::a00:1", "64:ff9b:1:ffff::1", "2001::1", "2001:0:4136:e378:8000:63bf:3fff:fdd2",
    "::ffff:0:10.0.0.1", "::ffff:0:127.0.0.1", "::ffff:0:a9fe:a9fe", "192.88.99.1",
  ])("refuses %s", (address) => {
    expect(isPublicAddress(address)).toBe(false);
  });

  it.each(["93.184.216.34", "100.128.0.1", "2606:4700::1111", "::ffff:93.184.216.34", "2001:4860:4860::8888", "64:ff9b::93.184.216.34", "192.88.100.1"])("allows %s", (address) => {
    expect(isPublicAddress(address)).toBe(true);
  });
});

describe("fetchPublicJson", () => {
  it("answers the JSON, with the key as a bearer token", async () => {
    expect(await fetchPublicJson(models, "sk-firm")).toEqual({ data: [{ id: "gpt-firm" }] });
    expect(net.requests).toEqual([
      { host: "llm.kanzlei.example", headers: { Accept: "application/json", Authorization: "Bearer sk-firm" } },
    ]);
  });

  it("refuses what is no public HTTPS URL without connecting", async () => {
    for (const url of ["http://llm.kanzlei.example/v1", "https://user:pw@llm.kanzlei.example/v1", "https://llm.kanzlei.example/v1#models"])
      expect(await reason(fetchPublicJson(new URL(url)))).toBe("url");
    for (const url of ["https://127.0.0.1/v1", "https://[::ffff:169.254.169.254]/v1", "https://0x7f.1/v1"])
      expect(await reason(fetchPublicJson(new URL(url)))).toBe("address");
    expect(net.requests).toEqual([]);
  });

  it("refuses a name with any private address when connecting", async () => {
    net.addresses = [{ address: "93.184.216.34", family: 4 }, { address: "10.0.0.7", family: 4 }];
    expect(await reason(fetchPublicJson(models))).toBe("address");
    net.addresses = [{ address: "::1", family: 6 }];
    expect(await reason(fetchPublicJson(models))).toBe("address");
  });

  it("follows no redirect and reads no more than 2 MB", async () => {
    net.answer = { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data" } };
    expect(await reason(fetchPublicJson(models))).toBe("redirect");
    net.answer = { status: 200, headers: { "content-length": String(3 * 1024 * 1024) } };
    expect(await reason(fetchPublicJson(models))).toBe("too_large");
    net.answer = { status: 200, body: Array.from({ length: 3 }, () => "x".repeat(1024 * 1024)) };
    expect(await reason(fetchPublicJson(models))).toBe("too_large");
    net.answer = { status: 401 };
    expect(await reason(fetchPublicJson(models))).toBe("status");
    net.answer = { status: 200, body: ["<html>"] };
    expect(await reason(fetchPublicJson(models))).toBe("json");
  });
});
