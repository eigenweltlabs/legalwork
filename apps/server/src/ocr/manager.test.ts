import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { OcrManager } from "./manager.js";
import { ocrTestPage } from "./runtime.js";
import type { CloudOcrRuntime } from "./index.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });
async function manager() {
  const root = await mkdtemp(join(tmpdir(), "ocr-settings-")); roots.push(root);
  return new OcrManager(root);
}
const input = { label: "Multilingual OCR", endpoint: "https://example.com/v1/chat/completions", model: "vision-model", apiKey: "test-secret-123", languages: ["en", "de", "ar", "ja"] };

test("localhost custom APIs can omit authentication, persist their type and become the default", async () => {
  const ocr = await manager();
  for (const kind of ["paddleocr", "mistral-ocr", "chat-completions"]) {
    const id = await ocr.saveServer({ ...input, endpoint: "http://localhost:8080/ocr", kind, authentication: "none", apiKey: undefined });
    await ocr.setDefault(id);
    const view = await new OcrManager(ocr.runtime.root).view();
    expect(view.engines.find((engine) => engine.id === id)).toMatchObject({ kind, authentication: "none", keyConfigured: false, status: "ready" });
    expect(view.defaultEngineId).toBe(id);
    await ocr.removeServer(id);
  }
});

test("auth changes never retain or forward old credentials to another origin", async () => {
  const ocr = await manager();
  const id = await ocr.saveServer(input);
  const original = (await ocr.store.read()).engines.find((engine) => engine.id === id);
  if (!original || original.kind === "local" || original.kind === "cloud-ocr" || !original.apiKeyRef) throw new Error("Missing credential");
  await expect(ocr.saveServer({ ...input, authentication: "none", apiKey: undefined }, id)).rejects.toThrow("localhost");
  const localInput = { ...input, kind: "paddleocr", endpoint: "http://127.0.0.1:8080/layout-parsing", authentication: "none", apiKey: undefined };
  await ocr.saveServer(localInput, id);
  expect(await ocr.vault.get(original.apiKeyRef)).toBeUndefined();
  await expect(ocr.saveServer({ ...localInput, authentication: "api-key" }, id)).rejects.toThrow("Enter an API key");
  await expect(ocr.saveServer({ ...localInput, endpoint: "https://example.com/ocr" }, id)).rejects.toThrow("localhost");
  await ocr.saveServer({ ...localInput, authentication: "api-key", apiKey: "new-key" }, id);
  expect((await ocr.view()).engines.find((engine) => engine.id === id)).toMatchObject({ kind: "paddleocr", authentication: "api-key", keyConfigured: true });
});

test("only a completed local installation can replace the default", async () => {
  const ocr = await manager();
  const serverId = await ocr.saveServer(input);
  await ocr.setDefault(serverId);
  const rejectSelection = async () => {
    await expect(ocr.setDefault("local-fast")).rejects.toThrow("Download and finish setting up");
    expect((await ocr.store.read()).defaultEngineId).toBe(serverId);
  };
  await rejectSelection();
  // Files alone are not enough: the installer must have finished its sample check.
  const { python, modelDirectory } = ocr.runtime.local;
  await mkdir(dirname(python), { recursive: true });
  await mkdir(modelDirectory, { recursive: true });
  await writeFile(python, "test runtime fixture");
  const asset = join(modelDirectory, "test-asset");
  await writeFile(asset, "test model fixture");
  await writeFile(join(modelDirectory, "pp-ocrv6-small.json"), JSON.stringify({ det: asset, rec: asset, cls: asset, keys: asset }));
  await rejectSelection();
  await writeFile(join(ocr.runtime.root, "pp-ocrv6-small.ready"), "1\n");
  await ocr.setDefault("local-fast");
  expect((await ocr.store.read()).defaultEngineId).toBe("local-fast");
  await ocr.setDefault(serverId);
  await rm(asset);
  await rejectSelection();
});

test("server models without stored credentials cannot become the default", async () => {
  const ocr = await manager();
  const id = await ocr.saveServer(input);
  const engine = (await ocr.store.read()).engines.find((item) => item.id === id);
  if (engine?.kind !== "chat-completions" || !engine.apiKeyRef) throw new Error("Missing server engine");
  await ocr.vault.set(engine.apiKeyRef);
  await expect(ocr.setDefault(id)).rejects.toThrow("Add an API key");
  expect((await ocr.store.read()).defaultEngineId).toBe("local-fast");
});

