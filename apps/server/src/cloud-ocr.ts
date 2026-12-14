import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { eigenweltConnectionPlatformUrl } from "./eigenwelt-endpoints.js";
import { readEigenweltConnection } from "./eigenwelt-connection-store.js";
import { ensureFreshPlatformToken } from "./eigenwelt-refresh.js";
import { readCachedEigenweltPaidManifest } from "./eigenwelt-paid-manifest.js";
import { nativeCanvas } from "./document-preparation/lazy-assets.js";
import { CLOUD_OCR_MODELS } from "./ocr/settings.js";
import { limitedJson } from "./ocr/server-engine.js";
import { OcrError } from "./ocr/types.js";
import { cloudOcrStatusMessage, type CloudOcrRuntime, type CloudOcrStatus } from "./ocr/index.js";
import type { OcrContent, OcrContext, OcrPage } from "./ocr/types.js";
import type { ServerConfig } from "./types.js";

type CloudModel = (typeof CLOUD_OCR_MODELS)[number];

const RemoteSchema = z.object({
  baseURL: z.url(),
  models: z.array(z.object({
    model: z.enum(CLOUD_OCR_MODELS), name: z.string(), region: z.enum(["EU", "US"]), enabled: z.boolean(), available: z.boolean(),
  })).max(2),
});
const GatewayResponse = z.object({
  model: z.enum(CLOUD_OCR_MODELS),
  pages: z.tuple([z.object({ index: z.literal(0), markdown: z.string().max(1024 * 1024) })]),
});

/** The gateway's limit for one inline PNG page. */
export const CLOUD_OCR_MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const CONFIGURATION_TTL_MS = 15_000;
// The gateway cancels the reservation before answering these, so a retry is never charged twice.
// A lost response (network error, 504) may follow a completed page and is not repeated.
const RETRYABLE = new Set([429, 502, 503]);
const RETRIES = 2;

const unavailable = () => new OcrError("server-failed", cloudOcrStatusMessage("unavailable"));

/** PNG within the gateway's size limit. Rendered PDF pages already are; large or other images are re-encoded. */
export async function gatewayPng(page: OcrPage, maxBytes = CLOUD_OCR_MAX_IMAGE_BYTES): Promise<Uint8Array> {
  if (page.mimeType === "image/png" && page.data.byteLength <= maxBytes) return page.data;
  const { createCanvas, loadImage } = await nativeCanvas();
  const source = await loadImage(Buffer.from(page.data));
  let scale = 1;
  for (let attempt = 0; attempt < 6; attempt++) {
    const width = Math.max(1, Math.floor(source.width * scale)), height = Math.max(1, Math.floor(source.height * scale));
    const canvas = createCanvas(width, height);
    canvas.getContext("2d").drawImage(source, 0, 0, width, height);
    const png = new Uint8Array(await canvas.encode("png"));
    if (png.byteLength <= maxBytes) return png;
    scale *= Math.min(0.9, Math.sqrt(maxBytes / png.byteLength) * 0.95);
  }
  throw new OcrError("invalid-input", "This page image is too large for cloud OCR.");
}

