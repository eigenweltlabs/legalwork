import { expect, it } from "vitest";
import { HubAuthError } from "../hub/errors.ts";
import { policyError } from "./wire.ts";

it("answers a refused caller with what happened, not as rate limited", async () => {
  const answers = await Promise.all(([401, 403, 404, 429] as const).map(async (status) => {
    const response = policyError(new HubAuthError(status, "refused"));
    return [response.status, (await response.json()).code];
  }));
  expect(answers).toEqual([[401, "unauthorized"], [403, "forbidden"], [404, "not_found"], [429, "rate_limited"]]);
});
