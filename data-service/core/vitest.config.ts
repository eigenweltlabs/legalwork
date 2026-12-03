import { defineConfig } from "vitest/config";

// Unit tests: no database, no network. The platform and the data service
// test this code against Postgres with their own hosts.
export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
  },
});
