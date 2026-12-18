import { execFile } from "node:child_process";
import { createHash, randomBytes, X509Certificate } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, rename, rm } from "node:fs/promises";
import { userInfo } from "node:os";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:https";
import { dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { z } from "zod";
import { PROJECT_MAX_FILE_BYTES } from "../../eigenwelt-projects.js";
import { ApiError } from "../../errors.js";
import { receiveFile } from "../../file-storage/common.js";
import { scratch, type NativeSession, type Volume } from "./volume.js";

// The File Provider is a separate sandboxed process. Only it and its containing
// app can read the app-group rendezvous. Pin the ephemeral certificate so even
// after an unclean exit a different listener cannot receive a saved document.
const execute = promisify(execFile);
async function credentials() {
  return scratch(async path => {
    await execute("/usr/bin/openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "365",
      "-subj", "/CN=localhost", "-keyout", path, "-out", path + ".crt"], { timeout: 15_000 });
    return { key: await readFile(path), cert: await readFile(path + ".crt") };
  });
}

const command = z.object({
  action: z.enum(["list", "item", "read", "create", "mkdir", "write", "rename", "trash"]),
  id: z.string().max(140).default("root"), parent: z.string().max(140).default("root"),
  name: z.string().max(255).default(""), sha: z.string().max(64).default(""),
});
async function dispatch(volume: Volume, request: IncomingMessage, response: ServerResponse) {
  const header = request.headers["x-legalstorage"];
  if (typeof header !== "string" || header.length > 4096) throw new ApiError(400, "invalid", "Missing command.");
  const { action, id, parent, name, sha } = command.parse(JSON.parse(Buffer.from(header, "base64").toString()));
  const reply = (value: unknown) => { response.end(JSON.stringify(value)); };
  switch (action) {
    case "item": return reply(await volume.item(id));
    case "list": return reply(await volume.list(id));
    case "read": return volume.download(id, sha, async (path, file) => {
      response.setHeader("x-legalstorage", Buffer.from(JSON.stringify(file)).toString("base64"));
      response.setHeader("content-length", file.size);
      await pipeline(createReadStream(path), response);
    });
    case "mkdir": return reply(await volume.save(parent, name));
    case "write":
    case "create": {
      const length = Number(request.headers["content-length"]);
      if (!Number.isSafeInteger(length) || length < 0 || length > PROJECT_MAX_FILE_BYTES) {
        throw new ApiError(413, "storage_file_too_large", "File too large.");
      }
      return scratch(async path => {
        const data = await receiveFile(request, path);
        if (length !== data.size) throw new ApiError(400, "incomplete", "Incomplete upload.");
        reply(await volume.save(parent, name, path, action === "write" ? { id, sha } : undefined));
      });
    }
    case "rename": return reply(await volume.rename(id, sha, parent, name));
    case "trash": await volume.trash(id, sha); return reply({});
  }
}

export async function finderBridge(volume: Volume) {
  const token = randomBytes(32).toString("hex");
  const tls = await credentials();
  const server = createServer(tls, (request, response) => {
    if (request.method !== "POST" || request.url !== "/" || request.headers.origin ||
      request.headers.authorization !== "Bearer " + token) {
      response.writeHead(403).end();
      return;
    }
    void dispatch(volume, request, response).catch(error => {
      if (response.headersSent) return response.destroy();
      response.writeHead(error instanceof ApiError ? error.status : error instanceof z.ZodError ? 400 : 503).end();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing Finder bridge address.");
  return {
    session: { port: address.port, token, certificate: new X509Certificate(tls.cert).raw.toString("base64") },
    close() { server.close(); server.closeAllConnections(); },
  };
}

const runtime = z.object({ identifier: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9.-]+$/), sha256: z.string().regex(/^[a-f0-9]{64}$/) });
const binary = (app: string) => join(app, "Contents/MacOS/LegalStorage");

/** Install the signed containing app separately. A nested app in Electron's
 * Helpers can disappear from Finder when macOS re-registers the outer app.
 * Only check our own small helper at startup, never any user documents. */
export async function installFinderHost(resources: string, support: string) {
  const { identifier, sha256 } = runtime.parse(JSON.parse(await readFile(join(resources, "LegalStorage.json"), "utf8")));
  const directory = join(support, identifier, "Runtime");
  const target = join(directory, "LegalStorage.app");
  async function verified(app: string) {
    if (!(await lstat(app)).isDirectory()) return false;
    const digest = createHash("sha256").update(await readFile(binary(app))).digest("hex");
    if (digest !== sha256) return false;
    // The pinned Mach-O signature also seals the plist, icon and extension.
    await execute("/usr/bin/codesign", ["--verify", "--strict", "--deep", app]);
    return true;
  }
  const updated = !await verified(target).catch(() => false);
  if (updated) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const stage = await mkdtemp(join(directory, ".storage-"));
    const next = join(stage, "LegalStorage.app");
    const previous = join(stage, "previous.app");
    try {
      await execute("/usr/bin/ditto", ["-x", "-k", join(resources, "LegalStorage.zip"), stage]);
      if (!await verified(next)) throw new Error("Invalid LegalStorage helper.");
      const prior = await lstat(target).catch(error => {
        if (error.code !== "ENOENT") throw error;
        return undefined;
      });
      if (prior) {
        if (!prior.isDirectory()) throw new Error("Unexpected LegalStorage installation.");
        await execute("/usr/bin/codesign", ["--verify", "--strict", "-R", '=identifier "' + identifier + '.storage"', target]);
        await rename(target, previous);
      }
      try { await rename(next, target); }
      catch (error) {
        if (prior) await rename(previous, target);
        throw error;
      }
    } finally { await rm(stage, { recursive: true, force: true }); }
  }
  return { host: binary(target), identifier, updated };
}

export async function finderHost(resources: string) {
  const support = join(userInfo().homedir, "Library/Application Support");
  const { host, identifier, updated } = await installFinderHost(resources, support);
  const provider = join(dirname(dirname(host)), "PlugIns/Provider.appex");
  // Forcing re-registration replaces the plug-in identity of a running
  // extension. Only do that on install, update or lost registration.
  if (!updated) {
    const { stdout } = await execute("/usr/bin/pluginkit", ["-m", "-v", "-i", identifier + ".storage.provider"]);
    if (stdout.split("\n").some(line => line.trimEnd().endsWith("\t" + provider))) return host;
  }
  await execute(host, ["register"], { timeout: 15_000 });
  await execute("/usr/bin/pluginkit", ["-a", provider]);
  return host;
}

export function runFinder(host: string, action: string, account: string, input = "") {
  return new Promise<void>((resolve, reject) => {
    const child = execFile(host, [action, account], { timeout: 45_000 }, error => error ? reject(error) : resolve());
    child.stdin?.on("error", reject);
    child.stdin?.end(input);
  });
}

export async function startFinder(host: string, account: string, volume: Volume): Promise<NativeSession> {
  const bridge = await finderBridge(volume);
  try {
    await runFinder(host, "connect", account, JSON.stringify(bridge.session));
  } catch (error) {
    bridge.close();
    throw error;
  }
  return {
    refresh: () => runFinder(host, "refresh", account),
    async stop(remove) {
      bridge.close();
      await runFinder(host, remove ? "remove" : "pause", account);
    },
  };
}
