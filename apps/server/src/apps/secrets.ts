import { STATUS_CODES } from "node:http";
import type { z } from "zod";

import { prepareOutboundRequest, type OutboundRequest, type OutboundResponse } from "../agent-sandbox/network.js";
import { ApiError } from "../errors.js";
import type { ServerConfig } from "../types.js";
import { appRefused } from "./access.js";
import { firmSharedSecrets } from "./firm.js";
import { appRegistry } from "./registry.js";
import { appSecretNames, type AppBridgeParams, type AppSecretDeclaration, type AppSecretState } from "./schema.js";
import { appSecretStore } from "./secret-store.js";

/**
 * An app uses its secrets without ever holding them. The app (and the agent
 * that writes it) names a secret in a request as `{{secrets.NAME}}`; this
 * server puts the value in when it sends the request, only to an address the
 * member approved for it, and takes the value out of the answer. So no value
 * reaches the app's frame, its console, its files, the bridge's activity the
 * assistant reads, a tool result or a log.
 *
 * Whose value: on an app the firm published, the publisher's, where they
 * shared it with the firm; otherwise the member's own, entered here.
 */

export type ResolvedSecret = { value: string; hosts: string[]; source: "own" | "firm" };

/** What every version of the app registered here declares: the saved one and its preview. */
async function declared(config: ServerConfig, id: string): Promise<AppSecretDeclaration[]> {
  const registry = appRegistry(config);
  const versions = [await registry.getApp(id), await registry.getDraft(id)].flatMap((app) => (app ? app.secrets : []));
  const seen = new Set<string>();
  return versions.filter((secret) => !seen.has(secret.name) && Boolean(seen.add(secret.name)));
}

/** The values the app can use now, by name: the firm's shared ones first, then the member's own. */
export async function resolveAppSecrets(config: ServerConfig, id: string, names: readonly string[]): Promise<Map<string, ResolvedSecret>> {
  const app = await appRegistry(config).getApp(id);
  const firm = app?.origin === "firm" ? await firmSharedSecrets(config, app) : {};
  const own = await appSecretStore(config).own(id);
  const resolved = new Map<string, ResolvedSecret>();
  for (const name of names) {
    const shared = firm[name];
    const mine = own[name];
    if (shared) resolved.set(name, { ...shared, source: "firm" });
    else if (mine) resolved.set(name, { value: mine.value, hosts: mine.hosts, source: "own" });
  }
  return resolved;
}

/** The app's secrets as the App library shows them: names, where they go, whose value. Never a value. */
export async function listAppSecrets(config: ServerConfig, id: string): Promise<AppSecretState[]> {
  const secrets = await declared(config, id);
  const app = await appRegistry(config).getApp(id);
  const resolved = await resolveAppSecrets(config, id, secrets.map((secret) => secret.name));
  return secrets.map((secret) => {
    const value = resolved.get(secret.name);
    return {
      name: secret.name, description: secret.description, hosts: secret.hosts,
      source: value?.source ?? null, approved: value?.hosts ?? null,
      shared: app?.origin === "local" && Boolean(app.hub?.secrets.includes(secret.name)),
    };
  });
}

/** The secret the member names, as the app's app.json declares it; refused when no version of the app declares it. */
export async function declaredSecret(config: ServerConfig, id: string, name: string): Promise<AppSecretDeclaration> {
  const secret = (await declared(config, id)).find((each) => each.name === name);
  if (!secret) throw new ApiError(404, "app_secret_unknown", `The app does not use a secret called ${name}.`);
  return secret;
}

export type AppWebInput = z.output<(typeof AppBridgeParams)["web.fetch"]>;

const PLACEHOLDERS = /\{\{secrets\.([A-Za-z0-9_]+)\}\}/g;

/**
 * The request as it is sent: every secret it names put in, checked against
 * what the app declares and what the member approved. `secrets` holds the
 * values the app can use now, of every secret it declares.
 */
