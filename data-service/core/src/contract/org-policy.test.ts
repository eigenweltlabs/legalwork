import { describe, expect, it } from "vitest";
import { orgPolicyIssues, orgPolicySecretRefs, parseOrgPolicyEntries } from "./org-policy.ts";

it.each(["allow", "ask", "deny"])("stores Web Search as the existing webfetch permission (%s)", action => {
  const entries = { "tools.permissions": { mode: "enforced", value: { webfetch: action, edit: "deny" } } };
  expect(orgPolicyIssues(entries)).toEqual([]);
  expect(parseOrgPolicyEntries(entries)).toEqual(entries);
});

const openai = {
  id: "org-openai-1",
  name: "OpenAI",
  source: { type: "catalog", provider: "openai" },
  models: ["gpt-5.4"],
  key: { by: "oauth" },
};
const jev = {
  id: "org-jev-1",
  name: "Kanzlei JEV",
  endpoint: "https://jev.example.com/v1/systemone",
  models: [{ id: "jev-1", name: "JEV 1", questionTypes: ["noul"] }],
  key: { by: "firm", secretRef: "systemone:org-jev-1" },
};

describe("the firm's own providers", () => {
  it("allows each member's own sign-in only for OpenAI", () => {
    expect(orgPolicyIssues({ "ai.chat.providers": { mode: "enforced", value: [openai] } })).toEqual([]);
    const anthropic = { ...openai, id: "org-anthropic-1", source: { type: "catalog", provider: "anthropic" } };
    expect(orgPolicyIssues({ "ai.chat.providers": { mode: "enforced", value: [anthropic] } })).toEqual(["ai.chat.providers has an invalid value"]);
  });

  it("names the firm's keys, and checks the defaults against the firm's providers", () => {
    const entries = {
      "ai.systemOne.providers": { mode: "enforced", value: [jev] },
      "ai.systemOne.model": { mode: "default", value: { providerId: "org-jev-1", model: "jev-1" } },
      "ai.ocr.defaultEngine": { mode: "enforced", value: "org-missing" },
    };
    expect(orgPolicySecretRefs(parseOrgPolicyEntries(entries))).toEqual(["systemone:org-jev-1"]);
    expect(orgPolicyIssues(entries)).toEqual(["ai.ocr.defaultEngine names an engine the firm does not have"]);
  });

  it("refuses a URL that is none instead of throwing", () => {
    const engine = { id: "org-ocr-1", label: "OCR", kind: "paddleocr", model: "m", endpoint: "not a url", key: { by: "member" } };
    expect(orgPolicyIssues({ "ai.ocr.engines": { mode: "enforced", value: [engine] } })).toEqual(["ai.ocr.engines has an invalid value"]);
  });
});

describe("sandbox policy", () => {
  it("accepts on and off with each network mode as either a default or enforced policy", () => {
    for (const mode of ["default", "enforced"]) for (const enabled of [true, false]) for (const networkMode of ["allow", "block", "approve"]) {
      const entries = { sandbox: { mode, value: { enabled, networkMode } } };
      expect(orgPolicyIssues(entries)).toEqual([]);
      expect(parseOrgPolicyEntries(entries)).toEqual(entries);
    }
  });
  it("rejects incomplete, unknown and extra sandbox values without losing other policies", () => {
    for (const value of [{ enabled: true }, { enabled: false, networkMode: "auto" }, { enabled: "false", networkMode: "allow" }, { enabled: true, networkMode: "block", fallback: true }]) {
      const entries = { sandbox: { mode: "enforced", value }, language: { mode: "default", value: "de" } };
      expect(orgPolicyIssues(entries)).toEqual(["sandbox has an invalid value"]);
      expect(parseOrgPolicyEntries(entries)).toEqual({ language: entries.language });
    }
  });
});

describe("follow-up suggestions policy", () => {
  it("accepts on and off as either a default or enforced policy", () => {
    for (const mode of ["default", "enforced"]) for (const value of [true, false]) {
      const entries = { "chat.promptSuggestions": { mode, value } };
      expect(orgPolicyIssues(entries)).toEqual([]);
      expect(parseOrgPolicyEntries(entries)).toEqual(entries);
    }
  });
  it("rejects a value that is not a boolean without losing other policies", () => {
    const entries = { "chat.promptSuggestions": { mode: "enforced", value: "off" }, language: { mode: "default", value: "de" } };
    expect(orgPolicyIssues(entries)).toEqual(["chat.promptSuggestions has an invalid value"]);
    expect(parseOrgPolicyEntries(entries)).toEqual({ language: entries.language });
  });
});
