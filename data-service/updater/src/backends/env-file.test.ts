import { chmod, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setEnvValue } from "./env-file";

let dir: string;
let envFile: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "updater-env-"));
  envFile = path.join(dir, ".env");
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("Compose's .env", () => {
  it("changes one line and keeps the others, also adding one, and keeps the file private", async () => {
    await writeFile(envFile, "A=1\nB=2");
    await chmod(envFile, 0o600);
    await setEnvValue(envFile, "B", "3");
    await setEnvValue(envFile, "C", "x=y");
    expect(await readFile(envFile, "utf8")).toBe("A=1\nB=3\nC=x=y\n");
    expect((await stat(envFile)).mode & 0o777).toBe(0o600);
    expect((await readdir(dir)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });
});
