import { expect, test } from "bun:test";
import { ApiError } from "../errors.js";
import { readFailure } from "./disk-drive.js";

const failed = (code: string) => Object.assign(new Error(code), { code });

test("a sync app's online-only file that can't be read says so; other read failures keep their cause", () => {
  // Nothing of it here (no blocks), and the app that fetches it is not running (macOS answers errno 81).
  const online = readFailure("Akten/Klage.pdf", { size: 25_671, blocks: 0 }, failed("Unknown system error -81"));
  expect(online).toBeInstanceOf(ApiError);
  expect(online).toMatchObject({ status: 409, code: "storage_file_online_only" });
  expect(String(online instanceof Error ? online.message : "")).toContain("“Klage.pdf” is only online and not on this computer yet. Start the app that syncs this folder");
  // The drive's sync app, where known, is named; a network drive is no app.
  const named = readFailure("Akten/Klage.pdf", { size: 25_671, blocks: 0 }, failed("Unknown system error -81"), "Nextcloud");
  expect(String(named instanceof Error ? named.message : "")).toBe("“Klage.pdf” is only online in Nextcloud and not on this computer yet. Start Nextcloud, or make the file available offline in Nextcloud, then try again.");
  const share = readFailure("Akten/Klage.pdf", { size: 25_671, blocks: 0 }, failed("Unknown system error -81"), "Network drive");
  expect(String(share instanceof Error ? share.message : "")).toContain("Start the app that syncs this folder");

  const denied = failed("EACCES");
  expect(readFailure("Klage.pdf", { size: 25_671, blocks: 0 }, denied)).toBe(denied);
  const broken = failed("EIO");
  expect(readFailure("Klage.pdf", { size: 25_671, blocks: 56 }, broken)).toBe(broken);
  expect(readFailure("Leer.txt", { size: 0, blocks: 0 }, broken)).toBe(broken);
  const tooLarge = new ApiError(413, "storage_file_too_large", "Too large");
  expect(readFailure("Klage.pdf", { size: 25_671, blocks: 0 }, tooLarge)).toBe(tooLarge);
});
