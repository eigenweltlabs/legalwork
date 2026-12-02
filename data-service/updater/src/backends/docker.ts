// The data service as a Docker container (Docker Compose, a VM): the updater talks to
// the Docker Engine API over its socket, the one right it needs. A swap starts a new
// container with the old one's settings and the new image; the old one is stopped,
// kept under another name until the new one serves, and started again if it does not.
import type { Backend } from "./backend";
import type { DockerApi, Json } from "./docker-api";
import { setEnvValue } from "./env-file";

/** The two containers of a swap: the previous one, stopped and renamed, and the new one. */
export type DockerHandle = { name: string; previousId: string; nextId: string };

export class DockerBackend implements Backend<DockerHandle> {
  constructor(
    private readonly docker: DockerApi,
    /** The data service's container. */
    private readonly name: string,
    /** Compose's .env: DATA_SERVICE_IMAGE and DATA_SERVICE_VERSION follow, so `docker compose up` keeps the new version. */
    private readonly envFile?: string,
    /** Images built on this machine (a test setup): `local/<name>@sha256:<image id>` names one by its id. */
    private readonly localImages = false,
  ) {}

  async prepare(image: string): Promise<void> {
    if (this.localImages && image.startsWith("local/")) {
      await this.docker.json("GET", `/images/${encodeURIComponent(image.slice(image.indexOf("@") + 1))}/json`);
      return;
    }
    const at = image.indexOf("@");
    const { status, text } = await this.docker.call("POST", `/images/create?fromImage=${encodeURIComponent(image.slice(0, at))}&tag=${encodeURIComponent(image.slice(at + 1))}`);
    // The pull streams its progress; a failure is a status or an error line in it.
    const failure = text.split("\n").map((line) => { try { return JSON.parse(line); } catch { return null; } }).find((line) => line?.error);
    if (status >= 300 || failure) throw new Error(failure?.error ?? `pull answered ${status}`);
  }

  private reference(image: string): string {
    return this.localImages && image.startsWith("local/") ? image.slice(image.indexOf("@") + 1) : image;
  }

  async swap(image: string): Promise<DockerHandle> {
    // An update that stopped halfway left these: a new container never kept is removed; a
    // previous one may be the only good copy, so a person looks first.
    await this.docker.call("DELETE", `/containers/${encodeURIComponent(`${this.name}-next`)}?force=true`);
    const leftover = await this.docker.call("GET", `/containers/${encodeURIComponent(`${this.name}-previous`)}/json`);
    if (leftover.status === 200) throw new Error(`a container ${this.name}-previous is left from an earlier update; remove it once the data service runs as it should`);
    const old = await this.docker.json("GET", `/containers/${encodeURIComponent(this.name)}/json`);
    const shortId = String(old.Id).slice(0, 12);
    const oldImage = await this.docker.json("GET", `/images/${encodeURIComponent(old.Image)}/json`);
    const config: Json = { ...ownSettings(old.Config ?? {}, oldImage.Config ?? {}), Image: this.reference(image) };
    const mode = String(old.HostConfig?.NetworkMode ?? "");
    const shared = mode.startsWith("container:") || mode === "host";
    // Docker named the old container's host after its id, or after the container or machine
    // whose network it shares (which Docker then refuses to have set): the new one gets its own.
    if (config.Hostname === shortId || shared) delete config.Hostname;
    if (shared) delete config.Domainname;
    const networks = shared || mode === "none" ? undefined : Object.fromEntries(Object.entries(old.NetworkSettings?.Networks ?? {}).map(([network, endpoint]: [string, any]) => [network, {
      Aliases: (endpoint.Aliases ?? []).filter((alias: string) => alias !== shortId),
      ...(endpoint.IPAMConfig ? { IPAMConfig: endpoint.IPAMConfig } : {}),
      ...(endpoint.Links ? { Links: endpoint.Links } : {}),
    }]));
    const created = await this.docker.json("POST", `/containers/create?name=${encodeURIComponent(`${this.name}-next`)}`, {
      ...config,
      HostConfig: old.HostConfig,
      ...(networks ? { NetworkingConfig: { EndpointsConfig: networks } } : {}),
    });
    const handle: DockerHandle = { name: this.name, previousId: old.Id, nextId: created.Id };
    try {
      await this.docker.json("POST", `/containers/${old.Id}/stop?t=30`).catch((error) => {
        if (!String(error).includes(" 304 ")) throw error;
      });
      await this.docker.json("POST", `/containers/${old.Id}/rename?name=${encodeURIComponent(`${this.name}-previous`)}`);
      await this.docker.json("POST", `/containers/${created.Id}/rename?name=${encodeURIComponent(this.name)}`);
      await this.docker.json("POST", `/containers/${created.Id}/start`);
    } catch (error) {
      await this.rollBack(handle).catch(() => undefined);
      throw error;
    }
    return handle;
  }

  async alive(handle: DockerHandle): Promise<boolean> {
    const info = await this.docker.json("GET", `/containers/${handle.nextId}/json`);
    // A restart policy brings a crashing container back: a restart is a failure too.
    return Boolean(info.State?.Running) && !info.State?.Restarting && Number(info.RestartCount ?? 0) === 0;
  }

  async finish(handle: DockerHandle, image: string, version: string): Promise<void> {
    const { previousId } = handle;
    // First the file: a `docker compose up` from here on starts this version, not the old one.
    if (this.envFile) {
      await setEnvValue(this.envFile, "DATA_SERVICE_IMAGE", this.reference(image));
      await setEnvValue(this.envFile, "DATA_SERVICE_VERSION", version);
    }
    await this.docker.json("DELETE", `/containers/${previousId}?force=true`);
  }

  async rollBack(handle: DockerHandle): Promise<void> {
    const { name, previousId, nextId } = handle;
    await this.docker.call("POST", `/containers/${nextId}/stop?t=10`);
    await this.docker.call("DELETE", `/containers/${nextId}?force=true`);
    await this.docker.json("POST", `/containers/${previousId}/rename?name=${encodeURIComponent(name)}`).catch(() => undefined);
    await this.docker.json("POST", `/containers/${previousId}/start`).catch((error) => {
      if (!String(error).includes(" 304 ")) throw error;
    });
  }
}

/**
 * What the container itself sets, without what it took from its image: those come from
 * the new image. The old image's DATA_SERVICE_VERSION, say, must not follow the update.
 */
export function ownSettings(container: Json, image: Json): Json {
  const settings: Json = { ...container };
  const fromImage = new Set<string>(image.Env ?? []);
  settings.Env = (container.Env ?? []).filter((entry: string) => !fromImage.has(entry));
  const imageLabels: Json = image.Labels ?? {};
  settings.Labels = Object.fromEntries(Object.entries(container.Labels ?? {}).filter(([key, value]) => imageLabels[key] !== value));
  for (const key of ["Cmd", "Entrypoint", "WorkingDir", "User", "Healthcheck", "ExposedPorts", "StopSignal", "Shell", "OnBuild", "Volumes"]) {
    if (JSON.stringify(container[key] ?? null) === JSON.stringify(image[key] ?? null)) delete settings[key];
  }
  return settings;
}
