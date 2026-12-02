import { describe, expect, it } from "vitest";
import { readSettings } from "./config";

const base = { DATA_SERVICE_URL: "http://data:8080", DATA_SERVICE_UPDATER_TOKEN: "t".repeat(64), DATA_SERVICE_CONTAINER: "legalwork-data-data-1" };

describe("the updater's settings", () => {
  it("runs next to a Docker data service by default, checking every minute", () => {
    expect(readSettings(base)).toEqual({
      dataServiceUrl: "http://data:8080", token: "t".repeat(64), healthTimeoutMs: 900_000, checkEveryMs: 60_000, once: false, imageRepository: null,
      backend: { kind: "docker", socket: "/var/run/docker.sock", container: "legalwork-data-data-1", envFile: null, localImages: false },
    });
  });

  it("updates a Cloud Run service once per run", () => {
    expect(readSettings({ ...base, DATA_SERVICE_CONTAINER: undefined, UPDATER_TARGET: "cloud-run", UPDATER_ONCE: "1",
      CLOUD_RUN_SERVICE: "projects/firm/locations/europe-west3/services/legalwork-data" })).toMatchObject({
      once: true, backend: { kind: "cloud-run", service: "projects/firm/locations/europe-west3/services/legalwork-data" },
    });
  });

  it("stops at the start on what is missing or not a number of seconds", () => {
    expect(() => readSettings({ ...base, DATA_SERVICE_UPDATER_TOKEN: " " })).toThrow("DATA_SERVICE_UPDATER_TOKEN is required");
    expect(() => readSettings({ ...base, DATA_SERVICE_CONTAINER: undefined })).toThrow("DATA_SERVICE_CONTAINER is required");
    expect(() => readSettings({ ...base, UPDATER_TARGET: "kubernetes" })).toThrow("UPDATER_TARGET must be docker or cloud-run");
    expect(() => readSettings({ ...base, UPDATER_HEALTH_TIMEOUT_SECONDS: "15m" })).toThrow("UPDATER_HEALTH_TIMEOUT_SECONDS must be a whole number");
    expect(() => readSettings({ ...base, UPDATER_CHECK_SECONDS: "5" })).toThrow("at least 30");
  });
});
