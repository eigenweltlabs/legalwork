// Compose's .env, kept in step with the version the updater installed.
import { randomUUID } from "node:crypto";
import { chmod, chown, readFile, rename, rm, stat, writeFile } from "node:fs/promises";

/**
 * Sets KEY=value in an env file, keeping every other line; written whole, so never half.
 * The file holds the firm's keys: it keeps its owner and mode (the updater runs as root).
 */
export async function setEnvValue(path: string, key: string, value: string): Promise<void> {
  const current = await readFile(path, "utf8");
  const before = await stat(path);
  const lines = current.split("\n").filter((line, index, all) => !(index === all.length - 1 && line === ""));
  const at = lines.findIndex((line) => line.startsWith(`${key}=`));
  if (at >= 0) lines[at] = `${key}=${value}`;
  else lines.push(`${key}=${value}`);
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${lines.join("\n")}\n`, { mode: 0o600, flag: "wx" });
    await chmod(temporary, before.mode & 0o777);
    if (process.getuid?.() === 0) await chown(temporary, before.uid, before.gid);
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}
