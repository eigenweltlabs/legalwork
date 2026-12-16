import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const electronDir = path.dirname(fileURLToPath(import.meta.url));

/** The compiled embedded server: apps/server/dist in development, server/dist inside the package. */
export function locateEmbeddedServerPath() {
  const devPath = path.resolve(electronDir, "..", "..", "server", "dist", "embedded.js");
  const packagedPaths = [
    path.resolve(electronDir, "..", "server", "dist", "embedded.js"),
    ...(process.resourcesPath ? [path.resolve(process.resourcesPath, "server", "dist", "embedded.js")] : []),
  ];
  const candidates = process.env.LEGALWORK_DEV_MODE === "1"
    ? [devPath, ...packagedPaths]
    : [...packagedPaths, devPath];
  const embeddedPath = candidates.find((candidate) => existsSync(candidate));
  if (!embeddedPath) throw new Error(`Cannot find LegalWork embedded server bundle. Checked: ${candidates.join(", ")}`);
  return embeddedPath;
}
