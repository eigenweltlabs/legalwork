// Responses, bodies and errors of the team storage routes.
import { z } from "zod";
import { HubAuthError } from "../hub/errors.ts";
import { HubRequestBodyError, readLimitedJson } from "../hub/request.ts";
import { StorageSettingsError } from "./connections.ts";
import { ConnectorError } from "./connector-error.ts";

const headers = { "Cache-Control": "no-store, private", Pragma: "no-cache" };
export const storageResponse = (data: unknown, status = 200) => Response.json(data, { status, headers });
export async function storageBody<T extends z.ZodType>(req: Request, schema: T): Promise<z.infer<T>> {
  const parsed = schema.safeParse(await readLimitedJson(req, 128 * 1024));
  if (!parsed.success) throw new StorageSettingsError(400, "invalid_storage_configuration");
  return parsed.data;
}
export function storageError(error: unknown) {
  if (error instanceof ConnectorError) return storageResponse({ code: error.code }, error.status);
  if (error instanceof StorageSettingsError) return storageResponse({ code: error.code }, error.status);
  if (error instanceof HubAuthError)
    return storageResponse(
      {
        code:
          error.status === 401 ? "unauthorized" : error.status === 403 ? "storage_forbidden" : "storage_unavailable",
      },
      error.status,
    );
  if (error instanceof HubRequestBodyError) return storageResponse({ code: "invalid_storage_request" }, error.status);
  // Never serialize encryption, provider configuration, or database errors.
  return storageResponse({ code: "storage_unavailable" }, 503);
}
