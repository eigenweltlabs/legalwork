import { z } from "zod";
import type { DataFeature } from "../host/contract.ts";

// Team-hub categories mirror the LegalWork app's local surfaces. `integration`
// (legacy, migrated to `mcp`) and `preset` stay accepted for older clients but
// are not offered in the UI.
export const HUB_KINDS = ["skill", "workflow", "mcp", "plugin", "review_set"] as const;
export type HubKind = (typeof HUB_KINDS)[number];

/**
 * A LegalWork app: its source files, as LegalWork shares them (hub/items.ts).
 * Not one of HUB_KINDS: `GET /api/hub?all=1` hands those to every LegalWork,
 * and one from before apps must never get a kind it does not know. A LegalWork
 * that knows apps asks for them by name (`?kind=app`).
 */
export const APP_KIND = "app";

/** Every kind the API accepts (UI kinds + retained legacy/deferred kinds + apps). */
export const KindSchema = z.enum(["skill", "workflow", "mcp", "plugin", "integration", "preset", "review_set", APP_KIND]);

/** Who gets an item: installed for everyone (members cannot remove it), or offered for members to add themselves. */
export const HUB_INSTALLATIONS = ["automatic", "optional"] as const;
export type HubInstallation = (typeof HUB_INSTALLATIONS)[number];

/** Human title from a hub slug: "nda-review" -> "Nda Review". A prompt set is named by a person already. */
export function prettifyHubName(slug: string, kind?: string): string {
  if (kind === "review_set") return slug;
  return slug.replace(/[-_]+/g, " ").trim().replace(/\b\w/g, (c) => c.toUpperCase());
}

/**
 * Kinds an admin adds on the platform and decides who gets. Engine plugins are
 * code for developers, not a firm's to hand out. An app is shared from the
 * LegalWork that checked it; the platform has no form for one.
 */
export const ADDABLE_KINDS = ["mcp", "skill", "workflow", "review_set"] as const;
export type AddableKind = (typeof ADDABLE_KINDS)[number];

export function isAddableKind(kind: string): kind is AddableKind {
  return ADDABLE_KINDS.some((each) => each === kind);
}

/**
 * Kinds whose item may carry an encrypted key (hub_secrets), apart from its
 * secret-free payload: an MCP integration's credential, and the secrets an
 * app's publisher shares with it (LegalWork sends them as one JSON value of
 * named secrets, each with the hosts it may be sent to). The data service
 * seals what it is given and never reads into it.
 */
export function carriesSecret(kind: string): boolean {
  return kind === "mcp" || kind === "integration" || kind === APP_KIND;
}

/** Subscription feature each kind is gated behind. */
export const KIND_FEATURE: Record<string, DataFeature> = {
  skill: "admin_hub",
  workflow: "admin_hub",
  mcp: "admin_hub",
  plugin: "admin_hub",
  integration: "admin_hub",
  preset: "settings_presets",
  review_set: "admin_hub",
  app: "admin_hub",
};

/** Who shared a hub item, as the hub lists show it. */
export function sharerLabel(userId: string, email: string | null, name: string | null): string {
  return email ?? name ?? `${userId.slice(0, 12)}…`;
}