export function cloudOcrRuntime(config: ServerConfig, request: typeof fetch = fetch): CloudOcrRuntime {
  type Remote = z.infer<typeof RemoteSchema>;
  // Parallel pages and the settings view share one short-lived answer per account.
  let cached: { key: string; until: number; remote: Promise<Remote> } | undefined;

  /** null: signed out. Throws when the platform cannot answer. */
  async function account() {
    await ensureFreshPlatformToken(config);
    const connection = await readEigenweltConnection(config);
    const token = connection.platformToken, orgId = connection.account?.orgId;
    if (!token || !connection.platformURL) return null;
    const key = JSON.stringify([token, orgId, connection.platformURL]);
    if (!cached || cached.key !== key || cached.until <= Date.now()) {
      const remote = (async () => {
        const response = await request(`${eigenweltConnectionPlatformUrl(connection)}/api/desktop/ocr`, {
          headers: { Authorization: `Bearer ${token}` }, redirect: "error", signal: AbortSignal.timeout(10_000),
        });
        // A platform without the route (not yet deployed) offers no cloud OCR.
        if (response.status === 404) { await response.body?.cancel(); return { baseURL: "", models: [] }; }
        if (!response.ok) { await response.body?.cancel(); throw unavailable(); }
        return RemoteSchema.parse(await response.json());
      })();
      const entry = cached = { key, until: Date.now() + CONFIGURATION_TTL_MS, remote };
      remote.catch(() => { if (cached === entry) cached = undefined; });
    }
    const remote = await cached.remote;
    const manifest = await readCachedEigenweltPaidManifest(config);
    const current = await readEigenweltConnection(config);
    // Signing out or switching firms while the configuration loads must not use the old account.
    if (!manifest || current.platformToken !== token || current.account?.orgId !== orgId) return null;
    // Nothing offered: no page is ever sent, so there is no gateway to check.
    if (!remote.models.length) return { remote, origin: "", apiKey: manifest.apiKey };
    const gateway = new URL(remote.baseURL), paid = new URL(manifest.baseURL);
    const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(gateway.hostname);
    // Pages and the subscription key only go to the gateway this account already uses.
    if (gateway.origin !== paid.origin || gateway.username || gateway.password
        || (gateway.protocol !== "https:" && !(loopback && gateway.protocol === "http:"))) throw unavailable();
    return { remote, origin: gateway.origin, apiKey: manifest.apiKey };
  }

  async function status(model: CloudModel): Promise<CloudOcrStatus> {
    try {
      const value = await account();
      if (!value) return "disconnected";
      const selected = value.remote.models.find(item => item.model === model);
      if (!selected) return "not-offered";
      return !selected.available ? "unavailable" : selected.enabled ? "ready" : "disabled";
    } catch { return "unavailable"; }
  }

  return {
    status,
    async recognize(model, page, context): Promise<OcrContent> {
      context.signal.throwIfAborted();
      let value;
      try { value = await account(); } catch { throw unavailable(); }
      if (!value) throw new OcrError("server-failed", cloudOcrStatusMessage("disconnected"));
      const selected = value.remote.models.find(item => item.model === model);
      if (!selected) throw new OcrError("server-failed", cloudOcrStatusMessage("not-offered"));
      if (!selected.available) throw unavailable();
      if (!selected.enabled) throw new OcrError("server-failed", cloudOcrStatusMessage("disabled"));
      const image = Buffer.from(await gatewayPng(page)).toString("base64");
      const body = JSON.stringify({ model, document: { type: "image_url", image_url: `data:image/png;base64,${image}` } });
      for (let attempt = 0; ; attempt++) {
        context.signal.throwIfAborted();
        let response: Response;
        try {
          response = await request(`${value.origin}/v1/ocr/google-document-ai`, {
            method: "POST", redirect: "error", signal: context.signal,
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${value.apiKey}` }, body,
          });
        } catch (error) {
          context.signal.throwIfAborted();
          if (error instanceof OcrError) throw error;
          throw new OcrError("server-failed", "Cloud OCR could not be reached.");
        }
        if (response.ok) {
          const parsed = GatewayResponse.safeParse(await limitedJson(response));
          if (!parsed.success || parsed.data.model !== model) throw new OcrError("invalid-response", "Cloud OCR returned an invalid result.");
          return { text: parsed.data.pages[0].markdown, regions: [], truncated: false };
        }
        await response.body?.cancel();
        if (RETRYABLE.has(response.status) && attempt < RETRIES) {
          await delay(1000 * 2 ** attempt, undefined, { signal: context.signal });
          continue;
        }
        if (response.status === 401 || response.status === 403) {
          cached = undefined;
          throw new OcrError("server-failed", "Your Eigenwelt account cannot use cloud OCR right now. An administrator can check it on the Eigenwelt Models page.");
        }
        if (response.status === 402) throw new OcrError("server-failed", "Your Eigenwelt usage limit is reached. Cloud OCR resumes when usage is available again.");
        if (response.status === 413) throw new OcrError("invalid-input", "This page image is too large for cloud OCR.");
        if (response.status === 429) throw new OcrError("server-failed", "Cloud OCR is busy. Try again in a minute.");
        throw new OcrError("server-failed", `Cloud OCR could not process this page (HTTP ${response.status}).`);
      }
    },
  };
}
