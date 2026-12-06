// Bundles the compiled server (dist/, written by tsc and the schema bundles) into dist/bundle/, so the
// desktop app loads a few files instead of about 600 separate modules at start (each costs the ESM loader
// a resolution, a package.json scope lookup and an archive read inside app.asar).
//
// - Entries: every module the desktop host imports by path. Their dist files become one-line re-exports of
//   the bundle, so the host's paths keep working and host and server share one module instance (the
//   credential vault's in-process lock, for example).
// - npm packages stay external: they resolve from node_modules exactly as before (native modules included).
// - Dynamic imports become chunks of their own and still load on first use.
// - `import.meta.url` of a bundled module is rewritten to that module's original dist location, so paths
//   relative to it (development fallbacks, resource lookups) resolve as before.
// - The server's package.json stays external (the packaged copy carries the stamped version).
// - A linked source map maps stack frames back to the original dist files.
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { bundlePaths, packageName } from "./bundle-server-paths";
import { HOST_MODULES } from "./host-modules.mjs";

const dist = resolve(import.meta.dir, "..", "dist");
const paths = bundlePaths(dist);
const out = paths.out;
// Every module loaded by path from outside the bundle (host-modules.mjs) whose source exists on this branch.
const hostEntries = HOST_MODULES.filter(file => existsSync(join(dist, "..", "src", file.replace(/\.js$/, ".ts"))));
// Generated code strings (written into child processes or skill folders): data, mention import.meta.url and
// require() as text, stay separate modules.
const CODE_STRINGS = /^(core-skills|help-i18n\.generated|agent-sandbox\/(raw-http-node-code|web-worker-code)|tool-image-raster-code|calendar\/calculator-code)\.js$/;
// Loaded only by the server, pure JavaScript, several hundred modules together.
const BUNDLED_PACKAGES = new Set(["effect", "drizzle-orm", "@opencode/schema", "@opencode/client", "@opencode/plugin-browser"]);
const posix = (path: string) => path.split(sep).join("/");

// Modules that use import.meta.url as code (string literals are blanked before the check).
const walk = (directory: string): string[] => readdirSync(directory, { withFileTypes: true }).flatMap(entry =>
  entry.isDirectory() ? (entry.name === "bundle" || entry.name === "opencode-plugins" ? [] : walk(join(directory, entry.name)))
    : entry.name.endsWith(".js") ? [join(directory, entry.name)] : []);
