import { createLocalOcrEngine } from "./local.js";
import type { LocalOcrRuntime } from "./local.js";
import { createServerOcrEngine } from "./server-engine.js";
import type { OcrFetch, OcrSecretResolver } from "./server-engine.js";
import { OcrService } from "./service.js";
import { settingsSchema } from "./settings.js";
import type { CloudEngineSettings, OcrSettings } from "./settings.js";
import { OcrError } from "./types.js";
import type { OcrContent, OcrContext, OcrEngine, OcrPage } from "./types.js";

export * from "./types.js";
export * from "./settings.js";
export * from "./service.js";
export * from "./local.js";
export * from "./server-engine.js";

/** "not-offered": the firm's platform offers no cloud OCR (or does not know the route yet); the engine is hidden. */
export type CloudOcrStatus = "ready" | "disabled" | "unavailable" | "disconnected" | "not-offered";
/** The model the firm's platform names for cloud OCR. `model` is opaque; the others are for display. */
export type CloudOcrModel = { model: string; name: string; provider: string; region: string };
export type CloudOcrState = { status: CloudOcrStatus; model?: CloudOcrModel };

/** Cloud OCR through the signed-in member's Eigenwelt gateway, with the model the platform names. */
export type CloudOcrRuntime = {
  state: () => Promise<CloudOcrState>;
  /** `model`: the one the read started with; a page fails rather than reach another. Absent: the offered model. */
  recognize: (model: string | undefined, page: OcrPage, context: OcrContext) => Promise<OcrContent>;
};

/** Pages the gateway may process at once for one member. The provider's regional quota is shared by all firms. */
export const CLOUD_OCR_CONCURRENT_PAGES = 4;
/** The gateway's limit for one page, as a decoded single-page PDF. */
export const CLOUD_OCR_MAX_PDF_BYTES = 8 * 1024 * 1024;

/** Why cloud OCR cannot read pages now, and what the member can do. */
export function cloudOcrStatusMessage(status: Exclude<CloudOcrStatus, "ready">): string {
  switch (status) {
    case "disconnected": return "Sign in with your Eigenwelt account to use cloud OCR.";
    case "disabled": return "Cloud OCR is not available for your firm. An administrator can check it on the Eigenwelt Models page.";
    case "not-offered": return "Your Eigenwelt account does not offer cloud OCR. Choose another OCR model.";
    case "unavailable": return "Cloud OCR is currently unavailable. Try again later or choose another OCR model.";
  }
}

function createCloudOcrEngine(engine: CloudEngineSettings, runtime: CloudOcrRuntime | undefined): OcrEngine {
  return {
    info: { id: engine.id, label: engine.label, model: engine.model ?? engine.id, execution: "remote", regions: false,
      languages: null, warnings: [], concurrentPages: CLOUD_OCR_CONCURRENT_PAGES, input: "pdf", pdfMaxBytes: CLOUD_OCR_MAX_PDF_BYTES },
    async recognize(page, context) {
      if (!runtime) throw new OcrError("server-failed", "Cloud OCR is currently unavailable.");
      return runtime.recognize(engine.model, page, context);
    },
  };
}

export function createConfiguredOcrService(input: OcrSettings, dependencies: {
  localRuntime: LocalOcrRuntime;
  resolveApiKey: OcrSecretResolver;
  fetch?: OcrFetch;
  cloudRuntime?: CloudOcrRuntime;
}): OcrService {
  const settings = settingsSchema.parse(input);
  const engines = settings.engines.map((engine) => engine.kind === "local"
    ? createLocalOcrEngine(engine, dependencies.localRuntime)
    : engine.kind === "cloud-ocr" ? createCloudOcrEngine(engine, dependencies.cloudRuntime)
    : createServerOcrEngine(engine, dependencies.resolveApiKey, dependencies.fetch));
  return new OcrService(engines, settings.defaultEngineId, settings.pageTimeoutMs);
}
