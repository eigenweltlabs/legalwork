// A project with every new matter (docs/back-office.md, "Automatic projects"). Its id
// is a UUID v5 of the matter's id in one fixed namespace, the same here and on the desktop
// (LegalWork's apps/server/src/back-office/matter-projects.ts): one matter, one project.
import { createHash } from "node:crypto";

const NAMESPACE = "6281741f-e6d1-4d70-8748-2e550f055f0b";

/** RFC 9562 UUID version 5 of `name` in `namespace`. */
export function uuidV5(name: string, namespace: string): string {
  const hash = createHash("sha1").update(Buffer.from(namespace.replaceAll("-", ""), "hex")).update(name).digest();
  hash[6] = (hash[6] & 0x0f) | 0x50;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** The id of the project a matter gets automatically. */
export const matterProjectId = (matterId: string) => uuidV5(matterId, NAMESPACE);
