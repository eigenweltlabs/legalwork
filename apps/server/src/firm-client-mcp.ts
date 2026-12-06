import { createHmac } from "node:crypto";
import { connectorRuntimeCapability } from "./connectors/capability.js";
import type { EigenweltConnection } from "./eigenwelt-connection-store.js";
import { nativeMcpDefinition } from "./native-mcp-config.js";
import type { ServerConfig } from "./types.js";

export const firmMcpName = "firm-client-mcp";

// The managed engine receives only a local, account-bound capability. The signed-in
// user's platform token, refresh token and host token never enter an MCP definition.
export function firmMcpConnection(
  config: ServerConfig,
  connection: EigenweltConnection,
) {
  const account = connection.account;
  if (
    !account ||
    !connection.platformToken ||
    !connection.entitlements?.features.includes("client_mcp")
  )
    return null;
  const identity = JSON.stringify([
    account.orgId,
    account.userId,
    account.orgRole,
    connection.platformURL,
  ]);
  const token = createHmac("sha256", connectorRuntimeCapability(config))
    .update("client-mcp:" + identity)
    .digest("base64url");
  return { identity, token };
}

export function firmMcpDefinition(
  config: ServerConfig,
  connection: EigenweltConnection,
) {
  const active = firmMcpConnection(config, connection);
  if (!active || !config.port) return undefined;
  const host =
    config.host === "::" || config.host === "::1" ? "[::1]" : "127.0.0.1";
  return nativeMcpDefinition({
    type: "remote",
    url: "http://" + host + ":" + config.port + "/firm-client-mcp",
    headers: { Authorization: "Bearer " + active.token },
    oauth: false,
    disabled: false,
  });
}
