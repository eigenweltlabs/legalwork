// The data service's HTTP side: the platform's firm-data routes at the same
// paths, called by LegalWork and, from members' browsers, by the platform's
// pages (CORS for that one origin only). /health answers without a token
// (not /healthz: Cloud Run's front end answers that path itself).

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { pipeline, Readable, Transform } from "node:stream";
import "../host/host";
import { config, VERSION } from "../config";
import { serviceState } from "../eigenwelt/state";
import { log } from "../log";
import { handleUpdater, unsupportedBelow } from "../updates/updater-api";
import { routes, type RouteEntry } from "./routes.generated";

const METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"]);
/** False while it migrates and loads its key: /health says "starting", firm data is not served. */
let started = false;
export function setStarted(): void {
  started = true;
}

export function matchRoute(pathname: string): { route: RouteEntry; params: Record<string, string | string[]> } | null {
  for (const route of routes) {
    const match = route.pattern.exec(pathname);
    if (!match) continue;
    const params: Record<string, string | string[]> = {};
    route.params.forEach((name, index) => {
      const value = match[index + 1];
      if (name.startsWith("...")) {
        if (value !== undefined) params[name.slice(3)] = value.split("/").map(decodeURIComponent);
      } else params[name] = decodeURIComponent(value);
    });
    return { route, params };
  }
  return null;
}

/** Only the platform's pages call from a browser; everything else is LegalWork, which needs no CORS. */
function corsHeaders(origin: string | null): Record<string, string> {
  const allowed = serviceState()?.platformOrigin;
  if (!origin || !allowed || origin !== allowed) return {};
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE",
    "Access-Control-Allow-Headers": "Authorization, Content-Type, If-None-Match, X-LegalWork-Storage-Capabilities",
    "Access-Control-Expose-Headers": "ETag, X-Filename, Retry-After",
    "Access-Control-Max-Age": "600",
    Vary: "Origin",
  };
}

/** One request through the matching firm-data route; web Request in, web Response out. */
export async function handle(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const cors = corsHeaders(request.headers.get("origin"));
  if (url.pathname === "/health") {
    const state = serviceState();
    const status = !started ? "starting" : state?.status ?? "waiting_for_approval";
    return Response.json({ ok: true, version: VERSION, connected: state !== null, status }, { headers: { "Cache-Control": "no-store" } });
  }
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  // The firm's updater, also while nothing is served: an update may be what is needed.
  const updater = await handleUpdater(request, url, started);
  if (updater) return updater;
  const state = serviceState();
  // Until connected, while the firm's data is still being copied, and once disconnected, nothing is served.
  if (url.pathname.startsWith("/api/") && state?.status !== "active") {
    const [code, message] = !state ? ["data_service_not_connected", "This data service is not serving yet."]
      : state.status === "disabled" ? ["data_service_disconnected", "This data service was disconnected from Eigenwelt. A firm admin can connect it again."]
      : ["data_service_moving", "This data service is not serving yet."];
    return Response.json({ code, message }, { status: 503, headers: { ...cors, "Retry-After": "60", "Cache-Control": "no-store" } });
  }
  // Too old for what Eigenwelt and LegalWork expect now: members are told, nothing half-works.
  const outdated = url.pathname.startsWith("/api/") ? unsupportedBelow() : null;
  if (outdated) {
    return Response.json({
      code: "data_service_outdated",
      message: `This data service runs version ${outdated.running}; Eigenwelt supports ${outdated.minimum} or newer. A firm admin updates it on the Data service page.`,
    }, { status: 503, headers: { ...cors, "Retry-After": "300", "Cache-Control": "no-store" } });
  }
  const matched = matchRoute(url.pathname);
  const exported = matched && METHODS.has(request.method) ? matched.route.module[request.method] : undefined;
  const handler = isHandler(exported) ? exported : undefined;
  if (!matched || !handler) return new Response("Not found", { status: 404, headers: cors });
  const response = await handler(request, { params: Promise.resolve(matched.params) });
  if (Object.keys(cors).length === 0) return response;
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(cors)) headers.set(name, value);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

/**
 * The request's URL on this service. "//other/x" is the path "/x" here, as a proxy in
 * front reads it, never another host whose path would slip past the proxy's rules.
 */
export function requestUrl(target: string | undefined, base: string): URL {
  const path = target?.startsWith("/") ? target.replace(/^\/+/, "/") : "/";
  return new URL(path, base);
}

/**
 * No route takes a larger body (the hub's 24 MB, attachments' 25 MB): a body
 * past it is cut off while it streams, Content-Length or not, so a request no
 * route would accept never fills the memory first.
 */
const MAX_REQUEST_BYTES = 64 * 1024 * 1024;

function countedBody(req: IncomingMessage): Readable {
  let received = 0;
  const counted = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      received += chunk.length;
      done(received > MAX_REQUEST_BYTES ? new Error("request body too large") : null, chunk);
    },
  });
  // A body cut off ends the connection too.
  pipeline(req, counted, () => undefined);
  return counted;
}

type Handler = (req: Request, context: { params: Promise<Record<string, string | string[]>> }) => Promise<Response>;

/** A route module's export for a method: the generated routes export only handlers under those names. */
function isHandler(value: unknown): value is Handler {
  return typeof value === "function";
}

function toRequest(req: IncomingMessage): Request {
  const base = config.publicUrl();
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    for (const item of Array.isArray(value) ? value : [value]) headers.append(name, item);
  }
  const hasBody = req.method !== "GET" && req.method !== "HEAD";
  // Node's web streams and fetch's are the same at runtime but typed apart:
  // the only casts in this service bridge the two.
  return new Request(requestUrl(req.url, base), {
    method: req.method,
    headers,
    ...(hasBody ? { body: Readable.toWeb(countedBody(req)) as ReadableStream, duplex: "half" } : {}),
  } as RequestInit);
}

async function send(response: Response, res: ServerResponse): Promise<void> {
  res.statusCode = response.status;
  response.headers.forEach((value, name) => res.setHeader(name, value));
  if (!response.body) { res.end(); return; }
  const body = Readable.fromWeb(response.body as import("node:stream/web").ReadableStream);
  // Long-lived responses (the sync event stream) end when the client goes.
  res.on("close", () => body.destroy());
  body.pipe(res);
}

export function startServer(port = config.port()): Server {
  const server = createServer((req, res) => {
    const started = Date.now();
    if (Number(req.headers["content-length"] ?? 0) > MAX_REQUEST_BYTES) {
      res.writeHead(413, { connection: "close" }).end("Request too large");
      return;
    }
    void (async () => {
      try {
        const response = await handle(toRequest(req));
        await send(response, res);
        if (response.status >= 500) log("data_service_request_failed", { method: req.method, path: req.url?.split("?")[0], status: response.status });
      } catch (error) {
        // Raw errors can carry file names or record content; log their kind only.
        log("data_service_request_error", { method: req.method, path: req.url?.split("?")[0], error: error instanceof Error ? error.name : "Unknown", ms: Date.now() - started });
        if (!res.headersSent) { res.statusCode = 500; res.end("Internal error"); } else res.destroy();
      }
    })();
  });
  // The whole request (headers and body) must arrive within 5 minutes; that
  // bounds slow uploads, not answers: the sync event stream, a GET without a
  // body, still stays open up to 14 minutes.
  server.requestTimeout = 5 * 60_000;
  server.headersTimeout = 60_000;
  server.listen(port);
  return server;
}
