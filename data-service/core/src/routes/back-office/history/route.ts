import { z } from "zod";
import { BackOfficeHistoryTargetSchema } from "../../../contract/index.ts";
import { platformBackOfficeHistory } from "../../../back-office/history.ts";
import { withTenantRequest, resolveIntakeCaller } from "../../../host/index.ts";
import { enforceIntakeRateLimit, intakeError, intakeErrorResponse, intakeJson } from "../../../http/errors.ts";

export const dynamic = "force-dynamic";
export const GET = withTenantRequest(async (req: Request) => {
  try {
    const caller = await resolveIntakeCaller(req);
    enforceIntakeRateLimit(`${caller.orgId}:${caller.userId}`, "read");
    const query = new URL(req.url).searchParams;
    const target = BackOfficeHistoryTargetSchema.safeParse({
      type: query.get("type"),
      id: query.get("id"),
    });
    const options = z
      .object({
        limit: z.coerce.number().int().min(1).max(100),
        cursor: z.string().uuid().nullable(),
        export: z
          .enum(["true", "false"])
          .transform((value) => value === "true"),
      })
      .safeParse({
        limit: query.get("limit") ?? 50,
        cursor: query.get("cursor"),
        export: query.get("export") ?? "false",
      });
    if (!target.success || !options.success)
      return intakeError(
        400,
        "invalid_request",
        "Choose a valid history target, cursor and page size.",
      );
    const response = intakeJson(
      await platformBackOfficeHistory(caller, target.data, {
        ...options.data,
        orderedListFields: query.get("orderedListFields") === "true",
        plainVersions: query.get("plainVersions") === "true",
      }),
    );
    if (options.data.export)
      response.headers.set(
        "Content-Disposition",
        'attachment; filename="legalwork-history.json"',
      );
    return response;
  } catch (error) {
    return intakeErrorResponse(error);
  }
}, "member");
