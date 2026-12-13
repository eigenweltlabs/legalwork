import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { createConnection } from "@playwright/mcp";

// Playwright also offers arbitrary Node execution, evaluation, network logs
// and file transfers. Only publish and dispatch the reviewed browser actions.
const allowed = new Set([
  "browser_snapshot", "browser_find", "browser_navigate", "browser_navigate_back",
  "browser_click", "browser_hover", "browser_type", "browser_fill_form",
  "browser_select_option", "browser_press_key", "browser_wait_for", "browser_tabs",
]);

async function main() {
  // Always ask in Chrome, even on a developer machine with an existing token.
  delete process.env.PLAYWRIGHT_MCP_EXTENSION_TOKEN;
  process.env.PLAYWRIGHT_MCP_BROWSER = "chrome";
  // Request inline snapshots explicitly and keep diagnostics out of project files.
  const outputDir = mkdtempSync(join(tmpdir(), "legalwork-chrome-"));
  process.once("exit", () => rmSync(outputDir, { recursive: true, force: true }));
  const playwright = await createConnection({
    outputDir, snapshot: { mode: "none" }, redactUrlParams: ["access_token", "id_token", "code", "token"],
    extension: true, sessionName: "LegalWork", background: true, webmcp: false, codegen: "none",
  });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  const identity = { name: "LegalWork", version: "1.0.0" };
  const client = new Client(identity);
  await playwright.connect(remote);
  await client.connect(local);
  const { tools } = await client.listTools();
  const server = new Server(identity, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: tools.filter(tool => allowed.has(tool.name)).map(tool => {
      const properties = { ...tool.inputSchema.properties };
      delete properties.filename;
      delete properties.isolatedContext;
      const description = "Only for explicit Google Chrome requests. " + tool.description;
      return { ...tool, description, inputSchema: { ...tool.inputSchema, properties } };
    }),
  }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal }) => {
    const args = params.arguments ?? {};
    if (!allowed.has(params.name) || "filename" in args || "isolatedContext" in args)
      throw new Error("This action is unavailable in the Chrome connector.");
    if ("url" in args && (typeof args.url !== "string" || !URL.canParse(args.url) || !["https:", "http:"].includes(new URL(args.url).protocol)))
      throw new Error("Chrome navigation requires an HTTP or HTTPS website.");
    return client.callTool(params, undefined, { signal, timeout: 85000 });
  });
  server.onclose = () => void client.close();
  // A pending Chrome approval can keep Playwright's local relay alive.
  process.stdin.once("end", () => void server.close().finally(() => process.exit(0)));
  await server.connect(new StdioServerTransport());
}

main().catch(error => { console.error(error); process.exitCode = 1; });
