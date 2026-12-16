import { mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { verifyOpencodeForExecution, type VerifiedOpencodeCandidate } from "@legalwork/opencode-release/candidate";

/** Where the last full engine check is remembered, and the app build it ran in. */
export type EngineBinaryRecordOptions = { path: string; appVersion: string };

type Identity = { path: string; size: string; modified: string; fileId: string; appVersion: string };

async function identityOf(binary: string, appVersion: string): Promise<Identity> {
  const path = await realpath(binary);
  const info = await stat(path, { bigint: true });
  return { path, size: String(info.size), modified: String(info.mtimeNs), fileId: `${info.dev}:${info.ino}`, appVersion };
}

async function remembered(recordPath: string, identity: Identity): Promise<string | undefined> {
  let record: unknown;
  try { record = JSON.parse(await readFile(recordPath, "utf8")); } catch { return undefined; }
  if (typeof record !== "object" || record === null || !("engineVersion" in record) || typeof record.engineVersion !== "string") return undefined;
  for (const [key, value] of Object.entries(identity)) if (!(key in record) || Reflect.get(record, key) !== value) return undefined;
  return record.engineVersion;
}

/** The full check of `verifyOpencodeForExecution` (packages/opencode-release/candidate.mjs)
 * hashes the whole engine binary before every start. With a record (owner's
 * decision of 5 Dec) a start skips it while the binary's path, size,
 * modification time and file id and the app build are those of the last full
 * check; any difference, an app install or update, or a missing or unreadable
 * record runs the full check again. A file replaced without changing those four
 * is caught at the next full check. Development candidates are always checked. */
export async function verifyEngineBinaryForExecution(binary: string, candidateBuild?: VerifiedOpencodeCandidate,
  record?: EngineBinaryRecordOptions, verify = verifyOpencodeForExecution): Promise<string> {
  if (!record || candidateBuild) return verify(binary, candidateBuild);
  const before = await identityOf(binary, record.appVersion);
  const known = await remembered(record.path, before);
  if (known) return known;
  const engineVersion = await verify(binary, candidateBuild);
  // Remember only a binary that did not change while it was being hashed.
  const after = await identityOf(binary, record.appVersion).catch(() => undefined);
  if (after && JSON.stringify(after) === JSON.stringify(before)) {
    const temporary = `${record.path}.${randomUUID()}.tmp`;
    try {
      await mkdir(dirname(record.path), { recursive: true, mode: 0o700 });
      await writeFile(temporary, JSON.stringify({ ...before, engineVersion }), { mode: 0o600 });
      await rename(temporary, record.path);
    } catch { /* Without a record the next start runs the full check. */ }
    finally { await rm(temporary, { force: true }); }
  }
  return engineVersion;
}
