import { createHash } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, normalize, sep } from "node:path";
import { z } from "zod";
import { downloadModelAsset, type ModelDownloadFetch } from "./ocr/models.js";

/**
 * Written by desktop packaging (apps/desktop/scripts/word-addin-on-demand.cjs)
 * when the Word add-in's own files are fetched the first time Word opens the
 * pane instead of being installed: where they are, and the size and SHA-256
 * of each one, pinned in the installation.
 */
export const WORD_ADDIN_DOWNLOAD_FILE = "download.json";

const planSchema = z.object({
  version: z.literal(1),
  baseUrl: z.url(),
  files: z.record(z.string(), z.object({ sha256: z.string().regex(/^[a-f0-9]{64}$/), bytes: z.number().int().nonnegative() })),
});

function allowed(url: URL): boolean {
  if (url.protocol === "https:") return true;
  return url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
}

function dataDirectory(): string {
  return process.env.LEGALWORK_DATA_DIR?.trim() || join(homedir(), ".legalwork", "legalwork-server");
}

/** A path inside the bundle: relative, forward slashes, no parent steps. */
function safeRelative(path: string): boolean {
  if (!path || path.startsWith("/") || path.includes("\\") || path.includes("\0")) return false;
  return path.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

export async function hasWordAddinDownloadPlan(bundled: string): Promise<boolean> {
  return readFile(join(bundled, WORD_ADDIN_DOWNLOAD_FILE), "utf8").then(() => true, () => false);
}

export type WordAddinDownloadOptions = { dataDirectory?: string; download?: ModelDownloadFetch; signal?: AbortSignal };

/**
 * The folder holding the add-in's own files when the installation ships only
 * a download plan: downloaded once per plan (keyed by the plan's hash), each
 * file checked against its pinned size and SHA-256 before it is published.
 */
export async function ensureWordAddinFiles(bundled: string, options: WordAddinDownloadOptions = {}): Promise<string> {
  const raw = await readFile(join(bundled, WORD_ADDIN_DOWNLOAD_FILE), "utf8");
  const plan = planSchema.parse(JSON.parse(raw));
  const base = new URL(plan.baseUrl.endsWith("/") ? plan.baseUrl : `${plan.baseUrl}/`);
  if (!allowed(base)) throw new Error("The Word add-in download location is not allowed.");
  const directory = join(options.dataDirectory ?? dataDirectory(), "word-addin", createHash("sha256").update(raw).digest("hex").slice(0, 16));
  const signal = options.signal ?? new AbortController().signal;
  for (const [name, file] of Object.entries(plan.files)) {
    if (!safeRelative(name)) throw new Error("Invalid Word add-in file name.");
    const target = normalize(join(directory, ...name.split("/")));
    if (!target.startsWith(directory + sep)) throw new Error("Invalid Word add-in file name.");
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    await downloadModelAsset({ url: new URL(name.split("/").map(encodeURIComponent).join("/"), base).href, bytes: file.bytes, sha256: file.sha256 },
      target, signal, options.download, undefined, "Word add-in file");
  }
  return directory;
}
