import { z } from "zod";
import { isLegalStorageDrive } from "../legal-storage/native/mount.js";
import { ApiError } from "../errors.js";
import { eigenweltDataTarget, LEGALWORK_CLIENT_HEADERS } from "../eigenwelt-endpoints.js";
import { readEigenweltConnection } from "../eigenwelt-connection-store.js";
import { ensureFreshPlatformToken } from "../eigenwelt-refresh.js";
import type { ServerConfig } from "../types.js";
import type { StorageRoot, StorageTeamStatus } from "@legalwork/types/file-storage";
import { isCloudStorage } from "./cloud-drives.js";
import { storageInputSchema, storageSecretKeys } from "./schema.js";
import type { StoredStorage } from "./store.js";
import { StorageInstallations } from "./installations.js";

const snapshotSchema = z.object({
  schemaVersion: z.literal(1),
  orgId: z.string().min(1),
  canManage: z.boolean(),
  connections: z
    .array(
      z.object({
        id: z.string().uuid(),
        version: z.number().int().positive(),
        updatedAt: z.string().datetime(),
        input: storageInputSchema,
        configuredSecrets: z.array(z.enum(storageSecretKeys)).optional(),
      }),
    )
    .max(100),
});
type Feed = z.infer<typeof snapshotSchema>;
type Identity = { platformURL: string; orgId: string; userId: string; token: string };
type Member = Pick<Identity, "orgId" | "userId">;
type DisplayRoot = { root: StorageRoot; ownerOnly: boolean };
type Snapshot = { connections: StoredStorage[]; status: StorageTeamStatus; unavailable?: DisplayRoot[] };
const sameMember = (left: Member | undefined | null, right: Member | undefined | null) =>
  Boolean(left && right && left.orgId === right.orgId && left.userId === right.userId);
const empty = (): Snapshot => ({ connections: [], status: { connected: false, canManage: false } });
const SYNC_MS = 30_000;
class TeamStorageError extends ApiError {
  constructor(status: number, code: string, message: string, readonly reason: string) {
    super(status, code, message);
  }
}
export const isTeamStorage = (id: string) => id.startsWith("team:");
export function teamStorageId(id: string) {
  const parsed = z.string().uuid().safeParse(id.slice(5));
  if (!isTeamStorage(id) || !parsed.success) throw new ApiError(400, "invalid_storage_id", "Invalid team connection.");
  return parsed.data;
}
/** Team credentials live only in this process, never in file-storage.json or
 * renderer responses. Authorization is renewed on a bounded 30-second lease.
 * Failures discard the lease; personal connections continue independently.
 * The firm's feed is the same for every project: one request with the
 * member's token serves all of them for the lease.
 */
