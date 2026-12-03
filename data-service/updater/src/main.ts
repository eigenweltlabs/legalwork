// The firm's updater (docs/data-service.md, Updates): checks the data service every
// UPDATER_CHECK_SECONDS (or once, as a scheduled Cloud Run job) and updates it to the
// release it is told to run, if Eigenwelt's release key signed it.
import type { Backend } from "./backends/backend";
import { CloudRunBackend } from "./backends/cloud-run";
import { DockerBackend } from "./backends/docker";
import { DockerApi } from "./backends/docker-api";
import { readSettings, type Settings } from "./config";
import { DataService } from "./data-service";
import { log } from "./log";
import { isReleaseBuild } from "./release";
import { Updater } from "./updater";

function backendFor(settings: Settings["backend"]): Backend {
  return settings.kind === "docker"
    ? new DockerBackend(new DockerApi(settings.socket), settings.container, settings.envFile ?? undefined, settings.localImages)
    : new CloudRunBackend(settings.service);
}

const settings = readSettings();
const updater = new Updater({
  dataService: new DataService(settings.dataServiceUrl, settings.token),
  backend: backendFor(settings.backend),
  healthTimeoutMs: settings.healthTimeoutMs,
  imageRepository: settings.imageRepository,
  log,
});

async function check(): Promise<void> {
  try {
    const result = await updater.runOnce();
    if (result !== "idle") log("updater_checked", { result });
  } catch (error) {
    log("updater_check_failed", { message: error instanceof Error ? error.message : String(error) });
  }
}

log("updater_started", { target: settings.backend.kind });
if (isReleaseBuild() && process.env.DATA_SERVICE_RELEASE_PUBLIC_KEYS?.trim()) {
  log("updater_release_keys_ignored", { hint: "A released updater trusts only Eigenwelt's release keys; DATA_SERVICE_RELEASE_PUBLIC_KEYS is for local builds and tests." });
}
if (settings.once) {
  await check();
} else {
  for (;;) {
    await check();
    await new Promise((resolve) => setTimeout(resolve, settings.checkEveryMs));
  }
}
