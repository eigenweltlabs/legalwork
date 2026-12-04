import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

/** Icons macOS has for a service without an app of its own. */
const SYSTEM_ICONS: Record<string, string[]> = {
  "iCloud Drive": [
    "/System/Library/CoreServices/Setup Assistant.app/Contents/Resources/iCloudDrive.icns",
    "/System/Library/CoreServices/CoreTypes.bundle/Contents/Resources/SidebariCloud.icns",
  ],
};
/** The app that syncs a service's folder, where its name differs. */
const APP_NAMES: Record<string, string> = { SharePoint: "OneDrive" };

/** A drive's icon: a PNG data URL, and whether it is an app's icon (a tile of its own, in a transparent margin) or a free shape. */
export type DriveIcon = { src: string; app: boolean };

const icons = new Map<string, Promise<DriveIcon | null>>();

/**
 * A sync folder's icon as Finder shows it: the sync app's own icon (or
 * iCloud Drive's), as a small PNG. Made once per service with macOS's own
 * tools; null on other systems or when there is none.
 */
export function driveIcon(service: string): Promise<DriveIcon | null> {
  if (process.platform !== "darwin") return Promise.resolve(null);
  const known = icons.get(service);
  if (known) return known;
  const found = findIcon(service).catch(() => null);
  icons.set(service, found);
  return found;
}

/** The app's icon file, by its Info.plist (an app with only an asset catalog has none sips reads). */
async function appIconFile(service: string): Promise<string | null> {
  const name = APP_NAMES[service] ?? service;
  for (const folder of ["/Applications", join(homedir(), "Applications")]) {
    const app = join(folder, `${name}.app`);
    const { stdout } = await run("/usr/bin/plutil", ["-extract", "CFBundleIconFile", "raw", "-o", "-", join(app, "Contents", "Info.plist")], { timeout: 5_000 })
      .catch(() => ({ stdout: "" }));
    const file = stdout.trim();
    if (file) return join(app, "Contents", "Resources", file.endsWith(".icns") ? file : `${file}.icns`);
  }
  return null;
}

async function findIcon(service: string): Promise<DriveIcon | null> {
  const app = !SYSTEM_ICONS[service];
  const sources = SYSTEM_ICONS[service] ?? [await appIconFile(service)].flatMap((file) => file ? [file] : []);
  for (const source of sources) {
    if (!(await stat(source).catch(() => null))?.isFile()) continue;
    const folder = await mkdtemp(join(tmpdir(), "legalwork-drive-icon-"));
    try {
      const png = join(folder, "icon.png");
      // Sharp in a 40 px tile on a Retina display, also with an app icon's margin trimmed.
      await run("/usr/bin/sips", ["-s", "format", "png", "-Z", "128", source, "--out", png], { timeout: 10_000 });
      return { src: `data:image/png;base64,${(await readFile(png)).toString("base64")}`, app };
    } catch {
      // The next source, if any.
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  }
  return null;
}
