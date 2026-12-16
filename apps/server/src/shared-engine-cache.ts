/**
 * One short-lived read cache for all LegalWork plugin bundles in one engine
 * process.
 *
 * Every plugin is bundled standalone, so a module-level cache exists once per
 * bundle: twelve reminder topics in twelve bundles each read the same session,
 * the same history and the same workspace list once per prompt and once per
 * tool call. The engine imports all bundles into one JavaScript realm, so the
 * cache lives on `globalThis` under a registered symbol and is shared by every
 * copy of this module. Entries are keyed by the caller and expire quickly; a
 * failed read is never kept.
 */
type Entry = { expires: number; value: Promise<unknown> };
type Store = Map<string, Entry>;

const STORE = Symbol.for("legalwork.plugins.shared-read-cache.v1");
const MAX_ENTRIES = 512;

function store(): Store {
  const existing: unknown = Reflect.get(globalThis, STORE);
  if (existing instanceof Map) return existing;
  const created: Store = new Map();
  Reflect.set(globalThis, STORE, created);
  return created;
}

function prune(entries: Store, now: number) {
  for (const [key, entry] of entries) if (entry.expires <= now) entries.delete(key);
  while (entries.size > MAX_ENTRIES) {
    const oldest = entries.keys().next();
    if (oldest.done) break;
    entries.delete(oldest.value);
  }
}

/** Run `load` once per `key` within `ttlMs`; concurrent callers share the same promise. */
export function sharedRead<T>(key: string, ttlMs: number, load: () => Promise<T>, keep: (value: T) => boolean = () => true): Promise<T> {
  const entries = store();
  const now = Date.now();
  const cached = entries.get(key);
  // The cache is typed per key by its callers; keys carry their own namespace.
  if (cached && cached.expires > now) return cached.value as Promise<T>;
  prune(entries, now);
  const value = load();
  const entry: Entry = { expires: now + ttlMs, value };
  entries.set(key, entry);
  value.then(result => { if (!keep(result) && entries.get(key) === entry) entries.delete(key); },
    () => { if (entries.get(key) === entry) entries.delete(key); });
  return value;
}

/** Drop every entry whose key starts with `prefix`. */
export function forgetSharedReads(prefix: string) {
  const entries = store();
  for (const key of entries.keys()) if (key.startsWith(prefix)) entries.delete(key);
}

const EVENTS = Symbol.for("legalwork.plugins.shared-event-reads.v1");

function events(): WeakMap<object, Map<string, Promise<unknown>>> {
  const existing: unknown = Reflect.get(globalThis, EVENTS);
  if (existing instanceof WeakMap) return existing;
  const created = new WeakMap<object, Map<string, Promise<unknown>>>();
  Reflect.set(globalThis, EVENTS, created);
  return created;
}

/**
 * Run `load` once per hook event: all bundles' hooks for one prompt (or one
 * tool result) receive the same event object, so they share one read. The
 * entry goes away with the event; nothing is reused for a later prompt.
 */
export function sharedEventRead<T>(event: object, name: string, load: () => Promise<T>): Promise<T> {
  const byEvent = events();
  let reads = byEvent.get(event);
  if (!reads) { reads = new Map(); byEvent.set(event, reads); }
  const cached = reads.get(name);
  // Typed per name by its callers; names carry their own namespace.
  if (cached) return cached as Promise<T>;
  const value = load();
  reads.set(name, value);
  value.catch(() => { if (reads?.get(name) === value) reads.delete(name); });
  return value;
}