export function appWebRequest(appId: string, input: AppWebInput, declaredNames: ReadonlySet<string>, secrets: ReadonlyMap<string, ResolvedSecret>): OutboundRequest {
  for (const name of Object.keys(input.headers)) {
    if (appSecretNames(name).length) throw new ApiError(400, "app_web_request", "A secret goes into a header's value, never into its name.");
  }
  const names = appSecretNames([input.url, ...Object.values(input.headers), input.body ?? ""].join("\n"));
  for (const name of names) {
    if (!declaredNames.has(name)) throw appRefused(`The app "${appId}" uses the secret ${name}, which its app.json does not declare. Declare it under secrets, with the host names it is sent to, and register the app again.`);
  }
  for (const name of names) {
    if (!secrets.has(name)) throw new ApiError(409, "app_secret_missing", `${name} has not been entered yet. Add it on the app's page in the App library.`, { name });
  }
  const fill = (text: string, encode: (value: string) => string) =>
    text.replace(PLACEHOLDERS, (_match, name: string) => encode(secrets.get(name)?.value ?? ""));

  let template: URL;
  let url: URL;
  try {
    template = new URL(input.url.replace(PLACEHOLDERS, ""));
    url = new URL(fill(input.url, encodeURIComponent));
  } catch {
    throw new ApiError(400, "app_web_request", `${input.url} is not a web address.`);
  }
  if (url.protocol !== "https:" || url.username || url.password || (url.port && url.port !== "443") || url.hostname !== template.hostname)
    throw new ApiError(400, "app_web_request", "An app's request goes to an https:// address on the standard port, with no secret in the host name and no sign-in in the address.");
  const host = url.hostname;
  const used = names.flatMap((name) => { const secret = secrets.get(name); return secret ? [{ name, secret }] : []; });
  if (used.length) {
    const refused = used.filter(({ secret }) => !secret.hosts.includes(host));
    if (refused.length) throw appRefused(`${refused.map(({ name, secret }) => `${name} may be sent only to ${secret.hosts.join(", ")}`).join("; ")}, not to ${host}. The member approves addresses on the app's page in the App library.`);
  } else {
    // Naming no secret, a request may still go only where the member approved one of the app's secrets.
    const approved = [...new Set([...secrets.values()].flatMap((secret) => secret.hosts))];
    if (!approved.includes(host)) throw appRefused(approved.length
      ? `The app may send requests only to ${approved.join(", ")}, where the member approved one of its secrets, not to ${host}.`
      : "The app may send requests only to addresses the member approved for one of its secrets, and none is entered yet.");
  }
  try {
    return prepareOutboundRequest({
      url: url.href, method: input.method,
      headers: Object.fromEntries(Object.entries(input.headers).map(([name, value]) => [name, fill(value, (secret) => secret)])),
      bodyBase64: Buffer.from(fill(input.body ?? "", (secret) => secret), "utf8").toString("base64"),
    });
  } catch (error) {
    // The sandbox's own words name no value: header names, sizes, methods.
    throw new ApiError(400, "app_web_request", error instanceof Error ? error.message.replace(/sandbox /gi, "") : "The request is not one LegalWork sends.");
  }
}

const REDACTED = "[secret]";

/** The answer as the app gets it: text, and no value of a secret in it, however the service echoed it. */
export function redactedAnswer(response: OutboundResponse, values: readonly string[]): { status: number; statusText: string; headers: Record<string, string>; body: string } {
  const forms = [...new Set(values.flatMap((value) => [value, encodeURIComponent(value), Buffer.from(value, "utf8").toString("base64")]))]
    .filter((form) => form.length > 0)
    .sort((left, right) => right.length - left.length);
  const redact = (text: string) => forms.reduce((result, form) => result.split(form).join(REDACTED), text);
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(response.headers)) if (name !== "set-cookie") headers[name] = redact(value);
  return { status: response.status, statusText: STATUS_CODES[response.status] ?? "", headers, body: redact(Buffer.from(response.bodyBase64, "base64").toString("utf8")) };
}


/** Every secret the app declares, by name, for appWebRequest. */
export async function appWebSecrets(config: ServerConfig, id: string): Promise<{ declaredNames: Set<string>; secrets: Map<string, ResolvedSecret> }> {
  const names = (await declared(config, id)).map((secret) => secret.name);
  return { declaredNames: new Set(names), secrets: await resolveAppSecrets(config, id, names) };
}
