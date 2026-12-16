import { afterEach, expect, it, vi } from "vitest";
import { config, settingsProblems } from "./config";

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

it("refuses a poll interval, port or switch it cannot read, instead of polling nonstop", () => {
  vi.stubEnv("DATA_SERVICE_POLL_SECONDS", "ten");
  expect(() => config.pollSeconds()).toThrow("whole number");
  vi.stubEnv("DATA_SERVICE_POLL_SECONDS", "1");
  expect(() => config.pollSeconds()).toThrow("from 2");
  vi.stubEnv("DATA_SERVICE_POLL_SECONDS", "");
  expect(config.pollSeconds()).toBe(10);
  vi.stubEnv("PORT", "80a");
  expect(() => config.port()).toThrow("PORT");
  vi.stubEnv("DATA_SERVICE_MIGRATE_ON_START", "no");
  expect(() => config.migrateOnStart()).toThrow("0 or 1");
  vi.stubEnv("DATA_SERVICE_MIGRATE_ON_START", "0");
  expect(config.migrateOnStart()).toBe(false);
});

it("names every wrong setting at the start", () => {
  for (const name of ["DATABASE_URL", "DATA_SERVICE_PUBLIC_URL", "DATA_SERVICE_PLATFORM_URL", "HUB_SECRET_ENC_KEY", "BACK_OFFICE_AUDIT_PRIVATE_KEY",
    "BACK_OFFICE_AUDIT_ENCRYPTION_KEY", "STORAGE_S3_ENDPOINT", "STORAGE_S3_REGION", "STORAGE_S3_BUCKET", "STORAGE_S3_ACCESS_KEY_ID", "STORAGE_S3_SECRET_ACCESS_KEY"]) vi.stubEnv(name, "");
  vi.stubEnv("DATA_SERVICE_POLL_SECONDS", "x");
  const problems = settingsProblems().join("\n");
  for (const name of ["DATABASE_URL", "DATA_SERVICE_PUBLIC_URL", "DATA_SERVICE_PLATFORM_URL", "DATA_SERVICE_POLL_SECONDS", "HUB_SECRET_ENC_KEY",
    "BACK_OFFICE_AUDIT_PRIVATE_KEY", "STORAGE_S3_BUCKET"]) expect(problems).toContain(name);
});
