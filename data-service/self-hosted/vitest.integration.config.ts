import { defineConfig } from "vitest/config";

// A fresh database with this service's own migrations (src/test/setup.ts).
// Locally the gateway compose provides Postgres on :5433. Override with TEST_DATABASE_URL.
const url = process.env.TEST_DATABASE_URL ?? "postgresql://postgres:postgres@localhost:5432/data_service_test";

export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/__integration__/**/*.test.ts"],
    globalSetup: ["src/test/setup.ts"],
    env: {
      DATABASE_URL: url,
      DATA_SERVICE_PUBLIC_URL: "https://data.firm.test",
      HUB_SECRET_ENC_KEY: Buffer.alloc(32, 9).toString("base64"),
      HUB_SECRET_ENC_KEY_VERSION: "1",
      BACK_OFFICE_AUDIT_ENCRYPTION_KEY: "b2".repeat(32),
    },
    fileParallelism: false,
    testTimeout: 30_000,
  },
});
