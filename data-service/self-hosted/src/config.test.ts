import { afterEach, expect, it, vi } from "vitest";
import { config } from "./config";

afterEach(() => {
  vi.unstubAllEnvs();
});

it("talks to Eigenwelt over HTTPS only, except on this machine", () => {
  for (const url of ["https://eu.platform.eigenweltlabs.com", "http://localhost:3000", "http://127.0.0.1:3000", "http://[::1]:3000"]) {
    vi.stubEnv("DATA_SERVICE_PLATFORM_URL", url);
    expect(config.platformUrl()).toBe(url);
  }
  for (const url of ["http://eu.platform.eigenweltlabs.com", "http://10.0.0.5:3000", "http://localhost.evil.test"]) {
    vi.stubEnv("DATA_SERVICE_PLATFORM_URL", url);
    expect(() => config.platformUrl()).toThrow("must use HTTPS");
  }
});

it("has an updater route only with a long enough token", () => {
  vi.stubEnv("DATA_SERVICE_UPDATER_TOKEN", "");
  expect(config.updaterToken()).toBeNull();
  vi.stubEnv("DATA_SERVICE_UPDATER_TOKEN", "short");
  expect(() => config.updaterToken()).toThrow("at least 32 characters");
  vi.stubEnv("DATA_SERVICE_UPDATER_TOKEN", ` ${"t".repeat(32)} `);
  expect(config.updaterToken()).toBe("t".repeat(32));
});
