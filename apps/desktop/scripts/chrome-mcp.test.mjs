import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { parse } from "yaml";

test("packaged Chrome connector lists only reviewed tools and fails closed without the extension", async t => {
  const desktop = fileURLToPath(new URL("../", import.meta.url));
  const root = await mkdtemp(join(tmpdir(), "LegalWork Chrome test "));
  t.after(() => rm(root, { force: true, recursive: true }));
  execFileSync(process.execPath, ["scripts/prepare-chrome-mcp.mjs"], { cwd: desktop });
  const require = createRequire(import.meta.url);
  const { getFileMatchers, copyFiles } = createRequire(require.resolve("electron-builder"))("app-builder-lib/out/fileMatcher.js");
  const config = parse(await readFile(join(desktop, "electron-builder.yml"), "utf8"));
  await copyFiles(getFileMatchers({ extraResources: config.extraResources.filter(item => item.to.startsWith("chrome-mcp")) }, "extraResources", root, {
    defaultSrc: desktop, globalOutDir: root, customBuildOptions: {}, macroExpander: text => text,
  }));

  const client = new Client({ name: "test", version: "1" });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [join(root, "chrome-mcp", "index.cjs")],
    cwd: root, env: { PWTEST_EXTENSION_USER_DATA_DIR: join(root, "empty-profile") },
  }));
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(tool => tool.name).sort(), [
    "browser_click", "browser_fill_form", "browser_find", "browser_hover", "browser_navigate",
    "browser_navigate_back", "browser_press_key", "browser_select_option", "browser_snapshot",
    "browser_tabs", "browser_type", "browser_wait_for",
  ]);
  for (const tool of tools) {
    assert.equal(tool.inputSchema.properties.filename, undefined);
    assert.equal(tool.inputSchema.properties.isolatedContext, undefined);
  }
  const call = (name, args = {}) => client.callTool({ name, arguments: args });
  for (const name of ["browser_run_code_unsafe", "browser_evaluate", "browser_file_upload", "browser_network_requests"])
    await assert.rejects(call(name), /unavailable/);
  await assert.rejects(call("browser_snapshot", { filename: "example.txt" }), /unavailable/);
  await assert.rejects(call("browser_tabs", { action: "new", url: "file:///example" }), /HTTPS/);
  await assert.rejects(call("browser_navigate", { url: "chrome://settings" }), /HTTPS/);
  const result = await call("browser_snapshot");
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /Playwright Extension not found/);
});
