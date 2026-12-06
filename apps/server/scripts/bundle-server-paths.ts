// Path rules of the server bundle (bundle-server.ts), separate so tests can run them with Windows and POSIX paths.
import nodePath from "node:path";

type PathApi = typeof nodePath.posix;

// The npm package a bare specifier names. Relative and absolute paths (`/x`, `C:\x`, `\\server\x`, the form
// Bun gives entry points on Windows) are not packages.
export const packageName = (specifier: string) => {
  if (specifier.startsWith(".") || nodePath.posix.isAbsolute(specifier) || nodePath.win32.isAbsolute(specifier)) return undefined;
  return specifier.startsWith("@") ? specifier.split("/").slice(0, 2).join("/") : specifier.split("/")[0]!;
};

export const bundlePaths = (dist: string, path: PathApi = nodePath) => {
  const out = path.join(dist, "bundle");
  const posix = (file: string) => file.split(path.sep).join("/");
  // Windows paths are case-insensitive and may arrive with either separator: compare resolved, lower-cased.
  const key = (file: string) => path.sep === "\\" ? path.resolve(file).toLowerCase() : path.resolve(file);
  return {
    out,
    key,
    same: (a: string, b: string) => key(a) === key(b),
    // POSIX path of `file` relative to dist, or undefined when it lies outside dist (other drive included).
    inDist: (file: string) => {
      const rel = path.relative(dist, path.resolve(file));
      return rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel) ? undefined : posix(rel);
    },
    // POSIX path of `file` relative to the bundle folder (an import specifier inside the bundle).
    fromOut: (file: string) => posix(path.relative(out, path.resolve(file))),
  };
};
