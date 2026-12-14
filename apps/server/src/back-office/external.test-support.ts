// Fakes for records from another system (external.ts): a source speaking the LegalWork record source protocol v1
// on a loopback port the system chooses, and a firm speaking section C3 in memory. Made-up data only.
import { ApiError } from "../errors.js";
import type { FirmCall } from "./external.js";
import type { ExternalItem } from "./schema.js";

type Stored = ExternalItem & { changedAt: string };
/** What the fake source does instead of answering. */
export type SourceMode = "normal" | "invalid" | "large" | "slow" | "redirect" | "error";

export function fakeSource(accessKey: string, pageSize = 2) {
  const records: Record<"matters" | "clients", Stored[]> = { matters: [], clients: [] };
  const details = new Map<string, { details: { label: string; value: string }[]; url?: string }>();
  // `firm`: the call came from the firm's server (relayed by the data service's integration test), not a computer.
  const state = { mode: "normal" as SourceMode, calls: [] as { path: string; query: Record<string, string>; authorized: boolean; firm: boolean }[] };
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(request) {
    const url = new URL(request.url), [, , type, id] = url.pathname.split("/");
    const authorized = request.headers.get("authorization") === `Bearer ${accessKey}`;
    state.calls.push({ path: url.pathname, query: Object.fromEntries(url.searchParams), authorized, firm: request.headers.get("x-firm-relay") === "1" });
    if (!authorized) return Response.json({ error: "no" }, { status: 401 });
    if (state.mode === "invalid") return Response.json({ items: "none" });
    if (state.mode === "large") return new Response("x".repeat(3 * 1024 * 1024));
    if (state.mode === "redirect") return new Response(null, { status: 302, headers: { location: "https://elsewhere.example.test/v1" } });
    if (state.mode === "error") return new Response(null, { status: 500 });
    if (state.mode === "slow") await new Promise(resolve => setTimeout(resolve, 300));
    if (type !== "matters" && type !== "clients") return new Response(null, { status: 404 });
    const strip = ({ changedAt: _changedAt, ...item }: Stored): ExternalItem => item;
    if (id) {
      const item = records[type].find(entry => entry.id === decodeURIComponent(id));
      return item ? Response.json({ item: strip(item), ...details.get(item.id) ?? { details: [] } }) : new Response(null, { status: 404 });
    }
    const since = url.searchParams.get("changedSince"), start = Number(url.searchParams.get("cursor") ?? 0);
    const listed = records[type].filter(item => !since || item.changedAt >= since);
    const size = Math.min(pageSize, Number(url.searchParams.get("limit")));
    return Response.json({ items: listed.slice(start, start + size).map(strip), nextCursor: start + size < listed.length ? String(start + size) : null });
  } });
  return {
    address: `http://127.0.0.1:${server.port}/v1`, state, records, details,
    put(type: "matters" | "clients", item: ExternalItem, changedAt: string) {
      records[type] = [...records[type].filter(entry => entry.id !== item.id), { ...item, changedAt }];
    },
    stop: () => server.stop(true),
  };
}

/** A firm's C3 routes in memory: what the computer sent (`sent`) and what it answers. */
export function fakeFirm() {
  const sent: { method: string; path: string; body: unknown }[] = [];
  const uploads: { pass: string; items: ExternalItem[]; done: boolean }[] = [];
  const problems: { pass: string; problem: string }[] = [], removals: unknown[] = [];
  const state = { lease: null as string | null, refreshes: 2, revision: 1, details: null as unknown, detailsStatus: 200, missing: false,
    start: { full: true, changedSince: null as string | null }, removalsChanged: false, due: true, archived: null as number | null,
    refreshPass: null as string | null, passesStarted: [] as string[], listed: [] as { key: string; objectId: string; runner: string; problem?: { reason: string; at: string } }[],
    runners: ["computer", "firm"] as string[] | undefined };
  const source = (key: string, objectId: string) => ({ key, objectId, system: "Kanzleisystem", runner: "computer", keySaved: false, lastUpdatedAt: null, lastFullAt: null, count: 0,
    problem: null, heldRemovals: null, passActive: Boolean(state.lease || state.refreshPass) });
  const call: FirmCall = async (method, path, body) => {
    sent.push({ method, path, body });
    const input = typeof body === "object" && body !== null ? Object.fromEntries(Object.entries(body)) : {};
    if (state.missing) throw new ApiError(404, "intake_not_found", "Not found.");
    if (method === "GET" && path === "/api/back-office/external")
      return { sources: state.listed.map(item => ({ ...source(item.key, item.objectId), runner: item.runner, problem: item.problem ?? null })),
        ...(state.runners ? { runners: state.runners } : {}) };
    if (method === "POST" && path === "/api/back-office/external/pass") {
      if (input.start) {
        if (state.lease || !state.due) return { pass: null };
        state.lease = crypto.randomUUID();
        return { pass: state.lease, ...state.start };
      }
      if (input.pass !== state.lease) throw new ApiError(409, "intake_conflict", "Another computer is updating these records.");
      if (typeof input.problem === "string") {
        problems.push({ pass: String(input.pass), problem: input.problem });
        state.lease = null;
        return {};
      }
      if ("confirmRemovals" in input) throw new ApiError(400, "invalid_request", "Invalid request.");
      const items = Array.isArray(input.items) ? input.items : [];
      uploads.push({ pass: String(input.pass), items, done: input.done === true });
      if (input.done) state.lease = null;
      return { written: items.length, unchanged: 0, archived: 0, restored: 0, refused: [], heldRemovals: null };
    }
    if (method === "POST" && path === "/api/back-office/external/removals") {
      removals.push(input);
      if (state.removalsChanged) throw new ApiError(409, "conflict", "The records to remove changed. Look again.");
      return { archived: state.archived ?? Number(input.heldRemovals), source: source(String(input.key), String(input.objectId)) };
    }
    if (method === "POST" && path === "/api/back-office/external/refresh") {
      // The firm's server's pass: started by a refresh when due, continued by the next while it says more.
      if (!state.due && !state.refreshPass) return { more: false, written: 0, archived: 0, restored: 0, source: { ...source(String(input.key), String(input.objectId)), runner: "firm" } };
      if (!state.refreshPass) state.passesStarted.push(state.refreshPass = crypto.randomUUID());
      const more = --state.refreshes > 0;
      if (!more) state.refreshPass = null;
      return { more, source: { ...source(String(input.key), String(input.objectId)), runner: "firm" } };
    }
    if (method === "GET" && path.startsWith("/api/back-office/external/records/")) {
      if (state.detailsStatus === 200) return state.details;
      throw new ApiError(state.detailsStatus, "external_unreachable", "No.", { reason: "unreachable" });
    }
    // A host that keeps the firm's server from calling other systems refuses runner firm, as eigenwelt-intake.ts passes it on.
    const off = "Your firm's server does not call other systems. Choose the computers in your office.";
    if (method === "PUT" && path === "/api/back-office/external" && !state.runners?.includes("firm") && JSON.stringify(input.external ?? null).includes('"runner":"firm"'))
      throw new ApiError(409, "firm_runner_off", off, { code: "firm_runner_off", message: off });
    if (method === "PUT" && path === "/api/back-office/external") return { model: { revision: ++state.revision }, source: null };
    throw new ApiError(404, "intake_not_found", "Not found.");
  };
  return { call, sent, uploads, problems, removals, state };
}
