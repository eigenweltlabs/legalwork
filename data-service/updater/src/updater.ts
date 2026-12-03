// One check of the firm's updater (docs/data-service.md, Updates): ask the data service which
// release to run, check Eigenwelt's signature, swap the data service to it, and wait
// until the new version serves. If it does not, the previous one runs again. The
// outcome reaches Eigenwelt through the data service; Eigenwelt then holds that
// version back for a while, so a failed one is not tried over and over.
import {
  DataServiceReleaseSchema,
  compareDataServiceVersions,
  type DataUpdaterStatus,
} from "@teameigenweltlabs/data-service-core/contract";
import type { Backend } from "./backends/backend";
import type { DataService } from "./data-service";
import { imageFor, verifyRelease } from "./release";

export type UpdaterOptions = {
  dataService: Pick<DataService, "target" | "report">;
  backend: Backend;
  /** How long the new version may take to serve: migrations run first. */
  healthTimeoutMs: number;
  /** Pull releases from this mirror instead, by the same digest. */
  imageRepository?: string | null;
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** The firm's own log: the details of a failure stay here; Eigenwelt hears only what failed. */
  log?: (event: string, fields: Record<string, unknown>) => void;
};

const message = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 500);

type Status = Omit<DataUpdaterStatus, "at">;
const OUTCOMES = new Set<Status["state"]>(["updated", "rolled_back", "failed", "refused"]);

/** How long the previous version may take to serve again after a rollback. */
const ROLLBACK_TIMEOUT_MS = 5 * 60_000;

export class Updater {
  private lastReported = "";
  /** The highest oldest-supported version a signed release named so far: nothing older is installed. */
  private floor: string | null = null;
  /** An outcome the data service did not take yet (it was restarting): sent before anything else. */
  private undelivered: Status | null = null;
  constructor(private readonly options: UpdaterOptions) {}

  private async report(given: Status): Promise<void> {
    const status = { ...given, message: given.message?.slice(0, 500) ?? null, floor: this.floor };
    const key = JSON.stringify(status);
    // The same idle state again says nothing new; the data service keeps the last one.
    if (key === this.lastReported && status.state === "idle") return;
    try {
      await this.options.dataService.report(status);
      this.lastReported = key;
    } catch (error) {
      // An outcome must reach Eigenwelt, or it offers the same version again: kept for the next
      // check while the data service is away (no answer, or 5xx), not when it refused the report.
      const code = error instanceof Object && "status" in error && typeof error.status === "number" ? error.status : undefined;
      if (OUTCOMES.has(status.state) && (code === undefined || code >= 500)) this.undelivered = status;
      else this.options.log?.("updater_report_not_delivered", { state: status.state, status: code ?? null });
    }
  }