test("persists choices across restarts without exposing API keys or secret references", async () => {
  const ocr = await manager();
  const id = await ocr.saveServer(input);
  await ocr.setDefault(id);
  const reopened = new OcrManager(ocr.runtime.root);
  const view = await reopened.view();
  expect(view.defaultEngineId).toBe(id);
  expect(view.engines.find((engine) => engine.id === id)).toMatchObject({ keyConfigured: true, languages: input.languages });
  expect(JSON.stringify(view)).not.toContain(input.apiKey);
  expect(JSON.stringify(view)).not.toContain("apiKeyRef");
  expect(await readFile(ocr.store.path, "utf8")).not.toContain(input.apiKey);
  expect((await readFile(ocr.vault.path)).includes(Buffer.from(input.apiKey))).toBe(false);
  expect((await stat(ocr.vault.path)).mode & 0o777).toBe(0o600);
});

test("blank key preserves credentials, origin changes require replacement, deletion resets default", async () => {
  const ocr = await manager();
  const id = await ocr.saveServer(input);
  const previous = (await ocr.store.read()).engines.find((engine) => engine.id === id);
  if (previous?.kind !== "chat-completions" || !previous.apiKeyRef) throw new Error("Missing engine");
  await ocr.saveServer({ ...input, label: "Renamed", apiKey: undefined }, id);
  expect(await ocr.vault.get(previous.apiKeyRef)).toBe(input.apiKey);
  await expect(ocr.saveServer({ ...input, endpoint: "https://another.example.com/chat/completions", apiKey: undefined }, id)).rejects.toThrow("Enter an API key");
  await ocr.saveServer({ ...input, apiKey: "replacement" }, id);
  expect(await ocr.vault.get(previous.apiKeyRef)).toBeUndefined();
  await ocr.setDefault(id);
  await ocr.removeServer(id);
  expect((await ocr.view()).defaultEngineId).toBe("local-fast");
  expect((await ocr.view()).engines).toHaveLength(2);
  await expect(ocr.removeServer("local-fast")).rejects.toThrow("Custom OCR model not found");
});

test("rejects unsafe configuration and serializes concurrent updates", async () => {
  const ocr = await manager();
  await expect(ocr.saveServer({ ...input, endpoint: "http://example.com/chat/completions" })).rejects.toThrow("Check the name");
  await expect(ocr.saveServer({ ...input, endpoint: "https://example.com/chat?key=secret" })).rejects.toThrow("Check the name");
  await expect(ocr.saveServer({ ...input, languages: ["not a language"] })).rejects.toThrow("Check the name");
  await expect(ocr.setDefault("unknown")).rejects.toThrow("not found");
  await Promise.all([ocr.saveServer(input), ocr.saveServer({ ...input, label: "Second" })]);
  expect((await ocr.view()).engines).toHaveLength(4);
});

test("sample test uses saved server credentials and returns no model content", async () => {
  let received = false;
  const server = Bun.serve({ port: 0, fetch: async (request) => {
    expect(request.headers.get("authorization")).toBe(`Bearer ${input.apiKey}`);
    const body = await request.text();
    expect(body).toContain("data:image/png;base64,");
    received = true;
    return Response.json({ choices: [{ message: { content: "Agreement English. Vertrag German." }, finish_reason: "stop" }] });
  } });
  try {
    const ocr = await manager();
    const id = await ocr.saveServer({ ...input, endpoint: `http://127.0.0.1:${server.port}/v1/chat/completions` });
    expect(await ocr.test(id)).toEqual({ ok: true });
    expect(received).toBe(true);
  } finally { server.stop(true); }
});

type CloudStatus = Awaited<ReturnType<CloudOcrRuntime["state"]>>["status"];
const offered = { model: "document-ocr-eu", name: "LightOnOCR (EU)", provider: "Scaleway", region: "EU" };
/** A platform offering one model; `models` lists what each page was sent to. */
function cloudRuntime(initial: CloudStatus) {
  const cloud = { status: initial, model: offered, models: [] as Array<string | undefined> };
  const runtime: CloudOcrRuntime = {
    state: async () => cloud.status === "not-offered" || cloud.status === "disconnected" ? { status: cloud.status } : { status: cloud.status, model: cloud.model },
    recognize: async (model) => { cloud.models.push(model); return { text: "Cloud text", regions: [], truncated: false }; },
  };
  return { cloud, runtime };
}

