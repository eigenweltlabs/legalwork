import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { officeAddinCertToolAvailable, ensureLocalCert } from "./office-addin-cert.mjs";
import {
  certSha1ThumbprintFromPem,
  createWin32Backend,
  isStoreOfficeExecutable,
  runTool,
} from "./office-addin-platform.mjs";

test("isStoreOfficeExecutable flags WindowsApps installs only", () => {
  assert.ok(
    isStoreOfficeExecutable("C:\\Program Files\\WindowsApps\\Microsoft.Office.Desktop_16051\\Office16\\WINWORD.EXE"),
  );
  assert.equal(
    isStoreOfficeExecutable("C:\\Program Files\\Microsoft Office\\root\\Office16\\WINWORD.EXE"),
    false,
  );
  assert.equal(isStoreOfficeExecutable(null), false);
});

/** A Windows backend on a fake registry: `{ "HKLM\\key|name": value }`; an Error value is thrown on read. */
function windowsBackend(t, values, loadNative) {
  const userDataDir = mkdtempSync(join(tmpdir(), "lw-office-win-"));
  t.after(() => rmSync(userDataDir, { recursive: true, force: true }));
  const word = join(userDataDir, "WINWORD.EXE");
  writeFileSync(word, "");
  const registry = new Map(Object.entries(values(word)));
  const native = {
    registryString(root, key, name) {
      const value = registry.get(`${root}\\${key}|${name}`) ?? null;
      if (value instanceof Error) throw value;
      return value;
    },
    setUserRegistryString: (key, name, value) => { registry.set(`HKCU\\${key}|${name}`, value); },
    deleteUserRegistryValue: (key, name) => { registry.delete(`HKCU\\${key}|${name}`); },
  };
  const certPaths = { caCertPath: join(userDataDir, "none"), leafCertPath: join(userDataDir, "none"), leafKeyPath: join(userDataDir, "none") };
  return { registry, backend: createWin32Backend({ userDataDir, certPaths, loadNative: loadNative ?? (async () => native) }) };
}
const WORD_PATHS = "Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\WINWORD.EXE|";
const wordOf = async (backend) => (await backend.listApps()).find((entry) => entry.id === "word");

test("Windows finds Word registered for the machine or only for the signed-in user", async (t) => {
  for (const root of ["HKLM", "HKCU"]) {
    const { backend } = windowsBackend(t, (word) => ({ [`${root}\\${WORD_PATHS}`]: word }));
    const word = await wordOf(backend);
    assert.equal(word.installed, true, root);
    assert.equal(word.missing, undefined);
  }
  // A stale machine entry does not hide the user's working one.
  const { backend } = windowsBackend(t, (word) => ({ [`HKLM\\${WORD_PATHS}`]: "C:\\gone\\WINWORD.EXE", [`HKCU\\${WORD_PATHS}`]: word }));
  assert.equal((await wordOf(backend)).installed, true);
});

test("Windows says why Word was not found", async (t) => {
  const missing = async (values, loadNative) => (await wordOf(windowsBackend(t, () => values, loadNative).backend)).missing;
  assert.deepEqual(await missing({}), { reason: "not_registered" });
  assert.deepEqual(await missing({ [`HKLM\\${WORD_PATHS}`]: "C:\\gone\\WINWORD.EXE" }), { reason: "file_missing", detail: "C:\\gone\\WINWORD.EXE" });
  assert.deepEqual(await missing({ [`HKLM\\${WORD_PATHS}`]: new Error("Could not open registry key (5)") }), { reason: "registry_error", detail: "Could not open registry key (5)" });
  assert.deepEqual(await missing({}, async () => null), { reason: "registry_error", detail: "Windows API access is unavailable" });
});

test("Windows registers and removes a manifest through the registry API", async (t) => {
  const { backend, registry } = windowsBackend(t, (word) => ({ [`HKLM\\${WORD_PATHS}`]: word }));
  const value = "HKCU\\Software\\Microsoft\\Office\\16.0\\WEF\\Developer|fdea378d-ff62-4a4f-af08-d1622c083957";
  assert.deepEqual(await backend.writeManifest("word", "<manifest/>"), { ok: true });
  assert.equal(readFileSync(registry.get(value), "utf8"), "<manifest/>");
  assert.equal((await wordOf(backend)).manifestInstalled, true);
  assert.deepEqual(await backend.removeManifest("word"), { ok: true });
  assert.equal(registry.has(value), false);
  assert.equal((await wordOf(backend)).manifestInstalled, false);
});

test("certSha1ThumbprintFromPem rejects non-PEM input", () => {
  assert.equal(certSha1ThumbprintFromPem(""), null);
  assert.equal(certSha1ThumbprintFromPem("not a certificate"), null);
  assert.equal(certSha1ThumbprintFromPem(null), null);
});

test(
  "certSha1ThumbprintFromPem matches openssl's SHA-1 fingerprint",
  { skip: !officeAddinCertToolAvailable() },
  async () => {
    const { spawnSync } = await import("node:child_process");
    const dir = mkdtempSync(join(tmpdir(), "lw-thumbprint-"));
    try {
      const { caCertPath } = await ensureLocalCert(dir);
      const thumbprint = certSha1ThumbprintFromPem(readFileSync(caCertPath, "utf8"));
      assert.match(thumbprint, /^[0-9a-f]{40}$/);
      const openssl = spawnSync(
        process.env.LEGALWORK_OPENSSL_BIN?.trim() || "openssl",
        ["x509", "-in", caCertPath, "-noout", "-fingerprint", "-sha1"],
        { encoding: "utf8", timeout: 30_000 },
      );
      const expected = openssl.stdout.split("=")[1]?.trim().replaceAll(":", "").toLowerCase();
      assert.equal(thumbprint, expected);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test("runTool resolves exit code and output like spawnSync, without blocking", async () => {
  const ok = await runTool(process.execPath, ["-e", "process.stdout.write('out')"], 10_000);
  assert.deepEqual(ok, { status: 0, stdout: "out", stderr: "" });
  const failed = await runTool(process.execPath, ["-e", "process.stderr.write('bad'); process.exit(3)"], 10_000);
  assert.equal(failed.status, 3); assert.equal(failed.stderr, "bad");
  const missing = await runTool("legalwork-no-such-tool", [], 10_000);
  assert.equal(missing.status, null); assert.ok(missing.stderr.length > 0);
  const slow = await runTool(process.execPath, ["-e", "setTimeout(() => {}, 10_000)"], 200);
  assert.equal(slow.status, null);
});
