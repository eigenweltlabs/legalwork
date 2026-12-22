import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "lw-office-trust-notification-"));
  const dist = join(root, "dist"), data = join(root, "profile");
  await Promise.all([mkdir(dist), mkdir(data)]);
  await writeFile(join(root, "package.json"), '{"type":"module"}');
  await writeFile(join(dist, "word-addin.js"), 'export const buildWordAddinManifest=(input)=>"owned-fixture "+input.baseUrl;export const loadOfficeConnectionToken=async()=>"fixture";export const preferredLoopbackPort=(pool)=>pool==="officeAddin"?45123:0;');
  const cert = join(root, "cert.mjs"), platform = join(root, "platform.mjs");
  await writeFile(cert, 'export const ensureLocalCert=async()=>({leafCertPath:"unused",caCertPath:"unused"});export const leafCertValid=()=>true;export const officeAddinCertToolAvailable=()=>true;export const caFingerprint=()=>"fixture";');
  await writeFile(platform, `export const state={trusted:false,trustOK:true,untrustOK:true,manifestOK:true,written:{}};export function createOfficeAddinPlatformBackend(){return{listApps:()=>[state.word??{id:'word',label:'Word',installed:true}],caTrusted:()=>state.trusted,trustCa:()=>state.trustCa?.()??({ok:state.trustOK,error:state.trustOK?undefined:'declined'}),untrustCa:()=>({ok:state.untrustOK,error:state.untrustOK?undefined:'declined'}),manifestHost:()=> 'Word',writeManifest:(id,manifest)=>{if(state.manifestOK)state.written[id]=manifest;return{ok:state.manifestOK,error:state.manifestOK?undefined:'fixture manifest failure'}},removeManifest:()=>({ok:true})}}`);
  // Link the actual manager to pure test backends. These tests never generate,
  // import, remove or inspect certificates in any real OS trust store.
  const source = await readFile(new URL("./office-addin-manager.mjs", import.meta.url), "utf8");
  assert.equal(source.split('"./office-addin-cert.mjs"').length, 2);
  assert.equal(source.split('"./office-addin-platform.mjs"').length, 2);
  const linked = source.replace('"./office-addin-cert.mjs"', JSON.stringify(pathToFileURL(cert).href)).replace('"./office-addin-platform.mjs"', JSON.stringify(pathToFileURL(platform).href));
  const { createOfficeAddinManager } = await import(`data:text/javascript;base64,${Buffer.from(linked).toString("base64")}`);
  const { state } = await import(pathToFileURL(platform).href);
  const events = [];
  const manager = createOfficeAddinManager({ app: { getPath: () => data, getVersion: () => "0.0.0" }, locateServerDist: () => dist, locatePaneDist: () => null,
    applyListenerState: async () => { events.push("listener"); }, onTrustStoreChanged: () => { events.push("trust-changed"); } });
  return { state, manager, events, data, close: () => rm(root, { recursive: true, force: true }) };
}

test("successful explicit trust invalidates before a later manifest failure, without a listener change or certificate IPC", async () => {
  const f = await fixture();
  try {
    f.state.manifestOK = false;
    const result = await f.manager.install("word");
    assert.equal(result.ok, false); assert.match(result.error, /manifest failure/);
    assert.deepEqual(f.events, ["trust-changed"]);
  } finally { await f.close(); }
});

test("skipped or failed OS trust never emits the successful-change notification", async () => {
  for (const trusted of [true, false]) {
    const f = await fixture();
    try {
      f.state.trusted = trusted; f.state.trustOK = false;
      const result = await f.manager.install("word");
      assert.equal(result.ok, trusted);
      assert.deepEqual(f.events, trusted ? ["listener"] : []);
    } finally { await f.close(); }
  }
});

