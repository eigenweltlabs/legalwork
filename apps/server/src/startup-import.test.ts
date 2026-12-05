import { expect, test } from "bun:test";
import { join } from "node:path";

// Each of these loads with its first use, not with the server import (startup time).
const LAZY = /node_modules[\\/](\.pnpm[\\/][^\\/]+[\\/]node_modules[\\/])?(@napi-rs[\\/]canvas|openai|@aws-sdk[\\/]client-s3|@azure[\\/]storage-blob|@google-cloud[\\/]storage|ssh2|basic-ftp|webdav|smb3-client|undici-transport|postal-mime|@embedpdf[\\/]pdfium|image-size|smol-toml)[\\/]/;

test("importing the embedded server leaves feature libraries and the bundled skill texts unloaded until first use", async () => {
  const script = `
    const lazy = new RegExp(${JSON.stringify(LAZY.source)});
    const loaded = () => Object.keys(require.cache).filter(key => lazy.test(key)).map(key => key.match(lazy)[2]);
    await import(${JSON.stringify(join(import.meta.dir, "embedded.ts"))});
    const atImport = [...new Set(loaded())];
    const coreSkillsAtImport = Object.keys(require.cache).some(key => /[\\\\/]core-skills\\.ts$/.test(key));
    const assets = await import(${JSON.stringify(join(import.meta.dir, "document-preparation", "lazy-assets.ts"))});
    const canvas = await assets.nativeCanvas();
    const wasm = await assets.pdfAsset("pdfium.wasm");
    console.log(JSON.stringify({ coreSkills: coreSkillsAtImport, atImport, afterUse: [...new Set(loaded())], canvas: typeof canvas.createCanvas, wasm: wasm.byteLength }));
  `;
  const child = Bun.spawn([process.execPath, "-e", script], { cwd: join(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe" });
  const [output, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  expect(code).toBe(0);
  const result = JSON.parse(output.trim().split("\n").at(-1) ?? "{}");
  expect(result.atImport).toEqual([]);
  expect(result.coreSkills).toBe(false);
  expect(result.afterUse).toContain("@napi-rs/canvas");
  expect(result.canvas).toBe("function");
  expect(result.wasm).toBeGreaterThan(0);
}, 60_000);
