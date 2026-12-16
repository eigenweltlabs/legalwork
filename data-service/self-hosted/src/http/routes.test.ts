import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { dataRouteFiles, renderRoutes } from "../../scripts/routes.mjs";
import { matchRoute } from "./server";

it("serves exactly data-service-core's routes (run `pnpm --filter @legalwork/data-service routes` after updating it)", () => {
  expect(readFileSync(path.resolve(__dirname, "routes.generated.ts"), "utf8")).toBe(renderRoutes(dataRouteFiles()));
});

it("matches static paths before dynamic ones and decodes parameters", () => {
  expect(matchRoute("/api/hub/listing")?.route.path).toBe("/api/hub/listing");
  expect(matchRoute("/api/hub/3f1a")?.params).toEqual({ id: "3f1a" });
  expect(matchRoute("/api/projects/p1/blobs/ab%2Fcd/2")?.params).toEqual({ id: "p1", sha: "ab/cd", index: "2" });
  expect(matchRoute("/api/billing")).toBeNull();
  expect(matchRoute("/api/data-plane/state")).toBeNull();
});
