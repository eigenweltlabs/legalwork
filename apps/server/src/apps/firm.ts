import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

import { announceSyncChange } from "../app-sync-events.js";
import { readEigenweltConnection } from "../eigenwelt-connection-store.js";
import { hubCreate, hubDelete, hubGet, hubGetSecret, hubList, hubRemoveSecret, hubSetSecret, installFolderFiles, requireHubClient } from "../eigenwelt-hub.js";
import { ensureFreshPlatformToken } from "../eigenwelt-refresh.js";
import { ApiError } from "../errors.js";
import { runtimeStorageDir } from "../runtime-opencode-config-store.js";
import type { ServerConfig } from "../types.js";
import { issue } from "./issues.js";
import { appRegistry } from "./registry.js";
import {
  APP_MANIFEST_FILE, APP_MAX_BYTES, AppIssueSchema, AppPackageSchema, AppSecretHostSchema, AppSecretNameSchema,
  type AppIssue, type AppSummary, type FirmApp, type FirmAppListSchema,
} from "./schema.js";
import { appSecretStore } from "./secret-store.js";

/**
 * The firm's apps on this computer. An app is a Firm Hub item of kind `app`
 * whose payload is its source files; the item's name is the app's ID. This
 * computer lists them (`GET /api/hub?kind=app`, never part of `?all=1`),
 * installs the ones the member added or everyone gets, by registering them
 * like a local folder (checked and compiled again here), and takes them away
 * when the item goes, the member removes it, or they sign out.
 *
 * The same ID can be published by several members. One item stands for it here:
 * the member's own, where their saved app is the source, and
 * otherwise the first the hub lists (pinned, then newest). The others are
 * listed with the reason.
 */

const ItemSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string(),
  version: z.number().int().nonnegative(),
  installation: z.enum(["automatic", "optional"]),
  createdByUserId: z.string(),
  sharedBy: z.string().nullable(),
  /** Its publisher shared secrets with it, and this member may use them. */
  secrets: z.boolean().default(false),
});
type Item = z.infer<typeof ItemSchema>;

const StateSchema = z.object({
  /** The firm the list is of; null while signed out. */
  orgId: z.string().nullable(),
  /** The firm's server knows apps. */
  available: z.boolean(),
  /** As the hub lists them: pinned first, then newest. */
  items: z.array(ItemSchema),
  /** Why an app this computer should have is not installed, by hub item. */
  failed: z.record(z.string(), z.array(AppIssueSchema)),
  /** What the member added of what the firm offers: theirs again at the next sign-in. */
  added: z.object({ orgId: z.string(), ids: z.array(z.string()) }).nullable(),
});
type State = z.infer<typeof StateSchema>;
type FirmAppList = z.infer<typeof FirmAppListSchema>;
type Followed = "listed" | "unavailable" | "unreachable" | "signed-out";

const hubDir = (config: ServerConfig) => join(runtimeStorageDir(config), "firm-hub");
const statePath = (config: ServerConfig) => join(hubDir(config), "apps.json");
const EMPTY: State = { orgId: null, available: false, items: [], failed: {}, added: null };

async function readState(config: ServerConfig): Promise<State> {
  try {
    return StateSchema.parse(JSON.parse(await readFile(statePath(config), "utf8")));
  } catch {
    return EMPTY;
  }
}

