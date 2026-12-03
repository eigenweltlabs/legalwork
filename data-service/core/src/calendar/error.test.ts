import { expect, it } from "vitest";
import { intakeErrorResponse } from "../http/errors.ts";
import { ApiError } from "./error.ts";

it("keeps which calendar check failed, and its status", async () => {
  const response = intakeErrorResponse(new ApiError(422, "calendar_expansion_limit", "Too many occurrences."));
  expect(response.status).toBe(422);
  expect(await response.json()).toMatchObject({ code: "invalid_request", reason: "calendar_expansion_limit" });
  expect((await intakeErrorResponse(new ApiError(413, "calendar_too_large", "Too large.")).json()).code).toBe("too_large");
});
