import { expect, test } from "bun:test";
import { principal } from "./location.js";

test("the native location follows the signed-in user and firm, across token refreshes only in the same profile", () => {
  const account = { orgId: "firm-a", orgName: "Example", userId: "first", userName: null, userEmail: null };
  const connection = { account, platformURL: null, platformToken: "sample" };
  const current = principal(connection, "profile");
  expect(current?.id).toMatch(/^[a-f0-9]{64}$/);
  expect(principal({ ...connection, platformToken: "refreshed" }, "profile")).toEqual(current);
  expect(principal({ ...connection, account: { ...account, orgId: "firm-b" } }, "profile")?.id).not.toBe(current?.id);
  expect(principal({ ...connection, account: { ...account, userId: "second" } }, "profile")?.id).not.toBe(current?.id);
  expect(principal(connection, "different-profile")?.id).not.toBe(current?.id);
  expect(principal({ ...connection, account: null }, "profile")).toBeNull();
  expect(principal({ ...connection, platformToken: null }, "profile")).toBeNull();
});
