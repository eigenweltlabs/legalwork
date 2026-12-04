import { describe, expect, test } from "bun:test";

import { bundleModules, compileModule, maskCode, type AppModule } from "./compile.js";

const compiled = (path: string, text: string): AppModule => {
  const result = compileModule({ path, text });
  expect(result.issues).toEqual([]);
  if (!result.module) throw new Error(`${path} did not compile`);
  return result.module;
};

describe("compiling an app's files", () => {
  test("a component becomes a CommonJS body in a define() call, on the lines of its source", () => {
    const module = compiled("src/App.tsx", [
      'import { useState } from "react";',
      'import { Page, Button as Action } from "@legalwork/app-kit";',
      'import * as kit from "@legalwork/app-kit";',
      'import rows from "./rows.json";',
      'import "./app.css";',
      "type Props = { title: string };",
      "export default function App() {",
      "  const [count, setCount] = useState<number>(rows.length);",
      '  return <Page title="Counter"><Action onClick={() => setCount(count + 1)}>{count}</Action><kit.Badge>new</kit.Badge></Page>;',
      "}",
    ].join("\n"));
    expect(module.kind).toBe("code");
    expect(module.output.startsWith('__legalworkApp.define("src/App.tsx", function (require, module, exports) {')).toBe(true);
    expect(module.imports).toEqual([
      { specifier: "react/jsx-runtime", line: 1 },
      { specifier: "react", line: 1 },
      { specifier: "@legalwork/app-kit", line: 2 },
      { specifier: "./rows.json", line: 4 },
      { specifier: "./app.css", line: 5 },
    ]);
    // What the module takes from the kit, wherever it uses it: named, renamed and through a namespace.
    expect(module.kitImports.map((each) => each.name).sort()).toEqual(["Badge", "Button", "Page"]);
    expect(module.kitImports.find((each) => each.name === "Badge")?.line).toBe(9);
    expect(module.dynamicImports).toEqual([]);
    // It parses as the frame will run it.
    expect(() => new Function(module.output)).not.toThrow();
  });

  test("a .ts module keeps `<T>(value: T) =>` a generic, and a re-export from the kit counts as taken from it", () => {
    const module = compiled("src/util.ts", 'export const first = <T,>(values: T[]): T | undefined => values[0];\nexport { Badge } from "@legalwork/app-kit";\n');
    expect(module.kitImports).toEqual([{ name: "Badge", line: 2 }]);
  });

  test("a default import of the kit is named `default`, which the kit does not export", () => {
    expect(compiled("src/App.tsx", 'export const x = 1;\nimport kit from "@legalwork/app-kit";\nexport default () => kit;\n').kitImports).toEqual([{ name: "default", line: 2 }]);
  });

  test("import() and a computed require() are dynamic; a require in a comment or string is no import", () => {
    const module = compiled("src/App.jsx", [
      "// require('left-pad')",
      'const text = "require(\'left-pad\')";',
      'export default function App() { import("./lazy"); return require(text); }',
    ].join("\n"));
    expect(module.imports).toEqual([]);
    expect(module.dynamicImports.sort()).toEqual([3, 3]);
  });

  test("syntax errors, a top-level await and import.meta are compile errors with their line", () => {
    for (const [text, line] of [
      ["export default function App() {\n  return <div>;\n}\n", 2],
      ["const data = await Promise.resolve(1);\nexport default data;\n", 1],
      ["export const here = import.meta.url;\n", 1],
    ] as const) {
      const result = compileModule({ path: "src/App.tsx", text });
      expect(result.module).toBeNull();
      expect(result.issues).toHaveLength(1);
      expect(result.issues[0]).toMatchObject({ severity: "error", code: "compile_error", file: "src/App.tsx", line });
    }
  });

  test("JSON becomes data, CSS a stylesheet, Markdown and SVG nothing; broken JSON says where", () => {
    expect(compiled("src/rows.json", '{ "rows": [1, 2] }').output).toBe('__legalworkApp.json("src/rows.json", {"rows":[1,2]});');
    expect(compiled("src/app.css", ".x { color: red; }").output).toBe('__legalworkApp.style("src/app.css", ".x { color: red; }");');
    expect(compileModule({ path: "README.md", text: "# Notes" })).toEqual({ module: null, issues: [] });
    const broken = compileModule({ path: "src/rows.json", text: '{\n  "rows": [1, 2],\n}' });
    expect(broken.module).toBeNull();
    expect(broken.issues[0]).toMatchObject({ code: "compile_error", file: "src/rows.json", line: 3 });
  });

  test("the bundle is every module in path order, one statement each", () => {
    const modules = [compiled("src/b.ts", "export const b = 2;"), compiled("src/a.ts", "export const a = 1;"), compiled("data.json", "[]")];
    const bundle = bundleModules(modules);
    expect(bundle.split("\n").filter((line) => line.startsWith("__legalworkApp.")).map((line) => /^__legalworkApp\.\w+\("([^"]+)"/.exec(line)?.[1]))
      .toEqual(["data.json", "src/a.ts", "src/b.ts"]);
    expect(() => new Function(bundle)).not.toThrow();
  });
});

describe("masking code", () => {
  test("blanks comments and the insides of literals, keeping length, lines and template substitutions", () => {
    const code = 'const a = "fetch(x)"; // localStorage\nconst b = `x ${fetch(y)} /* z */`; const r = /fetch\\(/g; /* indexedDB */';
    const masked = maskCode(code);
    expect(masked).toHaveLength(code.length);
    expect(masked.split("\n")).toHaveLength(2);
    expect(masked).not.toContain("localStorage");
    expect(masked).not.toContain("indexedDB");
    expect(masked.match(/fetch/g)).toHaveLength(1);
    expect(masked).toContain("${fetch(y)}");
  });

  test("a division is no regular expression", () => {
    const code = "const half = total / 2; const rest = count / 3; fetch(x);";
    expect(maskCode(code)).toBe(code);
  });
});
