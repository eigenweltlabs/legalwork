// The data service's settings (docs/data-service.md). Everything comes from the
// environment the firm's operators set; nothing is fetched from Eigenwelt
// except what connecting and the poll return.

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required (docs/data-service.md)`);
  return value;
}

function origin(name: string, value: string): string {
  let url: URL;
  try { url = new URL(value); } catch { throw new Error(`${name} is not a URL`); }
  return url.toString().replace(/\/+$/, "");
}

export const VERSION = process.env.DATA_SERVICE_VERSION?.trim() || "development";

export const config = {
  /** Where LegalWork and the platform's pages reach this service. */
  publicUrl: () => origin("DATA_SERVICE_PUBLIC_URL", required("DATA_SERVICE_PUBLIC_URL")),
  /** The Eigenwelt platform the firm signs in at, e.g. https://eu.platform.eigenweltlabs.com: HTTPS, or this machine in tests. */
  platformUrl: () => {
    const url = origin("DATA_SERVICE_PLATFORM_URL", required("DATA_SERVICE_PLATFORM_URL"));
    const { protocol, hostname } = new URL(url);
    if (protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(hostname)) throw new Error("DATA_SERVICE_PLATFORM_URL must use HTTPS");
    return url;
  },
  port: () => Number(process.env.PORT ?? "8080"),
  pollSeconds: () => Math.max(2, Number(process.env.DATA_SERVICE_POLL_SECONDS ?? "10")),
  migrateOnStart: () => process.env.DATA_SERVICE_MIGRATE_ON_START !== "0",
  /** Off only where the firm's own database backups cover updates. */
  backupBeforeMigrate: () => process.env.DATA_SERVICE_BACKUP_BEFORE_MIGRATE !== "0",
  /** Shared with the firm's updater only; without it there is no updater to answer. */
  updaterToken: (): string | null => {
    const token = process.env.DATA_SERVICE_UPDATER_TOKEN?.trim();
    if (!token) return null;
    if (token.length < 32) throw new Error("DATA_SERVICE_UPDATER_TOKEN must be at least 32 characters (docs/data-service.md)");
    return token;
  },
};
