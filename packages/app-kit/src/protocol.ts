// The few runtime values of the app contract (@legalwork/types/apps) the frame
// needs. That module is built on zod, which must stay out of the frame's
// bundle, so they are repeated here; protocol.test.ts holds them to the contract.

export const APP_BRIDGE = 1;
export const APP_MODULES_GLOBAL = "__legalworkApp";
export const APP_START_GLOBAL = "__legalworkAppStart";
/** What the contract lets an issue, a tab title and a toast carry. */
export const ISSUE_MESSAGE_MAX = 4000;
export const ISSUE_FILE_MAX = 300;
export const TITLE_MAX = 120;
export const TOAST_MAX = 500;

const RESOLVE_SUFFIXES = ["", ".tsx", ".ts", ".jsx", ".js", ".json", ".css", "/index.tsx", "/index.ts", "/index.jsx", "/index.js"];

/** The file a relative import names; the registry checks imports with the same rule. */
export function resolveAppImport(from: string, specifier: string, files: Pick<ReadonlySet<string>, "has">): string | null {
  if (!specifier.startsWith("./") && !specifier.startsWith("../")) return null;
  const segments = from.split("/").slice(0, -1);
  for (const part of specifier.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (!segments.length) return null;
      segments.pop();
    } else segments.push(part);
  }
  const base = segments.join("/");
  if (!base) return null;
  for (const suffix of RESOLVE_SUFFIXES) if (files.has(base + suffix)) return base + suffix;
  return null;
}
