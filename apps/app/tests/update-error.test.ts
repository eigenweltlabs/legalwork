import { expect, test } from "bun:test";
import { readableUpdateError } from "../src/react-app/domains/settings/state/electron-updater-state";

test("an update check without a connection says so in words; other errors stay as reported", () => {
  for (const reason of [
    "net::ERR_NETWORK_ACCESS_DENIED",
    "net::ERR_INTERNET_DISCONNECTED",
    "getaddrinfo ENOTFOUND api.github.com",
    "connect ETIMEDOUT 140.82.112.6:443",
    "feed unreachable: https://eigenweltlabs.com/legalwork/update",
    "fetch failed",
  ]) expect(readableUpdateError(reason)).toBe("Can’t reach the update server. Check your internet connection and try again.");
  expect(readableUpdateError("Signature verification failed")).toBe("Signature verification failed");
});
