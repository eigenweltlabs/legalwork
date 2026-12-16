import { createServer, type Server } from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DockerBackend } from "./docker";
import { DockerApi } from "./docker-api";

type Container = { Id: string; Name: string; Image: string; Config: Record<string, any>; HostConfig: Record<string, any>;
  NetworkSettings: Record<string, any>; State: Record<string, any>; RestartCount: number };

const OLD_IMAGE = "sha256:" + "1".repeat(64);
const NEW_IMAGE = "ghcr.io/eigenweltlabs/legalwork-data@sha256:" + "2".repeat(64);

/** The parts of the Docker Engine API the updater uses, over a socket, as Docker answers them. */
function fakeDocker() {
  const containers = new Map<string, Container>();
  const calls: string[] = [];
  const pulls: string[] = [];
  let pullError: string | null = null;
  let nextId = 1;
  const find = (ref: string) => [...containers.values()].find((c) => c.Id === ref || c.Name === `/${ref}`);
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      const url = new URL(req.url ?? "/", "http://docker");
      const route = url.pathname.replace(/^\/v1\.43/, "");
      calls.push(`${req.method} ${route.split("/").slice(0, 3).join("/")}`);
      const send = (status: number, value?: unknown) => { res.statusCode = status; res.end(value === undefined ? "" : typeof value === "string" ? value : JSON.stringify(value)); };
      let match: RegExpMatchArray | null;
      if (req.method === "POST" && route === "/images/create") {
        pulls.push(`${url.searchParams.get("fromImage")}@${url.searchParams.get("tag")}`);
        return send(200, `{"status":"Pulling"}\n${pullError ? JSON.stringify({ error: pullError }) : '{"status":"Digest: ok"}'}\n`);
      }
      if (req.method === "GET" && (match = route.match(/^\/images\/(.+)\/json$/))) {
        return decodeURIComponent(match[1]) === OLD_IMAGE
          ? send(200, { Id: OLD_IMAGE, Config: { Env: ["PATH=/usr/bin", "DATA_SERVICE_VERSION=1.1.0", "PORT=8080"], Cmd: ["node", "dist/main.js"], WorkingDir: "/app", User: "node", Labels: { "org.opencontainers.image.version": "1.1.0" } } })
          : send(404, { message: "no such image" });
      }
      if (req.method === "POST" && route === "/containers/create") {
        const id = `${String(nextId++).padStart(12, "0")}abcdef`;
        const spec = JSON.parse(body);
        // As Docker refuses it: a container sharing another's network takes that one's host name.
        if (spec.Hostname && String(spec.HostConfig?.NetworkMode ?? "").startsWith("container:")) return send(400, { message: "conflicting options: hostname and the network mode" });
        const { HostConfig, NetworkingConfig, ...config } = spec;
        containers.set(id, { Id: id, Name: `/${url.searchParams.get("name")}`, Image: config.Image, Config: config, HostConfig,
          NetworkSettings: { Networks: NetworkingConfig?.EndpointsConfig ?? {} }, State: { Running: false }, RestartCount: 0 });
        return send(201, { Id: id });
      }
      if ((match = route.match(/^\/containers\/([^/]+)(?:\/(json|stop|start|rename))?$/))) {
        const container = find(decodeURIComponent(match[1]));
        if (!container) return send(404, { message: "no such container" });
        const action = match[2];
        if (req.method === "GET" && action === "json") return send(200, container);
        if (req.method === "DELETE" && !action) {
          for (const [key, value] of containers) if (value === container) containers.delete(key);
          return send(204);
        }
        if (action === "stop") { if (!container.State.Running) return send(304); container.State.Running = false; return send(204); }
        if (action === "start") { if (container.State.Running) return send(304); container.State.Running = true; return send(204); }
        if (action === "rename") {
          const name = url.searchParams.get("name") ?? "";
          if (find(name)) return send(409, { message: "name in use" });
          container.Name = `/${name}`;
          return send(204);
        }
      }
      send(404, { message: `unexpected ${req.method} ${route}` });
    });
  });
  return { server, containers, calls, pulls, failPull: (error: string) => { pullError = error; } };
}

let dir: string;
let docker: ReturnType<typeof fakeDocker>;
let backend: DockerBackend;
let envFile: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "updater-docker-"));
  const socket = path.join(dir, "docker.sock");
  docker = fakeDocker();
  await new Promise<void>((resolve) => docker.server.listen(socket, resolve));
  envFile = path.join(dir, ".env");
  await writeFile(envFile, "# settings\nDATA_SERVICE_VERSION=1.1.0\nPOSTGRES_PASSWORD=secret\n");
  backend = new DockerBackend(new DockerApi(socket), "legalwork-data-data-1", envFile);
  // The data service as Compose started it: its own settings on top of its image's.
  docker.containers.set("old", {
    Id: "0123456789ab0000", Name: "/legalwork-data-data-1", Image: OLD_IMAGE,
    Config: {
      Hostname: "0123456789ab", Image: "ghcr.io/eigenweltlabs/legalwork-data:1.1.0",
      Env: ["DATABASE_URL=postgresql://legalwork@postgres/legalwork", "PATH=/usr/bin", "DATA_SERVICE_VERSION=1.1.0", "PORT=8080"],
      Cmd: ["node", "dist/main.js"], WorkingDir: "/app", User: "node",
      Labels: { "com.docker.compose.project": "legalwork-data", "com.docker.compose.service": "data", "org.opencontainers.image.version": "1.1.0" },
    },
    HostConfig: { RestartPolicy: { Name: "unless-stopped" }, ExtraHosts: ["s3.firm.test:host-gateway"], NetworkMode: "legalwork-data_default" },
    NetworkSettings: { Networks: { "legalwork-data_default": { Aliases: ["legalwork-data-data-1", "data", "0123456789ab"] } } },
    State: { Running: true }, RestartCount: 0,
  });
});

