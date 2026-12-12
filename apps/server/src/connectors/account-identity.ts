import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import { connectorIsConnected, type ConnectedAccount } from "./schema.js";
import { savedConnectorStatus } from "./broker.js";
import { connectionProvider, connectorDefinition } from "./definition.js";
import { connectorWriteSetting } from "./settings.js";
import { createConnectorRequest, type ConnectorRequest } from "./request.js";
import { atomicPrivateFile, missingFile } from "./storage-state.js";
import { oauthVaultPath } from "../file-storage/oauth/vault.js";
import { readEigenweltConnection } from "../eigenwelt-connection-store.js";
import { ApiError } from "../errors.js";
import type { ServerConfig } from "../types.js";

type Identity = { email: string | null; name: string | null };
type Lookup = { identity: Identity } | { error: string };

/** A failed lookup is tried again after this long, never on every message. */
const RETRY_AFTER_MS = 10 * 60_000;

const identitySchema = z.object({ email: z.string().nullable(), name: z.string().nullable() }).strict();
const identityFileSchema = z.object({ version: z.literal(1), owner: z.string().nullable(), accounts: z.record(z.string(), identitySchema) }).strict();
export const connectorIdentityPath = (config: ServerConfig) => join(dirname(oauthVaultPath(config)), "connector-identities.json");

const known = new Map<string, Identity>();
const running = new Map<string, Promise<Identity>>();
const failures = new Map<string, { message: string; until: number }>();
let writes: Promise<void> = Promise.resolve();

const text = z.string().trim().min(1).nullish().transform(value => value ?? null);
function profile<T extends z.ZodType>(schema: T, payload: unknown): z.infer<T> {
  const parsed = schema.safeParse(payload);
  if (!parsed.success) throw new ApiError(502, "connector_api_invalid", "The provider returned an unexpected account profile.");
  return parsed.data;
}
const driveOwner = async (request: ConnectorRequest, path: string): Promise<Identity> => {
  const user = profile(z.object({ owner: z.object({ user: z.object({ displayName: text, email: text }) }) }), await request(path)).owner.user;
  return { email: user.email, name: user.displayName };
};

/** One profile request per provider; Outlook Email and Outlook Calendar share the Outlook account. */
const IDENTITY: Record<string, (request: ConnectorRequest) => Promise<Identity>> = {
  gmail: async request => ({ email: profile(z.object({ emailAddress: text }), await request("/gmail/v1/users/me/profile?fields=emailAddress")).emailAddress, name: null }),
  // The primary calendar's id is the account's address.
  "google-calendar": async request => ({ email: profile(z.object({ id: text }), await request("/calendar/v3/users/me/calendarList/primary?fields=id")).id, name: null }),
  "google-drive": async request => {
    const user = profile(z.object({ user: z.object({ displayName: text, emailAddress: text }) }), await request("/drive/v3/about?fields=user(displayName,emailAddress)")).user;
    return { email: user.emailAddress, name: user.displayName };
  },
  outlook: async request => {
    const me = profile(z.object({ displayName: text, mail: text, userPrincipalName: text }), await request("/v1.0/me?$select=displayName,mail,userPrincipalName"));
    // Personal Microsoft accounts have no mail property; their sign-in name is the address.
    return { email: me.mail ?? me.userPrincipalName, name: me.displayName };
  },
  onedrive: request => driveOwner(request, "/v1.0/me/drive?$select=owner"),
  "onedrive-personal": request => driveOwner(request, request.apiOrigin === "https://api.onedrive.com" ? "/v1.0/drive?select=owner" : "/v1.0/me/drive?$select=owner"),
  "sharepoint-files": request => driveOwner(request, "/v1.0/me/drive?$select=owner"),
};

async function readIdentities(path: string, owner: string | null): Promise<Record<string, Identity>> {
  let saved: string;
  try { saved = await readFile(path, "utf8"); }
  catch (error) { if (missingFile(error)) return {}; throw error; }
  let parsed: unknown;
  try { parsed = JSON.parse(saved); } catch { throw new ApiError(500, "connector_identities_unreadable", "Saved connected-account details could not be read."); }
  const file = identityFileSchema.safeParse(parsed);
  if (!file.success) throw new ApiError(500, "connector_identities_unreadable", "Saved connected-account details could not be read.");
  // Another Eigenwelt account's connections are never described to this one.
  return file.data.owner === owner ? file.data.accounts : {};
}

