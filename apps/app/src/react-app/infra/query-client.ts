import { QueryClient } from "@tanstack/react-query";

type QueryClientGlobal = typeof globalThis & {
  __owReactQueryClient?: QueryClient;
};

// Configured once per client and module load (a dev hot update loads the
// module again and repairs the shared client once). This runs on every cache
// write; repeating the defaults and the full-cache scan below per call cost
// streaming chats a whole-cache pass per token batch.
const configured = new WeakSet<QueryClient>();

export function getReactQueryClient(): QueryClient {
  const target = globalThis as QueryClientGlobal;
  const existing = target.__owReactQueryClient;
  if (existing && configured.has(existing)) return existing;
  const queryClient = existing ?? new QueryClient();
  configured.add(queryClient);

  for (const queryKey of [
    ["react-session-transcript"],
    ["react-session-status"],
  ] as const) {
    queryClient.setQueryDefaults(queryKey, { gcTime: 15_000 });
  }

  // Plans, pending permissions and questions are written with setQueryData only and
  // observed through a raw cache subscription, so the query has zero
  // observers and TanStack GC removes it ~15s after creation. That made the
  // permission dialog auto-dismiss with no resolution while the tool call
  // stayed "running" forever (#1916). They are cleared explicitly by
  // reply events, authoritative snapshots, and session deletion,
  // never by GC.
  for (const queryKey of [
    ["react-session-todos"],
    ["react-session-permissions"],
    ["react-session-questions"],
    ["react-interaction-sessions"],
  ] as const) {
    queryClient.setQueryDefaults(queryKey, { gcTime: Infinity });
  }
  // Also repair plans created before a dev hot update; preserve the shared
  // cache/client and all user state rather than waiting for an app restart.
  for (const query of queryClient.getQueryCache().findAll({ queryKey: ["react-session-todos"] })) {
    if (query.gcTime !== Infinity) {
      // setOptions changes the deadline but does not clear an already scheduled
      // GC timer. These setQueryData-only entries have no fetch to interrupt.
      query.destroy();
      query.setOptions({ ...query.options, gcTime: Infinity });
    }
  }

  target.__owReactQueryClient = queryClient;
  return target.__owReactQueryClient;
}
