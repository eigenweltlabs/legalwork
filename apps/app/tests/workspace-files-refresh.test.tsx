/** @jsxImportSource react */
import { expect, test } from "bun:test";
import { FILES_FALLBACK_REFRESH_MS, filesRefreshInterval } from "../src/react-app/domains/workspace/files-refresh";

test("a shown folder is re-read on the server's change events, and only slowly without them", () => {
  expect(filesRefreshInterval(true, true)).toBe(false);
  expect(filesRefreshInterval(true, false)).toBe(FILES_FALLBACK_REFRESH_MS);
  expect(FILES_FALLBACK_REFRESH_MS).toBeGreaterThanOrEqual(30_000);
  expect(filesRefreshInterval(false, false)).toBe(false);
});