test("only a successful explicit final uninstall invalidates trust, preserving denied uninstall state", async () => {
  const f = await fixture();
  try {
    f.state.trusted = true;
    assert.equal((await f.manager.install("word")).ok, true); f.events.length = 0;
    f.state.untrustOK = false;
    assert.equal((await f.manager.uninstall("word")).ok, false);
    assert.deepEqual(f.events, []); assert.equal(f.manager.readState().apps.word, true);
    f.state.untrustOK = true;
    assert.equal((await f.manager.uninstall("word")).ok, true);
    assert.deepEqual(f.events, ["trust-changed", "listener"]); assert.equal(f.manager.readState().apps.word, false);
  } finally { await f.close(); }
});

test("a first install uses the account's own port, and a moved listener rewrites the manifests", async () => {
  const f = await fixture();
  try {
    f.state.trusted = true;
    assert.equal((await f.manager.install("word")).ok, true);
    assert.equal(f.manager.readState().port, 45123);
    assert.equal(f.state.written.word, "owned-fixture https://localhost:45123");
    await mkdir(join(f.data, "office-addin-certs"), { recursive: true });
    await Promise.all(["localhost.crt", "localhost.key"].map((name) => writeFile(join(f.data, "office-addin-certs", name), "fixture")));
    assert.equal((await f.manager.serverConfig()).wordAddinPort, 45123);

    // Another user's LegalWork holds 45123 on this terminal server.
    await f.manager.syncListenerPort(45999);
    assert.equal(f.manager.readState().port, 45999);
    assert.equal(f.state.written.word, "owned-fixture https://localhost:45999");
    const status = await f.manager.status();
    assert.equal(status.port, 45999); assert.equal(status.listenerRunning, true); assert.equal(status.portMovedFrom, 45123);
    assert.equal((await f.manager.serverConfig()).wordAddinPort, 45999);
  } finally { await f.close(); }
});

test("an existing install keeps its stored port while it is free and only refreshes the manifests", async () => {
  const f = await fixture();
  try {
    await writeFile(join(f.data, "office-addins.json"), JSON.stringify({ apps: { word: true }, port: 47444, installedAt: 1 }));
    await f.manager.syncListenerPort(47444);
    assert.equal(f.manager.readState().port, 47444);
    assert.equal(f.state.written.word, "owned-fixture https://localhost:47444");
    assert.equal((await f.manager.status()).portMovedFrom, null);
    await f.manager.syncListenerPort(null);
    assert.equal((await f.manager.status()).listenerRunning, false);
    assert.equal(f.manager.readState().port, 47444);
  } finally { await f.close(); }
});

test("the trust prompt is awaited without blocking the main process", async () => {
  const f = await fixture();
  try {
    /** @type {(result: { ok: boolean }) => void} */
    let answer = () => {};
    f.state.trustCa = () => new Promise((resolve) => { answer = resolve; });
    const install = f.manager.install("word");
    // While Windows' confirmation dialog is open the event loop keeps serving work.
    const served = await new Promise((resolve) => setTimeout(() => resolve(true), 20));
    assert.equal(served, true); assert.deepEqual(f.events, []);
    answer({ ok: true });
    assert.equal((await install).ok, true);
    assert.deepEqual(f.events, ["trust-changed", "listener"]);
  } finally { await f.close(); }
});

test("status and main.log say why no Office app was found", async (t) => {
  const f = await fixture();
  const logged = t.mock.method(console, "error", () => {});
  try {
    assert.equal((await f.manager.status()).notFoundReason, null);
    assert.equal(logged.mock.callCount(), 0);
    f.state.word = { id: "word", label: "Word", installed: false, missing: { reason: "file_missing", detail: "C:\\gone\\WINWORD.EXE" } };
    assert.equal((await f.manager.status()).notFoundReason, "file_missing");
    assert.deepEqual(logged.mock.calls.map((call) => call.arguments), [["[office-addin] no Office app found: word file_missing C:\\gone\\WINWORD.EXE"]]);
  } finally { await f.close(); }
});
