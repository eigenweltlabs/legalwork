import { BlobServiceClient } from "@azure/storage-blob";

/** Azurite's well-known development account and key; never a real one. */
const AZURITE_KEY = "Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==";

export const azuriteConnectionString = (blobUrl: string) =>
  `DefaultEndpointsProtocol=http;AccountName=devstoreaccount1;AccountKey=${AZURITE_KEY};BlobEndpoint=${blobUrl};`;

const env = (name: string) => process.env[name]?.trim() ?? "";

/**
 * Azure Blob Storage for a test, as object storage settings: Azurite at
 * `AZURITE_BLOB_URL` (its container made if missing), or else, keyless, the
 * account STORAGE_AZURE_ACCOUNT_URL and STORAGE_AZURE_CONTAINER name (signed
 * in with `az login`). Null without either; `pinned`: links require the size.
 */
export function azureTestStorage(): { settings: Record<string, string>; pinned: boolean; prepare: () => Promise<void> } | null {
  const azurite = env("AZURITE_BLOB_URL");
  if (azurite !== "") {
    const connection = azuriteConnectionString(azurite);
    return {
      settings: { STORAGE_AZURE_CONNECTION_STRING: connection, STORAGE_AZURE_CONTAINER: "firm-data" },
      pinned: false,
      prepare: async () => { await BlobServiceClient.fromConnectionString(connection).getContainerClient("firm-data").createIfNotExists(); },
    };
  }
  const account = env("STORAGE_AZURE_ACCOUNT_URL");
  const container = env("STORAGE_AZURE_CONTAINER");
  if (account === "" || container === "") return null;
  return { settings: { STORAGE_AZURE_ACCOUNT_URL: account, STORAGE_AZURE_CONTAINER: container }, pinned: true, prepare: async () => {} };
}
