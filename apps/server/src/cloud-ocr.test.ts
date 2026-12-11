import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createCanvas } from "@napi-rs/canvas";
import { cloudOcrRuntime, gatewayPng } from "./cloud-ocr.js";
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
const context = () => ({ languages: [], signal: new AbortController().signal });
type Model = { model: string; name: string; region: string; enabled: boolean; available: boolean };

/** One loopback server is both the platform and the member's paid gateway, as for an EU account. */
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "legalwork-cloud-ocr-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const config: ServerConfig = {
    configPath: join(root, "server.json"), host: "127.0.0.1", port: 0, token: "owner", hostToken: "host",
    approval: { mode: "auto", timeoutMs: 1000 }, corsOrigins: [], workspaces: [], authorizedRoots: [root],
    readOnly: false, startedAt: Date.now(), tokenSource: "cli", hostTokenSource: "cli", logFormat: "pretty", logRequests: false,
  };
  const eu: Model = { model: "google-document-ocr-eu", name: "Google Document OCR (EU)", region: "EU", enabled: true, available: true };
  const state = {
    models: [eu] as Model[], baseURL: "", configurationRequests: 0,
    gateway: [] as Array<{ authorization: string | null; body: Record<string, unknown> }>,
    answers: [] as Array<() => Response>,
    onConfiguration: async () => {},
    deployed: true,
  };
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const path = new URL(request.url).pathname;
    if (request.method === "GET" && path === "/api/desktop/ocr") {
      expect(request.headers.get("authorization")).toBe("Bearer platform-access");
      state.configurationRequests++;
      if (!state.deployed) return new Response("Not found", { status: 404 });
      await state.onConfiguration();
      return Response.json({ baseURL: state.baseURL, models: state.models });
    }
    if (request.method === "POST" && path === "/v1/ocr/google-document-ai") {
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

test("the home-region model is ready; the other region is not offered", async () => {
  const { runtime, state } = await fixture();
  expect(await runtime.status("google-document-ocr-eu")).toBe("ready");
  expect(await runtime.status("google-document-ocr-us")).toBe("not-offered");
  // Parallel pages and the settings view share one platform answer.
  expect(state.configurationRequests).toBe(1);
  const disabled = await fixture();
  disabled.state.models = [{ ...disabled.eu, enabled: false }];
  expect(await disabled.runtime.status("google-document-ocr-eu")).toBe("disabled");
  const unavailable = await fixture();
  unavailable.state.models = [{ ...unavailable.eu, available: false }];
  expect(await unavailable.runtime.status("google-document-ocr-eu")).toBe("unavailable");
});

test("a platform that does not serve the configuration yet offers no cloud OCR and receives nothing", async () => {
  const { runtime, state } = await fixture();
  state.deployed = false;
  expect(await runtime.status("google-document-ocr-eu")).toBe("not-offered");
  await expect(runtime.recognize("google-document-ocr-eu", await page(), context())).rejects.toThrow("other Google Document OCR");
  expect(state.gateway).toHaveLength(0);
});

test("a page goes to the account's gateway as one inline PNG with the subscription key and returns text only", async () => {
  const { runtime, state } = await fixture();
  const content = await runtime.recognize("google-document-ocr-eu", await page(), context());
  expect(content).toEqual({ text: "Recognized scan text", regions: [], truncated: false });
  expect(state.gateway).toHaveLength(1);
  const [call] = state.gateway;
  expect(call.authorization).toBe("Bearer subscription-secret");
  // The gateway accepts exactly these fields.
  expect(Object.keys(call.body).sort()).toEqual(["document", "model"]);
  expect(call.body.model).toBe("google-document-ocr-eu");
  const document = call.body.document as { type: string; image_url: string };
  expect(document.type).toBe("image_url");
  expect(document.image_url.startsWith("data:image/png;base64,iVBORw0KGgo")).toBe(true);
});

test("busy and failed-before-charge answers are retried; refusals and lost answers are not", async () => {
  const { runtime, state } = await fixture();
  state.answers.push(() => new Response(null, { status: 429 }), () => new Response(null, { status: 503 }));
  expect((await runtime.recognize("google-document-ocr-eu", await page(), context())).text).toBe("Recognized scan text");
  expect(state.gateway).toHaveLength(3);

  state.gateway.length = 0;
  state.answers.push(() => new Response(null, { status: 403, headers: { "X-Eigenwelt-OCR-Dispatch": "denied" } }));
  await expect(runtime.recognize("google-document-ocr-eu", await page(), context())).rejects.toThrow("cannot use cloud OCR");
  expect(state.gateway).toHaveLength(1);

  state.gateway.length = 0;
  state.answers.push(() => new Response(null, { status: 504 }));
  await expect(runtime.recognize("google-document-ocr-eu", await page(), context())).rejects.toThrow("HTTP 504");
  expect(state.gateway).toHaveLength(1);

  state.gateway.length = 0;
  state.answers.push(() => Response.json({ model: "google-document-ocr-us", pages: [{ index: 0, markdown: "x" }] }));
  await expect(runtime.recognize("google-document-ocr-eu", await page(), context())).rejects.toThrow("invalid result");
});

test("disabled, other-region and foreign-gateway configurations never receive a page or the key", async () => {
  const disabled = await fixture();
  disabled.state.models = [{ ...disabled.eu, enabled: false }];
  await expect(disabled.runtime.recognize("google-document-ocr-eu", await page(), context())).rejects.toThrow("not available for your firm");
  await expect(disabled.runtime.recognize("google-document-ocr-us", await page(), context())).rejects.toThrow("other Google Document OCR");
  expect(disabled.state.gateway).toHaveLength(0);

  const foreign = await fixture();
  foreign.state.baseURL = "https://other-gateway.example.com";
  expect(await foreign.runtime.status("google-document-ocr-eu")).toBe("unavailable");
  await expect(foreign.runtime.recognize("google-document-ocr-eu", await page(), context())).rejects.toThrow("unavailable");
  expect(foreign.state.gateway).toHaveLength(0);
});

test("signing out, or signing out while the configuration loads, sends nothing", async () => {
  const loading = await fixture();
  loading.state.onConfiguration = async () => { await writeEigenweltConnection(loading.config, { platformToken: null, account: null }); };
  await expect(loading.runtime.recognize("google-document-ocr-eu", await page(), context())).rejects.toThrow("Sign in");
  expect(loading.state.gateway).toHaveLength(0);
  expect(await loading.runtime.status("google-document-ocr-eu")).toBe("disconnected");
});

test("other image types become PNG and oversized pages shrink below the gateway limit", async () => {
  const canvas = createCanvas(600, 400);
  const draw = canvas.getContext("2d");
  for (let x = 0; x < 600; x += 3) for (let y = 0; y < 400; y += 3) { draw.fillStyle = `rgb(${x % 256},${y % 256},${(x * y) % 256})`; draw.fillRect(x, y, 3, 3); }
  const jpeg = new Uint8Array(await canvas.encode("jpeg"));
  const converted = await gatewayPng({ pageNumber: 1, mimeType: "image/jpeg", width: 600, height: 400, data: jpeg });
  expect(Buffer.from(converted.subarray(0, 8)).toString("hex")).toBe("89504e470d0a1a0a");
  const large = new Uint8Array(await canvas.encode("png"));
  const limit = Math.floor(large.byteLength / 3);
  const shrunk = await gatewayPng({ pageNumber: 1, mimeType: "image/png", width: 600, height: 400, data: large }, limit);
  expect(shrunk.byteLength).toBeLessThanOrEqual(limit);
  const small = await png();
  expect(await gatewayPng({ pageNumber: 1, mimeType: "image/png", width: 40, height: 20, data: small })).toBe(small);
});
