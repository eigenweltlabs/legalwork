import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { closeEigenweltConnectionForTests, writeEigenweltConnection } from "../eigenwelt-connection-store.js";
import { resetOrgPolicyRuntimeForTests, scheduleOrgPolicySync } from "../org-policy.js";
import type { ServerConfig } from "../types.js";
import { backOfficeAccess } from "./access.js";
import { firmBillingMembers } from "./billing-reads.js";
import { backOfficeTestConfig } from "./config.test-support.js";
import { accessRuleState } from "./sharing.js";
import { backOfficeStore, closeBackOfficeStoreForTests } from "./store.js";

const opened: { root: string; config: ServerConfig; platform: { stop(force: boolean): void } }[] = [];
const originalURL = process.env.EIGENWELT_PLATFORM_URL;
afterEach(async () => {
  for (const { root, config, platform } of opened.splice(0)) {
    await resetOrgPolicyRuntimeForTests(config);
    await closeBackOfficeStoreForTests(config);
    await closeEigenweltConnectionForTests(config);
    platform.stop(true);
    await rm(root, { recursive: true, force: true });
  }
  if (originalURL === undefined) delete process.env.EIGENWELT_PLATFORM_URL;
  else process.env.EIGENWELT_PLATFORM_URL = originalURL;
});

/** A member signed in as the platform signs people in: its account names no role, the firm's policy answer does. */
async function signedIn(role: "admin" | "member") {
  const root = await mkdtemp(join(tmpdir(), "legalwork-bo-admin-role-"));
  const config = backOfficeTestConfig(root);
  const asked: string[] = [];
  const platform = Bun.serve({ port: 0, fetch(request) {
    const path = new URL(request.url).pathname;
    asked.push(path);
    if (path === "/api/desktop/policy") return Response.json({ schemaVersion: 1, orgId: "firm", orgName: "Test firm", revision: 1, role, updatedAt: null,
      entries: { "backOffice.sync": { mode: "enforced", value: { enabled: true, modelEditors: ["lawyer"], directoryEditors: ["lawyer"], billingMembers: [] } } } });
    if (path === "/api/desktop/policy/secrets") return Response.json({ schemaVersion: 1, revision: 1, secrets: {} });
    return new Response(null, { status: 404 });
  } });
  opened.push({ root, config, platform });
  process.env.EIGENWELT_PLATFORM_URL = platform.url.origin;
  await writeEigenweltConnection(config, { platformURL: platform.url.origin, platformToken: "test-platform", accessTokenExpiresAt: Date.now() + 3600000,
    account: { userId: "lawyer", orgId: "firm", orgName: "Test firm", userName: "Lawyer", userEmail: null } });
  await scheduleOrgPolicySync(config, { force: true });
  const { scope, actor } = await backOfficeAccess(config);
  return { config, scope, actor, asked, store: await backOfficeStore(config) };
}

test("a firm administrator is known from the firm's policy answer, without a role in the sign-in answer", async () => {
  const { scope, actor, store } = await signedIn("admin");
  expect(scope).toBe("firm");
  expect(actor.admin).toBe(true);
  // The store reads the same role: an administrator's request is not refused as a change of permissions.
  expect(() => store.requireAccount(scope, actor)).not.toThrow();
  expect(accessRuleState(store, scope, actor, "matters").canChange).toBe(true);
});

test("a member is no administrator", async () => {
  const { config, scope, actor, store, asked } = await signedIn("member");
  expect(actor.admin).toBe(false);
  expect(() => store.requireAccount(scope, actor)).not.toThrow();
  expect(accessRuleState(store, scope, actor, "matters").canChange).toBe(false);
  // Who sees billing is the administrators' setting: a member's computer does not ask the firm for it.
  expect(await firmBillingMembers(config, scope, actor)).toEqual({ admin: false });
  expect(asked).not.toContain("/api/back-office/billing-members");
});
