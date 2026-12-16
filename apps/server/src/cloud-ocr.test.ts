import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createCanvas } from "@napi-rs/canvas";
import { PDFDocument } from "pdf-lib";
import { cloudOcrRuntime, gatewayPdf } from "./cloud-ocr.js";
import { writeEigenweltConnection } from "./eigenwelt-connection-store.js";
import { writeCachedEigenweltPaidManifest } from "./eigenwelt-paid-manifest.js";
import type { OcrPage } from "./ocr/types.js";
import type { ServerConfig } from "./types.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()?.(); });

async function png(width = 40, height = 20) {
  const canvas = createCanvas(width, height);
  canvas.getContext("2d").fillRect(0, 0, width / 2, height / 2);
  return new Uint8Array(await canvas.encode("png"));
}
async function page(): Promise<OcrPage> {
  return { pageNumber: 1, mimeType: "image/png", width: 40, height: 20, data: await png() };
}
async function pdfPage(): Promise<OcrPage> {
  const pdf = await PDFDocument.create();
  pdf.addPage([200, 300]).drawText("Scanned page", { x: 10, y: 250, size: 12 });
  return { pageNumber: 3, mimeType: "application/pdf", width: 200, height: 300, data: new Uint8Array(await pdf.save()) };
}
const context = () => ({ languages: [], signal: new AbortController().signal });
type Model = { model: string; name: string; provider: string; region: string; enabled: boolean; available: boolean };
const documentBytes = (body: Record<string, unknown>) => {
  const document = body.document as { type: string; document_url: string };
  expect(document.type).toBe("document_url");
  expect(document.document_url.startsWith("data:application/pdf;base64,")).toBe(true);
  return Buffer.from(document.document_url.slice("data:application/pdf;base64,".length), "base64");
};

/** One loopback server is both the platform and the member's paid gateway, as for an EU account. */
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "legalwork-cloud-ocr-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const config: ServerConfig = {
    configPath: join(root, "server.json"), host: "127.0.0.1", port: 0, token: "owner", hostToken: "host",
    approval: { mode: "auto", timeoutMs: 1000 }, corsOrigins: [], workspaces: [], authorizedRoots: [root],
    readOnly: false, startedAt: Date.now(), tokenSource: "cli", hostTokenSource: "cli", logFormat: "pretty", logRequests: false,
  };
  const eu: Model = { model: "document-ocr-eu", name: "LightOnOCR (EU)", provider: "Scaleway", region: "EU", enabled: true, available: true };
  const state = {
    models: [eu] as Model[], baseURL: "", configurationRequests: 0,
    gateway: [] as Array<{ authorization: string | null; body: Record<string, unknown> }>,
    answers: [] as Array<() => Response>,
    onConfiguration: async () => {},
    deployed: true,
  };
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const path = new URL(request.url).pathname;
    if (request.method === "GET" && path === "/api/desktop/document-ocr") {
      expect(request.headers.get("authorization")).toBe("Bearer platform-access");
      state.configurationRequests++;
      if (!state.deployed) return new Response("Not found", { status: 404 });
      await state.onConfiguration();
      return Response.json({ baseURL: state.baseURL, models: state.models });
    }
    if (request.method === "POST" && path === "/v1/ocr/document") {
      const body = await request.json() as Record<string, unknown>;
      state.gateway.push({ authorization: request.headers.get("authorization"), body });
      const answer = state.answers.shift();
      if (answer) return answer();
      return Response.json({ model: body.model, pages: [{ index: 0, markdown: "Recognized scan text" }], usage_info: { pages_processed: 1 } });
    }
    return new Response(null, { status: 404 });
  } });
  cleanups.push(() => server.stop(true));
  state.baseURL = server.url.origin;
  const previousURL = process.env.EIGENWELT_PLATFORM_URL;
  process.env.EIGENWELT_PLATFORM_URL = server.url.origin;
  cleanups.push(() => {
    if (previousURL === undefined) delete process.env.EIGENWELT_PLATFORM_URL;
    else process.env.EIGENWELT_PLATFORM_URL = previousURL;
  });
  await writeEigenweltConnection(config, { platformURL: server.url.origin, platformToken: "platform-access",
    accessTokenExpiresAt: Date.now() + 3600_000,
    account: { userId: "user-test", userName: null, userEmail: "test@example.com", orgId: "org-test", orgName: "Test organisation" } });
  await writeCachedEigenweltPaidManifest(config, { baseURL: `${server.url.origin}/v1`, apiKey: "subscription-secret", models: [] });
  return { config, eu, state, runtime: cloudOcrRuntime(config) };
}

