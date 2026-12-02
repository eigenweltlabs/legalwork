import type { McpDirectoryInfo } from "./constants";
import type { LegalworkMcpProbeResult, LegalworkMcpRegisterClientResult } from "./lib/legalwork-server";
import { t } from "@/i18n";

/**
 * The "Add custom connector" flow, minus the React: what the server's check
 * means for the person adding a connector, and what config their answers turn
 * into. Mirrors how the MCP authorization spec lets a server signal its needs
 * (see apps/server/src/mcp-probe.ts): anonymous access, OAuth with automatic
 * or pre-registered clients, or a static credential when no OAuth metadata is
 * published. Sign-in itself is never a choice here — an OAuth connector signs
 * in right after it is added. Automatic registration is done rather than
 * assumed: the client registered on the way in is saved with the connector.
 */
export type CustomConnectorProbe = LegalworkMcpProbeResult;
export type CustomConnectorRegistration = LegalworkMcpRegisterClientResult;
/** A registered client, with the callback it was registered with. */
export type CustomConnectorRegisteredClient = Extract<CustomConnectorRegistration, { registered: true }>["client"] & { redirectUri?: string };

export type CustomConnectorOAuthClient = "automatic" | "own";

/** One request header the person adds themselves: an API key, a tenant, a version. */
export type CustomConnectorHeader = { name: string; value: string };

export type CustomConnectorForm = {
  name: string;
  url: string;
  oauthClient: CustomConnectorOAuthClient;
  clientId: string;
  clientSecret: string;
  headers: CustomConnectorHeader[];
};

export const MAX_CUSTOM_HEADERS = 4;
export const AUTHORIZATION_HEADER = "Authorization";

export type CustomConnectorVerdict = "signin" | "open" | "credentials" | "unreachable" | "unknown";

export function probeVerdict(probe: CustomConnectorProbe): CustomConnectorVerdict {
  if (!probe.reachable) return "unreachable";
  if (probe.auth === "oauth") return "signin";
  if (probe.auth === "none") return "open";
  if (probe.auth === "credentials") return "credentials";
  return "unknown";
}

/** Automatic registration when the sign-in provider offers it, otherwise the firm's own client. */
export function defaultOAuthClient(probe: CustomConnectorProbe | null): CustomConnectorOAuthClient {
  return probe?.oauth?.dynamicRegistration ? "automatic" : "own";
}

/**
 * "Automatic" is verified by registering, not by reading metadata: a provider
 * may advertise registration and still refuse it. Only when the person chose
 * automatic and the server asks to sign in.
 */
export function needsClientRegistration(form: CustomConnectorForm, probe: CustomConnectorProbe | null): boolean {
  if (!probe || probeVerdict(probe) !== "signin") return false;
  return form.oauthClient === "automatic" && probe.oauth?.dynamicRegistration === true;
}

/**
 * What people paste is rarely a complete address: a host without a scheme is
 * https, or http for a loopback address, which is a local deployment and is
 * almost never on TLS.
 */
export function normalizeCustomConnectorUrl(value: string): string {
  const trimmed = value.trim();
  if (!trimmed || /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) return trimmed;
  const host = trimmed.split("/")[0].replace(/:\d+$/, "").toLowerCase();
  const loopback = host === "localhost" || host === "[::1]" || /^127\./.test(host);
  return `${loopback ? "http" : "https"}://${trimmed}`;
}

/** A bare key in the Authorization header is a bearer token; a value naming its scheme is kept. */
export function apiKeyHeaderValue(header: string, value: string): string {
  const trimmed = value.trim();
  if (header.trim().toLowerCase() !== "authorization") return trimmed;
  return /^[A-Za-z][A-Za-z0-9._~+/-]*\s+\S/.test(trimmed) ? trimmed : `Bearer ${trimmed}`;
}

/**
 * The request headers to send, from the rows the person filled in. Rows with
 * no value are ignored; a name the server would reject is an error the person
 * can fix. Names must be tokens (letters, digits, dashes).
 */
export function customConnectorHeaders(form: CustomConnectorForm): Record<string, string> | undefined {
  const headers: Record<string, string> = {};
  for (const row of form.headers) {
    const name = row.name.trim();
    const value = row.value.trim();
    if (!name && !value) continue;
    if (!/^[A-Za-z0-9-]+$/.test(name)) throw new Error(t("add_mcp.header_name_invalid"));
    if (!value) continue;
    headers[name] = apiKeyHeaderValue(name, value);
  }
  return Object.keys(headers).length ? headers : undefined;
}

/**
 * The connector entry to save. Throws with a message for the person when
 * something is missing. `registered` is the client the sign-in provider issued
 * on the way in; without one the engine registers itself on connect.
 */
export function buildCustomConnectorEntry(
  form: CustomConnectorForm,
  probe: CustomConnectorProbe | null,
  registered: CustomConnectorRegisteredClient | null = null,
): McpDirectoryInfo {
  const name = form.name.trim();
  if (!name) throw new Error(t("mcp.name_required"));
  const typed = normalizeCustomConnectorUrl(form.url);
  if (!typed) throw new Error(t("mcp.url_or_command_required"));
  const verdict = probe ? probeVerdict(probe) : "unknown";
  // The check may have found the server at a sibling address; that one is saved.
  const url = probe && verdict !== "unreachable" && verdict !== "unknown" ? probe.url : typed;
  const entry: McpDirectoryInfo = { name, description: "", type: "remote", url };

  const headers = customConnectorHeaders(form);
  if (headers) entry.headers = headers;

  if (verdict === "signin") {
    // Custom headers ride along with the OAuth token; the check saw them and
    // the server still asked to sign in.
    if (form.oauthClient === "automatic" && probe?.oauth?.dynamicRegistration) {
      if (!registered) return { ...entry, oauth: true };
      return {
        ...entry,
        oauth: true,
        // Sign in on the callback the client was registered with.
        oauthConfig: { clientId: registered.clientId, ...(registered.clientSecret ? { clientSecret: registered.clientSecret } : {}), ...(registered.redirectUri ? { redirectUri: registered.redirectUri } : {}) },
      };
    }
    const clientId = form.clientId.trim();
    if (!clientId) throw new Error(t("add_mcp.client_id_required"));
    const clientSecret = form.clientSecret.trim();
    return { ...entry, oauth: true, oauthConfig: { clientId, ...(clientSecret ? { clientSecret } : {}) } };
  }

  if (verdict === "credentials" && !headers) throw new Error(t("add_mcp.api_key_required"));
  // An open server, or one the check could not read: the engine finds out on
  // connect. Headers the person added ride along.
  return entry;
}
