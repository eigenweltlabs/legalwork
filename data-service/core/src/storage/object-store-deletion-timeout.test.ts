import { afterEach, expect, it, vi } from "vitest";

const identity = vi.hoisted(() => ({ token: vi.fn() }));
vi.mock("google-auth-library", () => ({
  GoogleAuth: class { getAccessToken = identity.token; },
  Impersonated: class {},
}));
import { objectStore } from "./object-store.ts";

afterEach(() => { vi.unstubAllEnvs(); identity.token.mockReset(); });

function store() {
  vi.stubEnv("STORAGE_S3_ENDPOINT", "https://storage.googleapis.com");
  vi.stubEnv("STORAGE_S3_REGION", "europe-west3");
  vi.stubEnv("STORAGE_S3_BUCKET", "synthetic-no-requests");
  vi.stubEnv("STORAGE_S3_ACCESS_KEY_ID", "");
  vi.stubEnv("STORAGE_S3_SECRET_ACCESS_KEY", "");
  vi.stubEnv("STORAGE_GCS_SERVICE_ACCOUNT", "");
  return objectStore();
}

it("cancels deletion while Google identity middleware is stalled before HTTP", async () => {
  const controller = new AbortController();
  let entered!: () => void;
  const inMiddleware = new Promise<void>(resolve => { entered = resolve; });
  identity.token.mockImplementation(() => { entered(); return new Promise(() => {}); });
  const removal = store().remove(["tasks/synthetic/unreachable"], controller.signal);
  await inMiddleware;
  const assertion = expect(removal).rejects.toThrow("synthetic credential deadline");
  controller.abort(new Error("synthetic credential deadline"));
  await assertion;
});

it("does not start credential or storage work for an already cancelled delete", async () => {
  const controller = new AbortController(); controller.abort(new Error("already cancelled"));
  await expect(store().remove(["tasks/synthetic/unreachable"], controller.signal)).rejects.toThrow("already cancelled");
  expect(identity.token).not.toHaveBeenCalled();
});
