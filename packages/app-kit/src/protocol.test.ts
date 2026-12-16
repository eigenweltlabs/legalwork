import { describe, expect, test } from "bun:test";
import * as contract from "@legalwork/types/apps";
import { clipIssue } from "./issues";
import * as local from "./protocol";
import { appErrorCode } from "./sdk/errors";

// The frame's bundle repeats a few values of @legalwork/types/apps so zod stays out of it. These hold them to it.

describe("protocol.ts repeats the contract", () => {
  test("constants", () => {
    expect(local.APP_BRIDGE).toBe(contract.APP_BRIDGE);
    expect(local.APP_MODULES_GLOBAL).toBe(contract.APP_MODULES_GLOBAL);
    expect(local.APP_START_GLOBAL).toBe(contract.APP_START_GLOBAL);
  });

  test("limits", () => {
    expect(local.ISSUE_MESSAGE_MAX).toBe(contract.AppIssueSchema.shape.message.maxLength ?? Number.NaN);
    expect(local.ISSUE_MESSAGE_MAX).toBe(contract.AppIssueSchema.shape.hint.unwrap().maxLength ?? Number.NaN);
    expect(local.ISSUE_FILE_MAX).toBe(contract.AppIssueSchema.shape.file.unwrap().maxLength ?? Number.NaN);
    expect(local.TOAST_MAX).toBe(contract.AppBridgeParams["ui.toast"].shape.message.maxLength ?? Number.NaN);
    const title = contract.AppBridgeNoticeSchema.options.find((option) => option.shape.notice.value === "title");
    expect(title && "title" in title.shape ? title.shape.title.maxLength : null).toBe(local.TITLE_MAX);
  });

  test("what the frame answers when LegalWork asks it something fits the contract", () => {
    // bridge.ts posts exactly these two shapes for an ask.
    expect(contract.AppBridgeAnswerSchema.safeParse({ lw: local.APP_BRIDGE, answer: 3, ok: true, result: { outline: "# App", settled: true } }).success).toBe(true);
    expect(contract.AppBridgeAnswerSchema.safeParse({ lw: local.APP_BRIDGE, answer: 3, ok: false, error: "x".repeat(local.ISSUE_MESSAGE_MAX) }).success).toBe(true);
    expect(contract.AppBridgeAnswerSchema.safeParse({ lw: local.APP_BRIDGE, answer: 3, ok: false, error: "x".repeat(local.ISSUE_MESSAGE_MAX + 1) }).success).toBe(false);
    expect(contract.AppAgentMethodSchema.options).toEqual(["agent.view", "agent.use"]);
  });

  test("error codes", () => {
    for (const code of contract.AppBridgeErrorCodeSchema.options) expect(appErrorCode(code)).toBe(code);
    expect(appErrorCode("something else")).toBe("unknown");
  });

  test("resolveAppImport resolves as the registry does", () => {
    const files = new Set(["src/App.tsx", "src/lib/util.ts", "src/lib/index.ts", "src/data.json", "src/styles.css", "src/views/list.jsx", "src/views/index.tsx", "helpers.js"]);
    const cases: [string, string][] = [
      ["src/App.tsx", "./lib/util"], ["src/App.tsx", "./lib/util.ts"], ["src/App.tsx", "./lib"], ["src/App.tsx", "./data.json"],
      ["src/App.tsx", "./data"], ["src/App.tsx", "./styles.css"], ["src/App.tsx", "./views"], ["src/App.tsx", "./views/list"],
      ["src/views/list.jsx", "../lib/util"], ["src/views/list.jsx", "../../helpers"], ["src/views/list.jsx", "../../../outside"],
      ["src/App.tsx", "react"], ["src/App.tsx", "/src/App.tsx"], ["src/App.tsx", "./missing"], ["src/App.tsx", "."], ["src/App.tsx", "./"],
      ["src/lib/util.ts", "./"], ["src/App.tsx", ".//lib//util"], ["src/App.tsx", "./lib/./util"], ["helpers.js", "./src/App"],
    ];
    for (const [from, specifier] of cases)
      expect([from, specifier, local.resolveAppImport(from, specifier, files)]).toEqual([from, specifier, contract.resolveAppImport(from, specifier, files)]);
  });
});

describe("issues fit the notice the host accepts", () => {
  const notice = (issue: contract.AppIssue) => contract.AppBridgeNoticeSchema.safeParse({ lw: 1, notice: "issue", issue: clipIssue(issue) }).success;

  test("long texts are clipped", () => {
    expect(notice({ severity: "error", code: "app_render", message: "x".repeat(10_000), file: `src/${"a".repeat(400)}.tsx`, hint: "h".repeat(9_000), line: 3 })).toBe(true);
  });

  test("an empty message or an impossible line does not lose the issue", () => {
    expect(notice({ severity: "error", code: "app_error", message: "" })).toBe(true);
    expect(notice({ severity: "warning", code: "kit_field", message: "m", line: 0 })).toBe(true);
    expect(notice({ severity: "warning", code: "kit_field", message: "m", line: 2.5 })).toBe(true);
    expect(clipIssue({ severity: "warning", code: "kit_field", message: "m", line: 7, file: "src/App.tsx" })).toEqual({ severity: "warning", code: "kit_field", message: "m", line: 7, file: "src/App.tsx" });
  });
});
