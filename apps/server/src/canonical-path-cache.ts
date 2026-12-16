/** Short-lived memo for canonical folder paths that per-request guards resolve
 * for every registered project. New registrations are new keys; a folder that
 * is moved or relinked on disk is seen again within one cache period. */
const CACHE_MS = 60_000;
const MAX_ENTRIES = 10_000;
const cache = new Map<string, { value: Promise<string>; at: number }>();

export function cachedCanonicalPath(kind: string, path: string, resolvePath: (path: string) => Promise<string>, now = Date.now()): Promise<string> {
  const key = `${kind}\0${path}`;
  const hit = cache.get(key);
  if (hit && now - hit.at < CACHE_MS) return hit.value;
  if (cache.size >= MAX_ENTRIES) cache.clear();
  const value = resolvePath(path);
  cache.set(key, { value, at: now });
  value.catch(() => { if (cache.get(key)?.value === value) cache.delete(key); });
  return value;
}

export function clearCanonicalPathCache(): void {
  cache.clear();
}