afterEach(async () => {
  await new Promise<void>((resolve) => docker.server.close(() => resolve()));
  await rm(dir, { recursive: true, force: true });
});

const named = (name: string) => [...docker.containers.values()].find((c) => c.Name === `/${name}`);

describe("the data service in Docker", () => {
  it("pulls by digest and fails on an error in the pull's progress", async () => {
    await backend.prepare(NEW_IMAGE);
    expect(docker.pulls).toEqual([`ghcr.io/eigenweltlabs/legalwork-data@sha256:${"2".repeat(64)}`]);
    docker.failPull("manifest unknown");
    await expect(backend.prepare(NEW_IMAGE)).rejects.toThrow("manifest unknown");
  });

  it("starts the new image with the container's own settings, not the old image's", async () => {
    const handle = await backend.swap(NEW_IMAGE);
    const next = named("legalwork-data-data-1")!;
    expect(next.Id).not.toBe("0123456789ab0000");
    expect(next.State.Running).toBe(true);
    expect(next.Image).toBe(NEW_IMAGE);
    // The old image's DATA_SERVICE_VERSION would make the new version report the old one.
    expect(next.Config.Env).toEqual(["DATABASE_URL=postgresql://legalwork@postgres/legalwork"]);
    expect(next.Config.Labels).toEqual({ "com.docker.compose.project": "legalwork-data", "com.docker.compose.service": "data" });
    for (const key of ["Cmd", "WorkingDir", "User", "Hostname"]) expect(next.Config).not.toHaveProperty(key);
    expect(next.HostConfig).toEqual({ RestartPolicy: { Name: "unless-stopped" }, ExtraHosts: ["s3.firm.test:host-gateway"], NetworkMode: "legalwork-data_default" });
    expect(next.NetworkSettings.Networks).toEqual({ "legalwork-data_default": { Aliases: ["legalwork-data-data-1", "data"] } });
    // The previous one waits, stopped, until the new one serves.
    expect(named("legalwork-data-data-1-previous")?.State.Running).toBe(false);
    expect(await backend.alive(handle)).toBe(true);

    await backend.finish(handle, NEW_IMAGE, "1.2.0");
    expect(named("legalwork-data-data-1-previous")).toBeUndefined();
    expect(await readFile(envFile, "utf8")).toBe(`# settings\nDATA_SERVICE_VERSION=1.2.0\nPOSTGRES_PASSWORD=secret\nDATA_SERVICE_IMAGE=${NEW_IMAGE}\n`);
  });

  it("leaves the host name to the container whose network the data service shares", async () => {
    const old = docker.containers.get("old")!;
    old.Config.Hostname = "c00721d0e3b7";
    old.HostConfig.NetworkMode = "container:c00721d0e3b72097";
    old.NetworkSettings.Networks = {};
    await backend.swap(NEW_IMAGE);
    const next = named("legalwork-data-data-1")!;
    expect(next.State.Running).toBe(true);
    expect(next.Config).not.toHaveProperty("Hostname");
    expect(next.HostConfig.NetworkMode).toBe("container:c00721d0e3b72097");
  });

  it("goes back to the previous container, and counts a restart as a failure", async () => {
    const handle = await backend.swap(NEW_IMAGE);
    named("legalwork-data-data-1")!.RestartCount = 1;
    expect(await backend.alive(handle)).toBe(false);
    await backend.rollBack(handle);
    expect([...docker.containers.values()].map((c) => [c.Name, c.Id, c.State.Running])).toEqual([["/legalwork-data-data-1", "0123456789ab0000", true]]);
    expect(await readFile(envFile, "utf8")).toContain("DATA_SERVICE_VERSION=1.1.0");
  });

  it("does not touch a previous container an earlier update left behind", async () => {
    docker.containers.set("left", { ...docker.containers.get("old")!, Id: "fedcba9876540000", Name: "/legalwork-data-data-1-previous", State: { Running: false } });
    await expect(backend.swap(NEW_IMAGE)).rejects.toThrow("legalwork-data-data-1-previous is left from an earlier update");
    expect(named("legalwork-data-data-1")?.State.Running).toBe(true);
  });
});
