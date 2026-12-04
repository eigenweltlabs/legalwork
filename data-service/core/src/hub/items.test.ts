import { describe, expect, it } from "vitest";

import { HubItemError, requireAppPackage } from "./items.ts";
import { findSecretInPayload } from "./sanitize.ts";

const file = (path: string, content: string | Uint8Array) => ({ path, contentBase64: Buffer.from(content).toString("base64") });
const manifest = (id: unknown) => file("app.json", JSON.stringify({ id, name: "Fristenrechner", version: "1.0.0", runtime: 1 }));
const sources = [
  file("icon.svg", "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 24 24\"><path d=\"M4 4h16v16H4z\"/></svg>"),
  file("src/App.tsx", "import { Page } from \"@legalwork/app-kit\";\nexport default function App() { return <Page title=\"Fristen\" />; }\n"),
  file("src/skeleton-loader.tsx", "export const SkeletonLoader = () => null;\n"),
  file("src/data.json", "{\"days\":14}"),
  file("src/styles.css", ".due { color: red; }"),
];
const app = { files: [manifest("fristen-rechner"), ...sources] };

/** The code the hub refuses a share with, or null when it takes it. */
function refusal(name: string, payload: unknown): string | null {
  try {
    requireAppPackage(name, payload);
    return null;
  } catch (error) {
    if (error instanceof HubItemError && error.status === 400) return error.code;
    throw error;
  }
}

describe("an app shared to the hub", () => {
  it("is its source files with one manifest at the root, named as the item", () => {
    expect(refusal("fristen-rechner", app)).toBeNull();
    expect(refusal("abc", { files: [manifest("abc")] })).toBeNull();
    expect(refusal("fristen-rechner", { files: [...app.files, file("src/app.json", "{}"), file("docs/_notes/read.me.md", "")] })).toBeNull();
  });

  it("is refused when it is not files at relative paths", () => {
    for (const payload of [null, "app", [], {}, { files: [] }, { files: "app.json" }, { files: [{ path: "app.json" }] },
      { files: [{ path: "app.json", contentBase64: 1 }] }, { ...app, compiled: "…" }, { files: [{ ...manifest("fristen-rechner"), mode: "0755" }] }]) {
      expect(refusal("fristen-rechner", payload)).toBe("invalid_payload");
    }
    for (const path of ["/etc/passwd", "../outside.ts", "src/../../outside.ts", "./src/App.tsx", "src/./App.tsx", "src\\App.tsx", "src//App.tsx",
      "src/", "", ".env", "src/.hidden", "C:/app.ts", "src/App .tsx", "https://user:pass@example.com/a.ts", `src/${"a".repeat(200)}.ts`]) {
      expect(refusal("fristen-rechner", { files: [...app.files, file(path, "")] }), path).toBe("invalid_payload");
    }
    const many = (count: number) => ({ files: [manifest("fristen-rechner"), ...Array.from({ length: count - 1 }, (_, index) => file(`src/part-${index}.ts`, ""))] });
    expect(refusal("fristen-rechner", many(200))).toBeNull();
    expect(refusal("fristen-rechner", many(201))).toBe("invalid_payload");
  });

  it("is refused without exactly one readable manifest at the root", () => {
    expect(refusal("fristen-rechner", { files: sources })).toBe("invalid_app_manifest");
    expect(refusal("fristen-rechner", { files: [...sources, file("src/app.json", JSON.stringify({ id: "fristen-rechner" }))] })).toBe("invalid_app_manifest");
    expect(refusal("fristen-rechner", { files: [...app.files, manifest("fristen-rechner")] })).toBe("invalid_app_manifest");
    for (const content of ["", "{", "not json", "null", "[]", "\"fristen-rechner\"", "{}", new Uint8Array([0x7b, 0xff, 0x7d])]) {
      expect(refusal("fristen-rechner", { files: [file("app.json", content), ...sources] })).toBe("invalid_app_manifest");
    }
    for (const id of [undefined, 7, "", "ab", "Fristen-Rechner", "fristen_rechner", "-fristen", "fristen-", "a".repeat(65)]) {
      expect(refusal(String(id), { files: [manifest(id), ...sources] }), String(id)).toBe("invalid_app_manifest");
    }
  });

  it("is refused under another name than its manifest's id", () => {
    expect(refusal("fristenrechner", app)).toBe("app_id_mismatch");
    expect(refusal("Fristen-Rechner", app)).toBe("app_id_mismatch");
  });

  it("passes the secret scan with ordinary source files, and still fails it with a secret-shaped field", () => {
    const options = { allowFilePaths: true };
    expect(findSecretInPayload(app, options)).toBeNull();
    // What is in a file is never read as a secret; a file's name is not one either, though this one reads like a token.
    expect(findSecretInPayload({ files: [file("src/config.ts", "export const apiKey = \"sk-live-0123456789abcdef\";")] }, options)).toBeNull();
    expect(findSecretInPayload(app)).toBe("$.files[3].path");
    // Only a file's path: anything else of an app is scanned as ever.
    expect(findSecretInPayload({ ...app, apiKey: "0123456789" }, options)).toBe("$.apiKey");
    expect(findSecretInPayload({ files: [{ ...app.files[0], token: "0123456789" }] }, options)).toBe("$.files[0].token");
    expect(findSecretInPayload({ ...app, path: "sk-live-0123456789abcdef" }, options)).toBe("$.path");
    expect(findSecretInPayload({ files: [{ ...app.files[0], source: { path: "sk-live-0123456789abcdef" } }] }, options)).toBe("$.files[0].source.path");
    expect(findSecretInPayload({ ...app, env: { REGION: "eu" } }, options)).toBe("$.env.REGION");
  });
});
