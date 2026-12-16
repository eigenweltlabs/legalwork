// Run after the Electron renderer build. No live profile, OS shortcut or clipboard access.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { app, ipcMain } from "electron";
import { LauncherWindow } from "../electron/launcher/launcher-window.mjs";

const userDataDir = mkdtempSync(path.join(os.tmpdir(), "lw-quick-search-"));
app.setPath("userData", userDataDir);
app.on("window-all-closed", () => {});
const requests = [];
const server = createServer((request, response) => {
  response.setHeader("Access-Control-Allow-Origin", "*");
  response.setHeader("Access-Control-Allow-Headers", "*");
  response.setHeader("Content-Type", "application/json");
  if (request.method === "OPTIONS") return response.end();
  const url = new URL(request.url, "http://localhost");
  requests.push(url.pathname);
  const items = url.pathname === "/workspaces"
    ? [{ id: "p1", name: "Synthetic matter", preset: "folder", workspaceType: "local" }]
    : url.pathname.endsWith("/search/files")
      ? [{ id: "f1", kind: "files", title: "Test invoice", workspaceId: "p1", path: "invoice.txt", updatedAt: 1, excerpt: "" }]
      : [];
  response.end(JSON.stringify({ items }));
});

async function run() {
  await app.whenReady();
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = "http://127.0.0.1:" + server.address().port;
  const panel = new LauncherWindow({
    appRoot: fileURLToPath(new URL("../../app/dist", import.meta.url)),
    preloadPath: fileURLToPath(new URL("../electron/preload.cjs", import.meta.url)),
    userDataDir, focusedDisplay: () => null,
  });
  const actions = [];
  ipcMain.handle("legalwork:desktop", (event, name, ...args) => {
    assert.equal(event.sender, panel.webContents());
    if (name === "__setNativeTheme") return;
    if (name === "legalworkServerInfo") return { running: true, baseUrl, ownerToken: "fixture" };
    if (name === "launcherControl") return args[0] === "hide" ? panel.hide() : panel.state();
    if (name === "audioRecordingsList") return [{ id: "r", title: "Temporary", ephemeral: true }];
    if (name === "launcherOpen") {
      assert.equal(args[1], baseUrl);
      actions.push(args[0]);
      panel.hide();
      return;
    }
    throw new Error("Unexpected bridge call " + name);
  });
  try {
    await panel.show();
    const contents = panel.webContents();
    const read = source => contents.executeJavaScript(source);
    const waitFor = async predicate => {
      const deadline = Date.now() + 5000;
      while (!await read(predicate)) {
        if (Date.now() > deadline) throw new Error("Timed out waiting for " + predicate + " " + await read("document.body.innerText"));
        await delay(20);
      }
    };
    const ready = "document.activeElement?.tagName === 'INPUT' && !document.querySelector('input').value";
    const closed = "!document.querySelector('input')";
    const enter = (ctrlKey = false) => read(`document.querySelector('input').dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Enter', ctrlKey: ${ctrlKey} }))`);
    await waitFor(ready);
    await contents.insertText("f invoice");
    await waitFor("document.body.innerText.includes('Test invoice')");
    await enter();
    await waitFor(closed);
    assert.deepEqual(requests, ["/workspaces", "/workspace/p1/search/files"]);
    assert.equal(actions[0].result.path, "invoice.txt");
    await panel.show();
    await waitFor(ready);
    await contents.insertText("2+3*4");
    await waitFor("document.querySelector('.launcher-row-title')?.textContent === '14'");
    await delay(300);
    assert.equal(requests.length, 3);
    await read("document.querySelector('input').select()");
    await contents.insertText("Synthetic question");
    await enter(true);
    await waitFor(closed);
    assert.deepEqual(actions[1], { kind: "assistant", question: "Synthetic question" });
    await delay(350);
    assert.equal(requests.length, 3, "no search after closing");
    console.log("PASS: built panel, search, result handoff, calculator, draft handoff, hide and reopen");
  } finally {
    panel.destroy();
  }
}

run().then(() => finish(0), error => { console.error(error); finish(1); });
function finish(code) {
  server.close();
  rmSync(userDataDir, { recursive: true, force: true });
  app.exit(code);
}
