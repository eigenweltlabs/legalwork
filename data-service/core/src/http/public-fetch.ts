// Fetching an address an admin typed (a firm provider's model list) from our
// servers: HTTPS to public hosts only. Every address a name resolves to is
// checked when connecting, so DNS cannot point it inside our network
// afterwards. No redirects, at most 10 seconds and 2 MB.
import { lookup, type LookupAddress, type LookupOptions } from "node:dns";
import { request } from "node:https";
import { BlockList, isIP } from "node:net";

const TIMEOUT_MS = 10_000;
const MAX_BYTES = 2 * 1024 * 1024;

export class PublicFetchError extends Error {
  constructor(
    /** `url` and `address`: not fetched at all; the others: how the host answered, or did not. */
    public readonly reason: "url" | "address" | "redirect" | "status" | "too_large" | "timeout" | "network" | "json",
    /** For `status`: the host's. */
    public readonly status?: number,
  ) {
    super(reason);
    this.name = "PublicFetchError";
  }
}

// Unspecified, private, CGNAT, loopback, link-local (cloud metadata at
// 169.254.169.254), IETF protocol assignments, benchmarking (often used
// inside networks), the former 6to4 relay anycast, multicast and reserved.
const BLOCKED_IPV4: [string, number][] = [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 4], ["240.0.0.0", 4],
];
// Unique-local, link-local, the former site-local, multicast, and the tunnels and translators that reach
// any IPv4 address (a private one too): 6to4, Teredo and NAT64 for local use.
const BLOCKED_IPV6: [string, number][] = [["fc00::", 7], ["fe80::", 10], ["fec0::", 10], ["ff00::", 8], ["2002::", 16], ["2001::", 32], ["64:ff9b:1::", 48]];
const BLOCKED = new BlockList();
for (const [network, prefix] of BLOCKED_IPV4) BLOCKED.addSubnet(network, prefix, "ipv4");
for (const [network, prefix] of BLOCKED_IPV6) BLOCKED.addSubnet(network, prefix, "ipv6");
/** The first six groups of IPv6 addresses that reach an IPv4 one: IPv4-mapped, IPv4-translated, IPv4-compatible (also `::` and `::1`), NAT64. */
const IPV4_PREFIXES = new Set(["0:0:0:0:0:ffff", "0:0:0:0:ffff:0", "0:0:0:0:0:0", "64:ff9b:0:0:0:0"]);

/** The eight groups of an IPv6 address; none for one with a zone, or no IPv6 address. */
function ipv6Groups(address: string): number[] | null {
  if (isIP(address) !== 6 || address.includes("%")) return null;
  // The URL parser writes it canonically, with an IPv4 tail as two groups.
  const [head, tail] = new URL(`http://[${address}]`).hostname.slice(1, -1).split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const zeros = tail === undefined ? [] : Array.from({ length: 8 - left.length - right.length }, () => "0");
  return [...left, ...zeros, ...right].map((group) => parseInt(group, 16));
}

/** Whether our servers may connect to an IP address: none inside a network, in any IPv6 form either. */
export function isPublicAddress(address: string): boolean {
  if (isIP(address) === 4) return !BLOCKED.check(address, "ipv4");
  const groups = ipv6Groups(address);
  if (!groups) return false;
  const [g, h] = groups.slice(6);
  if (IPV4_PREFIXES.has(groups.slice(0, 6).map((group) => group.toString(16)).join(":")))
    return isPublicAddress(`${g >> 8}.${g & 0xff}.${h >> 8}.${h & 0xff}`);
  return !BLOCKED.check(address, "ipv6");
}

/** DNS for every connection: refused unless each address the name has is public. */
function lookupPublic(
  hostname: string,
  options: LookupOptions,
  callback: (error: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void,
) {
  lookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error, "");
    if (addresses.length === 0 || !addresses.every((each) => isPublicAddress(each.address)))
      return callback(new PublicFetchError("address"), "");
    if (options.all) callback(null, addresses);
    else callback(null, addresses[0].address, addresses[0].family);
  });
}

/** GET the JSON a public HTTPS URL answers, sending `bearer` as the key when there is one. */
export function fetchPublicJson(url: URL, bearer?: string): Promise<unknown> {
  if (url.protocol !== "https:" || url.username || url.password || url.hash) return Promise.reject(new PublicFetchError("url"));
  // Node connects to an IP address without asking DNS: check it here.
  const host = url.hostname.replace(/^\[(.*)\]$/, "$1");
  if (isIP(host) && !isPublicAddress(host)) return Promise.reject(new PublicFetchError("address"));
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host,
        port: url.port || 443,
        path: `${url.pathname}${url.search}`,
        method: "GET",
        headers: { Accept: "application/json", ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) },
        lookup: lookupPublic,
        // A connection of its own, never one opened without these checks.
        agent: false,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) return req.destroy(new PublicFetchError("redirect"));
        if (status < 200 || status >= 300) return req.destroy(new PublicFetchError("status", status));
        if (Number(res.headers["content-length"]) > MAX_BYTES) return req.destroy(new PublicFetchError("too_large"));
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_BYTES) req.destroy(new PublicFetchError("too_large"));
          else chunks.push(chunk);
        });
        res.on("end", () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
          } catch {
            reject(new PublicFetchError("json"));
          }
        });
      },
    );
    const timer = setTimeout(() => req.destroy(new PublicFetchError("timeout")), TIMEOUT_MS);
    req.on("close", () => clearTimeout(timer));
    req.on("error", (error) => reject(error instanceof PublicFetchError ? error : new PublicFetchError("network")));
    req.end();
  });
}
