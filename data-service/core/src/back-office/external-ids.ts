// Records from another system (docs/back-office.md, "Records from other systems"). A record's id
// is a UUID v5 of the type and their id in the source's key, the same here and on the desktop
// (LegalWork's apps/server/src/back-office/external-ids.ts): one record of theirs, one of ours.
import { uuidV5 } from "./matter-projects.ts";

/** The id of the record of `objectId` that their record `externalId` is, from the source `key`. */
export const externalRecordId = (key: string, objectId: string, externalId: string) => uuidV5(`${objectId}\n${externalId}`, key);
