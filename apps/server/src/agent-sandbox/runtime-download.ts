import { createHash } from "node:crypto";
import { mkdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { downloadModelAsset, type ModelDownloadFetch } from "../ocr/models.js";

/**
 * Written by desktop packaging (apps/desktop/scripts/sandbox-on-demand.cjs)
 * when the protected runtime (QEMU and the guest image, about 339 MB) is
 * fetched on first use instead of being installed with the app. The bundled
 * manifest.json still pins the SHA-256 of every file; this file only says
 * where the files are and how large each one is.
 */
export const RUNTIME_DOWNLOAD_FILE = "download.json"; // measurement build B

const downloadPlanSchema = z.object({
  version: z.literal(1),
  baseUrl: z.url(),
  bytes: z.record(z.string(), z.number().int().positive()),
});

const missingRuntime = "The bundled protected runtime is missing. Repair or reinstall LegalWork; commands will remain blocked.";
const safeName = /^[a-zA-Z0-9_.+-]+$/;

/** HTTPS, or plain HTTP to this computer only (local test feeds). */
export function runtimeDownloadUrlAllowed(url: URL): boolean {
  if (url.protocol === "https:") return true;
  return url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
}

function defaultDataDirectory(): string {
  const override = process.env.LEGALWORK_DATA_DIR?.trim();
  return override || join(homedir(), ".legalwork", "legalwork-server");
}

async function allPresent(directory: string, files: Record<string, string>): Promise<boolean> {
  for (const name of Object.keys(files)) {
    const info = await stat(join(directory, name)).catch(() => null);
    if (!info?.isFile()) return false;
  }
  return true;
}

export type RuntimeDownloadOptions = {
  dataDirectory?: string;
  download?: ModelDownloadFetch;
  signal?: AbortSignal;
};

/**
 * The directory holding the runtime files named in the bundled manifest:
 * the installation when it ships them, otherwise a per-user download keyed by
 * the manifest's own hash. Every downloaded file is checked against its size
 * and pinned SHA-256 before it is published; the caller verifies the hashes
 * again before every first start, exactly as for a shipped runtime.
 */
export async function locateRuntimeFiles(bundled: string, manifestRaw: string, files: Record<string, string>, options: RuntimeDownloadOptions = {}): Promise<string> {
  if (await allPresent(bundled, files)) return bundled;
  const raw = await readFile(join(bundled, RUNTIME_DOWNLOAD_FILE), "utf8").catch(() => null);
  if (raw === null) throw new Error(missingRuntime);
  const plan = downloadPlanSchema.parse(JSON.parse(raw));
  const base = new URL(plan.baseUrl.endsWith("/") ? plan.baseUrl : `${plan.baseUrl}/`);
  if (!runtimeDownloadUrlAllowed(base)) throw new Error("The protected runtime download location is not allowed.");
  const directory = join(options.dataDirectory ?? defaultDataDirectory(), "agent-sandbox",
    createHash("sha256").update(manifestRaw).digest("hex").slice(0, 16));
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const signal = options.signal ?? new AbortController().signal;
  for (const [name, sha256] of Object.entries(files)) {
    if (!safeName.test(name)) throw new Error("Invalid runtime file name.");
    const bytes = plan.bytes[name];
    if (!bytes) throw new Error("The protected runtime download plan is incomplete.");
    await downloadModelAsset({ url: new URL(name, base).href, bytes, sha256 }, join(directory, name), signal, options.download, undefined, "protected runtime file");
  }
  return directory;
}