export class TeamStorage {
  private cache = new Map<string, { identity: Identity; at: number; snapshot: Snapshot }>();
  private shared: { identity: Identity; at: number; feed: Promise<{ at: number; data: Feed }> } | null = null;
  // Names only: never retain usable credentials after a failed authorization lease.
  private display = new Map<string, { identity: Member; roots: DisplayRoot[] }>();
  private configured = new Map<string, Member>();
  private pending = new Map<string, Promise<Snapshot>>();
  private generations = new Map<string, number>();
  private installations: StorageInstallations;
  constructor(private config: ServerConfig) {
    this.installations = new StorageInstallations(config);
  }
  async setInstalled(workspaceId: string, storageId: string, installed: boolean) {
    const id = teamStorageId(storageId);
    const connection = (await this.list(workspaceId, true)).connections.find((item) => item.id === storageId);
    if (!connection?.team) throw new ApiError(404, "storage_not_found", "This team connection is unavailable.");
    if (connection.teamInstallation !== "optional") {
      if (!installed)
        throw new ApiError(409, "storage_team_required", "Your admin adds this connection automatically.");
      return;
    }
    await this.installations.set({ workspaceId, orgId: connection.team.orgId, id }, installed);
    this.invalidate(workspaceId);
  }
  private async identity(): Promise<Identity | null> {
    const token = await ensureFreshPlatformToken(this.config);
    return token ? this.storedIdentity() : null;
  }
  private async storedIdentity(): Promise<Identity | null> {
    const connection = await readEigenweltConnection(this.config);
    // Team storage settings are firm data: at the firm's own data service when it has one.
    const target = eigenweltDataTarget(connection);
    return target && connection.account?.orgId
      ? { platformURL: target.url, token: target.token, orgId: connection.account.orgId, userId: connection.account.userId } : null;
  }
  private clear(workspaceId: string) {
    this.cache.delete(workspaceId);
    this.configured.delete(workspaceId);
    this.display.delete(workspaceId);
  }
  private diagnostic(workspaceId: string, reason: string, error?: unknown) {
    console.warn("[storage.team.sync]", JSON.stringify({ workspaceId, reason,
      ...(error instanceof ApiError ? { status: error.status, code: error.code } : {}),
      ...(error instanceof TeamStorageError ? { failure: error.reason } : {}),
    }));
  }
  invalidate(workspaceId: string) {
    this.cache.delete(workspaceId);
    this.shared = null;
    this.pending.delete(workspaceId);
    this.generations.set(workspaceId, (this.generations.get(workspaceId) ?? 0) + 1);
  }
  async request(workspaceId: string, method: string, suffix = "", body?: unknown): Promise<unknown> {
    const identity = await this.identity();
    if (!identity)
      throw new ApiError(401, "storage_team_sign_in", "Sign in with your firm to manage team connections.");
    return this.fetch(identity, method, suffix, body);
  }
  private async fetch(identity: Identity, method: string, suffix: string, body?: unknown): Promise<unknown> {
    let response: Response;
    const signal = AbortSignal.timeout(15_000);
    try {
      response = await fetch(`${identity.platformURL}/api/storage-connections${suffix}`, {
        method,
        redirect: "error",
        headers: { ...LEGALWORK_CLIENT_HEADERS, Authorization: `Bearer ${identity.token}`, "Content-Type": "application/json", "X-LegalWork-Storage-Capabilities": "native-cloud-sharing-v1",
          // A header of its own: older firm servers compare the one above as a whole. Without it, drive connections are left out of the feed.
          "X-LegalWork-Storage-Drive-Connections": "v1" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal,
      });
    } catch {
      throw new TeamStorageError(
        503,
        "storage_team_unavailable",
        "Team connections could not sync. Check your connection and try again.",
        signal.aborted ? "timeout" : "network_error",
      );
    }
    if (!response.ok)
      throw new TeamStorageError(
        response.status,
        response.status === 409 ? "storage_settings_conflict" : "storage_team_unavailable",
        response.status === 409
          ? "This connection changed. Refresh and reopen it before saving."
          : response.status === 403
            ? "Your firm membership or plan does not allow this action."
            : "Team connections could not sync. Try again or sign in with your firm.",
        "upstream_http",
      );
    // Validate the feed before replacing any state. Do not expose malformed
    // responses (which may contain credentials) in errors or logs.
    try {
      return await response.json();
    } catch {
      throw new TeamStorageError(502, "storage_team_unavailable", "The team connection response was invalid.", signal.aborted ? "timeout" : "invalid_json");
    }
  }
  /**
   * The feed for this member and token, asked once per lease, not once per
   * project: projects that ask together, or within the lease, share the
   * answer. A failed request is shared only by those waiting for it.
   */
  private feed(identity: Identity): Promise<{ at: number; data: Feed }> {
    const shared = this.shared;
    if (
      shared && sameMember(shared.identity, identity) && shared.identity.platformURL === identity.platformURL &&
      shared.identity.token === identity.token && Date.now() - shared.at < SYNC_MS
    )
      return shared.feed;
    const at = Date.now();
    const feed = this.fetch(identity, "GET", "/sync").then((body) => {
      const parsed = snapshotSchema.safeParse(body);
      if (
        !parsed.success ||
        parsed.data.orgId !== identity.orgId ||
        parsed.data.connections.some(item => item.input.secrets.nangoConnectionId !== undefined || item.input.secrets.nangoOwnerId !== undefined) ||
        new Set(parsed.data.connections.map((item) => item.id)).size !== parsed.data.connections.length
      )
        throw new TeamStorageError(502, "storage_team_unavailable", "The team connection response was invalid.", "invalid_feed");
      return { at, data: parsed.data };
    });
    const entry = { identity, at, feed };
    this.shared = entry;
    feed.catch(() => { if (this.shared === entry) this.shared = null; });
    return feed;
  }
  async list(workspaceId: string, force = false): Promise<Snapshot> {
    if (force) this.invalidate(workspaceId);
    const running = this.pending.get(workspaceId);
    if (running) return running;
    const generation = this.generations.get(workspaceId) ?? 0;
    const run = this.load(workspaceId, generation).finally(() => {
      if (this.pending.get(workspaceId) === run) this.pending.delete(workspaceId);
    });
    this.pending.set(workspaceId, run);
    return run;
  }
  private async load(workspaceId: string, generation: number, retries = 1): Promise<Snapshot> {
    let identity: Identity | null = null;
    try {
      identity = await this.identity();
      if (generation !== (this.generations.get(workspaceId) ?? 0)) return empty();
      if (!identity) {
        this.clear(workspaceId);
        this.shared = null;
        return empty();
      }
      if (!sameMember(this.configured.get(workspaceId), identity)) this.configured.delete(workspaceId);
      const display = this.display.get(workspaceId);
      if (display && !sameMember(display.identity, identity)) this.display.delete(workspaceId);
      const cached = this.cache.get(workspaceId);
      if (
        cached && sameMember(cached.identity, identity) &&
        cached.identity.token === identity.token &&
        Date.now() - cached.at < SYNC_MS
      )
        return cached.snapshot;
      this.cache.delete(workspaceId);
      const feed = await this.feed(identity);
      const installations = await this.installations.list();
      const current = await this.identity();
      if (generation !== (this.generations.get(workspaceId) ?? 0))
        return empty();
      if (!current || !sameMember(current, identity)) {
        this.clear(workspaceId);
        this.shared = null;
        this.diagnostic(workspaceId, "member_changed");
        return empty();
      }
      if (current.token !== identity.token) {
        this.diagnostic(workspaceId, "token_rotated");
        if (retries) return this.load(workspaceId, generation, retries - 1);
        throw new ApiError(503, "storage_team_unavailable", "Team authorization changed while syncing. Try again.");
      }
      const connections = feed.data.connections.filter(({ input }) => input.config.kind !== "drive" || !isLegalStorageDrive(input.config.place));
      const snapshot: Snapshot = {
        status: { connected: true, canManage: feed.data.canManage },
        connections: connections.map((item) => ({
          ...item.input,
          id: `team:${item.id}`,
          workspaceId,
          configuredSecrets: item.configuredSecrets,
          updatedAt: Date.parse(item.updatedAt),
          team: {
            orgId: current.orgId,
            version: item.version,
            installed:
              item.input.teamInstallation !== "optional" ||
              installations.some(
                (installed) =>
                  installed.workspaceId === workspaceId &&
                  installed.orgId === current.orgId &&
                  installed.id === item.id,
              ),
          },
        })),
      };
      if (snapshot.connections.some((item) => item.enabled && item.team?.installed))
        this.configured.set(workspaceId, { orgId: current.orgId, userId: current.userId });
      else this.configured.delete(workspaceId);
      this.display.set(workspaceId, {
        identity: { orgId: current.orgId, userId: current.userId },
        roots: snapshot.connections.filter(item => item.enabled && item.team?.installed &&
          !(isCloudStorage(item.config) && item.config.provider === "sharepoint-files" && !item.config.driveId))
          .map(item => ({
            root: { id: item.id, name: item.name, kind: item.config.kind, writable: false,
              ...(item.config.kind === "oauth" ? { provider: item.config.provider } : {}),
            },
            ownerOnly: isCloudStorage(item.config),
          })),
      });
      // The lease runs from when the firm was asked, not from when this project read the answer.
      this.cache.set(workspaceId, { identity, snapshot, at: feed.at });
      return snapshot;
    } catch (error) {
      if (generation !== (this.generations.get(workspaceId) ?? 0)) return empty();
      this.cache.delete(workspaceId);
      const current = await this.storedIdentity();
      if (generation !== (this.generations.get(workspaceId) ?? 0)) return empty();
      if (!current || !sameMember(current, identity)) {
        this.clear(workspaceId);
        this.shared = null;
        this.diagnostic(workspaceId, "member_changed", error);
        return empty();
      }
      if (identity && current.token !== identity.token && retries) {
        this.diagnostic(workspaceId, "token_rotated_after_failure", error);
        return this.load(workspaceId, generation, retries - 1);
      }
      this.diagnostic(workspaceId, "discovery_failed", error);
      if (error instanceof ApiError && (error.status === 401 || error.status === 403)) this.display.delete(workspaceId);
      // Optional discovery is quiet until this firm actually has shared
      // connections. An unavailable feed must not make personal storage look
      // broken. Explicit admin mutations still return their errors via request.
      if (!this.configured.has(workspaceId)) {
        const snapshot = empty();
        if (identity) this.cache.set(workspaceId, { identity, snapshot, at: Date.now() });
        return snapshot;
      }
      const unavailable = this.display.get(workspaceId)?.roots;
      return {
        connections: [],
        ...(unavailable?.length ? { unavailable } : {}),
        status: {
          connected: false,
          canManage: false,
          error: error instanceof ApiError ? error.message : "Team connections could not sync. Try again.",
        },
      };
    }
  }
}
