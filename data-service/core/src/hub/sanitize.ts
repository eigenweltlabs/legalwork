// Server-side secret-strip validation for hub payloads (defense in depth).
//
// The LegalWork desktop strips secrets out of a payload before sharing it to
// the firm hub. This is the backstop: before storing an upserted item we deep
// scan the decoded JSON and reject (400) anything that still looks like a
// leaked credential. Two independent triggers:
//
//   1. Any key (at any depth) whose name is secret-shaped AND whose value is a
//      non-empty string. Note "key" alone is intentionally NOT secret-shaped —
//      the integration payload legitimately carries a top-level `key: string`.
//   2. A `headers` / `env` container object (at any depth) that still holds ANY
//      non-empty string value — those maps are exactly where secrets hide under
//      innocuous names, so a stripped payload must leave them blank/empty.

const SECRET_KEY_RE =
  /(?:api[_-]?key|secret|token|password|authorization|bearer|credential|private[_-]?key|client[_-]?secret|access[_-]?token)/i;

// Object keys whose contents are treated as opaque secret material.
const SENSITIVE_CONTAINER_KEYS = new Set(["headers", "env"]);
const EMBEDDED_SECRET_VALUE_RE = /(?:\bBearer\s+\S+|\b(?:ghp|gho|github_pat|xox[baprs]|sk|rk|AKIA|ASIA|AIza)[-_A-Za-z0-9]{8,}\b|\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9._-]+\.[A-Za-z0-9._-]+\b)/;

function urlContainsCredential(value: string): boolean {
  try {
    const parsed = new URL(value);
    if (parsed.username || parsed.password) return true;
    return [...parsed.searchParams.keys()].some((key) => SECRET_KEY_RE.test(key) || /^key$/i.test(key));
  } catch {
    return false;
  }
}

function commandContainsCredential(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  return value.some((arg, index) => {
    if (typeof arg !== "string") return false;
    if (EMBEDDED_SECRET_VALUE_RE.test(arg)) return true;
    const flag = arg.replace(/^--?/, "").split("=", 1)[0] ?? "";
    if (SECRET_KEY_RE.test(flag) || /^key$/i.test(flag)) return true;
    const previous = typeof value[index - 1] === "string" ? String(value[index - 1]) : "";
    const previousFlag = previous.replace(/^--?/, "").split("=", 1)[0] ?? "";
    return SECRET_KEY_RE.test(previousFlag) || /^key$/i.test(previousFlag);
  });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The first non-empty string found anywhere within `value`, or null. */
function firstNonEmptyString(value: unknown, path: string): string | null {
  if (typeof value === "string") {
    return value.trim() !== "" ? path : null;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const hit = firstNonEmptyString(value[i], `${path}[${i}]`);
      if (hit) return hit;
    }
    return null;
  }
  if (isPlainObject(value)) {
    for (const [k, v] of Object.entries(value)) {
      const hit = firstNonEmptyString(v, `${path}.${k}`);
      if (hit) return hit;
    }
  }
  return null;
}

export type HubSecretScanOptions = {
  /** MCP payloads use a top-level `key` as the server name, not a credential. */
  allowTopLevelStructuralKey?: boolean;
  /** Review prompt sets name each column by a `key` (`$.set.columns[n].key`), an identifier, not a credential. */
  allowColumnKeys?: boolean;
  /**
   * An app names each file by a `path` (`$.files[n].path`) whose shape is checked (hub/items.ts): a file
   * name, not a credential, though one such as `src/skeleton-loader.tsx` reads like a token to trigger 1b.
   */
  allowFilePaths?: boolean;
};

const REVIEW_COLUMN_PATH = /^\$\.set\.columns\[\d+\]$/;
const FILE_PATH = /^\$\.files\[\d+\]$/;

function scan(value: unknown, path: string, options: HubSecretScanOptions): string | null {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const hit = scan(value[i], `${path}[${i}]`, options);
      if (hit) return hit;
    }
    return null;
  }
  if (isPlainObject(value)) {
    for (const [k, v] of Object.entries(value)) {
      const childPath = `${path}.${k}`;

      // Trigger 1: secret-shaped key holding a non-empty string.
      const structuralPayloadKey =
        k === "key" &&
        ((options.allowTopLevelStructuralKey === true && path === "$") ||
          (options.allowColumnKeys === true && REVIEW_COLUMN_PATH.test(path)));
      if (
        (SECRET_KEY_RE.test(k) || (k.toLowerCase() === "key" && !structuralPayloadKey)) &&
        typeof v === "string" &&
        v.trim() !== ""
      ) {
        return childPath;
      }

      // Trigger 1b: credentials embedded in URLs, command arguments, or known
      // token formats under otherwise innocuous property names.
      if (
        k !== "contentBase64" &&
        !(k === "path" && options.allowFilePaths === true && FILE_PATH.test(path)) &&
        typeof v === "string" &&
        (urlContainsCredential(v) || EMBEDDED_SECRET_VALUE_RE.test(v))
      ) {
        return childPath;
      }
      if (k.toLowerCase() === "command" && commandContainsCredential(v)) return childPath;

      // Trigger 2: a headers/env map that still carries any non-empty string.
      if (SENSITIVE_CONTAINER_KEYS.has(k.toLowerCase())) {
        const leak = firstNonEmptyString(v, childPath);
        if (leak) return leak;
      }

      const hit = scan(v, childPath, options);
      if (hit) return hit;
    }
    return null;
  }
  return null;
}

/**
 * Deep-scan a decoded JSON payload for secret-shaped content. Returns the JSON
 * path of the first offender (for a helpful 400 message), or null if clean.
 */
export function findSecretInPayload(
  value: unknown,
  options: HubSecretScanOptions = {},
): string | null {
  return scan(value, "$", options);
}

/** Convenience predicate over {@link findSecretInPayload}. */
export function containsSecret(value: unknown, options: HubSecretScanOptions = {}): boolean {
  return findSecretInPayload(value, options) !== null;
}
