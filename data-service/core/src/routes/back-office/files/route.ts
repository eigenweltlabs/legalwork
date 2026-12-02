import { z, BackOfficeFileSchema } from "../../../contract/index.ts";
import { prepareFile, commitFile, downloadFile } from "../../../back-office/files.ts";
import { withTenantRequest, resolveIntakeCaller } from "../../../host/index.ts";
import { enforceIntakeRateLimit, intakeJson, intakeError, intakeErrorResponse } from "../../../http/errors.ts";
import { readIntakeJson } from "../../../http/request.ts";

export const dynamic = "force-dynamic";
const action = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("prepare"),
    objectId: z.string(),
    file: BackOfficeFileSchema,
  }),
  z.object({ action: z.literal("commit"), id: z.string().uuid() }),
  z.object({
    action: z.literal("download"),
    id: z.string().uuid(),
    recordId: z.string().uuid(),
    fieldId: z.string(),
    eventId: z.string().uuid().optional(),
  }),
]);
export const POST = withTenantRequest(async (req: Request) => {
  try {
    const caller = await resolveIntakeCaller(req);
    enforceIntakeRateLimit(`${caller.orgId}:${caller.userId}`, "write");
    const input = action.parse(await readIntakeJson(req, 16 * 1024));
    if (input.action === "prepare")
      return intakeJson(await prepareFile(caller, input.objectId, input.file));
    if (input.action === "commit")
      return intakeJson(await commitFile(caller, input.id));
    return intakeJson(
      await downloadFile(caller, input.recordId, input.fieldId, input.id, input.eventId),
    );
  } catch (error) {
    if (error instanceof z.ZodError)
      return intakeError(
        400,
        "invalid_request",
        "Check the attachment metadata.",
      );
    return intakeErrorResponse(error);
  }
}, "member");
