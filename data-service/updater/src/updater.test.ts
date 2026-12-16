import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Backend } from "./backends/backend";
import type { Target } from "./data-service";
import { signedRelease, testKey } from "./test/releases";
import { Updater } from "./updater";

beforeEach(() => {
  vi.stubEnv("DATA_SERVICE_RELEASE_PUBLIC_KEYS", testKey);
});

function setup(options: { serves?: boolean; dies?: boolean; previousServes?: boolean; dropReport?: string; dropStatus?: number; keptFloor?: string } = {}) {
  // `latest` unset: the target is the newest release, as when Eigenwelt offers the newest one.
  const state: { running: string; target: Target["target"]; latest?: Target["target"]; keptFloor: string | null; reports: string[]; calls: string[]; time: number } = {
    running: "1.1.0", target: null, keptFloor: options.keptFloor ?? null, reports: [], calls: [], time: 0,
  };
  let drop = options.dropReport;
  const backend: Backend = {
    prepare: async (image) => { state.calls.push(`prepare ${image.split("@")[1].slice(-4)}`); },
    swap: async () => { state.calls.push("swap"); if (options.serves !== false) state.running = "1.2.0"; return "handle"; },
    alive: async () => !options.dies,
    finish: async () => { state.calls.push("finish"); },
    rollBack: async () => { state.calls.push("rollBack"); state.running = options.previousServes === false ? "none" : "1.1.0"; },
  };
  const updater = new Updater({
    dataService: {
      target: async () => ({ running: state.running, target: state.target, latest: state.latest === undefined ? state.target : state.latest, floor: state.keptFloor }),
      report: async (status) => {
        // The data service may be restarting just then: this report does not arrive.
        if (status.state === drop) { drop = undefined; throw Object.assign(new Error("refused"), options.dropStatus ? { status: options.dropStatus } : {}); }
        // The firm's data service keeps the floor each report names, for the updater's next start.
        state.keptFloor = status.floor ?? null;
        state.reports.push(`${status.state}${status.version ? ` ${status.version}` : ""}`);
      },
    },
    backend,
    healthTimeoutMs: 60_000,
    pollMs: 10_000,
    sleep: async (ms) => { state.time += ms; },
    now: () => state.time,
  });
  return { state, updater };
}

describe("one check", () => {
  it("with nothing to run, says it is idle once", async () => {
    const { state, updater } = setup();
    expect(await updater.runOnce()).toBe("idle");
    expect(await updater.runOnce()).toBe("idle");
    expect(state.reports).toEqual(["idle 1.1.0"]);
  });

  it("swaps to a signed newer release and keeps it once it serves", async () => {
    const { state, updater } = setup();
    state.target = signedRelease("1.2.0");
    expect(await updater.runOnce()).toBe("updated");
    expect(state.calls).toEqual(["prepare 0003", "swap", "finish"]);
    expect(state.reports).toEqual(["pulling 1.2.0", "swapping 1.2.0", "checking 1.2.0", "updated 1.2.0"]);
  });

  it("refuses a release no release key signed, names the version it claims, and changes nothing", async () => {
    const { state, updater } = setup();
    state.target = { ...signedRelease("1.2.0"), signature: signedRelease("1.3.0").signature };
    expect(await updater.runOnce()).toBe("refused");
    expect(state.calls).toEqual([]);
    expect(state.reports).toEqual(["refused 1.2.0"]);
  });

  it("does not send an outcome again that the data service refused", async () => {
    const { state, updater } = setup({ serves: false, dropReport: "rolled_back", dropStatus: 400 });
    state.target = signedRelease("1.2.0");
    expect(await updater.runOnce()).toBe("rolled_back");
    // Not kept for resending: the next check acts on what Eigenwelt asks for.
    state.target = null;
    expect(await updater.runOnce()).toBe("idle");
  });

  it("refuses a signed release older than the oldest version the newest release still supports", async () => {
    const { state, updater } = setup();
    // The platform picks 1.2.0 although 1.4.0 is out and supports nothing below 1.3.0.
    state.target = signedRelease("1.2.0");
    state.latest = signedRelease("1.4.0", { minimum: "1.3.0" });
    expect(await updater.runOnce()).toBe("refused");
    expect(state.calls).toEqual([]);
    // Without the newest release named, nothing is installed.
    state.latest = null;
    expect(await updater.runOnce()).toBe("refused");
    expect(state.calls).toEqual([]);
  });

  it("keeps its floor across restarts, kept by the firm's data service, whatever newest release it is shown then", async () => {
    const first = setup();
    first.state.target = null;
    first.state.latest = signedRelease("1.4.0", { minimum: "1.3.0" });
    await first.updater.runOnce();
    expect(first.state.keptFloor).toBe("1.3.0");
    // Restarted, and shown 1.2.0 as both the newest release and the one to run.
    const { state, updater } = setup({ keptFloor: first.state.keptFloor ?? undefined });
    state.target = signedRelease("1.2.0");
    expect(await updater.runOnce()).toBe("refused");
    expect(state.calls).toEqual([]);
  });

  it("never goes back to an older or the same version", async () => {
    const { state, updater } = setup();
    state.target = signedRelease("1.0.0");
    expect(await updater.runOnce()).toBe("idle");
    state.target = signedRelease("1.1.0");
    expect(await updater.runOnce()).toBe("idle");
    expect(state.calls).toEqual([]);
  });

  it("runs the previous version again when the new one does not serve, once that one serves", async () => {
    const { state, updater } = setup({ serves: false });
    state.target = signedRelease("1.2.0");
    expect(await updater.runOnce()).toBe("rolled_back");
    expect(state.calls).toEqual(["prepare 0003", "swap", "rollBack"]);
    expect(state.reports.at(-1)).toBe("rolled_back 1.2.0");
  });

  it("says so when the previous version does not serve again either", async () => {
    const { state, updater } = setup({ serves: false, previousServes: false });
    state.target = signedRelease("1.2.0");
    expect(await updater.runOnce()).toBe("failed");
    expect(state.reports.at(-1)).toBe("failed 1.2.0");
  });

  it("sends an outcome the data service did not take before anything else, so the version is not tried again", async () => {
    const { state, updater } = setup({ serves: false, dropReport: "rolled_back" });
    state.target = signedRelease("1.2.0");
    expect(await updater.runOnce()).toBe("rolled_back");
    expect(state.reports).not.toContain("rolled_back 1.2.0");
    // Eigenwelt still asks for 1.2.0 until it hears: the outcome goes first, nothing is swapped.
    expect(await updater.runOnce()).toBe("rolled_back");
    expect(state.reports.at(-1)).toBe("rolled_back 1.2.0");
    expect(state.calls).toEqual(["prepare 0003", "swap", "rollBack"]);
  });

  it("stops waiting as soon as the new version has stopped", async () => {
    const { state, updater } = setup({ serves: false, dies: true });
    state.target = signedRelease("1.2.0");
    expect(await updater.runOnce()).toBe("rolled_back");
    // One check to see it stopped, one to see the previous version serve again; not the 60 s timeout.
    expect(state.time).toBe(20_000);
  });
});
