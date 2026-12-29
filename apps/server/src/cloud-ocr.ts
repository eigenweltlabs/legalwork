import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { eigenweltConnectionPlatformUrl, LEGALWORK_CLIENT_HEADERS } from "./eigenwelt-endpoints.js";
import { readEigenweltConnection } from "./eigenwelt-connection-store.js";
import { ensureFreshPlatformToken } from "./eigenwelt-refresh.js";
import { readCachedEigenweltPaidManifest } from "./eigenwelt-paid-manifest.js";
import { limitedJson } from "./ocr/server-engine.js";
import { imagePdf, pageTooLarge } from "./ocr/pdf-pages.js";
import { OcrError } from "./ocr/types.js";
import { CLOUD_OCR_MAX_PDF_BYTES, cloudOcrStatusMessage, type CloudOcrRuntime, type CloudOcrState } from "./ocr/index.js";
import type { OcrContent, OcrPage } from "./ocr/types.js";
import type { ServerConfig } from "./types.js";

const label = z.string().trim().min(1).max(120);
const RemoteSchema = z.object({
  baseURL: z.url(),
  // The platform offers its home region's model; it never needs interpreting, only sending back.
  models: z.array(z.object({
    model: z.string().regex(/^[a-z0-9][a-z0-9.-]{0,63}$/), name: label, provider: label, region: z.string().trim().min(1).max(32),
    enabled: z.boolean(), available: z.boolean(),
  })).max(2),
});
const GatewayResponse = z.object({
  model: z.string(),
  pages: z.tuple([z.object({ index: z.literal(0), markdown: z.string().max(1024 * 1024) })]),
});

/** The gateway's limit for one decoded single-page PDF. */
const CONFIGURATION_TTL_MS = 15_000;
// The gateway cancels the reservation before answering these, so a retry is never charged twice.
// A lost response (network error, 504) may follow a completed page and is not repeated.
const RETRYABLE = new Set([429, 502, 503]);
const RETRIES = 2;

const unavailable = () => new OcrError("server-failed", cloudOcrStatusMessage("unavailable"));

/** The page as a single-page PDF within the gateway's limit. PDF pages are sent as they are; images are wrapped. */
export async function gatewayPdf(page: OcrPage, maxBytes = CLOUD_OCR_MAX_PDF_BYTES): Promise<Uint8Array> {
  if (page.mimeType !== "application/pdf") return imagePdf(page, maxBytes);
  if (page.data.byteLength > maxBytes) throw pageTooLarge();
  return page.data;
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
        const response = await request(`${eigenweltConnectionPlatformUrl(connection)}/api/desktop/document-ocr`, {
          headers: { ...LEGALWORK_CLIENT_HEADERS, Authorization: `Bearer ${token}` }, redirect: "error", signal: AbortSignal.timeout(10_000),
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

  async function state(): Promise<CloudOcrState> {
    try {
      const value = await account();
      if (!value) return { status: "disconnected" };
      const offered = value.remote.models[0];
      if (!offered) return { status: "not-offered" };
      const { model, name, provider, region } = offered;
      return { status: !offered.available ? "unavailable" : offered.enabled ? "ready" : "disabled", model: { model, name, provider, region } };
    } catch { return { status: "unavailable" }; }
  }

  return {
    state,
    async recognize(model, page, context): Promise<OcrContent> {
      context.signal.throwIfAborted();
      let value;
      try { value = await account(); } catch { throw unavailable(); }
      if (!value) throw new OcrError("server-failed", cloudOcrStatusMessage("disconnected"));
      const offered = value.remote.models[0];
      if (!offered) throw new OcrError("server-failed", cloudOcrStatusMessage("not-offered"));
      // Pages of one read go to one model; the next read uses the one offered then.
      if (model !== undefined && offered.model !== model)
        throw new OcrError("server-failed", "Cloud OCR has changed to another model. Read the document again to use it.");
      if (!offered.available) throw unavailable();
      if (!offered.enabled) throw new OcrError("server-failed", cloudOcrStatusMessage("disabled"));
      const pdf = Buffer.from(await gatewayPdf(page)).toString("base64");
      context.signal.throwIfAborted();
      const body = JSON.stringify({ model: offered.model, document: { type: "document_url", document_url: `data:application/pdf;base64,${pdf}` } });
      for (let attempt = 0; ; attempt++) {
        context.signal.throwIfAborted();
        let response: Response;
        try {
          response = await request(`${value.origin}/v1/ocr/document`, {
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
          if (!parsed.success || parsed.data.model !== offered.model) throw new OcrError("invalid-response", "Cloud OCR returned an invalid result.");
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
        if (response.status === 413) throw pageTooLarge();
        if (response.status === 429) throw new OcrError("server-failed", "Cloud OCR is busy. Try again in a minute.");
        throw new OcrError("server-failed", `Cloud OCR could not process this page (HTTP ${response.status}).`);
      }
    },
  };
}
