import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { db, withOrgLock } from "../db/client.ts";
import { desktopSettings } from "../db/schema.ts";
import { OrgPolicyError } from "../org-policy/service.ts";

export const SandboxSettingsSchema = z.object({ enabled: z.boolean(), networkMode: z.enum(["allow", "block", "approve"]) }).strict();
export const DesktopSettingsUpdateSchema = z.object({ revision: z.number().int().nonnegative(), sandbox: SandboxSettingsSchema }).strict();
export async function getDesktopSettings(orgId: string, userId: string) {
  const [row] = await db.select().from(desktopSettings).where(and(eq(desktopSettings.orgId, orgId), eq(desktopSettings.userId, userId)));
  return { revision: row?.revision ?? 0, sandbox: row ? SandboxSettingsSchema.parse(row.sandbox) : { enabled: false, networkMode: "approve" } };
}
export async function updateDesktopSettings(orgId: string, userId: string, update: z.infer<typeof DesktopSettingsUpdateSchema>) {
  return withOrgLock(`desktop-settings:${JSON.stringify([orgId, userId])}`, async tx => {
    const [row] = await tx.select().from(desktopSettings).where(and(eq(desktopSettings.orgId, orgId), eq(desktopSettings.userId, userId)));
    const revision = row?.revision ?? 0;
    // A retry after a lost response is idempotent. A stale device cannot silently
    // replace a newer device's protection setting.
    if (row && row.sandbox.enabled === update.sandbox.enabled && row.sandbox.networkMode === update.sandbox.networkMode)
      return { revision, sandbox: row.sandbox };
    if (revision !== update.revision) throw new OrgPolicyError(409, "settings_conflict");
    const saved = { revision: revision + 1, sandbox: update.sandbox };
    await tx.insert(desktopSettings).values({ orgId, userId, ...saved }).onConflictDoUpdate({
      target: [desktopSettings.orgId, desktopSettings.userId], set: { ...saved, updatedAt: new Date() },
    });
    return saved;
  });
}
