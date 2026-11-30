/**
 * Port selection for the Office add-in HTTPS listener.
 *
 * Office loads the task pane from the URL in the user's installed manifest
 * (`https://localhost:<port>/word-addin/…`). Loopback is shared by every
 * Windows session on a machine, so on terminal servers (RDS, Azure Virtual
 * Desktop) one fixed port lets the first user's LegalWork take it and every
 * other user's Office reach that foreign server, where the certificate (and
 * the Office credential) are rejected.
 *
 * Each user therefore gets a port sequence of their own, derived from their
 * account name. The same account gets the same sequence on every host its
 * roaming profile (FSLogix) lands on, so the manifest that roams with the
 * profile keeps working. When a port is taken, the listener tries the next
 * port in that sequence — never an OS-assigned random port, which would
 * change on every start and leave the manifest pointing at someone else.
 */
import { createHash } from "node:crypto";
import { userInfo } from "node:os";

/**
 * Below the dynamic range Windows and IANA reserve for outgoing connections
 * (49152+), so the OS never hands these ports to other sockets on its own.
 */
export const WORD_ADDIN_PORT_RANGE = { first: 41000, last: 46999 } as const;

/** Fixed loopback ports other LegalWork listeners use (Eigenwelt sign-in). */
const RESERVED_PORTS = new Set([43117, 43118, 43119]);

/** How many per-user ports the listener tries before giving up. */
export const WORD_ADDIN_PORT_ATTEMPTS = 16;

/**
 * The account the port sequence belongs to. Domain accounts carry the same
 * USERDOMAIN on every host of a farm; local accounts get the computer name,
 * which is fine because they do not roam.
 */
export function wordAddinPortIdentity(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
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

/** Deterministic, distinct ports for one account, most preferred first. */
export function wordAddinPortSequence(identity: string, count = WORD_ADDIN_PORT_ATTEMPTS): number[] {
  const { first, last } = WORD_ADDIN_PORT_RANGE;
  const size = last - first + 1;
  const ports: number[] = [];
  for (let attempt = 0; ports.length < count && attempt < count * 8; attempt += 1) {
    const digest = createHash("sha256").update(`legalwork-office-addin-port\0${identity}\0${attempt}`).digest();
    const port = first + (digest.readUInt32BE(0) % size);
    if (!RESERVED_PORTS.has(port) && !ports.includes(port)) ports.push(port);
  }
  return ports;
}

/** The port a new installation of this account starts with. */
export function preferredWordAddinPort(identity = wordAddinPortIdentity()): number {
  return wordAddinPortSequence(identity, 1)[0]!;
}

/**
 * Ports to try, in order: the port already written into the user's manifests
 * (kept as long as it is free, so existing installs do not move), then the
 * account's own sequence. Port 0 (tests) means "any free port" and is tried
 * alone.
 */
export function wordAddinPortCandidates(current: number | undefined, identity = wordAddinPortIdentity()): number[] {
  if (current === 0) return [0];
  const sequence = wordAddinPortSequence(identity);
  if (!current) return sequence;
  return [current, ...sequence.filter((port) => port !== current)];
}

/**
 * Bind errors that mean "this port cannot be ours, try the next one".
 * EACCES covers Windows excluded port ranges (Hyper-V, WinNAT).
 */
export function isWordAddinPortUnavailable(error: unknown): boolean {
  const code = error && typeof error === "object" && "code" in error ? (error as { code?: unknown }).code : undefined;
  return code === "EADDRINUSE" || code === "EACCES";
}
