import { z } from "zod";
import type { ProjectField, ProjectRecordReference } from "@legalwork/types/workspace";
import { announceSyncChange } from "../app-sync-events.js";
import { ApiError } from "../errors.js";
import { projectLinkFields } from "../project-schema.js";
import type { ServerConfig } from "../types.js";
import { backOfficeAccess, backOfficeDirectoryIdentity } from "./access.js";
import { backOfficeStore } from "./store.js";
import { scheduleBackOfficeSync } from "./sync.js";

const recordName = z.string().trim().min(1).max(120).regex(/^[^\x00-\x1f]+$/).nullable();
export const firstProjectSchema = z.strictObject({
  name: z.string().trim().min(1),
  folderMode: z.literal("default"),
  preset: z.literal("starter"),
  templateLanguage: z.enum(["de", "en"]),
  firstProjectRecords: z.strictObject({ client: recordName, matter: recordName }),
});

function nameKey(value: string) {
  return value.normalize("NFC").trim().replace(/\s+/gu, " ").toLowerCase();
}

/** Only a confirmed project creation reaches this code. Matching and both writes
 * share one transaction so a failed matter never leaves a new client behind. */
export async function firstProjectFields(config: ServerConfig, input: z.infer<typeof firstProjectSchema>): Promise<{
  fields: ProjectField[];
  newMatter?: ProjectRecordReference;
}> {
  const { client, matter } = input.firstProjectRecords;
  if (!client && !matter) return { fields: [] };
  const { scope, actor } = await backOfficeAccess(config);
  const store = await backOfficeStore(config);
  const directoryId = await backOfficeDirectoryIdentity(config, scope, store);
  store.checkIntegrity();
  store.requireAccount(scope, actor);
  store.restrictTeamAccess(scope, actor);

  const links = store.transaction(() => {
    const resolve = (objectId: "clients" | "matters", name: string, clientId?: string) => {
      const key = nameKey(name);
      const matches = store.records(scope, actor, objectId).filter(({ values }) =>
        typeof values.name === "string" && nameKey(values.name) === key &&
        (!clientId || (Array.isArray(values.clients) && values.clients.some(id => id === clientId))));
      if (matches.length > 1)
        throw new ApiError(409, "first_project_ambiguous", "Several Back Office records match this name.");
      if (matches.length) return { id: matches[0].id, created: false };
      // Do not reassign an existing matter on the basis of its title alone.
      const record = store.saveRecord(scope, actor, {
        objectId, revision: 0, values: { name, ...(clientId ? { clients: [clientId] } : {}) },
      });
      return { id: record.id, created: true };
    };
    const clients = client ? resolve("clients", client) : undefined;
    const matters = matter ? resolve("matters", matter, clients?.id) : undefined;
    return { clients, matters };
  });
  store.checkIntegrity();
  announceSyncChange(config, "backOffice");
  if (scope !== "local") scheduleBackOfficeSync(config);

  const fields = projectLinkFields(input.templateLanguage).flatMap(field => {
    if (field.type !== "backoffice" || (field.objectId !== "clients" && field.objectId !== "matters")) return [];
    const id = links[field.objectId]?.id;
    return id ? [{ ...field, value: { directoryId, recordIds: [id] } }] : [];
  });
  const newMatter = links.matters?.created ? { directoryId, recordIds: [links.matters.id] } : undefined;
  return { fields, newMatter };
}