function sameAccounts(left: Record<string, Identity>, right: Record<string, Identity>) {
  const sorted = (value: Record<string, Identity>) => JSON.stringify(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)));
  return sorted(left) === sorted(right);
}

async function lookup(config: ServerConfig, memo: string, saved: Identity | undefined, id: string, connectionId: string): Promise<Lookup> {
  const cached = saved ?? known.get(memo);
  if (cached) { known.set(memo, cached); return { identity: cached }; }
  const failed = failures.get(memo);
  if (failed && failed.until > Date.now()) return { error: failed.message };
  let pending = running.get(memo);
  if (!pending) {
    const read = IDENTITY[connectionProvider(id)];
    if (!read) throw new Error(`No account profile lookup for connector ${id}.`);
    pending = createConnectorRequest(config, id, connectionId).then(read);
    running.set(memo, pending);
    pending.then(() => running.delete(memo), () => running.delete(memo));
  }
  try {
    const identity = await pending;
    known.set(memo, identity); failures.delete(memo);
    return { identity };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    failures.set(memo, { message, until: Date.now() + RETRY_AFTER_MS });
    return { error: message };
  }
}

/**
 * Each personal connector's state and whose account it is, for the agent's context: "my email" or
 * "my calendar" needs no lookup. An account's address is read from the provider once per
 * connection and saved beside the connector settings; it is read again only after a reconnect
 * (a new connection) or, after a failure, once RETRY_AFTER_MS has passed.
 */
export async function connectedAccounts(config: ServerConfig): Promise<{ accounts: ConnectedAccount[] }> {
  const [status, platform] = await Promise.all([savedConnectorStatus(config), readEigenweltConnection(config)]);
  const owner = platform.account ? JSON.stringify([platform.account.orgId, platform.account.userId]) : null;
  const path = connectorIdentityPath(config);
  const saved = await readIdentities(path, owner);
  const current: Record<string, Identity> = {};
  const lookups = new Map<string, Promise<Lookup>>();
  const accounts = await Promise.all(status.connectors.map(async (connector): Promise<ConnectedAccount> => {
    const definition = connectorDefinition(connector.id);
    const setting = await connectorWriteSetting(config, connector.id);
    const base = { id: connector.id, name: definition.name, kind: definition.kind, email: null, displayName: null, identityError: null,
      writeAccess: setting.writeAccess && !setting.readOnly, storageConnectionId: null };
    if (connector.connections.length === 0) return { ...base, state: "not_connected" };
    if (connector.connections.length > 1) return { ...base, state: "several" };
    const connection = connector.connections[0]!;
    if (connection.needsReconnect) return { ...base, state: "reconnect" };
    if (!connectorIsConnected(connector)) return { ...base, state: "inactive" };
    const key = JSON.stringify([connectionProvider(connector.id), connection.source ?? "nango", connection.id]);
    let pending = lookups.get(key);
    if (!pending) { pending = lookup(config, `${path}\n${owner}\n${key}`, saved[key], connector.id, connection.id); lookups.set(key, pending); }
    const result = await pending;
    if ("identity" in result) current[key] = result.identity;
    return { ...base, state: "connected",
      email: "identity" in result ? result.identity.email : null,
      displayName: "identity" in result ? result.identity.name : null,
      identityError: "error" in result ? result.error : null,
      storageConnectionId: definition.kind === "files" ? `connector:${connector.id}:${connection.id}` : null };
  }));
  // Only current connections keep their details: a disconnected account leaves nothing behind.
  if (!sameAccounts(saved, current)) {
    const write = writes.then(() => atomicPrivateFile(path, JSON.stringify({ version: 1, owner, accounts: current })));
    writes = write.catch(() => {});
    await write;
  }
  return { accounts };
}
