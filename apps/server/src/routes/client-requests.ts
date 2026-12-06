import { firmMcpConnection } from "../firm-client-mcp.js";
import { tokensMatch } from "../utils.js";
import type { ServerConfig } from "../types.js";
import { z } from "zod";
import {
  legacyClientRequestsPage,
  clientRequestsPage,
  requestAssignmentsPage,
  clientRequestDetail,
  requestAttachment,
  requestStatus,
  requestReply,
} from "@legalwork/types/client-requests";
import { readEigenweltConnection } from "../eigenwelt-connection-store.js";
import { eigenweltConnectionPlatformUrl } from "../eigenwelt-endpoints.js";
import { ensureFreshPlatformToken } from "../eigenwelt-refresh.js";
import { ApiError } from "../errors.js";
import { addRoute, type Route } from "./registry.js";

const access = z.object({
  origin: z.url().refine((value) => {
    const url = new URL(value);
    return (
      value === url.origin &&
      (url.protocol === "https:" ||
        (url.protocol === "http:" &&
          ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
    );
  }),
  token: z.string().min(1),
});
const filters = z.object({
  allServers: z.literal("1").optional(),
  assigned: z.enum(["all","me"]).optional(),
  clientFilter:z.string().max(160).optional(),
  serverFilter: z.string().max(256).optional(),
  server: z.string().min(1).max(80).optional(),
  cursor: z.string().max(2048).optional(),
  search: z.string().max(256).optional(),
  sort: z.enum(["subject", "createdAt", "status"]).optional(),
  direction: z.enum(["asc", "desc"]).optional(),
});

async function readJson(
  url: URL,
  token: string,
  method: "POST" | "GET" | "PATCH",
  signal: AbortSignal,
  body?: unknown,
): Promise<unknown> {
  const response = await fetch(url, {
    method,
    headers: {
      authorization: "Bearer " + token,
      ...(body !== undefined && { "content-type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
    redirect: "error",
  });
  if (!response.ok) {
    await response.body?.cancel();
    if (response.status === 401 || response.status === 403) {
      throw new ApiError(
        response.status,
        "client_mcp_access_denied",
        "Client MCP is unavailable for this firm account.",
      );
    }
    throw new ApiError(
      response.status,
      "client_mcp_unavailable",
      "Could not reach the firm’s client MCP service.",
    );
  }
  return response.json();
}

async function desktopAccess(
  config: ServerConfig,
  request: Request,
  mode: "inbox" | "tools" | "request",
  signal: AbortSignal,
) {
  const connection = await readEigenweltConnection(config);
  const account = connection.account;
  if (!account || !connection.platformToken) {
    throw new ApiError(
      403,
      "requests_account_changed",
      "Sign in to your firm to access Client MCP.",
    );
  }
  if (mode === "tools") {
    const current = firmMcpConnection(config, connection);
    const supplied = request.headers
      .get("authorization")
      ?.match(/^Bearer (\S+)$/i)?.[1];
    if (!current || !supplied || !tokensMatch(supplied, current.token)) {
      throw new ApiError(
        403,
        "client_mcp_denied",
        "This connection is unavailable.",
      );
    }
  } else {
    const expected = new URL(request.url).searchParams;
    if (
      expected.get("org") !== account.orgId ||
      expected.get("user") !== account.userId
    )
      throw new ApiError(
        403,
        "requests_account_changed",
        "Sign in to your firm to view requests.",
      );
  }
  const platformToken = await ensureFreshPlatformToken(config);
  const refreshed = await readEigenweltConnection(config);
  if (
    !platformToken ||
    refreshed.platformToken !== platformToken ||
    refreshed.account?.orgId !== account.orgId ||
    refreshed.account.userId !== account.userId ||
    refreshed.platformURL !== connection.platformURL
  ) {
    throw new ApiError(
      403,
      "requests_account_changed",
      "Sign in to your firm to access Client MCP.",
    );
  }
  const platform = new URL(
    "/api/desktop/client-mcp/access",
    eigenweltConnectionPlatformUrl(connection),
  );
  platform.searchParams.set("access", mode === "request" ? "tools" : mode);
  return access.parse(await readJson(platform, platformToken, "POST", signal));
}

export function registerClientRequests(
  routes: Route[],
  readJsonBodyLimited: (
    req: Request,
    max: number,
  ) => Promise<Record<string, unknown>>,
) {
  // A remote workspace's token cannot use this device's firm identity.
  addRoute(
    routes,
    "GET",
    "/client-requests",
    "host-token",
    async ({ config, request, url }) => {
      const query = filters.safeParse(Object.fromEntries(url.searchParams));
      if (!query.success)
        throw new ApiError(
          400,
          "invalid_requests_filter",
          "Invalid request list filters.",
        );
      const signal = AbortSignal.any([
        request.signal,
        AbortSignal.timeout(20_000),
      ]);
      const grant = await desktopAccess(config, request, "inbox", signal);
      const inbox = new URL("/api/v1/desktop/requests", grant.origin);
      for (const [key, value] of Object.entries(query.data))
        inbox.searchParams.set(key, value);
      const page = (
        query.data.allServers ? clientRequestsPage : legacyClientRequestsPage
      ).parse(await readJson(inbox, grant.token, "GET", signal));
      return Response.json(
        { ...page, origin: grant.origin },
        { headers: { "cache-control": "no-store" } },
      );
    },
  );

  addRoute(routes,"GET","/client-request-assignments","host-token",async ({config,request,url}) => {
    const signal = AbortSignal.any([request.signal,AbortSignal.timeout(20_000)]);
    const grant = await desktopAccess(config,request,"inbox",signal);
    const target = new URL("/api/v1/desktop/request-assignments",grant.origin);
    const after = url.searchParams.get("after");
    if (after !== null) target.searchParams.set("after",after);
    return Response.json(requestAssignmentsPage.parse(await readJson(target,grant.token,"GET",signal)),{headers:{"cache-control":"no-store"}});
  });

  const detailPath = "/client-requests/:server/:id";
  const detailParams = z.object({
    server: z.string().regex(/^[a-z0-9][a-z0-9-]{0,79}$/),
    id: z.uuid(),
    file: z.uuid().optional(),
  });
  for (const [method, suffix] of [
    ["GET", ""],
    ["PATCH", ""],
    ["POST", "/replies"],
    ["GET", "/files/:file"],
  ] as const) {
    addRoute(
      routes,
      method,
      detailPath + suffix,
      "host-token",
      async ({ config, request, params, url }) => {
        const match = detailParams.safeParse(params);
        if (!match.success)
          throw new ApiError(
            400,
            "invalid_request_id",
            "Invalid request address.",
          );
        const { server, id, file } = match.data;
        const signal = AbortSignal.any([
          request.signal,
          AbortSignal.timeout(25_000),
        ]);
        const grant = await desktopAccess(config, request, "request", signal);
        const path =
          "/api/v1/desktop/requests/" + encodeURIComponent(server) + "/" + id;
        const upstream = new URL(
          path + (file ? "/files/" + file : suffix),
          grant.origin,
        );
        for (const key of ["messagesCursor", "filesCursor"]) {
          const value = url.searchParams.get(key);
          if (value) upstream.searchParams.set(key, value);
        }
        const schema =
          method === "POST"
            ? requestReply
            : z.union([
                z.strictObject({ status: requestStatus }),
                z.strictObject({ assignee: z.string().min(1).max(160).nullable() }),
              ]);
        const body =
          method === "GET"
            ? undefined
            : schema.safeParse(await readJsonBodyLimited(request, 128 * 1024));
        if (body && !body.success)
          throw new ApiError(
            400,
            "invalid_request_update",
            "Invalid request update.",
          );
        const result = await readJson(
          upstream,
          grant.token,
          method,
          signal,
          body?.data,
        );
        const data =
          method === "GET"
            ? file
              ? requestAttachment.parse(result)
              : clientRequestDetail.parse(result)
            : { ok: true };
        return Response.json(data, {
          headers: { "cache-control": "no-store" },
        });
      },
    );
  }

  // Streamable HTTP uses POST for calls, discovery and notifications. The upstream
  // is stateless and has no independent event stream to resume.
  addRoute(
    routes,
    "GET",
    "/firm-client-mcp",
    "none",
    async () => new Response(null, { status: 405, headers: { allow: "POST" } }),
  );
  addRoute(
    routes,
    "POST",
    "/firm-client-mcp",
    "none",
    async ({ config, request }) => {
      const signal = AbortSignal.any([
        request.signal,
        AbortSignal.timeout(120_000),
      ]);
      const grant = await desktopAccess(config, request, "tools", signal);
      const headers = new Headers({
        authorization: "Bearer " + grant.token,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      });
      for (const [name, value] of request.headers)
        if (name.startsWith("mcp-")) headers.set(name, value);
      const body = await readJsonBodyLimited(request, 70 * 1024 * 1024);
      const upstream = await fetch(
        new URL("/api/v1/desktop/mcp", grant.origin),
        {
          method: "POST",
          headers,
          body: JSON.stringify(body),
          signal,
          redirect: "error",
        },
      );
      const output = new Headers({ "cache-control": "no-store" });
      for (const [name, value] of upstream.headers)
        if (name === "content-type" || name.startsWith("mcp-"))
          output.set(name, value);
      return new Response(upstream.body, {
        status: upstream.status,
        headers: output,
      });
    },
  );
}