test("managed cloud OCR shows under the platform's name while offered, needs a ready account, and cannot be edited", async () => {
  const root = await mkdtemp(join(tmpdir(), "ocr-settings-")); roots.push(root);
  const { cloud, runtime } = cloudRuntime("disabled");
  const ocr = new OcrManager(root, undefined, undefined, runtime);
  let view = await ocr.view();
  expect(view.engines.map((engine) => engine.id)).toEqual(["local-fast", "local-quality", "cloud-ocr"]);
  expect(view.engines[2]).toMatchObject({ kind: "cloud-ocr", managed: true, status: "disabled", keyConfigured: false,
    label: "LightOnOCR (EU)", model: "document-ocr-eu", provider: "Scaleway", region: "EU" });
  expect(view.engines[2].endpoint).toBeUndefined();
  // Each state says what is missing: a firm that turned it off is not asked to sign in.
  await expect(ocr.setDefault("cloud-ocr")).rejects.toThrow("not available for your firm");
  cloud.status = "disconnected";
  await expect(ocr.setDefault("cloud-ocr")).rejects.toThrow("Sign in");
  // Without a model from the platform the engine keeps a neutral name.
  expect((await ocr.view()).engines[2]).toMatchObject({ label: "Eigenwelt cloud OCR", provider: undefined, status: "disconnected" });

  cloud.status = "ready";
  await ocr.setDefault("cloud-ocr");
  const service = await ocr.service();
  expect(service.listEngines().find((engine) => engine.id === "cloud-ocr")).toMatchObject({ execution: "remote", regions: false, input: "pdf", label: "LightOnOCR (EU)" });
  await service.extract({ sourceId: "test", engineId: "cloud-ocr", languages: ["en"], pages: [await ocrTestPage()] });
  // The service keeps the model it was built with.
  expect(cloud.models).toEqual(["document-ocr-eu"]);
  // A new model from the platform changes what a read is cached under.
  const before = (await ocr.serviceSnapshot()).fingerprint;
  cloud.model = { ...offered, model: "document-ocr-eu-2" };
  expect((await ocr.serviceSnapshot()).fingerprint).not.toBe(before);
  cloud.model = offered;

  await expect(ocr.saveServer(input, "cloud-ocr")).rejects.toThrow("Custom OCR model not found");
  await expect(ocr.removeServer("cloud-ocr")).rejects.toThrow("Custom OCR model not found");
  // Nothing about the cloud engine is saved.
  expect(await readFile(ocr.store.path, "utf8")).not.toContain("cloud-ocr");

  // Cloud OCR the platform no longer offers disappears, and the small local model reads instead.
  cloud.status = "not-offered";
  view = await ocr.view();
  expect(view.engines.map((engine) => engine.id)).toEqual(["local-fast", "local-quality"]);
  expect(view.defaultEngineId).toBe("local-fast");
});

test("cloud OCR reads by default while the firm offers it, and the member's own model whenever it does not", async () => {
  const root = await mkdtemp(join(tmpdir(), "ocr-settings-")); roots.push(root);
  const { cloud, runtime } = cloudRuntime("ready");
  let firmDefault: string | null = null;
  const ocr = new OcrManager(root, async () => ({ engines: [], defaultEngineId: firmDefault, allowCustom: true, resolveFirmKey: async () => undefined }), undefined, runtime);
  const reads = async () => {
    const view = await ocr.view(), service = await ocr.service(), member = await ocr.memberSettings();
    expect(service.defaultEngineId).toBe(view.defaultEngineId);
    if (firmDefault === null) expect(member.defaultEngineId).toBe(view.defaultEngineId);
    return [view.defaultEngineId, view.fallbackEngineId];
  };
  expect(await reads()).toEqual(["cloud-ocr", "local-fast"]);
  for (const status of ["disabled", "unavailable", "disconnected", "not-offered"] as const) {
    cloud.status = status;
    expect(await reads()).toEqual(["local-fast", undefined]);
  }
  cloud.status = "ready";
  expect(await reads()).toEqual(["cloud-ocr", "local-fast"]);

  // A model the member chooses while cloud OCR is on is used instead of it.
  const id = await ocr.saveServer(input);
  await ocr.setDefault(id);
  expect(await reads()).toEqual([id, undefined]);
  // Back to cloud OCR, that model reads whenever cloud OCR cannot.
  await ocr.setDefault("cloud-ocr");
  expect(await reads()).toEqual(["cloud-ocr", id]);
  cloud.status = "disabled";
  expect(await reads()).toEqual([id, undefined]);
  cloud.status = "ready";
  expect(await reads()).toEqual(["cloud-ocr", id]);
  // Removing it leaves the small local model as the fallback.
  await ocr.removeServer(id);
  expect(await reads()).toEqual(["cloud-ocr", "local-fast"]);

  // A local model chosen while cloud OCR is on keeps scans on this computer.
  const saved = await ocr.store.read();
  await writeFile(ocr.store.path, JSON.stringify({ ...saved, defaultEngineId: "local-fast", automaticDefault: false }));
  expect(await reads()).toEqual(["local-fast", undefined]);
  // A model saved before cloud OCR existed becomes the fallback.
  await writeFile(ocr.store.path, JSON.stringify({ ...saved, defaultEngineId: "local-quality", automaticDefault: undefined }));
  expect(await reads()).toEqual(["cloud-ocr", "local-quality"]);
  cloud.status = "disabled";
  expect(await reads()).toEqual(["local-quality", undefined]);
  cloud.status = "ready";

  // The firm's default decides; cloud OCR it names, also under its former regional ID, gives way to the member's own model.
  firmDefault = "local-fast";
  expect(await reads()).toEqual(["local-fast", undefined]);
  for (const firmCloud of ["cloud-ocr", "cloud-google-eu"]) {
    firmDefault = firmCloud;
    cloud.status = "ready";
    expect(await reads()).toEqual(["cloud-ocr", "local-quality"]);
    cloud.status = "disabled";
    expect(await reads()).toEqual(["local-quality", undefined]);
  }
});

