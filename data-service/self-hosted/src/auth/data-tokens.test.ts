import { afterEach, expect, it } from "vitest";
import { resetTokens, revokedBeforeMillis } from "./data-tokens";

afterEach(() => resetTokens());

it("reads revocation dates, and one it cannot read revokes every token of that member", () => {
  expect(revokedBeforeMillis("2026-12-02T10:00:00.000Z")).toBe(Date.parse("2026-12-02T10:00:00.000Z"));
  expect(revokedBeforeMillis(new Date(5))).toBe(5);
  expect(revokedBeforeMillis("yesterday")).toBe(Number.POSITIVE_INFINITY);
  // Postgres 'infinity', as node-postgres reads it.
  expect(revokedBeforeMillis(Number.POSITIVE_INFINITY)).toBe(Number.POSITIVE_INFINITY);
});
