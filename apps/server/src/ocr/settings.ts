import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import { languageSchema, OcrError } from "./types.js";

const identity = { id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/), label: z.string().trim().min(1).max(120) };
export function isLoopbackOcrEndpoint(value: string): boolean {
  try { return ["localhost", "127.0.0.1", "[::1]"].includes(new URL(value).hostname); }
  catch { return false; }
}
export const localEngineSchema = z.strictObject({
  ...identity, kind: z.literal("local"), model: z.enum(["pp-ocrv6-small", "paddleocr-vl-1.6"]),
});
/**
 * Cloud OCR through the member's Eigenwelt gateway, with the model the firm's platform names. Built in and never saved:
 * no endpoint, key or model is stored. In memory, label and model are the platform's while it names one.
 * Version 0.3.32 saved two regional engines of this kind (`cloud-google-eu`, `cloud-google-us`); reading drops them.
 */
export const cloudEngineSchema = z.strictObject({
  ...identity, kind: z.literal("cloud-ocr"), model: z.string().min(1).max(200).optional(),
});
export const CLOUD_OCR_ENGINE_ID = "cloud-ocr";
export const cloudEngine: CloudEngineSettings = { id: CLOUD_OCR_ENGINE_ID, label: "Eigenwelt cloud OCR", kind: "cloud-ocr" };
/** The firm's policy may still name a regional engine of version 0.3.32. */
export const cloudEngineId = (id: string) => ["cloud-google-eu", "cloud-google-us"].includes(id) ? CLOUD_OCR_ENGINE_ID : id;
export const serverEngineSchema = z.strictObject({
  ...identity, kind: z.enum(["chat-completions", "mistral-ocr", "paddleocr"]), model: z.string().trim().min(1).max(200),
  /** Full endpoint, not a provider base URL. HTTPS, or loopback HTTP for self-hosted services. */
  endpoint: z.url().refine((value) => {
    const url = new URL(value);
    return !url.username && !url.password && !url.search && !url.hash &&
      (url.protocol === "https:" || (url.protocol === "http:" && isLoopbackOcrEndpoint(value)));
  }, "Use HTTPS (or loopback HTTP), without URL credentials, query parameters, or fragments"),
  /** Identifier for an injected secret resolver. Never the API key itself. */
  apiKeyRef: z.string().regex(/^[A-Za-z][A-Za-z0-9_.:/-]{0,127}$/).nullable(),
  languages: z.array(languageSchema).min(1).max(200).nullable().default(null),
  maxTokens: z.number().int().min(256).max(16384).default(8192),
}).refine((engine) => engine.apiKeyRef !== null || isLoopbackOcrEndpoint(engine.endpoint), "Authentication is required for remote endpoints");
export const settingsSchema = z.strictObject({
  version: z.literal(1),
  defaultEngineId: identity.id,
  /** Absent or true: cloud OCR reads while the firm offers it, and defaultEngineId whenever it cannot. False: defaultEngineId always. */
  automaticDefault: z.boolean().optional(),
  pageTimeoutMs: z.number().int().min(1).max(600000).default(120000),
  // 32 custom or firm engines plus the built-in local and cloud ones.
  engines: z.array(z.discriminatedUnion("kind", [localEngineSchema, cloudEngineSchema, serverEngineSchema])).min(1).max(64),
}).superRefine((settings, context) => {
  const ids = settings.engines.map((engine) => engine.id);
  if (new Set(ids).size !== ids.length) context.addIssue({ code: "custom", message: "Duplicate OCR engine ID" });
  if (!ids.includes(settings.defaultEngineId)) context.addIssue({ code: "custom", message: "Default OCR engine does not exist" });
});
export type OcrSettings = z.infer<typeof settingsSchema>;
export type LocalEngineSettings = z.infer<typeof localEngineSchema>;
export type ServerEngineSettings = z.infer<typeof serverEngineSchema>;
export type CloudEngineSettings = z.infer<typeof cloudEngineSchema>;

/** The small local model: always present, and what reads scans when cloud OCR cannot. */
export const FALLBACK_OCR_ENGINE_ID = "local-fast";

/** Files saved before cloud OCR read with cloud OCR too; the model saved there becomes the fallback. */
export function automaticDefault(settings: OcrSettings): boolean {
  return settings.automaticDefault ?? true;
}

export function defaultOcrSettings(): OcrSettings {
  return settingsSchema.parse({ version: 1, defaultEngineId: "local-fast", engines: [
    { id: "local-fast", label: "Fast · Local", kind: "local", model: "pp-ocrv6-small" },
    { id: "local-quality", label: "Higher quality · Local", kind: "local", model: "paddleocr-vl-1.6" },
    cloudEngine,
  ] });
}

/** Saved settings with the built-in cloud engine, after the local ones, in place of saved ones. A default naming one of
 * those meant: cloud OCR reads while offered, the small local model whenever it cannot. */
function withCloudEngine(saved: OcrSettings): OcrSettings {
  const cloudDefault = saved.engines.some((engine) => engine.id === saved.defaultEngineId && engine.kind === "cloud-ocr");
  return settingsSchema.parse({
    ...saved, ...(cloudDefault ? { defaultEngineId: FALLBACK_OCR_ENGINE_ID, automaticDefault: true } : {}),
    engines: [...saved.engines.filter((engine) => engine.kind === "local"), cloudEngine,
      ...saved.engines.filter((engine) => engine.kind !== "local" && engine.kind !== "cloud-ocr")],
  });
}

/** No secrets in this file. The embedding host owns API-key storage and access control. */
export class OcrSettingsStore {
  constructor(readonly path: string) {}
  async read(): Promise<OcrSettings> {
    try {
      return withCloudEngine(settingsSchema.parse(JSON.parse(await readFile(this.path, "utf8"))));
    }
    catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return defaultOcrSettings();
      throw new OcrError("invalid-input", "The saved OCR configuration could not be read.");
    }
  }
  async write(input: OcrSettings): Promise<void> {
    // The built-in cloud engine is not saved, so version 0.3.32 still reads the file and adds its own.
    const parsed = settingsSchema.safeParse({ ...input, engines: input.engines.filter((engine) => engine.kind !== "cloud-ocr") });
    if (!parsed.success) throw new OcrError("invalid-input", "Invalid OCR configuration.");
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    const temporary = `${this.path}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, `${JSON.stringify(parsed.data, null, 2)}\n`, { mode: 0o600, flag: "wx" });
      await rename(temporary, this.path);
    } finally { await rm(temporary, { force: true }); }
  }
}
