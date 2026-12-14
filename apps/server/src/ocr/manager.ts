import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { access, mkdir, rm, writeFile } from "node:fs/promises";
import { z } from "zod";
import type { OcrSettingsView } from "@legalwork/types/ocr";
import { ApiError } from "../errors.js";
import { cloudOcrStatusMessage, createConfiguredOcrService, type CloudOcrRuntime, type CloudOcrState } from "./index.js";
import { automaticDefault, cloudEngineId, FALLBACK_OCR_ENGINE_ID, isLoopbackOcrEndpoint, OcrSettingsStore, serverEngineSchema, type OcrSettings, type ServerEngineSettings } from "./settings.js";
import type { OcrSecretResolver } from "./server-engine.js";
import { OcrRuntime, ocrTestPage } from "./runtime.js";
import { layoutModelAsset, type ModelDownloadFetch } from "./models.js";
import { OcrVault, vaultLock } from "./vault.js";

const serverInput = z.strictObject({
  label: serverEngineSchema.shape.label, endpoint: serverEngineSchema.shape.endpoint,
  model: serverEngineSchema.shape.model, languages: serverEngineSchema.shape.languages,
  kind: serverEngineSchema.shape.kind.optional(),
  authentication: z.enum(["api-key", "none"]).optional(),
  apiKey: z.string().trim().min(1).max(16_384).optional(),
});

/**
 * What the firm's policy adds: its engines (the firm's keys resolve through
 * `org:` references, a member's own through `member:` ones in the vault), its
 * default, and whether members may add their own.
 */
export type FirmOcr = {
  engines: Array<ServerEngineSettings & { firmKey: "firm" | "member" }>;
  defaultEngineId: string | null;
  allowCustom: boolean;
  resolveFirmKey: OcrSecretResolver;
};

export const memberKeyRef = (engineId: string) => `member:${engineId}`;

/** The built-in cloud engine with the name and model the platform gives it now. */
function named(settings: OcrSettings, cloud: CloudOcrState): OcrSettings {
  const offered = cloud.model;
  return offered ? { ...settings, engines: settings.engines.map((engine) => engine.kind === "cloud-ocr" ? { ...engine, label: offered.name, model: offered.model } : engine) } : settings;
}

/**
 * The engine that reads scans now: the firm's default, else cloud OCR while the firm offers it, unless the member
 * chose another model while it was. Whenever cloud OCR cannot read, the member's own model does: the one saved
 * before they returned to cloud OCR, or the small local model.
 */
function defaultFor(settings: OcrSettings, firmDefault: string | null, cloud: CloudOcrState) {
  const present = (id: string | null) => settings.engines.find((engine) => engine.id === id);
  const own = present(settings.defaultEngineId);
  const fallbackEngineId = own && own.kind !== "cloud-ocr" ? own.id : FALLBACK_OCR_ENGINE_ID;
  const chosen = present(firmDefault && cloudEngineId(firmDefault)) ?? (automaticDefault(settings) ? undefined : own);
  if (chosen && chosen.kind !== "cloud-ocr") return { defaultEngineId: chosen.id, fallbackEngineId };
  const engine = settings.engines.find((each) => each.kind === "cloud-ocr");
  return { defaultEngineId: engine && cloud.status === "ready" ? engine.id : fallbackEngineId, fallbackEngineId };
}

