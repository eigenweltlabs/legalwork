/**
 * The loopback ports LegalWork listens on when an OS-assigned port will not do.
 *
 * Windows has one loopback interface per machine, shared by every session. On
 * a terminal server (RDS, Azure Virtual Desktop) a fixed port is taken by the
 * first user's LegalWork, and every other user's browser or Office then reaches
 * that foreign process: their sign-ins fail, and their authorization codes land
 * in another user's process. Every listener whose port is registered somewhere
 * or shown to people therefore takes its port from a pool here:
 *
 * - A range pool gives each account its own port sequence, derived from the
 *   account name. The same account gets the same ports on every host its
 *   roaming profile (FSLogix) lands on, so registered or remembered URLs keep
 *   working, and different accounts on one host rarely meet. When a port is
 *   taken, the next one in the account's sequence is tried.
 * - A registered pool lists the exact ports a provider accepts (it matches
 *   redirect URIs port included). Each account tries them in its own order,
 *   so concurrent users spread over them.
 *
 * All pools sit below 49152, where Windows hands out ports for outgoing
 * connections, and they never include a port that another pool or an older
 * LegalWork release binds. Listeners that may use any port keep port 0.
 */
import { createHash } from "node:crypto";
import type { Server } from "node:net";
import { userInfo } from "node:os";

type RangePool = { readonly kind: "range"; readonly salt: string; readonly first: number; readonly last: number };
type RegisteredPool = { readonly kind: "registered"; readonly salt: string; readonly ports: readonly number[]; readonly fallback?: readonly number[] };

/** Short-lived sign-in callbacks. The platform accepts this whole range for Eigenwelt sign-in. */
export const LOOPBACK_CALLBACK_RANGE = { first: 47000, last: 48999 } as const;

/** Registered in the Dropbox App Console as `http://localhost:<port>/callback`, each one exactly. */
export const DROPBOX_CALLBACK_PORTS: readonly number[] = Array.from({ length: 16 }, (_, index) => 48984 + index);
/** The earlier fixed Dropbox port, also registered. Older releases bind it, so it is tried last. */
const DROPBOX_LEGACY_PORT = 53687;

/** Fixed ports of earlier releases, which may still run beside this one on a shared host. */
const LEGACY_PORTS = [
  19876, // MCP OAuth callback
  43117, 43118, 43119, // Eigenwelt sign-in
  47443, // Office add-in
  53683, // Google and Microsoft connector sign-in
  53687, // Dropbox sign-in
];

export const LOOPBACK_PORT_POOLS = {
  /** The Office add-in's HTTPS listener: long-lived, its port is written into the user's manifests. */
  officeAddin: { kind: "range", salt: "office-addin-port", first: 41000, last: 46999 },
  /** MCP connector sign-in: the redirect URI is registered with the provider (or shown for it) before sign-in. */
  mcpOAuth: { kind: "range", salt: "mcp-oauth-callback", ...LOOPBACK_CALLBACK_RANGE },
  /** Eigenwelt account sign-in. Clerk accepts any loopback port; the platform accepts this range. */
  eigenweltSignIn: { kind: "range", salt: "eigenwelt-sign-in", ...LOOPBACK_CALLBACK_RANGE },
  /** Google (Desktop app) and Microsoft (localhost) connector sign-in; both providers ignore the loopback port. */
  connectorSignIn: { kind: "range", salt: "connector-sign-in", ...LOOPBACK_CALLBACK_RANGE },
  dropboxSignIn: { kind: "registered", salt: "dropbox-sign-in", ports: DROPBOX_CALLBACK_PORTS, fallback: [DROPBOX_LEGACY_PORT] },
} as const satisfies Record<string, RangePool | RegisteredPool>;

export type LoopbackPortPool = keyof typeof LOOPBACK_PORT_POOLS;

/** How many ports of a range pool a listener tries before giving up. */
export const LOOPBACK_PORT_ATTEMPTS = 16;

const RESERVED_PORTS = new Set([
  ...LEGACY_PORTS,
  ...Object.values(LOOPBACK_PORT_POOLS).flatMap((pool) => pool.kind === "registered" ? [...pool.ports, ...pool.fallback ?? []] : []),
]);