test("the offered model is ready under the platform's name, provider and region", async () => {
  const { runtime, state, eu } = await fixture();
  expect(await runtime.state()).toEqual({ status: "ready", model: { model: "document-ocr-eu", name: "LightOnOCR (EU)", provider: "Scaleway", region: "EU" } });
  // Parallel pages and the settings view share one platform answer.
  await runtime.state();
  expect(state.configurationRequests).toBe(1);
  const disabled = await fixture();
  disabled.state.models = [{ ...eu, enabled: false }];
  expect(await disabled.runtime.state()).toMatchObject({ status: "disabled", model: { name: "LightOnOCR (EU)" } });
  const unavailable = await fixture();
  unavailable.state.models = [{ ...eu, available: false }];
  expect((await unavailable.runtime.state()).status).toBe("unavailable");
});

test("model IDs are opaque: any valid one is sent back as it is, the first of two is used, malformed ones are refused", async () => {
  const { runtime, state, eu } = await fixture();
  state.models = [{ ...eu, model: "lightonocr-3-0.8b.v2" }, { ...eu, model: "other-region" }];
  await runtime.recognize(undefined, await page(), context());
  expect(state.gateway[0]?.body.model).toBe("lightonocr-3-0.8b.v2");
  for (const model of ["Document OCR", "-leading-dash", "x".repeat(65), "with/slash"]) {
    const malformed = await fixture();
    malformed.state.models = [{ ...eu, model }];
    expect((await malformed.runtime.state()).status).toBe("unavailable");
    await expect(malformed.runtime.recognize(undefined, await page(), context())).rejects.toThrow("unavailable");
    expect(malformed.state.gateway).toHaveLength(0);
  }
});

test("a platform that does not serve the configuration yet offers no cloud OCR and receives nothing", async () => {
  const { runtime, state } = await fixture();
  state.deployed = false;
  expect(await runtime.state()).toEqual({ status: "not-offered" });
  await expect(runtime.recognize(undefined, await page(), context())).rejects.toThrow("does not offer cloud OCR");
  const empty = await fixture();
  empty.state.models = [];
  expect(await empty.runtime.state()).toEqual({ status: "not-offered" });
  expect(state.gateway).toHaveLength(0);
});

test("a PDF page goes to the account's gateway as it is, with the subscription key, and returns text only", async () => {
  const { runtime, state } = await fixture();
  const pdf = await pdfPage();
  const content = await runtime.recognize("document-ocr-eu", pdf, context());
  expect(content).toEqual({ text: "Recognized scan text", regions: [], truncated: false });
  expect(state.gateway).toHaveLength(1);
  const [call] = state.gateway;
  expect(call.authorization).toBe("Bearer subscription-secret");
  // The gateway accepts exactly these fields.
  expect(Object.keys(call.body).sort()).toEqual(["document", "model"]);
  expect(call.body.model).toBe("document-ocr-eu");
  expect(documentBytes(call.body).equals(Buffer.from(pdf.data))).toBe(true);
});

test("an image page is wrapped into a single-page PDF", async () => {
  const { runtime, state } = await fixture();
  await runtime.recognize("document-ocr-eu", await page(), context());
  const sent = await PDFDocument.load(documentBytes(state.gateway[0]!.body));
  expect(sent.getPageCount()).toBe(1);
});

