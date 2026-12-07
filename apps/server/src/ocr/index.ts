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

/** "not-offered": the firm's platform serves the other region; such an engine is hidden. */
export type CloudOcrStatus = "ready" | "disabled" | "unavailable" | "disconnected" | "not-offered";

/** Google Document OCR through the signed-in member's Eigenwelt gateway. */
export type CloudOcrRuntime = {
  status: (model: CloudEngineSettings["model"]) => Promise<CloudOcrStatus>;
  recognize: (model: CloudEngineSettings["model"], page: OcrPage, context: OcrContext) => Promise<OcrContent>;
};

/** Pages the gateway may process at once for one member. Google's regional quota is shared by all firms. */
export const CLOUD_OCR_CONCURRENT_PAGES = 4;

function createCloudOcrEngine(engine: CloudEngineSettings, runtime: CloudOcrRuntime | undefined): OcrEngine {
  return {
    info: { id: engine.id, label: engine.label, model: engine.model, execution: "remote", regions: false,
      languages: null, warnings: [], concurrentPages: CLOUD_OCR_CONCURRENT_PAGES },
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
