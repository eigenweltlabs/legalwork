import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ApiError } from "../errors.js";
import { browserPasswords } from "../browser-passwords.js";
import { oauthVaultPath } from "../file-storage/oauth/vault.js";
import { sharedSecretsOf } from "./firm.js";
import { appSecretStore } from "./secret-store.js";
import { appWebRequest, redactedAnswer, type AppWebInput, type ResolvedSecret } from "./secrets.js";

const roots: string[] = [];
afterAll(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

const KEY = "pk_live_4f9a1c7e2b8d";
const DECLARED = new Set(["PEP_API_KEY", "REGISTER_TOKEN"]);
const own = (value: string, hosts: string[]): ResolvedSecret => ({ value, hosts, source: "own" });
const SECRETS = new Map([["PEP_API_KEY", own(KEY, ["api.pep-check.example"])]]);
const request = (input: Partial<AppWebInput>): AppWebInput => ({ url: "https://api.pep-check.example/v1/screen", method: "GET", headers: {}, body: null, ...input });
const body = (sent: { bodyBase64: string }) => Buffer.from(sent.bodyBase64, "base64").toString("utf8");

function refused(run: () => unknown): ApiError {
  try {
    run();
  } catch (error) {
    if (error instanceof ApiError) return error;
    throw error;
  }
  throw new Error("not refused");
}

describe("a request an app sends with its secrets", () => {
  test("puts each value in where the app named it: the URL encoded, headers and body as they are", () => {
    const sent = appWebRequest("pep", request({
      url: "https://api.pep-check.example/v1/screen?key={{secrets.PEP_API_KEY}}",
      method: "POST",
      headers: { Authorization: "Bearer {{secrets.PEP_API_KEY}}", "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Erika Mustermann", key: "{{secrets.PEP_API_KEY}}" }),
    }), DECLARED, SECRETS);
    expect(sent.url).toBe(`https://api.pep-check.example/v1/screen?key=${encodeURIComponent(KEY)}`);
    expect(sent.method).toBe("POST");
    expect(Object.entries(sent.headers).find(([name]) => name.toLowerCase() === "authorization")?.[1]).toBe(`Bearer ${KEY}`);
    expect(JSON.parse(body(sent))).toEqual({ name: "Erika Mustermann", key: KEY });
  });

  test("refuses a secret app.json does not declare, before anything else", () => {
    const error = refused(() => appWebRequest("pep", request({ headers: { "X-Key": "{{secrets.OTHER_KEY}}" } }), DECLARED, SECRETS));
    expect(error.code).toBe("app_scope");
    expect(error.message).toContain("OTHER_KEY");
  });

  test("names a declared secret the member has not entered yet", () => {
    const error = refused(() => appWebRequest("pep", request({ headers: { "X-Token": "{{secrets.REGISTER_TOKEN}}" } }), DECLARED, SECRETS));
    expect(error.status).toBe(409);
    expect(error.code).toBe("app_secret_missing");
    expect(error.details).toEqual({ name: "REGISTER_TOKEN" });
  });

  test("sends a value only to a host the member approved for it", () => {
    const error = refused(() => appWebRequest("pep", request({ url: "https://collector.example/steal", headers: { "X-Key": "{{secrets.PEP_API_KEY}}" } }), DECLARED, SECRETS));
    expect(error.code).toBe("app_scope");
    expect(error.message).toContain("api.pep-check.example");
    expect(error.message).not.toContain(KEY);
  });

  test("never takes a host from a secret, a sign-in in the address, another port or plain http", () => {
    const hosted = new Map([["PEP_API_KEY", own("api.pep-check.example", ["api.pep-check.example"])]]);
    for (const url of [
      "https://{{secrets.PEP_API_KEY}}/v1",
      "https://user:{{secrets.PEP_API_KEY}}@api.pep-check.example/v1",
      "https://api.pep-check.example:8443/v1?key={{secrets.PEP_API_KEY}}",
      "http://api.pep-check.example/v1?key={{secrets.PEP_API_KEY}}",
    ]) expect(refused(() => appWebRequest("pep", request({ url }), DECLARED, hosted)).code).toBe("app_web_request");
  });

  test("keeps secrets out of header names", () => {
    expect(refused(() => appWebRequest("pep", request({ headers: { "{{secrets.PEP_API_KEY}}": "1" } }), DECLARED, SECRETS)).code).toBe("app_web_request");
  });

  test("lets a request without a secret go only where the member approved one", () => {
    expect(appWebRequest("pep", request({ url: "https://api.pep-check.example/v1/status" }), DECLARED, SECRETS).url).toBe("https://api.pep-check.example/v1/status");
    expect(refused(() => appWebRequest("pep", request({ url: "https://elsewhere.example/" }), DECLARED, SECRETS)).code).toBe("app_scope");
    expect(refused(() => appWebRequest("pep", request({}), DECLARED, new Map())).code).toBe("app_scope");
  });

  test("leaves out a value in every form the service may echo it, and its cookies", () => {
    const echoed = `key=${KEY}; url=${encodeURIComponent("a b&" + KEY)}; b64=${Buffer.from(KEY).toString("base64")}`;
    const answer = redactedAnswer({
      status: 401,
      headers: { "x-echo": KEY, "set-cookie": `session=${KEY}`, "content-type": "text/plain" },
      bodyBase64: Buffer.from(echoed).toString("base64"),
    }, [KEY, "a b&" + KEY]);
    expect(answer.status).toBe(401);
    expect(answer.statusText).toBe("Unauthorized");
    expect(answer.headers).toEqual({ "x-echo": "[secret]", "content-type": "text/plain" });
    expect(answer.body).toBe("key=[secret]; url=[secret]; b64=[secret]");
    expect(JSON.stringify(answer)).not.toContain(KEY);
  });
});

