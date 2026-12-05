/** A compiled server installs the same standalone bundles that desktop ships
 * as resources. The engine supplies @opencode/plugin/effect in both cases.
 * Keys are plugin directory names (their index.js) or, for a plugin tree,
 * `<tree>/<relative path>` of each file (plugin-implementation.ts). */
let bundles: Readonly<Record<string, string>> = {};
export function installEmbeddedNativePluginBundles(value: Readonly<Record<string, string>>) { bundles = value; }
export function embeddedNativePluginBundle(name: string): string | undefined { return bundles[name]; }
export function embeddedNativePluginFiles(tree: string): Array<{ path: string; content: string }> {
  const prefix = `${tree}/`;
  return Object.entries(bundles).flatMap(([key, content]) => key.startsWith(prefix) ? [{ path: key.slice(prefix.length), content }] : []);
}