/**
 * The account a port sequence belongs to. Domain accounts carry the same
 * USERDOMAIN on every host of a farm; local accounts get the computer name,
 * which is fine because they do not roam.
 */
export function loopbackAccountIdentity(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  let username = "";
  try {
    username = userInfo().username;
  } catch {
    // userInfo can throw for accounts without a passwd entry.
  }
  username ||= env.USERNAME ?? env.USER ?? "";
  const domain = platform === "win32" ? env.USERDOMAIN ?? "" : "";
  return `${domain}\\${username}`.toLowerCase();
}

function rank(salt: string, identity: string, value: number): number {
  return createHash("sha256").update(`legalwork-${salt}\0${identity}\0${value}`).digest().readUInt32BE(0);
}

/**
 * The account's ports of one pool, most preferred first. Port 0 (tests: any
 * free port) as `current` is returned alone; another `current` port, such as
 * the one already written into a manifest, is kept first.
 */
export function loopbackPortCandidates(
  pool: LoopbackPortPool,
  options: { identity?: string; count?: number; current?: number } = {},
): number[] {
  if (options.current === 0) return [0];
  const identity = options.identity ?? loopbackAccountIdentity();
  const definition: RangePool | RegisteredPool = LOOPBACK_PORT_POOLS[pool];
  let ports: number[];
  if (definition.kind === "registered") {
    ports = [...definition.ports].sort((left, right) => rank(definition.salt, identity, left) - rank(definition.salt, identity, right));
    ports.push(...definition.fallback ?? []);
  } else {
    const count = options.count ?? LOOPBACK_PORT_ATTEMPTS;
    const size = definition.last - definition.first + 1;
    ports = [];
    for (let attempt = 0; ports.length < count && attempt < count * 8; attempt += 1) {
      const port = definition.first + (rank(definition.salt, identity, attempt) % size);
      if (!RESERVED_PORTS.has(port) && !ports.includes(port)) ports.push(port);
    }
  }
  return options.current ? [options.current, ...ports.filter((port) => port !== options.current)] : ports;
}

/** The port an account uses first, for URLs that are registered or shown before anything listens. */
export function preferredLoopbackPort(pool: LoopbackPortPool, identity?: string): number {
  return loopbackPortCandidates(pool, { identity, count: 1 })[0]!;
}

/** The MCP sign-in callback LegalWork registers and configures for connectors that name none. */
export function mcpOAuthRedirectUri(identity?: string): string {
  return `http://127.0.0.1:${preferredLoopbackPort("mcpOAuth", identity)}/mcp/oauth/callback`;
}

/**
 * Bind errors that mean "this port cannot be ours, try the next one".
 * EACCES covers Windows excluded port ranges (Hyper-V, WinNAT).
 */
export function isLoopbackPortUnavailable(error: unknown): boolean {
  const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
  return code === "EADDRINUSE" || code === "EACCES";
}

export class LoopbackPortsBusyError extends Error {
  readonly code = "LOOPBACK_PORTS_BUSY";
  constructor(readonly ports: readonly number[]) {
    super(`No sign-in port is free (${ports.join(", ")}). Other people signed in to this computer may be signing in at the same time.`);
  }
}

/**
 * Listen on the first free port of `ports`, in order, and return the bound
 * port. Any other bind error is thrown as it is; when every port is taken a
 * LoopbackPortsBusyError is thrown.
 */
export async function listenOnLoopback(server: Server, ports: readonly number[], hostname = "127.0.0.1"): Promise<number> {
  for (const port of ports) {
    const bound = await new Promise<boolean>((resolve, reject) => {
      const onError = (error: Error) => {
        server.off("listening", onListening);
        if (isLoopbackPortUnavailable(error)) resolve(false);
        else reject(error);
      };
      const onListening = () => {
        server.off("error", onError);
        resolve(true);
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(port, hostname);
    });
    if (!bound) continue;
    const address = server.address();
    return address && typeof address === "object" ? address.port : port;
  }
  throw new LoopbackPortsBusyError(ports);
}
