// The updater's settings (docs/data-service.md, Updates), all from the environment and all
// checked at the start: a typo stops it there, not halfway through an update.

export type Settings = {
  dataServiceUrl: string;
  /** Shared with the data service (its DATA_SERVICE_UPDATER_TOKEN). */
  token: string;
  /** How long a new version may take to serve: it backs up and migrates first. */
  healthTimeoutMs: number;
  checkEveryMs: number;
  /** One check, then exit: a scheduled Cloud Run job. */
  once: boolean;
  /** The firm's mirror of the release images (UPDATER_IMAGE_REPOSITORY), pulled by the same digest. */
  imageRepository: string | null;
  backend:
    | { kind: "docker"; socket: string; container: string; envFile: string | null; localImages: boolean }
    | { kind: "cloud-run"; service: string };
};

type Env = Record<string, string | undefined>;

export function readSettings(env: Env = process.env): Settings {
  const value = (name: string) => env[name]?.trim() || null;
  const required = (name: string) => {
    const found = value(name);
    if (!found) throw new Error(`${name} is required (docs/data-service.md, Updates)`);
    return found;
  };
  /** A whole number of seconds, at least `min`, or the default. */
  const seconds = (name: string, fallback: number, min: number) => {
    const raw = value(name);
    if (!raw) return fallback;
    if (!/^\d+$/.test(raw) || Number(raw) < min) throw new Error(`${name} must be a whole number of seconds, at least ${min} (docs/data-service.md, Updates)`);
    return Number(raw);
  };
  const target = value("UPDATER_TARGET") ?? "docker";
  const backend: Settings["backend"] = target === "docker"
    ? { kind: "docker", socket: value("DOCKER_SOCKET") ?? "/var/run/docker.sock", container: required("DATA_SERVICE_CONTAINER"),
      envFile: value("UPDATER_ENV_FILE"), localImages: value("UPDATER_ALLOW_LOCAL_IMAGES") === "1" }
    : target === "cloud-run"
      ? { kind: "cloud-run", service: required("CLOUD_RUN_SERVICE") }
      : (() => { throw new Error(`UPDATER_TARGET must be docker or cloud-run, not ${target}`); })();
  return {
    dataServiceUrl: required("DATA_SERVICE_URL"),
    token: required("DATA_SERVICE_UPDATER_TOKEN"),
    healthTimeoutMs: seconds("UPDATER_HEALTH_TIMEOUT_SECONDS", 900, 60) * 1000,
    checkEveryMs: seconds("UPDATER_CHECK_SECONDS", 60, 30) * 1000,
    once: value("UPDATER_ONCE") === "1",
    imageRepository: value("UPDATER_IMAGE_REPOSITORY"),
    backend,
  };
}
