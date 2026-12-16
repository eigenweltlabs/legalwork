import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  allowPermitsUser,
  decryptSecret,
  encryptSecret,
  normalizeAllow,
} from "./crypto.ts";

const ORIGINAL_KEY = process.env.HUB_SECRET_ENC_KEY;
const ORIGINAL_VERSION = process.env.HUB_SECRET_ENC_KEY_VERSION;
const KEY_ONE = Buffer.alloc(32, 1).toString("base64");
const KEY_TWO = Buffer.alloc(32, 2).toString("base64");
const CONTEXT = { orgId: "org_1", hubItemId: "item_1", createdByUserId: "user_1" };

beforeEach(() => {
  process.env.HUB_SECRET_ENC_KEY = KEY_ONE;
  process.env.HUB_SECRET_ENC_KEY_VERSION = "1";
});

afterEach(() => {
  if (ORIGINAL_KEY === undefined) delete process.env.HUB_SECRET_ENC_KEY;
  else process.env.HUB_SECRET_ENC_KEY = ORIGINAL_KEY;
  if (ORIGINAL_VERSION === undefined) delete process.env.HUB_SECRET_ENC_KEY_VERSION;
  else process.env.HUB_SECRET_ENC_KEY_VERSION = ORIGINAL_VERSION;
  delete process.env.HUB_SECRET_ENC_KEY_V1;
});

describe("hub secret encryption", () => {
  it("round-trips with context-bound AAD", () => {
    const encrypted = encryptSecret("top-secret", CONTEXT);
    expect(decryptSecret(encrypted, CONTEXT)).toBe("top-secret");
    expect(() => decryptSecret(encrypted, { ...CONTEXT, orgId: "org_2" })).toThrow();
    expect(() => decryptSecret(encrypted, { ...CONTEXT, hubItemId: "item_2" })).toThrow();
  });

  it("decrypts an older key version during rotation", () => {
    const encrypted = encryptSecret("rotate-me", CONTEXT);
    process.env.HUB_SECRET_ENC_KEY_V1 = KEY_ONE;
    process.env.HUB_SECRET_ENC_KEY = KEY_TWO;
    process.env.HUB_SECRET_ENC_KEY_VERSION = "2";
    expect(decryptSecret(encrypted, CONTEXT)).toBe("rotate-me");
  });
});

describe("credential allow lists", () => {
  it("normalizes without broadening access", () => {
    expect(normalizeAllow("all")).toBe('"all"');
    expect(normalizeAllow([" user_1 ", "user_1", "user_2"])).toBe('["user_1","user_2"]');
    expect(allowPermitsUser('["user_1"]', "user_1")).toBe(true);
    expect(allowPermitsUser("not-json", "user_1")).toBe(false);
  });
});
