import { expect, test } from "bun:test";
import { connectorCommandFields } from "./native-mcp-config.js";
import { mcpOAuthRedirectUri } from "./loopback-ports.js";

test("a connector's own OAuth client signs in on the account's registered callback", () => {
  expect(connectorCommandFields({ type: "remote", url: "https://mcp.example/mcp", oauth: { clientId: "client-1" } }).oauth)
    .toEqual({ client_id: "client-1", redirect_uri: mcpOAuthRedirectUri() });
});

test("a configured callback is kept and dynamic registration picks its own", () => {
  expect(connectorCommandFields({ type: "remote", url: "https://mcp.example/mcp", oauth: { clientId: "client-1", callbackPort: 3210 } }).oauth)
    .toEqual({ client_id: "client-1", callback_port: 3210 });
  expect(connectorCommandFields({ type: "remote", url: "https://mcp.example/mcp", oauth: { clientId: "client-1", redirectUri: "http://127.0.0.1:4321/cb" } }).oauth)
    .toEqual({ client_id: "client-1", redirect_uri: "http://127.0.0.1:4321/cb" });
  expect(connectorCommandFields({ type: "remote", url: "https://mcp.example/mcp", oauth: {} }).oauth).toEqual({});
});
