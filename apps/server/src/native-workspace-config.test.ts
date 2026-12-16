import { expect, test } from "bun:test";
import { Config } from "@opencode/schema/config";
import { Schema } from "effect";
import { projectDocuments } from "./native-workspace-config.js";

const document = (value: unknown) => Schema.decodeUnknownSync(Config.Info)(value);

test("settings projection keeps every document's permission rules in engine order", () => {
  const generated = document({ permissions: [{ action: "webfetch", resource: "*", effect: "deny" }] });
  const project = document({ permissions: [{ action: "external_directory", resource: "*", effect: "ask" }] });
  expect(projectDocuments([generated, project]).permissions).toEqual([
    { action: "webfetch", resource: "*", effect: "deny" },
    { action: "external_directory", resource: "*", effect: "ask" },
  ]);
});
