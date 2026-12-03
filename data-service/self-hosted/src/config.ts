// The data service's settings (docs/data-service.md). Everything comes from the
// environment the firm's operators set; nothing is fetched from Eigenwelt
// except what connecting and the poll return. checkSettings() reads all of
// them at the start, so a typo stops the data service there and names itself.

import { backOfficeAuditKeysProblem } from "@teameigenweltlabs/data-service-core/back-office/revision-history";
import { secretKeyRingConfigured } from "@teameigenweltlabs/data-service-core/secrets/crypto";
import { objectStore } from "@teameigenweltlabs/data-service-core/storage/object-store";

const LOCAL_HOSTS = ["localhost", "127.0.0.1", "[::1]"];

function value(name: string): string | null {
  return process.env[name]?.trim() || null;
}

function required(name: string): string {
  const found = value(name);
  if (!found) throw new Error(`${name} is required (docs/data-service.md)`);
  return found;
}

/** An HTTPS address without a trailing slash; plain HTTP only on this machine, for tests. */
function httpsOrigin(name: string): string {
  let url: URL;
  try { url = new URL(required(name)); } catch { throw new Error(`${name} is not a URL`); }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && LOCAL_HOSTS.includes(url.hostname))) throw new Error(`${name} must use HTTPS`);
  return url.toString().replace(/\/+$/, "");
}

/** A whole number from `min` to `max`, or the default. */
function wholeNumber(name: string, fallback: number, min: number, max: number): number {
  const raw = value(name);
  if (raw === null) return fallback;
  if (!/^\d+$/.test(raw) || Number(raw) < min || Number(raw) > max) throw new Error(`${name} must be a whole number from ${min} to ${max}`);
  return Number(raw);
}

/** On unless set to 0. */
function switchedOn(name: string): boolean {
  const raw = value(name);
  if (raw === null || raw === "1") return true;
  if (raw === "0") return false;
  throw new Error(`${name} must be 0 or 1`);
}

export const VERSION = process.env.DATA_SERVICE_VERSION?.trim() || "development";

export const config = {
  /** Where LegalWork and the platform's pages reach this service. */
  publicUrl: () => httpsOrigin("DATA_SERVICE_PUBLIC_URL"),
  /** The Eigenwelt platform the firm signs in at, e.g. https://eu.platform.eigenweltlabs.com. */
  platformUrl: () => httpsOrigin("DATA_SERVICE_PLATFORM_URL"),
  port: () => wholeNumber("PORT", 8080, 1, 65535),
  pollSeconds: () => wholeNumber("DATA_SERVICE_POLL_SECONDS", 10, 2, 3600),
  migrateOnStart: () => switchedOn("DATA_SERVICE_MIGRATE_ON_START"),
  /** Off only where the firm's own database backups cover updates. */
  backupBeforeMigrate: () => switchedOn("DATA_SERVICE_BACKUP_BEFORE_MIGRATE"),
  /** What a firm admin created on the Data service page; needed only to ask to be connected. */
  connectToken: (): string | null => value("DATA_SERVICE_CONNECT_TOKEN"),
  /** Shared with the firm's updater only; without it there is no updater to answer. */
  updaterToken: (): string | null => {
    const token = value("DATA_SERVICE_UPDATER_TOKEN");
    if (!token) return null;
    if (token.length < 32) throw new Error("DATA_SERVICE_UPDATER_TOKEN must be at least 32 characters (docs/data-service.md)");
    return token;
  },
};

/** Every setting, read once: the problems, all of them, or none. */
export function settingsProblems(): string[] {
  const problems: string[] = [];
  const check = (read: () => unknown) => {
    try { read(); } catch (error) { problems.push(error instanceof Error ? error.message : String(error)); }
  };
  check(() => {
    const url = required("DATABASE_URL");
    if (!URL.canParse(url)) throw new Error("DATABASE_URL is not a URL");
  });
  for (const read of Object.values(config)) check(read);
  check(() => {
    if (!secretKeyRingConfigured()) throw new Error("HUB_SECRET_ENC_KEY (or HUB_SECRET_ENC_KEY_V<n> with HUB_SECRET_ENC_KEY_VERSION) must be a base64 key of 32 bytes");
  });
  check(() => {
    const problem = backOfficeAuditKeysProblem();
    if (problem) throw new Error(`BACK_OFFICE_AUDIT_PRIVATE_KEY, BACK_OFFICE_AUDIT_ENCRYPTION_KEY: ${problem}`);
  });
  check(() => objectStore());
  return problems;
}
