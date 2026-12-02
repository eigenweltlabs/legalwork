export const HUB_MAX_PAYLOAD_BYTES = 20 * 1024 * 1024;
export const HUB_MAX_REQUEST_BYTES = 24 * 1024 * 1024;
export const HUB_MAX_SECRET_BYTES = 64 * 1024;
export const HUB_MAX_SECRET_REQUEST_BYTES = 96 * 1024;
export const HUB_MAX_METADATA_REQUEST_BYTES = 16 * 1024;
export const HUB_MAX_ITEMS_PER_ORG = 500;
export const HUB_MAX_STORAGE_BYTES_PER_ORG = 512 * 1024 * 1024;

export function formatMiB(bytes: number): string {
  return `${Math.round(bytes / (1024 * 1024))} MiB`;
}
