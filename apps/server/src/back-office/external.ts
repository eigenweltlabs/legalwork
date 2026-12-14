// Records from another system on this computer (docs/back-office.md, "Records from other systems"): the
// connector of kind `http-json`, this computer's access keys, the passes that keep the index (in this
// computer's own directory, or through the firm's routes), a record's details with their cache, and the
// state the type's Settings show. An access key goes only to the source it belongs to (computer runner)
// or once to the firm (firm runner): never into a record, the model, a sync body, history, a log line,
// a status or an error. Errors and status say only why (ExternalProblem).
import { syncWork, syncWorkSignal } from "../sync-work.js";
import { randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import { BlockList, connect, isIP } from "node:net";
import { z } from "zod";
import { ApiError } from "../errors.js";
import { ensureFreshPlatformToken } from "../eigenwelt-refresh.js";
import { intakeRequest, requireIntakeClient } from "../eigenwelt-intake.js";
import { OAuthVault, oauthVaultPath, vaultLock } from "../file-storage/oauth/vault.js";
import type { RequestContext } from "../routes/registry.js";
import type { ServerConfig } from "../types.js";
import { backOfficeAccess, refreshBackOfficeActor } from "./access.js";
import { requireBackOfficePrincipal } from "./accounts.js";
import { backOfficeStore, type BackOfficeStore } from "./store.js";
import { scheduleBackOfficeSync, syncInRequest } from "./sync.js";
import {
  BackOfficeExternalSchema, ExternalDetailsSchema, ExternalItemSchema, ExternalPageSchema, externalOf,
  type BackOfficeActor, type BackOfficeExternal, type BackOfficeExternalType, type BackOfficeModel, type ExternalConnector, type ExternalItem, type ExternalProblem,
} from "./schema.js";

/** Limits of a call to the source: 2 MB, 10 s, at most 1,000 pages of 500 a pass; to the firm, 200 records a request. */
export const EXTERNAL_LIMITS = { bytes: 2 * 1024 * 1024, ms: 10_000, pages: 1000, pageSize: 500, upload: 200 };
const PROBLEMS = ["unreachable", "refused", "invalid_answer", "too_large", "address", "timeout", "removals_held"] as const satisfies readonly ExternalProblem[];
const ProblemSchema = z.enum(PROBLEMS);

/** A call to the source that failed; its message is only the reason. */
export class ExternalCallError extends Error {
  constructor(readonly reason: ExternalProblem) {
    super(reason);
  }
}

// http:// only to the office network or this computer: private and loopback addresses (and 100.64/10), never link-local.
const office = new BlockList();
for (const [network, prefix] of [["10.0.0.0", 8], ["172.16.0.0", 12], ["192.168.0.0", 16], ["127.0.0.0", 8], ["100.64.0.0", 10]] satisfies [string, number][])
  office.addSubnet(network, prefix, "ipv4");
for (const [network, prefix] of [["::1", 128], ["fc00::", 7]] satisfies [string, number][]) office.addSubnet(network, prefix, "ipv6");
/** Where an http:// address is called: resolved once and checked, then called at that address under its own name (Host). */
/** How names are looked up (a seam for tests). */
export const externalNames = { lookup: (host: string) => lookup(host, { all: true }) };
async function pinned(url: URL) {
  if (url.protocol !== "http:") return { target: url, host: undefined };
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const addresses = isIP(host) ? [host] : await externalNames.lookup(host).then(found => found.map(item => item.address), () => null);
  if (!addresses) throw new ExternalCallError("unreachable");
  if (!addresses.length || !addresses.every(address => office.check(address, isIP(address) === 6 ? "ipv6" : "ipv4"))) throw new ExternalCallError("address");
  const target = new URL(url), address = addresses.find(item => isIP(item) === 4) ?? addresses[0];
  target.hostname = isIP(address) === 6 ? `[${address}]` : address;
  return { target, host: url.host };
}
/** Whether any text in an answer holds the access key: such an answer is not taken. */
const holds = (value: unknown, key: string): boolean => typeof value === "string" ? value.includes(key)
  : Array.isArray(value) ? value.some(item => holds(item, key)) : typeof value === "object" && value !== null && Object.values(value).some(item => holds(item, key));

/** The body, at most EXTERNAL_LIMITS.bytes. */
async function limitedText(response: Response) {
  if (Number(response.headers.get("content-length") ?? 0) > EXTERNAL_LIMITS.bytes) throw new ExternalCallError("too_large");
  const reader = response.body?.getReader(), parts: Uint8Array[] = [];
  let size = 0;
  for (let part = await reader?.read(); part && !part.done; part = await reader?.read()) {
    size += part.value.byteLength;
    if (size > EXTERNAL_LIMITS.bytes) {
      await reader?.cancel();
      throw new ExternalCallError("too_large");
    }
    parts.push(part.value);
  }
  return Buffer.concat(parts).toString("utf8");
}

/** An http:// call straight to the checked address over a plain socket: no proxy setting of any kind can take it elsewhere. */
function directHttp(target: URL, host: string, headers: Record<string, string>, signal: AbortSignal) {
  return new Promise<{ status: number; body: () => Promise<string> }>((resolve, reject) => {
    const values = [host, ...Object.values(headers)];
    // A line break in a header would start another one: such a key cannot be the right one.
    if (values.some(value => /[\r\n]/.test(value))) return reject(new ExternalCallError("refused"));
    const socket = connect({ host: target.hostname.replace(/^\[|\]$/g, ""), port: Number(target.port || 80) }), answer = httpReader();
    let settled = false;
    const end = (run: () => void) => { if (settled) return; settled = true; socket.destroy(); run(); };
    const fail = (error: unknown) => end(() => reject(error));
    signal.addEventListener("abort", () => fail(new Error("aborted")), { once: true });
    socket.on("connect", () => socket.write([`GET ${target.pathname}${target.search} HTTP/1.1`, `Host: ${host}`,
      ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`), "Accept-Encoding: identity", "Connection: close", "", ""].join("\r\n")));
    const take = (part: Buffer | null) => {
      try {
        const done = answer(part);
        if (done) end(() => resolve({ status: done.status, body: async () => done.body.toString("utf8") }));
      } catch (error) {
        fail(error);
      }
    };
    socket.on("data", (part: Buffer) => take(part));
    socket.on("error", fail);
    socket.on("close", () => take(null));
  });
}
const HEAD_LIMIT = 64 * 1024, LINE_LIMIT = 1024;
const invalid = () => new ExternalCallError("invalid_answer");
/**
 * Reads one HTTP/1.1 answer as its bytes arrive (null: the connection closed): its status and body once the body is
 * complete (by Content-Length, chunked, or up to the close), else null. Each byte is looked at a bounded number of times,
 * the position only moves forward, and nothing past the 2 MB limit (or 64 KB of headers) is kept. 1xx answers are skipped.
 */
function httpReader() {
  let raw = Buffer.alloc(16 * 1024), size = 0, at = 0, scanned = 0, interim = 0;
  let head: { status: number; length: number | null; chunked: boolean } | null = null;
  // Chunk data is moved down into the bytes already read, so the body is one buffer, never larger than what came.
  let start = 0, body = 0, chunk: number | null = null, trailers = 0;
  const find = (from: number, limit: number) => {
    const found = raw.subarray(0, size).indexOf("\r\n", from);
    if (found < 0 && size - from > limit) throw invalid();
    return found;
  };
  return (part: Buffer | null): { status: number; body: Buffer } | null => {
    if (part) {
      if (size + part.length > EXTERNAL_LIMITS.bytes + HEAD_LIMIT * 2) throw new ExternalCallError("too_large");
      if (size + part.length > raw.length) {
        const grown = Buffer.alloc(Math.max(raw.length * 2, size + part.length));
        raw.copy(grown, 0, 0, size);
        raw = grown;
      }
      part.copy(raw, size);
      size += part.length;
    }
    for (;;) {
      if (!head) {
        const ends = raw.subarray(0, size).indexOf("\r\n\r\n", Math.max(at, scanned - 3));
        if (ends < 0) {
          if (size - at > HEAD_LIMIT) throw invalid();
          scanned = size;
          if (part) return null;
          throw invalid();
        }
        if (ends - at > HEAD_LIMIT) throw invalid();
        const [line, ...lines] = raw.subarray(at, ends).toString("latin1").split("\r\n");
        const status = Number(/^HTTP\/1\.[01] (\d{3})(?: |$)/.exec(line)?.[1] ?? 0);
        if (!status) throw invalid();
        at = scanned = ends + 4;
        // An interim answer (103 Early Hints, 100 Continue): the final one follows.
        if (status < 200) {
          if (status === 101 || ++interim > 5) throw invalid();
          continue;
        }
        const named = (name: string) => lines.filter(item => item.toLowerCase().startsWith(`${name}:`)).map(item => item.slice(name.length + 1).trim().toLowerCase());
        const lengths = named("content-length"), encodings = named("transfer-encoding");
        if (lengths.length && encodings.length || lengths.length > 1 || encodings.length > 1) throw invalid();
        if (encodings.length && encodings[0] !== "chunked") throw invalid();
        if (lengths.length && !/^\d{1,10}$/.test(lengths[0])) throw invalid();
        const length = lengths.length ? Number(lengths[0]) : null;
        if (length !== null && length > EXTERNAL_LIMITS.bytes) throw new ExternalCallError("too_large");
        head = { status, length, chunked: encodings.length > 0 };
        start = at;
      }
      if (head.length !== null) {
        if (size - at >= head.length) return { status: head.status, body: Buffer.from(raw.subarray(at, at + head.length)) };
        if (part) return null;
        throw invalid();
      }
      if (!head.chunked) {
        if (size - at > EXTERNAL_LIMITS.bytes) throw new ExternalCallError("too_large");
        return part ? null : { status: head.status, body: Buffer.from(raw.subarray(at, size)) };
      }
      // Chunked: a size line (hex digits, then perhaps ;extensions), the bytes, CRLF; size 0 ends, after bounded trailers.
      if (chunk === null) {
        const line = find(at, LINE_LIMIT);
        if (line < 0) { if (part) return null; throw invalid(); }
        if (line - at > LINE_LIMIT) throw invalid();
        const digits = raw.subarray(at, line).toString("latin1").split(";")[0].trim();
        if (!/^[0-9a-fA-F]{1,7}$/.test(digits)) throw invalid();
        chunk = parseInt(digits, 16);
        if (body + chunk > EXTERNAL_LIMITS.bytes) throw new ExternalCallError("too_large");
        at = trailers = line + 2;
      }
      if (chunk === 0) {
        // Trailers: header lines up to an empty one, at most 8 KB.
        for (;;) {
          const line = find(at, 8 * 1024);
          if (line - trailers > 8 * 1024 || size - trailers > 8 * 1024 && line < 0) throw invalid();
          if (line < 0) { if (part) return null; throw invalid(); }
          const empty = line === at;
          at = line + 2;
          if (empty) return { status: head.status, body: Buffer.from(raw.subarray(start, start + body)) };
        }
      }
      if (size - at < chunk + 2) { if (part) return null; throw invalid(); }
      if (raw[at + chunk] !== 13 || raw[at + chunk + 1] !== 10) throw invalid();
      raw.copy(raw, start + body, at, at + chunk);
      body += chunk;
      at += chunk + 2;
      chunk = null;
    }
  };
}

/**
 * The connector of kind `http-json` (the "LegalWork record source protocol v1"): `GET {address}/{type}?q=&changedSince=&cursor=&limit=`
 * and `GET {address}/{type}/{id}`, with the access key as a bearer token. The address is used as saved; nothing from an
 * answer is ever called. No redirect is followed; anything but 200 (or 404 for one record) fails.
 */
export function httpJsonConnector(source: Pick<BackOfficeExternal, "address">, accessKey: string): ExternalConnector {
  const call = async <T>(path: string, query: Record<string, string | undefined>, schema: z.ZodType<T>): Promise<T | null> => {
    const url = new URL(source.address), expected = url.pathname.replace(/\/+$/, "") + path;
    url.pathname = expected;
    // An id such as ".." would name another path: it stays exactly one part of it, or nothing is called.
    if (url.pathname !== expected) throw new ExternalCallError("invalid_answer");
    for (const [name, value] of Object.entries(query)) if (value !== undefined) url.searchParams.set(name, value);
    // One limit for the whole call, the name lookup included.
    const controller = new AbortController(), timer = setTimeout(() => controller.abort(), EXTERNAL_LIMITS.ms);
    const aborted = new Promise<never>((_, reject) => controller.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
    aborted.catch(() => undefined);
    try {
      const { target, host } = await Promise.race([pinned(url), aborted]);
      const headers = { authorization: `Bearer ${accessKey}`, accept: "application/json" };
      const response = host ? await directHttp(target, host, headers, controller.signal)
        : await fetch(target, { headers, redirect: "manual", signal: controller.signal }).then(answer => ({ status: answer.status, body: () => limitedText(answer) }));
      if (response.status === 404) return null;
      if (response.status === 401 || response.status === 403) throw new ExternalCallError("refused");
      if (response.status !== 200) throw new ExternalCallError("unreachable");
      const text = await response.body();
      let parsed: unknown;
      try { parsed = JSON.parse(text); } catch { throw new ExternalCallError("invalid_answer"); }
      const answer = schema.safeParse(parsed);
      if (!answer.success || holds(parsed, accessKey)) throw new ExternalCallError("invalid_answer");
      return answer.data;
    } catch (error) {
      if (error instanceof ExternalCallError) throw error;
      throw new ExternalCallError(controller.signal.aborted ? "timeout" : "unreachable");
    } finally {
      clearTimeout(timer);
    }
  };
  return {
    async search({ type, query, changedSince, cursor, limit }) {
      const page = await call(`/${type}`, { q: query, changedSince, cursor, limit: String(limit) }, ExternalPageSchema);
      if (!page) throw new ExternalCallError("unreachable");
      return page;
    },
    async get({ type, id }) {
      const found = await call(`/${type}/${encodeURIComponent(id)}`, {}, ExternalDetailsSchema);
      if (found && found.item.id !== id) throw new ExternalCallError("invalid_answer");
      return found;
    },
  };
}

// This computer's access keys: a namespace of their own in the encrypted vault (as app secrets). A key belongs to one
// directory, one source and the exact address it was entered for; it is given out only for all three.
const KeysSchema = z.record(z.string(), z.strictObject({ accessKey: z.string().min(1).max(4096), address: z.string(), updatedAt: z.string() }));
const KEYS = "external-sources";
const entry = (scope: string, key: string) => `${scope}\n${key}`;
export function externalKeys(config: Pick<ServerConfig, "configPath">) {
  const vault = new OAuthVault(oauthVaultPath(config));
  const all = async () => (await vault.getEntry(KEYS, KeysSchema)) ?? {};
  const change = (run: (keys: z.infer<typeof KeysSchema>) => void) => vaultLock(`${vault.path}:${KEYS}`, async () => {
    const keys = await all();
    run(keys);
    await vault.setEntry(KEYS, KeysSchema, keys);
  });
  return {
    get: async (scope: string, source: Pick<BackOfficeExternal, "key" | "address">) => {
      const saved = (await all())[entry(scope, source.key)];
      return saved?.address === source.address ? saved.accessKey : null;
    },
    set: (scope: string, source: Pick<BackOfficeExternal, "key" | "address">, accessKey: string) =>
      change(keys => { keys[entry(scope, source.key)] = { accessKey, address: source.address, updatedAt: new Date().toISOString() }; }),
    remove: (scope: string, key: string) => change(keys => { delete keys[entry(scope, key)]; }),
  };
}

/** A call to the firm's routes (section C3); tests pass a fake firm. */
export type FirmCall = (method: "GET" | "PUT" | "POST", path: string, body?: unknown) => Promise<unknown>;
async function firmCall(config: ServerConfig, actor: BackOfficeActor, signal?: AbortSignal): Promise<FirmCall> {
  if (!actor.principalKey) throw new ApiError(403, "back_office_firm", "Sign in to your firm to open team records.");
  await ensureFreshPlatformToken(config);
  const client = { ...requireIntakeClient(await requireBackOfficePrincipal(config, actor.principalKey)), ...(signal ? { signal } : {}) };
  return (method, path, body) => intakeRequest(client, method, path, body);
}
/** The firm's own code of a refusal (kept in the details by eigenwelt-intake.ts). */
const firmCode = (error: ApiError) => z.object({ code: z.string() }).safeParse(error.details).data?.code ?? error.code;
const firmReason = (error: unknown) => error instanceof ApiError ? ProblemSchema.safeParse(z.object({ reason: z.unknown() }).safeParse(error.details).data?.reason).data : undefined;

export const ExternalSourceStateSchema = z.object({
  key: z.string(), objectId: z.enum(["matters", "clients"]), system: z.string(), runner: z.enum(["computer", "firm"]), keySaved: z.boolean(),
  lastUpdatedAt: z.string().nullable(), lastFullAt: z.string().nullable(), count: z.number().int().nonnegative(),
  problem: z.object({ reason: ProblemSchema, at: z.string() }).nullable(), heldRemovals: z.number().int().nullable(), heldPass: z.number().int().nullable().default(null), passActive: z.boolean(),
});
export type ExternalSourceState = z.infer<typeof ExternalSourceStateSchema>;
const StartAnswerSchema = z.union([z.object({ pass: z.uuid(), full: z.boolean(), changedSince: z.string().nullable() }), z.object({ pass: z.null() })]);
/** What a firm's answer says it changed (absent: nothing to fetch for it). */
const ChangedSchema = z.object({ written: z.number().int().default(0), archived: z.number().int().default(0), restored: z.number().int().default(0) });
const changed = (answer: z.infer<typeof ChangedSchema>) => answer.written + answer.archived + answer.restored > 0;
const RefreshAnswerSchema = ChangedSchema.extend({ more: z.boolean(), source: ExternalSourceStateSchema });
const FirmDetailsSchema = z.object({ fetchedAt: z.string(), details: ExternalDetailsSchema.shape.details, url: ExternalDetailsSchema.shape.url });
const PASS = "/api/back-office/external/pass";

type Run = { sync: () => void; scope: string; actor: BackOfficeActor; store: BackOfficeStore; firm: () => Promise<FirmCall>; at: () => string; now: boolean; signal: AbortSignal };
const externalType = (objectId: string): objectId is BackOfficeExternalType => objectId === "matters" || objectId === "clients";

/** Pages through the source: `take` gets each page and the cursor after it. */
async function pageThrough(connector: ExternalConnector, type: BackOfficeExternalType, changedSince: string | null, take: (items: ExternalItem[], cursor: string | null) => Promise<void>, signal?: AbortSignal) {
  const cursors = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < EXTERNAL_LIMITS.pages; page++) {
    // The server's run ended: the pass ends here, with what it wrote; the next one goes on from its cursor.
    signal?.throwIfAborted();
    const answer = await connector.search({ type, changedSince: changedSince ?? undefined, cursor, limit: EXTERNAL_LIMITS.pageSize });
    await take(answer.items, answer.nextCursor);
    if (!answer.nextCursor) return;
    // A cursor that comes round again would never end.
    if (cursors.has(answer.nextCursor)) throw new ExternalCallError("invalid_answer");
    cursors.add(answer.nextCursor);
    cursor = answer.nextCursor;
  }
  throw new ExternalCallError("invalid_answer");
}

/** One pass of a type this computer calls: in its own directory into the store, else up to the firm. */
async function computerPass(run: Run, type: BackOfficeExternalType, source: BackOfficeExternal, accessKey: string) {
  const { scope, actor, store, at } = run, connector = httpJsonConnector(source, accessKey);
  if (scope === "local") {
    const started = store.startExternalPass(scope, source.key, type, at(), { now: run.now });
    if (!started) return;
    try {
      await pageThrough(connector, type, started.changedSince, async (items, cursor) => {
        if (!store.renewExternalPass(scope, source.key, type, started.pass, cursor, at())) throw new ApiError(409, "back_office_external_pass", "Another update of these records is running.");
        store.writeExternalItems(scope, actor, type, items, at(), started.pass);
      }, run.signal);
      store.finishExternalPass(scope, actor, source.key, type, started.pass, at());
    } catch (error) {
      // Only the call to the system is the system's problem; anything else is LegalWork's, said once, and the status stays.
      store.endExternalPass(scope, source.key, type, started.pass, error instanceof ExternalCallError ? error.reason : null, at());
      if (!(error instanceof ExternalCallError) && !run.signal.aborted) stopped(error);
    }
    return;
  }
  // The firm is asked only when a pass is due by this computer's own 15 minutes, or asked for now.
  if (!store.externalDue(scope, source.key, type, at(), run.now)) return;
  const firm = await run.firm();
  let wrote = false;
  // The firm decides whether the pass is full and from when (a member's "Update now" is an ordinary one).
  const started = StartAnswerSchema.parse(await firm("POST", PASS, { key: source.key, objectId: type, start: true, now: run.now }));
  if (!started.pass) return;
  const pass = started.pass, send = async (items: ExternalItem[], done: boolean) => {
    wrote = changed(ChangedSchema.parse(await firm("POST", PASS, { key: source.key, objectId: type, pass, items, done }))) || wrote;
  };
  try {
    await pageThrough(connector, type, started.changedSince, async items => {
      for (let start = 0; start < items.length; start += EXTERNAL_LIMITS.upload) await send(items.slice(start, start + EXTERNAL_LIMITS.upload), false);
    }, run.signal);
    await send([], true);
  } catch (error) {
    // The firm keeps the index and records why; another computer's lease (409) is no problem of this one. Anything else
    // ends the pass without done (so nothing is removed) and its lease runs out.
    if (error instanceof ExternalCallError) await firm("POST", PASS, { key: source.key, objectId: type, pass, problem: error.reason }).catch(() => undefined);
    else if (!(error instanceof ApiError && error.status === 409) && !run.signal.aborted) stopped(error);
  }
  if (wrote) run.sync();
}

/**
 * Keeps the index of every type from another system current: clients first, so a matter's client links resolve.
 * Each computer with a saved key calls a source of the computer runner (one at a time by the pass's lease); for the
 * firm runner it asks the firm to go on while it answers `more`. After each record round and every 15 minutes.
 */
/** Passes run by the firm's server that stopped at the request limit with more to do (directory, source, type). */
const continuing = new Set<string>();
/** An update that stopped for a reason inside LegalWork or the firm: said once, with its message (which never holds a key). */
const stopped = (error: unknown) => console.warn("[back-office] Records from another system: the update stopped", error instanceof Error ? error.message : "unknown error");

export async function runExternalPasses(config: ServerConfig, options: { only?: string; now?: boolean; at?: () => string; firm?: FirmCall;
  access?: { scope: string; actor: BackOfficeActor }; sync?: () => void; signal?: AbortSignal } = {}) {
  const stopping = syncWorkSignal(config, options.signal);
  // The server's run ended: what is due is due at the next start.
  if (stopping.aborted) return;
  return syncWork(config, "records from another system", vaultLock(`external-passes:${config.configPath ?? "default"}`, async () => {
    const { scope, actor } = options.access ?? await backOfficeAccess(config);
    const store = await backOfficeStore(config), keys = externalKeys(config);
    const sources = store.model(scope).objects.flatMap(object => object.external && !object.archived && externalType(object.id) && (!options.only || options.only === object.id)
      ? [{ type: object.id, source: object.external }] : []).sort((a, b) => a.type === b.type ? 0 : a.type === "clients" ? -1 : 1);
    if (!sources.length) return;
    let firm: Promise<FirmCall> | null = null;
    const run: Run = { sync: options.sync ?? (() => scheduleBackOfficeSync(config, undefined, stopping)), scope, actor, store, now: Boolean(options.now),
      at: options.at ?? (() => new Date().toISOString()), firm: () => firm ??= options.firm ? Promise.resolve(options.firm) : firmCall(config, actor, stopping), signal: stopping };
    // One type's failure never stops the other. The server stopping stops them all: what is left is due at the next check.
    for (const { type, source } of sources) if (!stopping.aborted) try {
      if (source.runner === "computer") {
        // Without this directory's key for this address, this computer does not call the system at all.
        const accessKey = await keys.get(scope, source);
        if (accessKey) await computerPass(run, type, source, accessKey);
      } else if (scope !== "local" && (continuing.has(`${scope}\n${source.key}\n${type}`) || store.externalDue(scope, source.key, type, run.at(), run.now))) {
        // The firm's server pages the system in slices; a pass cut off after 50 of them goes on at the next check.
        const call = await run.firm(), id = `${scope}\n${source.key}\n${type}`;
        let wrote = false, more = false;
        for (let request = 0; request < 50 && !stopping.aborted; request++) {
          const answer = RefreshAnswerSchema.parse(await call("POST", "/api/back-office/external/refresh", { key: source.key, objectId: type, now: run.now }));
          wrote = changed(answer) || wrote;
          more = answer.more;
          if (!more) break;
        }
        if (more) continuing.add(id);
        else continuing.delete(id);
        if (wrote) run.sync();
      }
    } catch (error) {
      if (!stopping.aborted) stopped(error);
    }
  }));
}

const timers = new Map<string, { interval: ReturnType<typeof setInterval>; soon?: ReturnType<typeof setTimeout> }>();
const runQuietly = (config: ServerConfig) => void runExternalPasses(config).catch(error => console.warn("[back-office] Records from another system could not be updated", error instanceof Error ? error.message : "unknown error"));
/**
 * How often the server checks what is due: well under the 15 minutes a pass waits, so a change at the system is here at
 * most 15 minutes and one check after it. A check that finds nothing due reads this computer's own state only: no call
 * to the system and none to the firm.
 */
export const EXTERNAL_CHECK_MS = 60_000;
/** Every minute while the server runs, and once soon after it starts; the passes decide what is due. */
export function startExternalTimer(config: ServerConfig) {
  const key = config.configPath ?? "default", interval = setInterval(() => runQuietly(config), EXTERNAL_CHECK_MS);
  interval.unref?.();
  timers.set(key, { interval });
  runSoon(config, 10_000);
  return () => {
    const timer = timers.get(key);
    clearInterval(timer?.interval);
    clearTimeout(timer?.soon);
    timers.delete(key);
  };
}
/** Soon after the server starts and after a change in the type's Settings or a saved key (once, however often asked). */
function runSoon(config: ServerConfig, after = 1000) {
  const timer = timers.get(config.configPath ?? "default");
  if (!timer || timer.soon) return;
  timer.soon = setTimeout(() => { timer.soon = undefined; runQuietly(config); }, after);
  timer.soon.unref?.();
}

/** A type's source as its Settings show it (section C1). */
export async function externalState(config: ServerConfig, store: BackOfficeStore, scope: string, actor: BackOfficeActor, objectId: string, firm?: FirmCall) {
  const model = store.model(scope), object = model.objects.find(item => item.id === objectId && !item.archived);
  if (!object) throw new ApiError(404, "back_office_object", "The object is unavailable.");
  const source = object.external ?? null, keySaved = Boolean(source && await externalKeys(config).get(scope, source));
  // `firmRunner`: the firm's server calls other systems (its answer lists runner `firm`); the host decides that.
  let status: ExternalSourceState | null = null, available = true, firmRunner = false;
  if (scope === "local") {
    const row = source && store.externalPassState(scope, source.key, objectId), at = Date.now();
    status = source && externalType(objectId) ? {
      key: source.key, objectId, system: source.system, runner: source.runner, keySaved, lastUpdatedAt: row?.last_completed_start ?? null, lastFullAt: row?.last_full_at ?? null,
      count: store.externalCount(scope, source.key, objectId), ...store.externalHeld(scope, source.key, objectId),
      problem: row?.problem && row.problem_at ? { reason: ProblemSchema.parse(row.problem), at: row.problem_at } : null,
      passActive: Boolean(row?.pass_id && row.lease_until && Date.parse(row.lease_until) > at),
    } : null;
  } else {
    try {
      const call = firm ?? await firmCall(config, actor);
      const answer = z.object({ sources: z.array(ExternalSourceStateSchema), runners: z.array(z.string()).optional() }).parse(await call("GET", "/api/back-office/external"));
      status = answer.sources.find(item => item.key === source?.key && item.objectId === objectId) ?? null;
      firmRunner = Boolean(answer.runners?.includes("firm"));
    } catch (error) {
      // A firm's server from before records from other systems; offline, the status waits.
      if (error instanceof ApiError && error.status === 404) available = false;
    }
  }
  return { objectId, revision: model.revision, external: source, canChange: scope === "local" || Boolean(actor.admin), available, firmRunner,
    here: !source || source.runner === "firm" ? "not_needed" : keySaved ? "connected" : "not_connected", status };
}

const unreachable = (reason: ExternalProblem) => new ApiError(422, "external_unreachable", EXTERNAL_PROBLEM_TEXT[reason], { reason });
/** What a problem means, in the words the Settings use. */
export const EXTERNAL_PROBLEM_TEXT: Record<ExternalProblem, string> = {
  unreachable: "The system could not be reached. Check the address and that this computer is in your office network.",
  refused: "The system refused the access key.",
  invalid_answer: "The system answered in a way LegalWork does not understand.",
  too_large: "The system's answer was too large.",
  address: "Use an https:// address, or http:// only for a system in your office network.",
  timeout: "The system took too long to answer.",
  removals_held: "Many records are no longer in the other system. Nothing was removed.",
};
/** The firm's own text for an address its server does not call. */
export const EXTERNAL_FIRM_ADDRESS_TEXT = "Your firm's server calls only public https:// addresses on port 443. Check the address.";
/** "Test connection": one record of the type, or the reason it failed. */
async function testSource(source: BackOfficeExternal, accessKey: string, type: BackOfficeExternalType) {
  try {
    await httpJsonConnector(source, accessKey).search({ type, limit: 1 });
  } catch (error) {
    if (error instanceof ExternalCallError) throw unreachable(error.reason);
    throw error;
  }
}

export const ExternalSettingsSchema = z.object({
  revision: z.number().int().nonnegative(),
  /** The source; its key is kept once a type has one (a new one is made, or a former one sent back to find its records again). */
  external: BackOfficeExternalSchema.extend({ key: z.uuid().optional() }).nullable(),
  accessKey: z.string().min(1).max(4096).optional(),
  /** Matters: also take clients from this system (true), or no longer (false). */
  alsoClients: z.boolean().optional(),
});
const refuseAgent = (ctx: RequestContext, actor: BackOfficeActor) => {
  if (ctx.agentAccess || actor.agentId)
    throw new ApiError(403, "back_office_external_agent", "Only a person can connect another system or change its access key: the type's Settings in Back Office > Data model.");
};

/** Connect, change or disconnect a type's source: firm administrators (in this computer's own directory, the user), never the agent. */
export async function saveExternalSource(config: ServerConfig, store: BackOfficeStore, scope: string, actor: BackOfficeActor, objectId: string,
  body: z.infer<typeof ExternalSettingsSchema>, firm?: FirmCall) {
  if (scope !== "local" && !actor.admin) throw new ApiError(403, "back_office_external_admin", "Only firm administrators can connect or disconnect another system.");
  const model = store.model(scope), object = model.objects.find(item => item.id === objectId && !item.archived);
  if (!object) throw new ApiError(404, "back_office_object", "The object is unavailable.");
  if (!externalType(objectId)) throw new ApiError(400, "back_office_external_type", "Only matters and clients can come from another system.");
  if (body.alsoClients !== undefined && objectId !== "matters") throw new ApiError(400, "back_office_external_type", "Only matters can also take their clients from the system.");
  const current = object.external, external = body.external && { ...body.external, key: current?.key ?? body.external.key ?? randomUUID() };
  if (external?.runner === "firm" && scope === "local")
    throw new ApiError(400, "back_office_external_runner", "Reaching a system from your firm's server needs your firm's record sync. Choose the computers in your office.");
  const clients = model.objects.find(item => item.id === "clients");
  const takeClients = objectId === "matters" && external && body.alsoClients;
  const dropClients = objectId === "matters" && (!external || body.alsoClients === false) && clients?.external && clients.external.key === (current?.key ?? external?.key);
  // Test first: nothing is saved when the system cannot be reached. A changed address always needs the key again.
  const accessKey = external?.runner === "computer" ? body.accessKey ?? await externalKeys(config).get(scope, external) : body.accessKey;
  if (external && (external.runner === "computer" ? !accessKey : current && current.address !== external.address && !accessKey))
    throw new ApiError(400, "back_office_external_key", "Enter the access key.");
  // The firm's server calls only public https:// addresses on port 443, with a key of at least 8 characters: refused before sending.
  if (external?.runner === "firm" && (!external.address.startsWith("https://") || !["", "443"].includes(new URL(external.address).port)))
    throw new ApiError(422, "external_unreachable", EXTERNAL_FIRM_ADDRESS_TEXT, { reason: "address" });
  if (external?.runner === "firm" && accessKey && accessKey.length < 8) throw new ApiError(400, "back_office_external_key", "An access key has at least 8 characters.");
  if (external?.runner === "computer" && accessKey) {
    await testSource(external, accessKey, objectId);
    if (takeClients) await testSource(external, accessKey, "clients");
  }
  const changes: { objectId: BackOfficeExternalType; external: BackOfficeExternal | null }[] = [{ objectId, external }];
  if (takeClients) changes.push({ objectId: "clients", external });
  else if (dropClients) changes.push({ objectId: "clients", external: null });
  if (scope === "local") {
    const next: BackOfficeModel = { ...model, objects: model.objects.map(item => {
      const change = changes.find(entry => entry.objectId === item.id);
      if (!change) return item;
      const { external: _before, ...rest } = item;
      return change.external ? { ...rest, external: change.external } : rest;
    }) };
    store.saveModel(scope, actor, next, body.revision, true);
  } else {
    const call = firm ?? await firmCall(config, actor);
    let revision = body.revision;
    for (const change of changes) {
      try {
        // The key goes to the firm only when the firm's server calls the system.
        revision = z.object({ model: z.object({ revision: z.number().int() }) }).parse(await call("PUT", "/api/back-office/external", { objectId: change.objectId, revision, external: change.external,
          ...(change.external?.runner === "firm" && accessKey ? { accessKey } : {}) })).model.revision;
      } catch (error) {
        const reason = firmReason(error);
        if (error instanceof ApiError && error.status === 422 && reason) throw unreachable(reason);
        if (error instanceof ApiError && error.status === 404)
          throw new ApiError(501, "back_office_external_unavailable", "Your firm's server needs an update to connect other systems.");
        if (error instanceof ApiError && error.status === 409 && firmCode(error) === "firm_runner_off")
          throw new ApiError(409, "back_office_external_firm_runner_off", "Your firm's server does not call other systems. Choose the computers in your office.");
        if (error instanceof ApiError && error.status === 409) throw new ApiError(409, "back_office_external", error.message);
        throw error;
      }
    }
    // The model changed at the firm: this computer takes it now, and the route goes on with the directory as it is then.
    if (!firm) {
      await syncInRequest(config, scope, actor);
    }
  }
  const keys = externalKeys(config);
  if (external?.runner === "computer" && body.accessKey) await keys.set(scope, external, body.accessKey);
  // Disconnected: this directory's key goes once no type of it takes records from that system any more.
  if (!external && current && !store.model(scope).objects.some(item => item.external?.key === current.key)) await keys.remove(scope, current.key);
  runSoon(config);
  return externalState(config, store, scope, actor, objectId, firm);
}

/** This computer's own access key for a source its computers call (any member), or none. */
export async function saveExternalKey(config: ServerConfig, store: BackOfficeStore, scope: string, actor: BackOfficeActor, objectId: string, accessKey: string | null, firm?: FirmCall) {
  const source = store.model(scope).objects.find(item => item.id === objectId && !item.archived)?.external;
  if (!source || !externalType(objectId)) throw new ApiError(404, "back_office_external", "These records do not come from another system.");
  if (source.runner !== "computer")
    throw new ApiError(409, "back_office_external_runner", "Your firm's server reaches this system. A firm administrator changes its access key in the type's Settings.");
  if (accessKey) {
    await testSource(source, accessKey, objectId);
    await externalKeys(config).set(scope, source, accessKey);
    runSoon(config);
  } else await externalKeys(config).remove(scope, source.key);
  return externalState(config, store, scope, actor, objectId, firm);
}

/** "Update now". */
export async function updateExternalNow(config: ServerConfig, store: BackOfficeStore, scope: string, actor: BackOfficeActor, objectId: string, firm?: FirmCall) {
  await externalState(config, store, scope, actor, objectId, firm);
  await runExternalPasses(config, { only: objectId, now: true, firm, access: { scope, actor } });
  return externalState(config, store, scope, actor, objectId, firm);
}
/**
 * "Remove N matters": exactly the held removals the status showed (the pass that held them and their number), for firm
 * administrators (in this computer's own directory, the user). When they changed, nothing is removed (409).
 */
export async function confirmExternalRemovals(config: ServerConfig, store: BackOfficeStore, scope: string, actor: BackOfficeActor, objectId: string,
  held: { heldPass: number; heldRemovals: number }, firm?: FirmCall) {
  if (scope !== "local" && !actor.admin)
    throw new ApiError(403, "back_office_external_admin", "Only firm administrators can remove records that are no longer in the other system.");
  const source = store.model(scope).objects.find(item => item.id === objectId && !item.archived)?.external;
  if (!source) throw new ApiError(409, "back_office_external", "These records no longer come from another system.");
  // How many were archived: at the firm only those this admin may read; held ones others may read stay held.
  let archived: number;
  if (scope === "local") archived = store.confirmExternalRemovals(scope, actor, source.key, objectId, held.heldPass, held.heldRemovals, new Date().toISOString()).archived;
  else {
    const answer = ChangedSchema.parse(await (firm ?? await firmCall(config, actor))("POST", "/api/back-office/external/removals", { key: source.key, objectId, ...held }));
    archived = answer.archived;
    if (changed(answer)) scheduleBackOfficeSync(config);
  }
  return { ...await externalState(config, store, scope, actor, objectId, firm), archived };
}

/**
 * A record's details from its system: asked when it is opened, else the copy this computer last read ("As of"), with the
 * problem. `gone`: the system no longer has it (or does not show it); nothing is archived for that. `not_connected`: this
 * computer has no access key for a system its computers call.
 */
export async function externalDetails(config: ServerConfig, store: BackOfficeStore, scope: string, actor: BackOfficeActor, id: string, firm?: FirmCall, at = new Date().toISOString()) {
  const model = store.model(scope), record = store.raw(scope, id);
  const object = record && model.objects.find(item => item.id === record.objectId && !item.archived);
  if (!record || !object || !store.canRead(scope, record, actor, model)) throw new ApiError(404, "back_office_record", "The record is unavailable.");
  const marker = externalOf(object, record), source = object.external;
  if (!marker || !source || !externalType(object.id)) throw new ApiError(404, "back_office_external_record", "This record does not come from another system.");
  const cached = store.externalDetailsCache(scope, id);
  const last = (problem: ExternalProblem | "not_connected") => ({ system: source.system, fetchedAt: cached?.fetchedAt ?? null, cached: true, details: cached?.details ?? [], url: cached?.url ?? null, problem });
  const gone = () => {
    store.cacheExternalDetails(scope, id, at, null);
    return { system: source.system, fetchedAt: null, cached: false, details: [], url: null, problem: "gone" as const };
  };
  const fresh = (fetchedAt: string, details: z.infer<typeof FirmDetailsSchema>) => {
    store.cacheExternalDetails(scope, id, fetchedAt, { details: details.details, url: details.url });
    return { system: source.system, fetchedAt, cached: false, details: details.details, url: details.url ?? null, problem: null };
  };
  if (source.runner === "firm") {
    if (scope === "local") return last("unreachable");
    try {
      const answer = FirmDetailsSchema.parse(await (firm ?? await firmCall(config, actor))("GET", `/api/back-office/external/records/${encodeURIComponent(id)}`));
      return fresh(answer.fetchedAt, answer);
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) throw new ApiError(404, "back_office_record", "The record is unavailable.");
      if (error instanceof ApiError && error.status === 410) return gone();
      return last(firmReason(error) ?? "unreachable");
    }
  }
  const accessKey = await externalKeys(config).get(scope, source);
  if (!accessKey) return last("not_connected");
  let found;
  try {
    found = await httpJsonConnector(source, accessKey).get({ type: object.id, id: marker.externalId });
  } catch (error) {
    if (error instanceof ExternalCallError) return last(error.reason);
    throw error;
  }
  if (!found) return gone();
  // In this computer's own directory the index follows what the system says now.
  if (scope === "local") store.writeExternalItems(scope, actor, object.id, [ExternalItemSchema.parse(found.item)], at, null);
  return fresh(at, { fetchedAt: at, details: found.details, url: found.url });
}

type Route = (method: string, path: string, action: (ctx: RequestContext, store: BackOfficeStore, access: { scope: string; actor: BackOfficeActor }) => Promise<unknown>) => void;
/** The computer's routes (section C1), under /back-office in the current directory. */
export function registerExternalRoutes(config: ServerConfig, route: Route, input: (ctx: RequestContext) => Promise<unknown>) {
  route("GET", "/objects/:object/external", async (ctx, store, { scope, actor }) => externalState(config, store, scope, actor, ctx.params.object));
  route("PUT", "/objects/:object/external", async (ctx, store, { scope, actor }) => {
    refuseAgent(ctx, actor);
    return saveExternalSource(config, store, scope, actor, ctx.params.object, ExternalSettingsSchema.parse(await input(ctx)));
  });
  route("PUT", "/objects/:object/external/key", async (ctx, store, { scope, actor }) => {
    refuseAgent(ctx, actor);
    const { accessKey } = z.object({ accessKey: z.string().min(1).max(4096) }).parse(await input(ctx));
    return saveExternalKey(config, store, scope, actor, ctx.params.object, accessKey);
  });
  route("DELETE", "/objects/:object/external/key", async (ctx, store, { scope, actor }) => {
    refuseAgent(ctx, actor);
    return saveExternalKey(config, store, scope, actor, ctx.params.object, null);
  });
  route("POST", "/objects/:object/external/update", async (ctx, store, { scope, actor }) => updateExternalNow(config, store, scope, actor, ctx.params.object));
  route("POST", "/objects/:object/external/removals", async (ctx, store, { scope, actor }) => {
    refuseAgent(ctx, actor);
    const held = z.object({ heldPass: z.number().int().positive(), heldRemovals: z.number().int().positive() }).parse(await input(ctx));
    return confirmExternalRemovals(config, store, scope, actor, ctx.params.object, held);
  });
  route("GET", "/records/:id/external", async (ctx, store, { scope, actor }) => externalDetails(config, store, scope, actor, ctx.params.id));
}
