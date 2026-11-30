import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:net";

import {
  DROPBOX_CALLBACK_PORTS,
  LOOPBACK_CALLBACK_RANGE,
  LOOPBACK_PORT_ATTEMPTS,
  LOOPBACK_PORT_POOLS,
  LoopbackPortsBusyError,
  listenOnLoopback,
  loopbackAccountIdentity,
  loopbackPortCandidates,
  mcpOAuthRedirectUri,
  preferredLoopbackPort,
} from "./loopback-ports.js";

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
});

function track(server: Server): Server {
  servers.push(server);
  return server;
}

async function occupy(port = 0): Promise<number> {
  const server = track(createServer());
  return listenOnLoopback(server, [port]);
}

describe("loopback port pools", () => {
  test("each account gets its own stable sequence inside its pool", () => {
    for (const pool of ["officeAddin", "mcpOAuth", "eigenweltSignIn", "connectorSignIn"] as const) {
      const definition = LOOPBACK_PORT_POOLS[pool];
      const alice = loopbackPortCandidates(pool, { identity: "farm\\alice" });
      expect(alice).toEqual(loopbackPortCandidates(pool, { identity: "farm\\alice" }));
      expect(alice).toHaveLength(LOOPBACK_PORT_ATTEMPTS);
      expect(new Set(alice).size).toBe(alice.length);
      for (const port of alice) {
        expect(port).toBeGreaterThanOrEqual(definition.first);
        expect(port).toBeLessThanOrEqual(definition.last);
        expect(port).toBeLessThan(49152);
      }
      expect(alice[0]).not.toBe(loopbackPortCandidates(pool, { identity: "farm\\bob" })[0]);
    }
  });

  test("the Office add-in pool keeps the add-in's existing per-account sequence", () => {
    // The add-in's own derivation, as its manifests were written with it.
    const identity = "farm\\alice";
    const expected: number[] = [];
    for (let attempt = 0; expected.length < LOOPBACK_PORT_ATTEMPTS; attempt += 1) {
      const port = 41000 + (createHash("sha256").update(`legalwork-office-addin-port\0${identity}\0${attempt}`).digest().readUInt32BE(0) % 6000);
      if (![43117, 43118, 43119].includes(port) && !expected.includes(port)) expected.push(port);
    }
    expect(loopbackPortCandidates("officeAddin", { identity })).toEqual(expected);
  });

  test("range pools never hand out a registered or earlier fixed port", () => {
    const reserved = new Set([19876, 43117, 43118, 43119, 47443, 53683, 53687, ...DROPBOX_CALLBACK_PORTS]);
    for (let account = 0; account < 300; account += 1) {
      for (const pool of ["officeAddin", "mcpOAuth", "eigenweltSignIn", "connectorSignIn"] as const) {
        for (const port of loopbackPortCandidates(pool, { identity: `farm\\user${account}` })) expect(reserved.has(port)).toBe(false);
      }
    }
  });

  test("registered pools offer exactly the registered ports, in each account's own order", () => {
    const alice = loopbackPortCandidates("dropboxSignIn", { identity: "farm\\alice" });
    expect(alice.slice(0, -1).sort()).toEqual([...DROPBOX_CALLBACK_PORTS].sort());
    // The earlier fixed port, which older releases still bind, comes last.
    expect(alice.at(-1)).toBe(53687);
    const firsts = new Set(Array.from({ length: 8 }, (_, index) => loopbackPortCandidates("dropboxSignIn", { identity: `farm\\user${index}` })[0]));
    expect(firsts.size).toBeGreaterThan(1);
    for (const port of DROPBOX_CALLBACK_PORTS) {
      expect(port).toBeGreaterThanOrEqual(LOOPBACK_CALLBACK_RANGE.first);
      expect(port).toBeLessThanOrEqual(LOOPBACK_CALLBACK_RANGE.last);
    }
  });

  test("a remembered port stays first and port 0 stays alone", () => {
    const sequence = loopbackPortCandidates("officeAddin", { identity: "farm\\alice" });
    expect(loopbackPortCandidates("officeAddin", { identity: "farm\\alice", current: 47443 })).toEqual([47443, ...sequence]);
    expect(loopbackPortCandidates("officeAddin", { identity: "farm\\alice", current: sequence[3] })).toEqual([sequence[3], ...sequence.filter((port) => port !== sequence[3])]);
    expect(loopbackPortCandidates("officeAddin", { current: 0 })).toEqual([0]);
  });

  test("the MCP redirect URI uses the account's first MCP port", () => {
    expect(mcpOAuthRedirectUri("farm\\alice")).toBe(`http://127.0.0.1:${preferredLoopbackPort("mcpOAuth", "farm\\alice")}/mcp/oauth/callback`);
  });

  test("the account identity includes the Windows domain only on Windows", () => {
    expect(loopbackAccountIdentity({ USERDOMAIN: "FARM" }, "win32").startsWith("farm\\")).toBe(true);
    expect(loopbackAccountIdentity({ USERDOMAIN: "FARM" }, "darwin").startsWith("\\")).toBe(true);
  });
});

describe("listenOnLoopback", () => {
  test("skips ports another account holds and binds the next one", async () => {
    const taken = await occupy();
    const free = await occupy();
    servers.pop()?.close();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const port = await listenOnLoopback(track(createServer()), [taken, free]);
    expect(port).toBe(free);
  });

  test("reports every port taken instead of falling back to a random port", async () => {
    const first = await occupy();
    const second = await occupy();
    const error = await listenOnLoopback(track(createServer()), [first, second]).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(LoopbackPortsBusyError);
    expect((error as LoopbackPortsBusyError).ports).toEqual([first, second]);
  });

  test("port 0 binds an OS-assigned port", async () => {
    expect(await listenOnLoopback(track(createServer()), [0])).toBeGreaterThan(0);
  });
});