test("a read keeps the model it started with: a page fails once the platform names another", async () => {
  const { runtime, state, eu } = await fixture();
  state.models = [{ ...eu, model: "document-ocr-eu-2" }];
  await expect(runtime.recognize("document-ocr-eu", await page(), context())).rejects.toThrow("changed to another model");
  expect(state.gateway).toHaveLength(0);
});

test("busy and failed-before-charge answers are retried; refusals and lost answers are not", async () => {
  const { runtime, state } = await fixture();
  state.answers.push(() => new Response(null, { status: 429 }), () => new Response(null, { status: 503 }));
  expect((await runtime.recognize("document-ocr-eu", await page(), context())).text).toBe("Recognized scan text");
  expect(state.gateway).toHaveLength(3);

  state.gateway.length = 0;
  state.answers.push(() => new Response(null, { status: 403, headers: { "X-Eigenwelt-OCR-Dispatch": "denied" } }));
  await expect(runtime.recognize("document-ocr-eu", await page(), context())).rejects.toThrow("cannot use cloud OCR");
  expect(state.gateway).toHaveLength(1);

  state.gateway.length = 0;
  state.answers.push(() => new Response(null, { status: 504 }));
  await expect(runtime.recognize("document-ocr-eu", await page(), context())).rejects.toThrow("HTTP 504");
  expect(state.gateway).toHaveLength(1);

  state.gateway.length = 0;
  state.answers.push(() => new Response(null, { status: 413 }));
  await expect(runtime.recognize("document-ocr-eu", await page(), context())).rejects.toThrow("too large for cloud OCR");

  state.answers.push(() => Response.json({ model: "other-model", pages: [{ index: 0, markdown: "x" }] }));
  await expect(runtime.recognize("document-ocr-eu", await page(), context())).rejects.toThrow("invalid result");
});

test("disabled and foreign-gateway configurations never receive a page or the key", async () => {
  const disabled = await fixture();
  disabled.state.models = [{ ...disabled.eu, enabled: false }];
  await expect(disabled.runtime.recognize("document-ocr-eu", await page(), context())).rejects.toThrow("not available for your firm");
  expect(disabled.state.gateway).toHaveLength(0);

  const foreign = await fixture();
  foreign.state.baseURL = "https://other-gateway.example.com";
  expect((await foreign.runtime.state()).status).toBe("unavailable");
  await expect(foreign.runtime.recognize("document-ocr-eu", await page(), context())).rejects.toThrow("unavailable");
  expect(foreign.state.gateway).toHaveLength(0);
});

test("signing out, or signing out while the configuration loads, sends nothing", async () => {
  const loading = await fixture();
  loading.state.onConfiguration = async () => { await writeEigenweltConnection(loading.config, { platformToken: null, account: null }); };
  await expect(loading.runtime.recognize("document-ocr-eu", await page(), context())).rejects.toThrow("Sign in");
  expect(loading.state.gateway).toHaveLength(0);
  expect(await loading.runtime.state()).toEqual({ status: "disconnected" });
});

test("PDF pages above the gateway's limit fail without being sent; images shrink below it", async () => {
  const pdf = await pdfPage();
  expect(await gatewayPdf(pdf)).toBe(pdf.data);
  await expect(gatewayPdf(pdf, pdf.data.byteLength - 1)).rejects.toThrow("too large for cloud OCR");
  const canvas = createCanvas(600, 400);
  const draw = canvas.getContext("2d");
  for (let x = 0; x < 600; x += 3) for (let y = 0; y < 400; y += 3) { draw.fillStyle = `rgb(${x % 256},${y % 256},${(x * y) % 256})`; draw.fillRect(x, y, 3, 3); }
  const large = new Uint8Array(await canvas.encode("png"));
  const full = await gatewayPdf({ pageNumber: 1, mimeType: "image/png", width: 600, height: 400, data: large });
  const limit = Math.floor(full.byteLength / 3);
  expect((await gatewayPdf({ pageNumber: 1, mimeType: "image/png", width: 600, height: 400, data: large }, limit)).byteLength).toBeLessThanOrEqual(limit);
});
