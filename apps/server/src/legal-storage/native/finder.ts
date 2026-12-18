import { execFile } from "node:child_process";
import { randomBytes, X509Certificate } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile } from "node:fs/promises";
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

export function finderHost(resources: string) {
  return join(dirname(resources), "MacOS", "LegalStorage");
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
  let disabled = false;
  const check = async () => {
    const { stdout } = await execute(host, ["status", account], { timeout: 15_000 });
    disabled = stdout.trim() === "disabled";
    if (stdout.trim() === "missing") throw new Error("Missing Finder location.");
  };
  try {
    await runFinder(host, "connect", account, JSON.stringify(bridge.session));
    await check();
  } catch (error) {
    bridge.close();
    throw error;
  }
  return {
    async refresh() {
      await check();
      if (!disabled) await runFinder(host, "refresh", account);
    },
    async stop(remove) {
      bridge.close();
      await runFinder(host, remove ? "remove" : "pause", account);
    },
  };
}
