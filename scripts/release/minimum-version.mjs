import { readFileSync } from "node:fs";

const POLICY = new URL("../../apps/desktop/release-policy.json", import.meta.url);
const VERSION = /^(\d+)\.(\d+)\.(\d+)(-[\w.-]+)?$/;

/**
 * The oldest version that may keep running once this release is offered, or
 * null when no update is forced. Fails the publication rather than shipping a
 * minimum that is unreadable or that the release itself does not reach.
 */
export function readMinimumVersion(releaseVersion, policy = JSON.parse(readFileSync(POLICY, "utf8"))) {
  const { minimumVersion } = policy;
  if (minimumVersion === null) return null;
  const minimum = String(minimumVersion).match(VERSION);
  if (!minimum || minimum[4]) throw new Error(`release-policy.json: minimumVersion must be null or x.y.z, got ${minimumVersion}`);
  const release = releaseVersion.match(VERSION);
  if (!release) throw new Error(`Cannot compare minimumVersion with release ${releaseVersion}`);
  const difference = [1, 2, 3].map((part) => Number(release[part]) - Number(minimum[part])).find((part) => part !== 0) ?? (release[4] ? -1 : 0);
  if (difference < 0) throw new Error(`release-policy.json: minimumVersion ${minimumVersion} is newer than release ${releaseVersion}`);
  return minimumVersion;
}
