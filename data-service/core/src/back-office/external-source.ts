// The firm's server as the caller of another system (runner "firm"; LegalWork docs/back-office.md,
// "Records from other systems"): the connector of kind `http-json` ("LegalWork record source protocol
// v1") over fetchPublicJson, so only public https:// addresses, checked when connecting (DNS too), no
// redirect, 10 s and 2 MB a call. Failures say only why (ExternalProblem): never the key, never the
// source's text. The access key is sent as the bearer token and nowhere else.
import { isIP } from "node:net";
import { z } from "zod";
import { ExternalDetailsSchema, ExternalPageSchema, type BackOfficeExternal, type ExternalConnector, type ExternalProblem } from "../contract/index.ts";
import { fetchPublicJson, isPublicAddress, PublicFetchError } from "../http/public-fetch.ts";
import { allowsExternalCall } from "../host/index.ts";

/** Test seam (as BACKFILL): how a call is made, and how long one refresh request may run. */
export const EXTERNAL = { fetch: fetchPublicJson, ms: 6_000 };
/** As the computer's: at most 1,000 pages of 500 a pass. */
export const EXTERNAL_LIMITS = { pages: 1000, pageSize: 500 };

/** A call to the source that failed; its message is only the reason. */
export class ExternalCallError extends Error {
  constructor(readonly reason: Exclude<ExternalProblem, "removals_held">) {
    super(reason);
    this.name = "ExternalCallError";
  }
}

/** Whether any text in an answer holds the access key: such an answer is not taken. */
const holds = (value: unknown, key: string): boolean => typeof value === "string" ? value.includes(key)
  : Array.isArray(value) ? value.some(item => holds(item, key)) : typeof value === "object" && value !== null && Object.values(value).some(item => holds(item, key));

/**
 * Whether the address itself shows that the firm's server does not call it: not https, user info, a
 * port other than 443, or an IP literal that is not public. What only DNS shows is `unreachable`, so
 * an admin learns nothing of which names exist inside a network.
 */
export function addressRefused(address: string) {
  const url = new URL(address), host = url.hostname.replace(/^\[(.*)\]$/, "$1");
  return url.protocol !== "https:" || Boolean(url.username || url.password) || url.port !== "" || (isIP(host) !== 0 && !isPublicAddress(host));
}

function problemOf(error: unknown): ExternalCallError {
  if (error instanceof ExternalCallError) return error;
  if (!(error instanceof PublicFetchError)) return new ExternalCallError("unreachable");
  if (error.reason === "url") return new ExternalCallError("address");
  if (error.reason === "status" && (error.status === 401 || error.status === 403)) return new ExternalCallError("refused");
  if (error.reason === "too_large" || error.reason === "timeout") return new ExternalCallError(error.reason);
  if (error.reason === "json") return new ExternalCallError("invalid_answer");
  return new ExternalCallError("unreachable");
}

/**
 * `GET {address}/{type}?q=&changedSince=&cursor=&limit=` and `GET {address}/{type}/{id}` (404: they do not
 * have it), as the computer's connector calls them. An id is exactly one part of the path.
 */
export function firmConnector(source: Pick<BackOfficeExternal, "address">, accessKey: string): ExternalConnector {
  const call = async <T>(path: string, query: Record<string, string | undefined>, schema: z.ZodType<T>): Promise<T | null> => {
    if (addressRefused(source.address)) throw new ExternalCallError("address");
    const url = new URL(source.address), expected = url.pathname.replace(/\/+$/, "") + path;
    url.pathname = expected;
    if (url.pathname !== expected) throw new ExternalCallError("invalid_answer");
    for (const [name, value] of Object.entries(query)) if (value !== undefined) url.searchParams.set(name, value);
    // Where it runs decides first: an address the host does not allow is not called.
    if (!(await allowsExternalCall(url))) throw new ExternalCallError("address");
    let answer: unknown;
    try {
      answer = await EXTERNAL.fetch(url, accessKey);
    } catch (error) {
      if (error instanceof PublicFetchError && error.reason === "status" && error.status === 404) return null;
      throw problemOf(error);
    }
    const parsed = schema.safeParse(answer);
    if (!parsed.success || holds(answer, accessKey)) throw new ExternalCallError("invalid_answer");
    return parsed.data;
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

/** What an admin reads when the firm's server could not use the system, by why. */
export function externalProblemText(system: string, reason: ExternalCallError["reason"]) {
  return {
    unreachable: `${system} could not be reached.`,
    refused: `${system} refused the access key.`,
    invalid_answer: `${system} answered in a way LegalWork cannot read.`,
    too_large: `${system} answered with more than LegalWork reads at once.`,
    address: "Your firm's server calls only public https:// addresses on port 443. Check the address.",
    timeout: `${system} did not answer in time.`,
  }[reason];
}