const withoutStrings = (code: string) => code.replace(/"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`/g, '""');
const rewrite = new Set(walk(dist).filter(file => !CODE_STRINGS.test(posix(relative(dist, file)))
  && /\bimport\.meta\.url\b/.test(withoutStrings(readFileSync(file, "utf8")))).map(paths.key));
for (const file of hostEntries)
  if (readFileSync(join(dist, file), "utf8").startsWith("// Re-exports the bundled server"))
    throw new Error(`${file} is already a re-export of the bundle: build the server (tsc) first.`);

rmSync(out, { recursive: true, force: true });
const result = await Bun.build({
  entrypoints: hostEntries.map(file => join(dist, file)),
  outdir: out,
  target: "node",
  format: "esm",
  splitting: true,
  sourcemap: "linked",
  naming: { entry: "[name].[ext]", chunk: "chunk-[hash].[ext]" },
  plugins: [{
    name: "legalwork-server-layout",
    setup(build) {
      // npm packages stay in node_modules, except pure-JS libraries that only the server loads.
      // The filter also sees absolute paths (on Windows the entry points, `D:\…`): those are not packages.
      build.onResolve({ filter: /^[^./]/ }, args => {
        if (args.path.startsWith("node:")) return { path: args.path, external: true };
        const name = packageName(args.path);
        return name === undefined || BUNDLED_PACKAGES.has(name) ? undefined : { path: args.path, external: true };
      });
      // Generated code and skill files are data (megabytes of strings): they stay separate modules.
      build.onResolve({ filter: /^\.\.?\// }, args => {
        const target = resolve(dirname(args.importer), args.path);
        const inDist = paths.inDist(target);
        return inDist !== undefined && CODE_STRINGS.test(inDist) ? { path: paths.fromOut(target), external: true } : undefined;
      });
      build.onResolve({ filter: /package\.json$/ }, args => {
        const target = resolve(dirname(args.importer), args.path);
        return paths.same(target, resolve(dist, "..", "package.json")) ? { path: paths.fromOut(target), external: true } : undefined;
      });
      build.onLoad({ filter: /\.js$/ }, args => {
        if (!rewrite.has(paths.key(args.path))) return undefined;
        const original = paths.fromOut(args.path);
        return { contents: readFileSync(args.path, "utf8").replace(/\bimport\.meta\.url\b/g, `new URL(${JSON.stringify(original)}, import.meta.url).href`), loader: "js" };
      });
    },
  }],
});
if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}
// Bun drops the import attribute of an external JSON module; Node requires it.
const packageJson = JSON.stringify(posix(relative(out, join(dist, "..", "package.json"))));
for (const name of readdirSync(out).filter(name => name.endsWith(".js"))) {
  const code = readFileSync(join(out, name), "utf8");
  const fixed = code.replaceAll(`from ${packageJson};`, `from ${packageJson} with { type: "json" };`);
  if (fixed !== code) writeFileSync(join(out, name), fixed);
}
const names = new Set<string>();
for (const file of hostEntries) {
  const name = file.split("/").at(-1)!;
  if (names.has(name)) throw new Error(`Two host entries are named ${name}`);
  names.add(name);
  const shim = posix(relative(dirname(join(dist, file)), join(out, name)));
  writeFileSync(join(dist, file), `// Re-exports the bundled server (scripts/bundle-server.ts).\nexport * from "${shim.startsWith(".") ? shim : "./" + shim}";\n`);
}
// Source maps keep names and positions but not a second copy of every source (21 MB -> 4 MB): a crash
// stack maps to the original dist file and line, which the same commit's build has.
for (const name of readdirSync(out).filter(name => name.endsWith(".js.map"))) {
  const map = z.object({ sourcesContent: z.array(z.string().nullable()).optional() }).passthrough().parse(JSON.parse(readFileSync(join(out, name), "utf8")));
  delete map.sourcesContent;
  writeFileSync(join(out, name), JSON.stringify(map));
}
// What the desktop package needs from dist: the bundle (with its source maps), the host entries' re-exports and
// the data modules the bundle imports, with their own relative imports. electron-build.mjs ships only these.
const shipped = new Set<string>();
const queue = [...hostEntries, ...readdirSync(out).map(name => `bundle/${name}`)];
while (queue.length) {
  const file = queue.pop()!;
  if (shipped.has(file) || !existsSync(join(dist, file))) continue;
  shipped.add(file);
  if (!file.endsWith(".js")) continue;
  for (const match of readFileSync(join(dist, file), "utf8").matchAll(/(?:\bfrom|\bimport)\s*\(?\s*["'](\.\.?\/[^"']+)["']/g)) {
    const target = posix(relative(dist, resolve(dirname(join(dist, file)), match[1]!)));
    if (!target.startsWith("..")) queue.push(target);
  }
}
// The desktop loads these by path: each must be shipped and re-export a bundle file that exists.
for (const file of hostEntries)
  if (!shipped.has(file) || !existsSync(join(out, file.split("/").at(-1)!)))
    throw new Error(`Host module ${file} is missing from the bundle output or package-files.json.`);
writeFileSync(join(out, "package-files.json"), JSON.stringify([...shipped, "bundle/package-files.json"].sort(), null, 1) + "\n");
const files = readdirSync(out).filter(name => name.endsWith(".js"));
console.log(`bundled ${hostEntries.length} host entries into ${files.length} files in ${posix(relative(process.cwd(), out))}; import.meta.url rewritten in ${rewrite.size} modules; ${pathToFileURL(out).href}`);