  /** One check; returns what it did. */
  async runOnce(): Promise<DataUpdaterStatus["state"]> {
    const { dataService, backend } = this.options;
    const { running, target, latest, floor } = await dataService.target();
    const newest = latest ? verifyRelease(latest) : null;
    // The highest floor known: the one kept for this updater, or what the newest signed release supports.
    for (const known of [floor ?? null, newest?.minimum ?? null]) {
      if (known && (this.floor === null || (compareDataServiceVersions(known, this.floor) ?? 0) > 0)) this.floor = known;
    }
    if (this.undelivered) {
      const outcome = this.undelivered;
      this.undelivered = null;
      await this.report(outcome);
      // Eigenwelt hears of it with the data service's next poll; what it asks for then counts.
      return outcome.state;
    }
    if (!target) {
      await this.report({ state: "idle", version: running, message: null });
      return "idle";
    }
    const release = verifyRelease(target);
    if (!release) {
      // The version it claims, only to name it: Eigenwelt then stops asking for it.
      const claimed = (() => { try { return DataServiceReleaseSchema.shape.version.safeParse(JSON.parse(target.manifest).version).data ?? null; } catch { return null; } })();
      await this.report({ state: "refused", version: claimed,
        message: "The release is not signed by a release key this updater knows. Nothing was changed. If Eigenwelt changed its release key, update the updater." });
      return "refused";
    }
    const order = compareDataServiceVersions(release.version, running);
    if (order === null || order <= 0) {
      await this.report({ state: "idle", version: running, message: null });
      return "idle";
    }
    // Only with the newest signed release, which says what is still supported: without it, a
    // platform could offer an old, flawed release as the one to run.
    if (!newest) {
      await this.report({ state: "refused", version: release.version, message: "The offer came without the newest signed release, which says what is still supported. Nothing was changed." });
      return "refused";
    }
    // Signed, newer, and yet older than what Eigenwelt still supports: a platform must not pick an old, flawed release.
    if (this.floor && (compareDataServiceVersions(release.version, this.floor) ?? 0) < 0) {
      await this.report({ state: "refused", version: release.version, message: `Version ${release.version} is older than ${this.floor}, the oldest version Eigenwelt supports. Nothing was changed.` });
      return "refused";
    }
    const image = imageFor(release, this.options.imageRepository ?? null);
    await this.report({ state: "pulling", version: release.version, message: null });
    try {
      await backend.prepare(image);
    } catch (error) {
      this.options.log?.("updater_fetch_failed", { version: release.version, image, message: message(error) });
      await this.report({ state: "failed", version: release.version, message: "Could not fetch the new version's image; the updater's log says why." });
      return "failed";
    }
    await this.report({ state: "swapping", version: release.version, message: null });
    let handle: unknown;
    try {
      handle = await backend.swap(image);
    } catch (error) {
      this.options.log?.("updater_swap_failed", { version: release.version, message: message(error) });
      await this.report({ state: "failed", version: release.version, message: "Could not start the new version; the updater's log says why." });
      return "failed";
    }
    await this.report({ state: "checking", version: release.version, message: null });
    const served = await this.waitFor(release.version, handle);
    if (served === true) {
      await backend.finish(handle, image, release.version);
      await this.report({ state: "updated", version: release.version, message: null });
      return "updated";
    }
    try {
      await backend.rollBack(handle);
    } catch (error) {
      this.options.log?.("updater_rollback_failed", { version: release.version, message: message(error) });
      await this.report({ state: "failed", version: release.version, message: `${served} Starting the previous version failed too; the updater's log says why.` });
      return "failed";
    }
    // Back on the previous version, which must serve again: if the new one migrated the
    // database before failing, the previous one refuses it (docs/data-service.md, Migrations and backups).
    if ((await this.waitFor(running, null, ROLLBACK_TIMEOUT_MS)) !== true) {
      await this.report({ state: "failed", version: release.version,
        message: `${served} The previous version ${running} does not serve either; see docs/data-service.md, Migrations and backups.` });
      return "failed";
    }
    await this.report({ state: "rolled_back", version: release.version, message: `${served} The previous version runs again; this one is tried again in 6 hours, or when an admin asks.` });
    return "rolled_back";
  }

  /** True once the data service serves as `version` (migrated and started); else why not. */
  private async waitFor(version: string, handle: unknown, timeoutMs = this.options.healthTimeoutMs): Promise<true | string> {
    const { dataService, backend } = this.options;
    const sleep = this.options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
    const now = this.options.now ?? Date.now;
    const deadline = now() + timeoutMs;
    while (now() < deadline) {
      await sleep(this.options.pollMs ?? 5_000);
      if (handle !== null && !(await backend.alive(handle).catch(() => true))) return `Version ${version} stopped while starting (see its log).`;
      try {
        if ((await dataService.target()).running === version) return true;
      } catch {
        // Not answering yet, or still starting: it backs up and migrates first.
      }
    }
    return `Version ${version} did not serve within ${Math.round(timeoutMs / 60_000)} minutes.`;
  }
}
