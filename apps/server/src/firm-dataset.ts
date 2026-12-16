/**
 * Which copy of the firm's data its server holds. A firm's own data service
 * names the database it keeps the data in (GET /api/sync/dataset); Eigenwelt
 * and older servers name none. Each kind of synced data keeps the ID it last
 * synced with. Under another one (an operator connected a new, possibly empty
 * database) what this computer holds is not compared with that server as if it
 * were the same: what it lacks is put back, never taken as deleted.
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { ApiError } from "./errors.js";
import { intakeRequest, requireIntakeClient } from "./eigenwelt-intake.js";
import { readEigenweltConnection } from "./eigenwelt-connection-store.js";
import { ensureFreshPlatformToken } from "./eigenwelt-refresh.js";
import type { ServerConfig } from "./types.js";

export type FirmDataKind = "projects" | "tasks" | "backOffice" | "wikis" | "hub" | "calendar";
export type FirmDataset = { orgId: string; datasetId: string };

/** Asked again after this long; every kind of sync asks at the start of its round. */
const ASK_MS = 30_000;
const asked = new Map<string, { at: number; dataset: FirmDataset | null }>();
const SeenSchema = z.record(z.string(), z.record(z.string(), z.string()));

function seenPath(config: ServerConfig): string {
  const dir = config.configPath ? dirname(resolve(config.configPath)) : join(homedir(), ".config", "legalwork");
  return join(dir, "firm-dataset.json");
}

async function readSeen(config: ServerConfig): Promise<z.infer<typeof SeenSchema>> {
  try {
    return SeenSchema.parse(JSON.parse(await readFile(seenPath(config), "utf8")));
  } catch {
    return {};
  }
}

let writing = Promise.resolve();
async function writeSeen(config: ServerConfig, change: (seen: z.infer<typeof SeenSchema>) => void): Promise<void> {
  const run = writing.then(async () => {
    const seen = await readSeen(config);
    change(seen);
    const path = seenPath(config);
    await mkdir(dirname(path), { recursive: true });
    const temp = `${path}.${randomUUID()}.tmp`;
    await writeFile(temp, JSON.stringify(seen), { mode: 0o600 });
    await rename(temp, path);
  });
  writing = run.catch(() => undefined);
  await run;
}

/**
 * The dataset the firm's server names now; null when it names none or cannot be asked.
 * `fresh` asks again whatever was heard lately: before anything here is forgotten because
 * the server lacks it, a database swapped in the last seconds must not go unnoticed.
 */
export async function currentFirmDataset(config: ServerConfig, fresh = false): Promise<FirmDataset | null> {
  const connection = await readEigenweltConnection(config);
  const orgId = connection.account?.orgId;
  // Only a firm's own data service keeps the firm's data in a database of its own; Eigenwelt's copy names none.
  if (!orgId || !connection.dataAccess) return null;
  const key = `${config.configPath ?? "default"}:${orgId}`;
  const cached = asked.get(key);
  if (cached && !fresh && Date.now() - cached.at < ASK_MS) return cached.dataset;
  let dataset: FirmDataset | null = null;
  try {
    await ensureFreshPlatformToken(config);
    const response = z.object({ datasetId: z.string().uuid().nullable() })
      .parse(await intakeRequest(requireIntakeClient(await readEigenweltConnection(config)), "GET", "/api/sync/dataset"));
    dataset = response.datasetId ? { orgId, datasetId: response.datasetId } : null;
  } catch (error) {
    // An older server has no such route: it names no dataset. Anything else is asked again next round.
    if (!(error instanceof ApiError && error.status === 404)) return null;
  }
  asked.set(key, { at: Date.now(), dataset });
  return dataset;
}

/**
 * The firm's dataset when it is another one than `kind` last synced with, for
 * that sync to put back what the server lacks; null otherwise. The first one
 * seen is only kept. Acknowledge it once its gaps are taken care of.
 */
export async function newFirmDataset(config: ServerConfig, kind: FirmDataKind, fresh = false): Promise<FirmDataset | null> {
  const dataset = await currentFirmDataset(config, fresh);
  if (!dataset) return null;
  const previous = (await readSeen(config))[dataset.orgId]?.[kind];
  if (previous === dataset.datasetId) return null;
  if (previous === undefined) {
    await acknowledgeFirmDataset(config, kind, dataset);
    return null;
  }
  return dataset;
}

export async function acknowledgeFirmDataset(config: ServerConfig, kind: FirmDataKind, dataset: FirmDataset): Promise<void> {
  await writeSeen(config, (seen) => {
    seen[dataset.orgId] = { ...seen[dataset.orgId], [kind]: dataset.datasetId };
  });
}

export function resetFirmDatasetCacheForTests(): void {
  asked.clear();
}