/** Host-owned configuration, independent of any document tool. Never exposes credentials. */
export class OcrManager {
  readonly store: OcrSettingsStore;
  readonly vault: OcrVault;
  readonly runtime: OcrRuntime;
  private testing = false;
  private startingInstall = false;
  private automaticAttempted = false;
  private automaticPending = false;
  private automaticCancelled = false;
  private automaticInstall = false;
  private stopped = false;
  constructor(root: string, private readonly firm?: () => Promise<FirmOcr>, download?: ModelDownloadFetch, readonly cloud?: CloudOcrRuntime) {
    this.store = new OcrSettingsStore(join(root, "settings.json"));
    this.vault = new OcrVault(join(root, "keys.vault"));
    this.runtime = new OcrRuntime(root, download);
  }
  /** The member's settings with the firm's engines and default applied, and no own servers while the firm allows none. */
  private async effective(): Promise<{ settings: OcrSettings; fallbackEngineId: string; resolveApiKey: OcrSecretResolver; firmKeys: Map<string, "firm" | "member">; cloud: CloudOcrState }> {
    const cloud = await this.cloudState();
    const settings = named(await this.store.read(), cloud);
    const own: OcrSecretResolver = (reference) => this.vault.get(reference);
    const firm = await this.firm?.();
    if (!firm) {
      const { defaultEngineId, fallbackEngineId } = defaultFor(settings, null, cloud);
      return { settings: { ...settings, defaultEngineId }, fallbackEngineId, resolveApiKey: own, firmKeys: new Map(), cloud };
    }
    const engines = [
      // Cloud OCR is the firm's own subscription service, governed on the Eigenwelt platform, not a member-added provider.
      ...settings.engines.filter((engine) => (engine.kind === "local" || engine.kind === "cloud-ocr" || firm.allowCustom) && !firm.engines.some((each) => each.id === engine.id)),
      ...firm.engines.map(({ firmKey: _firmKey, ...engine }) => engine),
    ];
    const merged = { ...settings, engines };
    const { defaultEngineId, fallbackEngineId } = defaultFor(merged, firm.defaultEngineId, cloud);
    return {
      settings: { ...merged, defaultEngineId }, fallbackEngineId,
      resolveApiKey: (reference) => (reference.startsWith("org:") ? firm.resolveFirmKey(reference.slice("org:".length)) : own(reference)),
      firmKeys: new Map(firm.engines.map((engine) => [engine.id, engine.firmKey])), cloud,
    };
  }
  /** The member's own settings, with the engine that reads scans now as the default. */
  async memberSettings(): Promise<OcrSettings> {
    const cloud = await this.cloudState();
    const settings = named(await this.store.read(), cloud);
    return { ...settings, defaultEngineId: defaultFor(settings, null, cloud).defaultEngineId };
  }
  async service() {
    return (await this.serviceSnapshot()).service;
  }
  async serviceSnapshot() {
    const { settings, resolveApiKey } = await this.effective();
    return { service: createConfiguredOcrService(settings, { localRuntime: this.runtime.local, resolveApiKey, cloudRuntime: this.cloud }),
      fingerprint: createHash("sha256").update(JSON.stringify(settings)).digest("hex") };
  }
  async view(readOnly = false): Promise<OcrSettingsView> {
    const { settings, fallbackEngineId, resolveApiKey, firmKeys, cloud } = await this.effective();
    const info = createConfiguredOcrService(settings, { localRuntime: this.runtime.local, resolveApiKey, cloudRuntime: this.cloud }).listEngines();
    // Cloud OCR the platform does not offer is hidden; it is never the default then, which is the member's own model.
    const engines = settings.engines.filter((engine) => engine.kind !== "cloud-ocr" || cloud.status !== "not-offered");
    const cloudDefault = settings.engines.some((engine) => engine.id === settings.defaultEngineId && engine.kind === "cloud-ocr");
    return {
      defaultEngineId: settings.defaultEngineId, fallbackEngineId: cloudDefault ? fallbackEngineId : undefined, readOnly,
      installerAvailable: await this.runtime.available(), installation: this.runtime.installation ?? (this.automaticPending ? { engineId: "local-fast", stage: "runtime" } : null),
      layout: { model: "pp-doclayout-v3-onnx", bytes: layoutModelAsset.bytes, status: await this.runtime.layoutReady() ? "ready" : "not-installed" },
      engines: await Promise.all(engines.map(async (engine) => {
        if (engine.kind === "cloud-ocr") {
          const { status, model } = cloud;
          return { id: engine.id, label: engine.label, kind: engine.kind, model: engine.model ?? engine.id, managed: true,
            provider: model?.provider, region: model?.region, languages: null,
            keyConfigured: false, status: status === "not-offered" ? "unavailable" as const : status };
        }
        const keyConfigured = engine.kind !== "local" && engine.apiKeyRef !== null && Boolean(await resolveApiKey(engine.apiKeyRef));
        return {
          id: engine.id, label: engine.label, kind: engine.kind, model: engine.model,
          endpoint: engine.kind !== "local" ? engine.endpoint : undefined,
          authentication: engine.kind === "local" ? undefined : engine.apiKeyRef === null ? "none" : "api-key",
          languages: info.find((item) => item.id === engine.id)?.languages?.slice() ?? null,
          keyConfigured,
          downloadBytes: engine.kind === "local" ? this.runtime.downloadBytes(engine.model) : undefined,
          firmKey: firmKeys.get(engine.id),
          status: engine.kind !== "local" ? (engine.apiKeyRef === null || keyConfigured ? "ready" : "missing-key")
            : !this.runtime.supported(engine.model) ? "unsupported"
            : await this.runtime.ready(engine.model) ? "ready" : "not-installed",
        };
      })),
    };
  }
  private async cloudState(): Promise<CloudOcrState> {
    // A host without an Eigenwelt connection (tests, embedded servers) offers no cloud OCR.
    return this.cloud ? this.cloud.state() : { status: "not-offered" };
  }
  async setDefault(id: string) {
    return vaultLock(this.store.path, async () => {
      const settings = await this.store.read();
      const engine = settings.engines.find((item) => item.id === id);
      if (!engine) throw new ApiError(404, "ocr_not_found", "OCR model not found.");
      if (engine.kind === "cloud-ocr") {
        const { status } = await this.cloudState();
        if (status !== "ready") throw new ApiError(403, "cloud_ocr_unavailable", cloudOcrStatusMessage(status));
      }
      if (engine.kind === "local" && !this.runtime.supported(engine.model)) throw new ApiError(400, "ocr_unsupported", "This model is not supported on this computer.");
      if (engine.kind === "local" && (this.startingInstall || this.runtime.busy || !await this.runtime.ready(engine.model)))
        throw new ApiError(400, "ocr_not_ready", "Download and finish setting up this model before using it as the default.");
      if (engine.kind !== "local" && engine.kind !== "cloud-ocr" && engine.apiKeyRef !== null && !await this.vault.get(engine.apiKeyRef))
        throw new ApiError(400, "ocr_key_required", "Add an API key before using this model as the default.");
      // Choosing cloud OCR keeps the member's own model as the one that reads whenever cloud OCR cannot.
      await this.store.write(engine.kind === "cloud-ocr" ? { ...settings, automaticDefault: true }
        : { ...settings, defaultEngineId: id, automaticDefault: false });
    });
  }
  async saveServer(input: unknown, id?: string) {
    if ((await this.firm?.())?.allowCustom === false) throw new ApiError(403, "org_policy_disallowed", "Your organization does not allow adding OCR providers.");
    const parsed = serverInput.safeParse(input);
    if (!parsed.success) throw new ApiError(400, "ocr_invalid_settings", "Check the name, model, language codes and endpoint. Use HTTPS or loopback HTTP, without URL credentials or query parameters.");
    return vaultLock(this.store.path, async () => {
      const settings = await this.store.read();
      const existing = id ? settings.engines.find((item) => item.id === id) : undefined;
      if (id && (!existing || existing.kind === "local" || existing.kind === "cloud-ocr")) throw new ApiError(404, "ocr_not_found", "Custom OCR model not found.");
      const previous = existing && existing.kind !== "local" && existing.kind !== "cloud-ocr" ? existing : undefined;
      const { apiKey, authentication, kind, ...fields } = parsed.data;
      const useKey = (authentication ?? (previous?.apiKeyRef === null ? "none" : "api-key")) === "api-key";
      if (!useKey && !isLoopbackOcrEndpoint(fields.endpoint))
        throw new ApiError(400, "ocr_key_required", "Authentication can only be disabled for a localhost endpoint.");
      if (!useKey && apiKey) throw new ApiError(400, "ocr_invalid_settings", "Choose API key authentication to save a key.");
      if (useKey && !apiKey && (!previous?.apiKeyRef || new URL(previous.endpoint).origin !== new URL(fields.endpoint).origin))
        throw new ApiError(400, "ocr_key_required", "Enter an API key when adding a model or changing its endpoint address.");
      if (!previous && settings.engines.length >= 32) throw new ApiError(400, "ocr_limit", "Remove a model before adding another.");
      const apiKeyRef = useKey ? apiKey ? `ocr:${randomUUID()}` : previous?.apiKeyRef ?? null : null;
      const engine = serverEngineSchema.parse({ ...fields, id: id ?? `server-${randomUUID()}`, kind: kind ?? previous?.kind ?? "chat-completions", apiKeyRef, maxTokens: previous?.maxTokens });
      if (apiKey && apiKeyRef) await this.vault.set(apiKeyRef, apiKey);
      try {
        await this.store.write({ ...settings, engines: previous ? settings.engines.map((item) => item.id === id ? engine : item) : [...settings.engines, engine] });
      } catch (error) { if (apiKey && apiKeyRef) await this.vault.set(apiKeyRef); throw error; }
      if (previous?.apiKeyRef && previous.apiKeyRef !== apiKeyRef) await this.vault.set(previous.apiKeyRef);
      return engine.id;
    });
  }
  /** The member's own key for one of the firm's engines that asks for it; none removes it. */
  async setMemberKey(id: string, apiKey: string | null) {
    const engine = (await this.firm?.())?.engines.find((each) => each.id === id);
    if (engine?.firmKey !== "member") throw new ApiError(404, "ocr_not_found", "Your firm does not ask for your own key for this engine.");
    await this.vault.set(memberKeyRef(id), apiKey ?? undefined);
  }
  async removeServer(id: string) {
    return vaultLock(this.store.path, async () => {
      const settings = await this.store.read();
      const engine = settings.engines.find((item) => item.id === id);
      if (!engine || engine.kind === "local" || engine.kind === "cloud-ocr") throw new ApiError(404, "ocr_not_found", "Custom OCR model not found.");
      // Removing the member's own model: cloud OCR reads again, and the small local model whenever it cannot.
      const reset = settings.defaultEngineId === id ? { defaultEngineId: FALLBACK_OCR_ENGINE_ID, automaticDefault: true } : {};
      await this.store.write({ ...settings, ...reset, engines: settings.engines.filter((item) => item.id !== id) });
      if (engine.apiKeyRef) await this.vault.set(engine.apiKeyRef);
    });
  }
  /** Once per launch, without blocking server startup or changing the selected provider. */
  async downloadDefaultIfNeeded() {
    if (this.automaticAttempted || this.stopped) return;
    this.automaticAttempted = true; this.automaticPending = true;
    let target: string | undefined = "local-fast";
    try {
      const settings = await this.store.read();
      if (await access(join(this.runtime.root, "auto-download-cancelled")).then(() => true, () => false)) return;
      target = settings.defaultEngineId === "local-fast" && !await this.runtime.ready("pp-ocrv6-small")
        ? "local-fast" : !await this.runtime.layoutReady() ? "local-layout" : undefined;
      if (!target) return;
      if (this.stopped || this.automaticCancelled || this.testing || this.startingInstall || this.runtime.busy) return;
      await this.install(target, true);
    } catch {
      if (!this.stopped && !this.runtime.busy) this.runtime.installation = { engineId: target ?? "local-layout", stage: "failed" };
    } finally { this.automaticPending = false; }
  }
  async cancelInstall() {
    this.automaticCancelled = true;
    if (this.automaticPending && !this.runtime.busy) this.runtime.installation = { engineId: "local-fast", stage: "cancelled" };
    if (this.automaticPending || (this.runtime.busy && ["local-fast", "local-layout"].includes(this.runtime.installation?.engineId ?? ""))) {
      await mkdir(this.runtime.root, { recursive: true, mode: 0o700 });
      await writeFile(join(this.runtime.root, "auto-download-cancelled"), "1\n", { mode: 0o600 });
    }
    this.runtime.cancel();
  }
  async setAutomaticDownloads(enabled: boolean) {
    this.automaticCancelled = !enabled;
    if (!enabled) {
      if (this.automaticInstall) this.runtime.cancel();
      return;
    }
    await rm(join(this.runtime.root, "auto-download-cancelled"), { force: true });
    if (!this.runtime.busy) {
      this.automaticAttempted = false;
      void this.downloadDefaultIfNeeded();
    }
  }
  stop() { this.stopped = true; this.runtime.cancel(); }
  async install(id: string, automatic = false) {
    if (this.stopped || this.testing || this.startingInstall) throw new ApiError(409, "ocr_busy", "Wait for the current OCR operation to finish.");
    this.startingInstall = true;
    try {
      const engine = (await this.store.read()).engines.find((item) => item.id === id);
      if (id !== "local-layout" && (!engine || engine.kind !== "local")) throw new ApiError(404, "ocr_not_found", "Local OCR model not found.");
      if (this.stopped || (automatic && this.automaticCancelled)) return;
      if ((id === "local-fast" || id === "local-layout") && !automatic) {
        await rm(join(this.runtime.root, "auto-download-cancelled"), { force: true });
        this.automaticCancelled = false;
      }
      if (!this.stopped && !(automatic && this.automaticCancelled)) {
        this.automaticInstall = automatic;
        if (id === "local-layout") await this.runtime.installLayout();
        else if (engine?.kind === "local") await this.runtime.install(engine);
      }
    } finally { this.startingInstall = false; }
  }
  async test(id: string) {
    if (this.runtime.busy || this.testing || this.startingInstall) throw new ApiError(409, "ocr_busy", "Wait for the current OCR operation to finish.");
    this.testing = true;
    try {
      const service = await this.service();
      const engine = service.listEngines().find((item) => item.id === id);
      if (!engine) throw new ApiError(404, "ocr_not_found", "OCR model not found.");
      const result = await service.extract({ sourceId: "ocr-settings-test", engineId: id, languages: engine.languages?.slice(0, 1) ?? ["en"], pages: [await ocrTestPage()] })
        .finally(() => service.close());
      if (!result.pages[0]?.text.trim()) throw new ApiError(502, "ocr_empty_test", "The model returned no text for the sample image.");
      return { ok: true };
    } finally { this.testing = false; }
  }
}
