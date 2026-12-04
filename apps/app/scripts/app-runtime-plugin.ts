import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import type { Plugin } from "vite";

/**
 * `virtual:legalwork-app-runtime`: what every LegalWork app frame runs before
 * the app's own code (AppBridgeBoot without code, entry and context). Built
 * from @legalwork/app-kit when first imported, again after a kit file changed.
 */
export type AppRuntimeModule = { styles: string; theme: string; scripts: string[] };

const MODULE_ID = "virtual:legalwork-app-runtime";
const RESOLVED_ID = `\0${MODULE_ID}`;
const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
/** The Inter Variable subsets the frame carries, inlined because the frame loads no font by URL. */
const FONT_SUBSETS = ["latin", "latin-ext"];

const read = (path: string) => readFileSync(path, "utf8");

/**
 * The kit's own classes, for `@source inline()`: the frame's compiler then styles them in its first build,
 * before anything renders. It only sees classes in the DOM otherwise, after the elements that use them
 * appear, so they would animate in from unstyled on first use. Tokens that are no class are ignored by it.
 */
function kitClasses(sources: string[]): string {
  const tokens = new Set<string>();
  for (const source of sources)
    for (const literal of read(source).matchAll(/(["'`])((?:\\.|(?!\1)[^\\\n])*)\1/g))
      for (const token of (literal[2] ?? "").split(/\s+/))
        if (/^[a-z!@*[-][^"'`\\{}$]*$/.test(token) && token.length <= 160) tokens.add(token);
  return `@source inline("${[...tokens].sort().join(" ")}");`;
}

function fontFaces(fontCss: string, filesDir: string): string {
  return FONT_SUBSETS.map((subset) => {
    const face = new RegExp(`/\\* inter-${subset}-wght-normal \\*/\\s*(@font-face\\s*\\{[^}]*\\})`).exec(fontCss)?.[1];
    if (!face) throw new Error(`@fontsource-variable/inter has no ${subset} face.`);
    return face.replace(/url\(\.\/files\/([^)]+)\)/, (_, file: string) => `url(data:font/woff2;base64,${readFileSync(join(filesDir, file)).toString("base64")})`);
  }).join("\n");
}

async function assemble(): Promise<{ module: AppRuntimeModule; files: string[] }> {
  const entry = createRequire(join(appRoot, "package.json")).resolve("@legalwork/app-kit/runtime");
  const kitSrc = dirname(entry);
  const fromKit = createRequire(entry);
  const result = await build({
    entryPoints: [entry],
    absWorkingDir: kitSrc,
    bundle: true,
    format: "iife",
    platform: "browser",
    target: "es2022",
    jsx: "automatic",
    minify: true,
    write: false,
    metafile: true,
    logLevel: "silent",
    define: { "process.env.NODE_ENV": "\"production\"" },
  });
  const runtime = result.outputFiles[0]?.text;
  if (!runtime) throw new Error("The app runtime did not build.");

  const fontCss = fromKit.resolve("@fontsource-variable/inter/wght.css");
  const stylesFiles = [fromKit.resolve("@legalwork/ui/styles/tokens.css"), join(kitSrc, "base.css")];
  // tw-animate-css and shadcn publish their CSS under the "style" condition only, which require cannot resolve.
  const themeFiles = [join(kitSrc, "theme.css"), join(appRoot, "node_modules/tw-animate-css/dist/tw-animate.css"), join(appRoot, "node_modules/shadcn/dist/tailwind.css")];
  const [tokens, base] = stylesFiles.map(read);
  const sources = Object.keys(result.metafile.inputs).filter((input) => !input.includes("node_modules")).map((input) => resolve(kitSrc, input));
  return {
    module: {
      styles: [tokens, fontFaces(read(fontCss), join(dirname(fontCss), "files")), base].join("\n"),
      theme: [...themeFiles.map(read), kitClasses(sources.filter((source) => source.endsWith(".tsx") || source.includes("/components/")))].join("\n"),
      scripts: [read(fromKit.resolve("@tailwindcss/browser")), runtime],
    },
    files: [...sources, ...stylesFiles, ...themeFiles],
  };
}

export function appRuntimePlugin(): Plugin {
  let built: ReturnType<typeof assemble> | null = null;
  let watched = new Set<string>();
  return {
    name: "legalwork-app-runtime",
    resolveId(id) {
      return id === MODULE_ID ? RESOLVED_ID : null;
    },
    async load(id) {
      if (id !== RESOLVED_ID) return null;
      built ??= assemble().catch((error: unknown) => {
        built = null;
        throw error;
      });
      const { module, files } = await built;
      watched = new Set(files);
      for (const file of files) this.addWatchFile(file);
      return `export default ${JSON.stringify(module)};`;
    },
    watchChange(id) {
      if (watched.has(id)) built = null;
    },
  };
}
