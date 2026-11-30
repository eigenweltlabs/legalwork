import { dropboxProvider } from "./dropbox.js";
import type { StorageInput, StorageOAuthProvider } from "@legalwork/types/file-storage";
import type { StorageAdapter } from "../common.js";
import { ApiError } from "../../errors.js";
import type { LoopbackPortPool } from "../../loopback-ports.js";

export type OAuthConfig = Extract<StorageInput["config"], { kind: "oauth" }>;
export type AccessToken = () => Promise<string>;
export type OAuthProvider = StorageOAuthProvider & {
  clientId: string;
  /** Only installed-app credentials, never a confidential web client secret. */
  clientSecret?: string;
  authorizeUrl: string;
  tokenUrl: string;
  scopes: (readOnly: boolean) => string[];
  authorizeParams?: Record<string, string>;
  /** Ports the sign-in callback may use (loopback-ports.ts); without one, any free port. */
  callbackPool?: LoopbackPortPool;
  redirectHost?: "localhost" | "127.0.0.1";
  adapter: (config: OAuthConfig, token: AccessToken) => Promise<StorageAdapter> | StorageAdapter;
};
export type OAuthApplication = Pick<OAuthProvider, "clientId" | "clientSecret" | "authorizeUrl" | "tokenUrl" | "scopes" | "authorizeParams" | "callbackPool" | "redirectHost">;
// Each provider branch adds its own registration to this shared entry point.
export const oauthProviders: OAuthProvider[] = [boxProvider, dropboxProvider];
export function oauthProvider(id: string) {
  const provider = oauthProviders.find((item) => item.id === id);
  if (!provider?.clientId)
    throw new ApiError(409, "storage_provider_unavailable", "This connection is not available in this version of LegalWork.");
  return provider;
}
import { boxProvider } from "./box.js";
