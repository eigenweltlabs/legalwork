import { describe, expect, it } from "vitest";
import { DataServiceReleaseSchema, DataUpdateWindowSchema, compareDataServiceVersions, inDataUpdateWindow } from "./data-service.ts";

describe("release versions", () => {
  it("orders numbers as numbers, and a pre-release before its release", () => {
    expect(compareDataServiceVersions("1.10.0", "1.9.3")).toBe(1);
    expect(compareDataServiceVersions("1.2.3", "1.2.3")).toBe(0);
    expect(compareDataServiceVersions("2.0.0-rc.1", "2.0.0")).toBe(-1);
    expect(compareDataServiceVersions("2.0.0-rc.2", "2.0.0-rc.10")).toBe(-1);
    expect(compareDataServiceVersions("2.0.0-rc.1", "2.0.0-beta.9")).toBe(1);
    expect(compareDataServiceVersions("2.0.0-rc", "2.0.0-rc.1")).toBe(-1);
  });

  it("does not order a local build", () => {
    expect(compareDataServiceVersions("development", "1.0.0")).toBeNull();
    expect(compareDataServiceVersions("1.0", "1.0.0")).toBeNull();
  });
});

describe("a release", () => {
  const release = { version: "1.4.0", image: `ghcr.io/eigenweltlabs/legalwork-data@sha256:${"a".repeat(64)}`, minimum: "1.3.0", releasedAt: "2026-12-01T00:00:00.000Z" };

  it("names its image by digest and supports itself at least", () => {
    expect(DataServiceReleaseSchema.safeParse(release).success).toBe(true);
    expect(DataServiceReleaseSchema.safeParse({ ...release, minimum: "1.4.0" }).success).toBe(true);
    // Above its own version every firm would pause, with no release to update to.
    expect(DataServiceReleaseSchema.safeParse({ ...release, minimum: "1.5.0" }).success).toBe(false);
    expect(DataServiceReleaseSchema.safeParse({ ...release, image: "ghcr.io/eigenweltlabs/legalwork-data:1.4.0" }).success).toBe(false);
    expect(DataServiceReleaseSchema.safeParse({ ...release, image: `ghcr.io/x@sha256:${"a".repeat(64)}\n` }).success).toBe(false);
  });
});

describe("the firm's update window", () => {
  const saturdayNight = { days: [6], start: "23:00", hours: 3, timeZone: "Europe/Berlin" };

  it("is open on its days from its start, in its time zone, also past midnight", () => {
    expect(inDataUpdateWindow(saturdayNight, new Date("2026-12-05T21:59:00Z"))).toBe(false); // Sat 22:59 Berlin
    expect(inDataUpdateWindow(saturdayNight, new Date("2026-12-05T22:00:00Z"))).toBe(true); // Sat 23:00
    expect(inDataUpdateWindow(saturdayNight, new Date("2026-12-06T00:59:00Z"))).toBe(true); // Sun 01:59
    expect(inDataUpdateWindow(saturdayNight, new Date("2026-12-06T01:00:00Z"))).toBe(false); // Sun 02:00
    expect(inDataUpdateWindow(saturdayNight, new Date("2026-12-06T22:30:00Z"))).toBe(false); // Sun 23:30
  });

  it("follows summer time", () => {
    const morning = { days: [1, 2, 3, 4, 5], start: "06:00", hours: 1, timeZone: "Europe/Berlin" };
    expect(inDataUpdateWindow(morning, new Date("2026-07-06T04:30:00Z"))).toBe(true); // Mon 06:30 CEST
    expect(inDataUpdateWindow(morning, new Date("2026-12-07T04:30:00Z"))).toBe(false); // Mon 05:30 CET
    expect(inDataUpdateWindow(morning, new Date("2026-12-07T05:30:00Z"))).toBe(true); // Mon 06:30 CET
  });

  it("takes only real days, times and time zones", () => {
    expect(DataUpdateWindowSchema.safeParse(saturdayNight).success).toBe(true);
    expect(DataUpdateWindowSchema.safeParse({ ...saturdayNight, days: [] }).success).toBe(false);
    expect(DataUpdateWindowSchema.safeParse({ ...saturdayNight, days: [7] }).success).toBe(false);
    expect(DataUpdateWindowSchema.safeParse({ ...saturdayNight, start: "24:00" }).success).toBe(false);
    expect(DataUpdateWindowSchema.safeParse({ ...saturdayNight, hours: 13 }).success).toBe(false);
    expect(DataUpdateWindowSchema.safeParse({ ...saturdayNight, timeZone: "Mars/Olympus" }).success).toBe(false);
  });
});