test("settings saved before cloud OCR gain the built-in cloud engine without losing their own", async () => {
  const ocr = await manager();
  const id = await ocr.saveServer(input);
  const saved = await ocr.store.read();
  await writeFile(ocr.store.path, JSON.stringify({ ...saved, engines: saved.engines.filter((engine) => engine.kind !== "cloud-ocr") }));
  expect((await ocr.store.read()).engines.map((engine) => engine.id)).toEqual(["local-fast", "local-quality", "cloud-ocr", id]);
});

test("settings saved by version 0.3.32 read with one cloud engine in place of the two regional ones", async () => {
  const ocr = await manager();
  const id = await ocr.saveServer(input);
  const own = (await ocr.store.read()).engines.filter((engine) => engine.kind !== "cloud-ocr");
  const regional = [
    { id: "cloud-google-eu", label: "Google Document OCR (EU)", kind: "cloud-ocr", model: "google-document-ocr-eu" },
    { id: "cloud-google-us", label: "Google Document OCR (US)", kind: "cloud-ocr", model: "google-document-ocr-us" },
  ];
  const legacy = { version: 1, defaultEngineId: id, automaticDefault: true, pageTimeoutMs: 120000, engines: [...own, ...regional] };
  await writeFile(ocr.store.path, JSON.stringify(legacy));
  let settings = await ocr.store.read();
  expect(settings.engines.map((engine) => engine.id)).toEqual(["local-fast", "local-quality", "cloud-ocr", id]);
  expect(settings).toMatchObject({ defaultEngineId: id, automaticDefault: true });
  // A default naming a regional engine meant cloud OCR while offered: the small local model becomes the fallback.
  for (const cloudDefault of ["cloud-google-eu", "cloud-google-us"]) {
    await writeFile(ocr.store.path, JSON.stringify({ ...legacy, defaultEngineId: cloudDefault, automaticDefault: false }));
    settings = await ocr.store.read();
    expect(settings).toMatchObject({ defaultEngineId: "local-fast", automaticDefault: true });
    expect(settings.engines.filter((engine) => engine.kind === "cloud-ocr")).toEqual([{ id: "cloud-ocr", label: "Eigenwelt cloud OCR", kind: "cloud-ocr" }]);
  }
  // Saving drops the cloud engines, so version 0.3.32 can still read the file and adds its own.
  await writeFile(ocr.store.path, JSON.stringify(legacy));
  await ocr.saveServer({ ...input, label: "Renamed" }, id);
  const written = JSON.parse(await readFile(ocr.store.path, "utf8"));
  expect(written.engines.map((engine: { id: string }) => engine.id)).toEqual(["local-fast", "local-quality", id]);
  expect(Object.keys(written).sort()).toEqual(["automaticDefault", "defaultEngineId", "engines", "pageTimeoutMs", "version"]);
  await expect(ocr.store.write({ ...settings, defaultEngineId: "cloud-ocr" })).rejects.toThrow("Invalid OCR configuration");
});
