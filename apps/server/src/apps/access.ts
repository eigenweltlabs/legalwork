import { ApiError } from "../errors.js";
import type { ServerConfig } from "../types.js";
import { appRegistry } from "./registry.js";
import { appCanRead, appCanWrite, appMay, type AppArea } from "./schema.js";

/**
 * What a registered app may reach, as the server holds every call made in its
 * name to it. An app's frame never reaches the server: its calls arrive
 * through the app window, which checks them first. This is the same check
 * again, where the data is, so a call that slips past the window still gets
 * nothing the app did not ask for in its app.json.
 *
 * An app can be registered twice at once, as the saved version and as its
 * preview. Both passed the registry on this computer and the window runs
 * either, so a call is good when one of them asks for it.
 */
export type AppGrant = {
  id: string;
  reads(objectId: string): boolean;
  writes(objectId: string): boolean;
  may(area: AppArea, access: "read" | "write"): boolean;
  requireRead(objectId: string): void;
  requireWrite(objectId: string): void;
  require(area: AppArea, access: "read" | "write"): void;
};

export const appRefused = (message: string) => new ApiError(403, "app_scope", message);

export async function appGrant(config: ServerConfig, id: string): Promise<AppGrant> {
  const versions = await appRegistry(config).permissions(id);
  if (!versions.length) throw new ApiError(400, "app_unknown", "This app is not registered on this computer.");
  const reads = (objectId: string) => versions.some((permissions) => appCanRead(permissions, objectId));
  const writes = (objectId: string) => versions.some((permissions) => appCanWrite(permissions, objectId));
  const may = (area: AppArea, access: "read" | "write") => versions.some((permissions) => appMay(permissions, area, access));
  return {
    id, reads, writes, may,
    requireRead(objectId) {
      if (!reads(objectId)) throw appRefused(`The app "${id}" may not read "${objectId}". Add "${objectId}" to permissions.backOffice.read (or .write) in app.json and register the app again.`);
    },
    requireWrite(objectId) {
      if (!writes(objectId)) throw appRefused(`The app "${id}" may not change "${objectId}". Add "${objectId}" to permissions.backOffice.write in app.json and register the app again.`);
    },
    require(area, access) {
      if (!may(area, access)) throw appRefused(access === "read"
        ? `The app "${id}" may not read ${AREA[area]}. Set permissions.${area} to "read"${area === "project" ? "" : ' (or "write")'} in app.json and register the app again.`
        : `The app "${id}" may not change ${AREA[area]}. Set permissions.${area} to "write" in app.json and register the app again.`);
    },
  };
}

const AREA: Record<AppArea, string> = { tasks: "tasks", calendar: "the calendar", project: "the project's details" };

/** The grant of the app a request names with `?app=<id>`; null for a request of the app window itself. */
export async function requestAppGrant(config: ServerConfig, url: URL): Promise<AppGrant | null> {
  const id = url.searchParams.get("app");
  return id === null ? null : appGrant(config, id);
}
