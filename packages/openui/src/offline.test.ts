import { expect, test } from "bun:test";
import { resolve } from "node:path";

const root = resolve(import.meta.dir, "../../..");
const source = (path: string) => Bun.file(resolve(root, path)).text();

test("the OpenUI install hook and development overlay stay disabled", async () => {
  expect(Bun.YAML.parse(await source("pnpm-workspace.yaml"))).toMatchObject({ allowBuilds: { "@openuidev/lang-core": false } });
  for (const config of ["vite.config.ts", "vite.wordaddin.config.ts"]) {
    expect(await source(`apps/app/${config}`)).toContain('"@openuidev/devtools": resolve(appRoot, "../../packages/openui/src/devtools-disabled.ts")');
  }
});

const targets: ("node" | "browser")[] = ["node", "browser"];
for (const target of targets) {
  test(`the ${target} OpenUI bundle contains no network transport`, async () => {
    const node = target === "node";
    const build = await Bun.build({
      entrypoints: node ? [resolve(root, "apps/server/src/views/openui.ts")]
        : [resolve(import.meta.dir, "index.ts"), resolve(import.meta.dir, "styles.css")],
      target, format: "esm", external: node ? ["zod"] : [],
      define: { "process.env.NODE_ENV": '"production"' },
    });
    expect(build.success).toBe(true);
    const code = (await Promise.all(build.outputs.map(file => file.text()))).join("\n");
    if (node) expect(code).toContain('process.env.OPENUI_TELEMETRY_DISABLED = "1"');
    else expect(code).toContain("lw-openui");
    // Check emitted code. The optional parser telemetry path must be tree-shaken.
    expect(code.match(/\b(?:fetch|sendBeacon|XMLHttpRequest|WebSocket|EventSource)\s*\(/g)).toBeNull();
    expect(code.match(/OPENUI_POSTHOG|OPENUI_RUNTIME_TELEMETRY_ENABLED|cdn\.jsdelivr\.net|cloudfront\.net/g)).toBeNull();
    expect(code.match(/(?:\burl\(|@import\s+)\s*["']?https?:/gi)).toBeNull();
  });
}