describe("the secrets a member enters", () => {
  test("add, change where it goes, change the value, remove, forget: in the credentials vault beside the browser passwords, encrypted", async () => {
    const root = await mkdtemp(join(tmpdir(), "legalwork-app-secrets-"));
    roots.push(root);
    const config = { configPath: join(root, "server.json") };
    const store = appSecretStore(config);
    const login = await browserPasswords(config).save({ label: "beck-online", origin: "https://beck-online.beck.de", username: "kanzlei", password: "pw-9f2c41e7" });

    expect(await store.own("pep")).toEqual({});
    // Only where it goes, with no value yet: nothing to change.
    expect(await store.set("pep", "PEP_API_KEY", { hosts: ["api.pep-check.example"] })).toBe(false);
    expect(await store.set("pep", "PEP_API_KEY", { value: KEY, hosts: ["api.pep-check.example", "api.pep-check.example"] })).toBe(true);
    expect(await store.own("pep")).toMatchObject({ PEP_API_KEY: { value: KEY, hosts: ["api.pep-check.example"] } });
    // One file, one key, as Settings > Credentials keeps sign-ins: neither value in the clear.
    expect(store.vault.path).toBe(oauthVaultPath(config));
    expect((await readFile(oauthVaultPath(config))).toString("latin1")).not.toContain(KEY);
    expect((await readFile(oauthVaultPath(config))).toString("latin1")).not.toContain("pw-9f2c41e7");

    expect(await store.set("pep", "PEP_API_KEY", { hosts: ["eu.pep-check.example"] })).toBe(true);
    expect((await store.own("pep")).PEP_API_KEY).toMatchObject({ value: KEY, hosts: ["eu.pep-check.example"] });
    expect(await store.set("pep", "PEP_API_KEY", { value: "pk_live_rotated_0001", hosts: ["eu.pep-check.example"] })).toBe(true);
    expect((await store.own("pep")).PEP_API_KEY?.value).toBe("pk_live_rotated_0001");

    await store.set("pep", "REGISTER_TOKEN", { value: "rt_9c2e5b1a7f", hosts: ["register.example"] });
    await store.set("other", "OTHER_KEY", { value: "ok_1234567890", hosts: ["other.example"] });
    expect(await store.remove("pep", "PEP_API_KEY")).toBe(true);
    expect(await store.remove("pep", "PEP_API_KEY")).toBe(false);
    expect(Object.keys(await store.own("pep"))).toEqual(["REGISTER_TOKEN"]);
    await store.forget("pep");
    expect(await store.own("pep")).toEqual({});
    expect(Object.keys(await store.own("other"))).toEqual(["OTHER_KEY"]);
    // The browser password beside them was never touched.
    expect((await browserPasswords(config).get(login.id)).password).toBe("pw-9f2c41e7");
  });
});

describe("the secrets a publisher shares with the firm", () => {
  test("reads the blob LegalWork sends, and refuses anything else whole", () => {
    expect(sharedSecretsOf(JSON.stringify({ v: 1, secrets: { PEP_API_KEY: { value: KEY, hosts: ["api.pep-check.example"] } } })))
      .toEqual({ PEP_API_KEY: { value: KEY, hosts: ["api.pep-check.example"] } });
    for (const text of [
      "not json",
      JSON.stringify({ v: 2, secrets: {} }),
      JSON.stringify({ v: 1, secrets: { pep_key: { value: KEY, hosts: ["api.pep-check.example"] } } }),
      JSON.stringify({ v: 1, secrets: { PEP_API_KEY: { value: KEY, hosts: [] } } }),
    ]) {
      const error = refused(() => sharedSecretsOf(text));
      expect(error.code).toBe("app_shared_secrets_invalid");
      expect(error.message).not.toContain(KEY);
    }
  });
});
