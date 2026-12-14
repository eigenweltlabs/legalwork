import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { decryptSecret, encryptSecret } from "./crypto.ts";
import { createMoveKey, isMoveKey, MOVED_SECRET, openSecretForMove, sealForMove, sealMovedSecret } from "./moving.ts";

const ourKey = randomBytes(32).toString("base64");
const firmKey = randomBytes(32).toString("base64");
const setKeyRing = (key: string, version = "1") => {
  vi.stubEnv("HUB_SECRET_ENC_KEY", key);
  vi.stubEnv("HUB_SECRET_ENC_KEY_VERSION", version);
};

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("moving secrets to a firm's data service", () => {
  const orgId = `org_${randomUUID()}`;
  const admin = `user_${randomUUID()}`;
  const hubSecret = (hubItemId = randomUUID()) => ({ id: randomUUID(), org_id: orgId, hub_item_id: hubItemId, created_by_user_id: admin, allow: '"all"' });

  it("opens each secret with our key, sends it sealed to the data service's move key, and the data service seals it with the firm's", () => {
    const id = randomUUID();
    const hubItemId = randomUUID();
    const cases = [
      { table: "hub_secrets", row: { id, org_id: orgId, hub_item_id: hubItemId, created_by_user_id: admin, allow: '"all"' }, context: { orgId, hubItemId, createdByUserId: admin } },
      { table: "org_policy_secrets", row: { org_id: orgId, ref: "openai", updated_by_user_id: admin }, context: { orgId, hubItemId: "policy:openai", createdByUserId: admin } },
      { table: "org_storage_connections", row: { id, org_id: orgId, provider: "sharepoint", created_by_user_id: admin, updated_by_user_id: admin }, context: { orgId, hubItemId: `storage:${id}`, createdByUserId: admin } },
      { table: "back_office_external_sources", row: { org_id: orgId, source_key: id, address: "https://records.example.test/v1", updated_by: admin },
        context: { orgId, hubItemId: `external:${id}\nhttps://records.example.test/v1`, createdByUserId: admin } },
    ];
    const moveKey = createMoveKey();
    expect(isMoveKey(moveKey.publicKey)).toBe(true);
    for (const { table, row, context } of cases) {
      setKeyRing(ourKey, "3");
      const sealedHere = encryptSecret(`secret of ${table}`, context);
      const exported = openSecretForMove(table, {
        ...row, ciphertext: sealedHere.ciphertext, iv: sealedHere.iv, auth_tag: sealedHere.authTag, key_version: sealedHere.keyVersion,
      }, moveKey.publicKey);
      // What crosses the wire: the row without our sealed columns, and the secret only sealed to the move key.
      expect(Object.keys(exported).sort()).toEqual([...Object.keys(row), MOVED_SECRET].sort());
      expect(exported[MOVED_SECRET]).toMatch(/^v1\.[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
      expect(JSON.stringify(exported)).not.toContain(`secret of ${table}`);

      setKeyRing(firmKey);
      const stored = sealMovedSecret(table, exported, moveKey);
      expect(stored).not.toHaveProperty(MOVED_SECRET);
      expect(stored.key_version).toBe(1);
      const enc = { ciphertext: stored.ciphertext, iv: stored.iv, authTag: stored.auth_tag, keyVersion: stored.key_version } as Parameters<typeof decryptSecret>[0];
      expect(decryptSecret(enc, context)).toBe(`secret of ${table}`);
      setKeyRing(ourKey, "3");
      expect(() => decryptSecret(enc, context)).toThrow();
    }
  });

  it("seals every secret afresh, so two equal secrets do not look alike", () => {
    const moveKey = createMoveKey();
    const row = hubSecret();
    const first = sealForMove("hub_secrets", row, "sk-same", moveKey.publicKey)[MOVED_SECRET];
    const second = sealForMove("hub_secrets", row, "sk-same", moveKey.publicKey)[MOVED_SECRET];
    expect(first).not.toBe(second);
  });

  it("opens only with the move key it was sealed to, only in its own row, and only unaltered", () => {
    setKeyRing(firmKey);
    const moveKey = createMoveKey();
    const row = hubSecret();
    const moved = sealForMove("hub_secrets", row, "sk-firm", moveKey.publicKey);
    expect(() => sealMovedSecret("hub_secrets", moved, createMoveKey())).toThrow("sealed to another key or for another row");
    expect(() => sealMovedSecret("hub_secrets", { ...moved, hub_item_id: randomUUID() }, moveKey)).toThrow("sealed to another key or for another row");
    const parts = String(moved[MOVED_SECRET]).split(".");
    parts[3] = Buffer.from("tampered").toString("base64url");
    expect(() => sealMovedSecret("hub_secrets", { ...moved, [MOVED_SECRET]: parts.join(".") }, moveKey)).toThrow("sealed to another key or for another row");
    // A secret in the clear, as an older platform would send it, is refused too.
    expect(() => sealMovedSecret("hub_secrets", { ...row, [MOVED_SECRET]: "sk-firm" }, moveKey)).toThrow("not sealed to this data service");
  });

  it("refuses a move key that is not one", () => {
    for (const bad of [null, "", "abc", Buffer.alloc(31).toString("base64url"), `${createMoveKey().publicKey}=`]) {
      expect(isMoveKey(bad)).toBe(false);
    }
    expect(() => sealForMove("hub_secrets", hubSecret(), "sk", "abc")).toThrow("not a move key");
  });

  it("leaves other tables' rows alone", () => {
    const row = { id: randomUUID(), org_id: orgId, ciphertext: "not a secret column here" };
    const moveKey = createMoveKey();
    expect(openSecretForMove("hub_items", row, moveKey.publicKey)).toBe(row);
    expect(sealMovedSecret("hub_items", row, moveKey)).toBe(row);
  });

  it("fails the page instead of sending a secret it cannot open or storing one it did not get", () => {
    setKeyRing(ourKey);
    const context = { orgId, hubItemId: randomUUID(), createdByUserId: admin };
    const sealed = encryptSecret("sk", context);
    const row = { org_id: orgId, hub_item_id: context.hubItemId, created_by_user_id: `user_${randomUUID()}`, ciphertext: sealed.ciphertext, iv: sealed.iv, auth_tag: sealed.authTag, key_version: 1 };
    const moveKey = createMoveKey();
    expect(() => openSecretForMove("hub_secrets", row, moveKey.publicKey)).toThrow("cannot open a secret in hub_secrets");
    expect(() => sealMovedSecret("hub_secrets", row, moveKey)).toThrow("without its secret");
  });
});
