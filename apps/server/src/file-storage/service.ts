import { projectFolderScopes, scopedFolderAdapter } from "./project-folders.js";
import type { StorageInput } from "@legalwork/types/file-storage";
import { oauthProvider } from "./oauth/providers.js";
import { tokenBindings } from "./oauth/session.js";
import { ApiError } from "../errors.js";
import { objectPrefix, providerError, type StorageAdapter } from "./common.js";

// Provider SDKs (S3, Azure, Google Cloud, WebDAV, SFTP, FTP, SMB: about 600 modules)
// load when a connection is first used, not with the server.
export const adapterBindings = new WeakMap<StorageInput, () => Promise<StorageAdapter>>();

export async function withStorage<T>(
  input: StorageInput,
  operation: (adapter: StorageAdapter) => Promise<T>,
): Promise<T> {
  let adapter: StorageAdapter | undefined;
  try {
    if ("prefix" in input.config) objectPrefix(input.config.prefix);
    if ((input.config.kind === "sftp" || input.config.kind === "ftp") && !input.config.rootPath.startsWith("/"))
      throw new ApiError(400, "invalid_storage_root", "Use an absolute path for the storage root.");
    const bound = adapterBindings.get(input);
    if (bound) adapter = await bound();
    else switch (input.config.kind) {
      case "oauth": {
        const token = tokenBindings.get(input);
        if (!token) throw new ApiError(401, "storage_signin_required", "Sign in to this connection in File storage settings.");
        adapter = await oauthProvider(input.config.provider).adapter(input.config, token);
        break;
      }
      case "smb":
        adapter = await (await import("./smb.js")).smbAdapter(input);
        break;
      case "s3":
        adapter = (await import("./object-storage.js")).s3Adapter(input);
        break;
      case "azure":
        adapter = (await import("./object-storage.js")).azureAdapter(input);
        break;
      case "gcs":
        adapter = (await import("./object-storage.js")).gcsAdapter(input);
        break;
      case "webdav":
        adapter = (await import("./file-servers.js")).webdavAdapter(input);
        break;
      case "sftp":
        adapter = await (await import("./file-servers.js")).sftpAdapter(input);
        break;
      case "ftp":
        adapter = await (await import("./file-servers.js")).ftpAdapter(input);
        break;
      case "drive":
        // Bound to its folder on this computer where the connection is looked up (drive-connections.ts).
        throw new ApiError(404, "storage_not_found", "This drive is not available on this computer.");
    }
    const scope = projectFolderScopes.get(input);
    return await operation(scope ? await scopedFolderAdapter(adapter, scope) : adapter);
  } catch (error) {
    throw providerError(error);
  } finally {
    await adapter?.close?.().catch(() => undefined);
  }
}