async function writeState(config: ServerConfig, state: State): Promise<void> {
  await mkdir(hubDir(config), { recursive: true, mode: 0o700 });
  const temporary = `${statePath(config)}.${randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify(state), { encoding: "utf8", mode: 0o600 });
  await rename(temporary, statePath(config));
}

const queues = new Map<string, Promise<unknown>>();
/** One round at a time per computer profile. */
function exclusive<T>(config: ServerConfig, run: () => Promise<T>): Promise<T> {
  const key = hubDir(config);
  const result = (queues.get(key) ?? Promise.resolve()).then(run, run);
  queues.set(key, result.catch(() => undefined));
  return result;
}

async function signedIn(config: ServerConfig): Promise<{ orgId: string; userId: string } | null> {
  const connection = await readEigenweltConnection(config);
  return connection.platformToken && connection.account?.orgId ? { orgId: connection.account.orgId, userId: connection.account.userId } : null;
}

async function hubClient(config: ServerConfig) {
  await ensureFreshPlatformToken(config);
  return requireHubClient(await readEigenweltConnection(config));
}

const upstreamOf = (error: ApiError) => z.object({ status: z.number(), code: z.string().nullable() }).safeParse(error.details).data;
const addedIds = (state: State, orgId: string) => new Set(state.added?.orgId === orgId ? state.added.ids : []);

type Registered = Pick<AppSummary, "id" | "origin" | "hub">;

/** The saved app an item was published from: from here, or by this member under this ID. */
const sourceOf = (item: Item, apps: readonly Registered[], userId: string) =>
  apps.find((app) => app.origin === "local" && app.id === item.name && (app.hub?.id === item.id || item.createdByUserId === userId));

/**
 * What a local app knows of the item it was published as: which, which version,
 * and the saved version it published, known while the item is the version
 * published from here. A version published elsewhere, or by an older LegalWork,
 * leaves that unknown.
 */
export function publishedAs(app: Registered, item: Pick<Item, "id" | "version"> | undefined): AppSummary["hub"] {
  if (!item) return null;
  const same = app.hub?.id === item.id && app.hub.version === item.version;
  // The secrets go with the item, not with a version of it.
  return { id: item.id, version: item.version, digest: same ? app.hub?.digest ?? null : null, secrets: app.hub?.id === item.id ? app.hub.secrets : [] };
}

/** The item that stands for each app ID on this computer. */
export function standing(items: readonly Item[], apps: readonly Registered[], userId: string): Map<string, Item> {
  const chosen = new Map<string, Item>();
  for (const item of items) {
    const current = chosen.get(item.name);
    if (!current || (!sourceOf(current, apps, userId) && sourceOf(item, apps, userId))) chosen.set(item.name, item);
  }
  return chosen;
}

/** The firm's apps, or null where its server offers none; "unreachable" keeps what is known. */
async function listItems(config: ServerConfig): Promise<Item[] | null | "unreachable"> {
  try {
    const listed: unknown[] = await hubList(await hubClient(config), "app");
    return listed.flatMap((entry) => {
      const item = z.object({
        id: z.string().min(1), name: z.string().min(1), description: z.string().nullish(), version: z.number().int().nonnegative(),
        installation: z.enum(["automatic", "optional"]).optional(), createdByUserId: z.string(),
        createdByName: z.string().nullish(), createdByEmail: z.string().nullish(),
        hasSecret: z.boolean().optional(), canAccessSecret: z.boolean().optional(),
      }).safeParse(entry);
      return item.success ? [{
        id: item.data.id, name: item.data.name, description: item.data.description ?? "", version: item.data.version,
        // An older server says nothing: members add what it offers themselves.
        installation: item.data.installation ?? "optional", createdByUserId: item.data.createdByUserId,
        sharedBy: item.data.createdByName || item.data.createdByEmail || null,
        secrets: Boolean(item.data.hasSecret && item.data.canAccessSecret),
      }] : [];
    });
  } catch (error) {
    if (!(error instanceof ApiError)) return "unreachable";
    // A server from before apps answers 400 ("invalid kind"); a plan without the hub, 403.
    return error.status === 403 || upstreamOf(error)?.status === 400 ? null : "unreachable";
  }
}

/** Fetches a firm app and registers it. The issues say why it is not installed; none when it is. */
async function install(config: ServerConfig, item: Item): Promise<AppIssue[] | "unreachable"> {
  let detail: Awaited<ReturnType<typeof hubGet>>;
  try {
    detail = await hubGet(await hubClient(config), item.id);
  } catch {
    return "unreachable";
  }
  const reshare = "Whoever published it fixes the app in their LegalWork and publishes it again.";
  const parsed = AppPackageSchema.safeParse(detail.payload);
  if (!parsed.success) return [issue("package_invalid", `The firm's item "${item.name}" is not an app's files.`, { hint: reshare })];
  if (parsed.data.files.reduce((bytes, file) => bytes + Math.floor((file.contentBase64.length * 3) / 4), 0) > APP_MAX_BYTES)
    return [issue("package_too_large", `The firm's app "${item.name}" is larger than an app may be (${APP_MAX_BYTES / 1024 / 1024} MB).`, { hint: reshare })];
  const manifest = parsed.data.files.find((file) => file.path === APP_MANIFEST_FILE);
  let id: string | null = null;
  try {
    id = z.object({ id: z.string() }).parse(JSON.parse(Buffer.from(manifest?.contentBase64 ?? "", "base64").toString("utf8"))).id;
  } catch {
    // Reported below: an app is published under the ID its manifest carries.
  }
  if (id !== item.name)
    return [issue("package_invalid", `The firm publishes this app as "${item.name}", but its ${APP_MANIFEST_FILE} ${id === null ? "has no ID" : `says "${id}"`}.`, { hint: reshare })];
  const staging = join(hubDir(config), "apps", randomUUID());
  try {
    await installFolderFiles(staging, parsed.data.files);
    const result = await appRegistry(config).registerApp(staging, { origin: "firm", hub: { id: item.id, version: detail.version, digest: null, secrets: [] } });
    return result.ok ? [] : result.issues;
  } catch (error) {
    return [issue("package_invalid", `The firm's app "${item.name}" could not be unpacked: ${error instanceof Error ? error.message : String(error)}`, { hint: reshare })];
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

async function follow(config: ServerConfig): Promise<Followed> {
  // Every round reads shared secrets afresh: one the publisher changed or took back is used no longer.
  sharedCache.clear();
  const registry = appRegistry(config);
  const before = await readState(config);
  const account = await signedIn(config);
  const listed = account ? await listItems(config) : null;
  if (listed === "unreachable") return "unreachable";
  // A sign-out or account switch may have won the race.
  if ((await signedIn(config))?.orgId !== account?.orgId) return "unreachable";
  const state: State = { ...before, orgId: account?.orgId ?? null, available: listed !== null, items: listed ?? [], failed: {} };

  const apps = await registry.listApps();
  const userId = account?.userId ?? "";
  const added = addedIds(state, state.orgId ?? "");
  const stands = standing(state.items, apps, userId);
  // What this computer installs: everything installed for everyone and what the member added, unless their own registration is the app.
  const wanted = [...stands.values()].filter((item) => !sourceOf(item, apps, userId) && (item.installation === "automatic" || added.has(item.id)));

  for (const app of apps) {
    if (app.origin === "firm" && !wanted.some((item) => item.id === app.hub?.id)) await registry.removeApp(app.id);
    if (app.origin !== "local") continue;
    // A local app is the source of the firm's item for as long as that item is there.
    await registry.setAppHub(app.id, publishedAs(app, state.items.find((item) => item.name === app.id && sourceOf(item, [app], userId))));
  }
  for (const item of wanted) {
    const installed = apps.find((app) => app.origin === "firm" && app.hub?.id === item.id);
    if (installed?.hub?.version === item.version) continue;
    const issues = await install(config, item);
    // Not reached: tried again on the next round, and what is installed stays meanwhile.
    const failed = issues === "unreachable" ? before.failed[item.id] : issues;
    if (failed?.length) state.failed[item.id] = failed;
  }
  if (JSON.stringify(state) !== JSON.stringify(before)) {
    await writeState(config, state);
    announceSyncChange(config, "apps");
  }
  return !account ? "signed-out" : listed === null ? "unavailable" : "listed";
}

/** Bring this computer's firm apps up to the hub (firm-hub.ts calls it on every round, sign-in and sign-out included). */
export function followFirmApps(config: ServerConfig): Promise<Followed> {
  return exclusive(config, () => follow(config));
}

export async function readFirmApps(config: ServerConfig): Promise<FirmAppList> {
  const state = await readState(config);
  const account = await signedIn(config);
  if (!account || state.orgId !== account.orgId || !state.available) return { available: false, apps: [] };
  const apps = await appRegistry(config).listApps();
  const added = addedIds(state, account.orgId);
  const stands = standing(state.items, apps, account.userId);
  return {
    available: true,
    apps: state.items.map((item): FirmApp => {
      const own = Boolean(sourceOf(item, apps, account.userId));
      const used = stands.get(item.name);
      const taken = used && used.id !== item.id
        ? [issue("id_taken", sourceOf(used, apps, account.userId)
            ? `Your own app with the ID "${item.name}" is the one used on this computer.`
            : `${used.sharedBy ?? "Another member"} published an app with the same ID ("${item.name}"), and that one is used on this computer.`)]
        : null;
      return {
        hubId: item.id, id: item.name, description: item.description, version: item.version, installation: item.installation,
        added: added.has(item.id), installed: own || apps.some((app) => app.origin === "firm" && app.hub?.id === item.id),
        sharedBy: item.sharedBy, own, issues: taken ?? state.failed[item.id] ?? [],
      };
    }),
  };
}

/** The member adds an app the firm offers, or removes it again. */
export async function setFirmAppAdded(config: ServerConfig, hubId: string, add: boolean): Promise<FirmAppList> {
  await exclusive(config, async () => {
    const state = await readState(config);
    const account = await signedIn(config);
    const item = account && state.orgId === account.orgId ? state.items.find((each) => each.id === hubId) : undefined;
    if (!account || !item) throw new ApiError(404, "firm_app_not_found", "Your firm no longer offers this app.");
    if (item.installation === "automatic") throw new ApiError(409, "firm_app_installed_for_everyone", "Your admin installed this app for everyone.");
    const ids = addedIds(state, account.orgId);
    if (add) ids.add(hubId);
    else ids.delete(hubId);
    await writeState(config, { ...state, added: { orgId: account.orgId, ids: [...ids] } });
  });
  await followFirmApps(config);
  return readFirmApps(config);
}

/** What the firm's server refused, as something the member can act on. */
export function refusal(error: unknown): unknown {
  if (!(error instanceof ApiError)) return error;
  const upstream = upstreamOf(error);
  const said = error.message.replace(/\.$/, "");
  if (upstream?.code === "org_policy_hub_admins_only")
    return new ApiError(403, "org_policy_hub_admins_only", "Your firm lets only its admins publish to the Firm App Store. Ask an admin to publish this app.");
  if (upstream?.code === "invalid_payload" || upstream?.code === "invalid_app_manifest" || upstream?.code === "app_id_mismatch")
    return new ApiError(400, upstream.code, `Your firm's server did not accept the app (${said}). Ask the assistant to fix the app, save it, then publish it again.`);
  // 413 in plain text: the item ("payload too large", "request body too large"), or the firm's room ("… limit reached").
  if (error.status === 413) {
    return /limit reached/i.test(said)
      ? new ApiError(413, "app_share_hub_full", `Your firm's Firm Hub is full (${said}). An admin can remove items the firm no longer needs.`)
      : new ApiError(413, "app_share_too_large", `This app is too large to publish (${said}).`);
  }
  if (upstream?.status === 400 && /credentials may only be attached/i.test(said))
    return new ApiError(409, "app_secrets_not_supported", "Your firm's server cannot carry an app's keys yet. Ask your admin to update it, or publish the app without its keys: colleagues then enter their own.");
  if (upstream?.status === 400 && /secret/i.test(said))
    return new ApiError(400, "secret_in_payload", `The Firm Hub did not take the app because something in it looks like a password or key (${said}). Ask the assistant to remove it from the app, save it, then publish it again.`);
  if (upstream?.status === 400) return new ApiError(400, "app_share_refused", `Your firm's server did not accept the app (${said}).`);
  return error;
}

async function shareable(config: ServerConfig, id: string): Promise<AppSummary> {
  const app = await appRegistry(config).getApp(id);
  if (!app) throw new ApiError(404, "app_not_found", "This app is not registered on this computer.");
  if (app.origin !== "local") throw new ApiError(409, "app_not_yours", "This app comes from your firm. Only whoever published it can change that.");
  return app;
}

// --- Secrets that travel with a published app --------------------------------------------------
//
// A publisher may share some of an app's secrets with the firm. Their values
// travel as the hub item's key: one encrypted blob, apart from the app's files
// (which the hub refuses to carry anything secret-shaped in), sealed by the
// firm's server and handed only to members of the firm. A member who installs
// the app never stores it: their server reads it when the app sends a request
// and keeps it in memory until the next round with the hub, so a value the
// publisher changes or takes back is used no longer from then on.

const SharedSecretsSchema = z.strictObject({
  v: z.literal(1),
  secrets: z.record(AppSecretNameSchema, z.strictObject({ value: z.string().min(1), hosts: z.array(AppSecretHostSchema).min(1) })),
});
type SharedSecrets = z.infer<typeof SharedSecretsSchema>["secrets"];
/** What the hub allows an item's key to be. */
const SHARED_SECRETS_MAX_BYTES = 64 * 1024;

const sharedCache = new Map<string, Promise<SharedSecrets>>();

/** The secrets the publisher of a firm app shared with it, by name. None where they shared none, or this member may not use them. */
export async function firmSharedSecrets(config: ServerConfig, app: Pick<AppSummary, "id" | "hub">): Promise<SharedSecrets> {
  const hubId = app.hub?.id;
  if (!hubId || !(await readState(config)).items.some((item) => item.id === hubId && item.secrets)) return {};
  let shared = sharedCache.get(hubId);
  if (!shared) {
    shared = hubClient(config).then((client) => hubGetSecret(client, hubId)).then((text) => {
      if (text === null) return {};
      return sharedSecretsOf(text);
    });
    sharedCache.set(hubId, shared);
    // A failed read is tried again with the next request, never remembered.
    shared.catch(() => sharedCache.delete(hubId));
  }
  return shared;
}

/** The secrets in the blob the hub keeps for an app; refused whole when any part of it is not what LegalWork sends. */
export function sharedSecretsOf(text: string): SharedSecrets {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  const parsed = SharedSecretsSchema.safeParse(json);
  if (!parsed.success) throw new ApiError(502, "app_shared_secrets_invalid", "The keys your firm shares with this app cannot be read. Whoever published it publishes it again.");
  return parsed.data.secrets;
}

/** The blob the hub keeps for the named secrets: the member's own values, each with where it may be sent. */
async function sharedBlob(config: ServerConfig, app: AppSummary, names: readonly string[]): Promise<string | null> {
  if (!names.length) return null;
  const own = await appSecretStore(config).own(app.id);
  const secrets: SharedSecrets = {};
  for (const name of names) {
    if (!app.secrets.some((secret) => secret.name === name)) throw new ApiError(400, "app_secret_unknown", `The app does not use a secret called ${name}.`);
    const value = own[name];
    if (!value) throw new ApiError(409, "app_secret_missing", `${name} has no value on this computer, so there is nothing to share. Enter it first.`, { name });
    secrets[name] = { value: value.value, hosts: value.hosts };
  }
  const blob = JSON.stringify({ v: 1, secrets } satisfies z.infer<typeof SharedSecretsSchema>);
  if (Buffer.byteLength(blob, "utf8") > SHARED_SECRETS_MAX_BYTES)
    throw new ApiError(413, "app_secrets_too_large", "These keys are too long to share together. Share fewer of them; colleagues enter the others themselves.");
  return blob;
}

/**
 * Which of a published app's secrets the firm gets, with the values entered
 * here now: after the member shares one more, stops sharing one, or changes or
 * removes a value they share. An empty list takes the key off the item.
 */
export async function setSharedSecrets(config: ServerConfig, id: string, names: readonly string[]): Promise<AppSummary> {
  const registry = appRegistry(config);
  const app = await shareable(config, id);
  if (!app.hub) throw new ApiError(409, "app_not_shared", "This app is not published in your Firm App Store.");
  const wanted = [...new Set(names)];
  const blob = await sharedBlob(config, app, wanted);
  try {
    const client = await hubClient(config);
    if (blob) await hubSetSecret(client, app.hub.id, { secret: blob, allow: "all" });
    else await hubRemoveSecret(client, app.hub.id);
  } catch (error) {
    if (error instanceof ApiError && error.code === "hub_forbidden")
      throw new ApiError(403, "app_secrets_forbidden", "Only whoever published this app can change the keys it shares.");
    throw refusal(error);
  }
  return (await registry.setAppHub(id, { ...app.hub, secrets: wanted })) ?? app;
}

/** Publishes the saved app's source files as the firm's app with this ID, or as its new version, with the secrets named. */
export async function shareApp(config: ServerConfig, id: string, secretNames: readonly string[] = []): Promise<AppSummary> {
  const registry = appRegistry(config);
  const app = await shareable(config, id);
  const names = [...new Set(secretNames)];
  const blob = await sharedBlob(config, app, names);
  const client = await hubClient(config);
  // Known from listing, never guessed from the share's own answer: an older server refuses a share like a bad name.
  if ((await followFirmApps(config)) === "unavailable")
    throw new ApiError(409, "apps_not_available", "Your firm's server does not offer apps yet. Ask your admin to update it.");
  const saved = await registry.appFiles(id);
  if (!saved?.files.length) throw new ApiError(409, "app_snapshot_missing", "The saved files of this app are missing on this computer. Ask the assistant to save it again, then publish it.");
  let shared: { id: string; version: number };
  try {
    shared = await hubCreate(client, {
      kind: "app", name: app.id, description: app.description || undefined,
      payload: { files: saved.files.map((file) => ({ path: file.path, contentBase64: file.content.toString("base64") })) },
      // Always said: what the member did not tick is taken off an item published before.
      secret: blob ? { value: blob, allow: "all" } : null,
    });
  } catch (error) {
    throw refusal(error);
  }
  const linked = await registry.setAppHub(id, { ...shared, digest: saved.digest, secrets: names });
  await followFirmApps(config);
  return (await registry.getApp(id)) ?? linked ?? app;
}

/** Takes the app back from the Firm App Store. The saved app stays. */
export async function unshareApp(config: ServerConfig, id: string): Promise<AppSummary> {
  const registry = appRegistry(config);
  const app = await shareable(config, id);
  if (!app.hub) throw new ApiError(409, "app_not_shared", "This app is not published in your Firm App Store.");
  try {
    await hubDelete(await hubClient(config), app.hub.id);
  } catch (error) {
    if (error instanceof ApiError && error.code === "hub_forbidden")
      throw new ApiError(403, "app_unshare_forbidden", "Only whoever published this app, or an admin of your firm, can unpublish it.");
    // Already gone from the hub: what was asked for.
    if (!(error instanceof ApiError && error.status === 404)) throw refusal(error);
  }
  const unlinked = await registry.setAppHub(id, null);
  await followFirmApps(config);
  return (await registry.getApp(id)) ?? unlinked ?? app;
}
