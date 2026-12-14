import { randomUUID } from "node:crypto";
import { z } from "zod";
import { TimesheetApprovalCommandSchema, TimesheetWindowSchema } from "../../../back-office/timesheet-contract.ts";
import { firmTimesheet } from "../../../back-office/timesheet.ts";
import { withTenantRequest, resolveIntakeCaller, isDirectoryUnavailable } from "../../../host/index.ts";
import { readIntakeJson } from "../../../http/request.ts";
import { NO_STORE, enforceIntakeRateLimit, intakeError, intakeErrorResponse, intakeJson } from "../../../http/errors.ts";

export const dynamic = "force-dynamic";

async function handle(req: Request) {
  try {
    const caller = await resolveIntakeCaller(req);
    enforceIntakeRateLimit(`${caller.orgId}:${caller.userId}`, req.method === "GET" ? "read" : "write");
    const command = req.method === "POST"
      ? TimesheetApprovalCommandSchema.parse(await readIntakeJson(req, 1536 * 1024))
      : undefined;
    const query = new URL(req.url).searchParams;
    const list = (name: string) => query.get(name)?.split(",");
    // Each window part once (a list comma-separated): a repeated one is refused, not cut to its first.
    const fields = TimesheetWindowSchema.keyof().options;
    if (fields.some(name => query.getAll(name).length > 1))
      return intakeError(400, "invalid_request", "Check the timesheet operation and the entry revisions.");
    const window = fields.some(name => query.has(name))
      ? TimesheetWindowSchema.parse({ from: query.get("from") ?? undefined, to: query.get("to") ?? undefined, workerIds: list("workerIds"),
        matterIds: list("matterIds"), groupIds: list("groupIds"), proposalDigests: list("proposalDigests") })
      : undefined;
    return intakeJson(await firmTimesheet(caller, command, query.get("origin") === "timekeeping" ? "timekeeping" : undefined, window));
  } catch (error) {
    if (error instanceof z.ZodError)
      return intakeError(400, "invalid_request", "Check the timesheet operation and the entry revisions.");
    return intakeErrorResponse(error);
  }
}

function timesheetFailure(error: unknown, req: Request) {
  const requestId = z.uuid().safeParse(req.headers.get("x-request-id")).data ?? randomUUID();
  const identityUnavailable = isDirectoryUnavailable(error);
  const cause = error instanceof Error ? error.cause ?? error : error;
  const code = cause && typeof cause === "object" && "code" in cause ? cause.code : undefined;
  console.error(JSON.stringify({
    severity: "ERROR",
    event: "timesheet_request_failed",
    requestId,
    method: req.method,
    errorType: error instanceof Error ? error.constructor.name : typeof error,
    ...(identityUnavailable ? { dependency: "clerk" } : {}),
    ...(typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? { databaseCode: code } : {}),
  }));
  return Response.json({
    code: identityUnavailable ? "timesheet_identity_unavailable" : "timesheet_internal_error",
    message: identityUnavailable
      ? "The firm sign-in service is temporarily unavailable. Please try again."
      : "The timesheet request could not be completed.",
    requestId,
  }, {
    status: identityUnavailable ? 503 : 500,
    headers: { ...NO_STORE, "X-Request-Id": requestId },
  });
}

export const GET = withTenantRequest(handle, "member", undefined, timesheetFailure);
export const POST = withTenantRequest(handle, "member", undefined, timesheetFailure);
