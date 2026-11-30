import { describe, expect, test } from "bun:test";

import {
  isWordAddinPortUnavailable,
  preferredWordAddinPort,
  WORD_ADDIN_PORT_ATTEMPTS,
  WORD_ADDIN_PORT_RANGE,
  wordAddinPortCandidates,
  wordAddinPortIdentity,
  wordAddinPortSequence,
} from "./word-addin-port.js";

describe("Office add-in port per user", () => {
  test("each account gets a stable sequence of distinct ports in the range, avoiding reserved ports", () => {
    const sequence = wordAddinPortSequence("contoso\\anna");
    expect(sequence).toEqual(wordAddinPortSequence("contoso\\anna"));
    expect(sequence).toHaveLength(WORD_ADDIN_PORT_ATTEMPTS);
    expect(new Set(sequence).size).toBe(sequence.length);
    for (const port of sequence) {
      expect(port).toBeGreaterThanOrEqual(WORD_ADDIN_PORT_RANGE.first);
      expect(port).toBeLessThanOrEqual(WORD_ADDIN_PORT_RANGE.last);
      expect([43117, 43118, 43119]).not.toContain(port);
    }
    expect(preferredWordAddinPort("contoso\\anna")).toBe(sequence[0]!);
  });

  test("users on one terminal server rarely share a preferred port", () => {
    const preferred = new Set(Array.from({ length: 16 }, (_, index) => preferredWordAddinPort(`contoso\\user${index}`)));
    expect(preferred.size).toBeGreaterThanOrEqual(15);
    expect(wordAddinPortSequence("contoso\\anna")).not.toEqual(wordAddinPortSequence("contoso\\ben"));
  });

  test("keeps the installed port first, then falls back to the account's own sequence", () => {
    const sequence = wordAddinPortSequence("contoso\\anna");
    expect(wordAddinPortCandidates(47443, "contoso\\anna")).toEqual([47443, ...sequence]);
    expect(wordAddinPortCandidates(sequence[2], "contoso\\anna")).toEqual([sequence[2]!, ...sequence.filter((port) => port !== sequence[2])]);
    expect(wordAddinPortCandidates(undefined, "contoso\\anna")).toEqual(sequence);
    expect(wordAddinPortCandidates(0, "contoso\\anna")).toEqual([0]);
  });

  test("the identity is the same domain account on every host of a farm", () => {
    const identity = wordAddinPortIdentity({ USERDOMAIN: "CONTOSO" }, "win32");
    expect(identity.startsWith("contoso\\")).toBe(true);
    expect(identity).toBe(identity.toLowerCase());
    expect(wordAddinPortIdentity({ USERDOMAIN: "CONTOSO" }, "darwin").startsWith("\\")).toBe(true);
  });

  test("only occupied or excluded ports move to the next candidate", () => {
    expect(isWordAddinPortUnavailable(Object.assign(new Error("in use"), { code: "EADDRINUSE" }))).toBe(true);
    expect(isWordAddinPortUnavailable(Object.assign(new Error("excluded"), { code: "EACCES" }))).toBe(true);
    expect(isWordAddinPortUnavailable(new Error("bad certificate"))).toBe(false);
  });
});
