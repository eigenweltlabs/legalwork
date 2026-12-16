import { z } from "zod";
import { fetchPublicJson, PublicFetchError } from "../../../http/public-fetch.ts";
import { getOrgProviderKey } from "../../../org-policy/service.ts";
import { requireBrowserOrgAdmin, withTenantRequest } from "../../../host/index.ts";

export const dynamic = "force-dynamic";

const RequestSchema = z.object({
  kind: z.enum(["chat", "systemOne"]),
  endpoint: z.url().max(2048),
  apiKey: z.string().trim().min(1).max(64 * 1024).optional(),
  providerId: z.string().min(1).max(64).optional(),
});
// OpenAI's model list, and SystemOne's.
const ChatModelsSchema = z.object({ data: z.array(z.object({ id: z.string().min(1) })) });
const SystemOneModelsSchema = z.object({ models: z.array(z.object({ name: z.string().min(1) })) });

/**
 * Admin-only: the models an endpoint lists, to pick from when adding the
 * firm's own chat or SystemOne provider. Without a key typed in, the saved key
 * of `providerId` is used, and only for the endpoint it was saved with.
 */
async function POSTWithDatabase(req: Request) {
  const caller = await requireBrowserOrgAdmin(req);
  if (caller instanceof Response) return caller;
  const { orgId } = caller;

  const body = RequestSchema.safeParse(await req.json().catch(() => null));
  if (!body.success) return new Response("invalid request", { status: 400 });
  const { kind, endpoint, providerId } = body.data;
  // Chat: <base URL>/models. SystemOne lists its models beside its endpoint.
  const url = new URL(endpoint);
  if (kind === "chat") url.pathname = `${url.pathname.replace(/\/+$/, "")}/models`;
  else if (url.pathname.endsWith("/systemone")) url.pathname = `${url.pathname.slice(0, -"/systemone".length)}/models`;
  else return new Response("a SystemOne endpoint ends with /systemone", { status: 400 });

  const apiKey = body.data.apiKey ?? (providerId ? await getOrgProviderKey(orgId, kind, providerId, endpoint) : undefined);
  let answer: unknown;
  try {
    answer = await fetchPublicJson(url, apiKey);
  } catch (error) {
    if (!(error instanceof PublicFetchError)) throw error;
    if (error.reason === "url") return new Response("use an HTTPS address without credentials or a fragment", { status: 400 });
    if (error.reason === "address") return new Response("the address is not a public host", { status: 400 });
    return new Response(`the provider did not list its models (${error.reason})`, { status: 502 });
  }
  const ids = kind === "chat"
    ? ChatModelsSchema.safeParse(answer).data?.data.map((model) => model.id).sort()
    : SystemOneModelsSchema.safeParse(answer).data?.models.map((model) => model.name);
  if (!ids) return new Response("the provider did not list its models", { status: 502 });
  return Response.json({ models: [...new Set(ids)].slice(0, 1000).map((id) => ({ id, name: id })) });
}

export const POST = withTenantRequest(POSTWithDatabase, "browser");
