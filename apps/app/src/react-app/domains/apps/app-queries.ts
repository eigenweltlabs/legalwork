import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import type { AppBuild, AppDraft, AppSecretInput, AppSecretList, AppSecretState, AppSummary, FirmApp } from "@legalwork/types/apps";

import { LegalworkServerError, type LegalworkServerClient } from "@/app/lib/legalwork-server";

/** The registered apps of the server at `baseUrl` (GET /apps). */
export function appsQueryKey(baseUrl: string) {
  return ["apps", baseUrl] as const;
}

/** The firm's apps as this computer follows them (GET /apps/firm). */
export function firmAppsQueryKey(baseUrl: string) {
  return ["apps-firm", baseUrl] as const;
}

/** An app's secrets by name (GET /apps/:id/secrets). Re-read when the registry or the firm's hub changes. */
export function appSecretsQueryKey(baseUrl: string, id: string) {
  return ["apps-secrets", baseUrl, id] as const;
}

const NO_APPS: AppSummary[] = [];
const NO_SECRETS: AppSecretState[] = [];
const NO_DRAFTS: AppDraft[] = [];
const NO_BUILDS: AppBuild[] = [];
const NO_FIRM_APPS: FirmApp[] = [];

/** A server from before apps answers 404: it has none. */
function unknownRoute(error: unknown): boolean {
  return error instanceof LegalworkServerError && error.status === 404;
}

/**
 * The registered apps, read again whenever the server says its registry
 * changed (the window's one line to its server marks the "apps" queries
 * stale: kernel/sync-events.ts), and with them the previews: apps and new versions an agent built
 * that the member has not saved yet, and the latest build of each working copy
 * LegalWork watches while an agent changes it. A server that does not know apps
 * yet has none; any other failure also shows as none here (the library reports
 * it through `error`).
 */
export function useApps(client: LegalworkServerClient | null): { apps: AppSummary[]; drafts: AppDraft[]; builds: AppBuild[]; isLoading: boolean; error: unknown } {
  const baseUrl = client?.baseUrl ?? null;
  const query = useQuery({
    queryKey: appsQueryKey(baseUrl ?? ""),
    enabled: client !== null,
    queryFn: async () => {
      if (!client) throw new Error("No LegalWork server");
      try {
        return await client.listAppsAndDrafts();
      } catch (error) {
        if (unknownRoute(error)) return { apps: NO_APPS, drafts: NO_DRAFTS, builds: NO_BUILDS };
        throw error;
      }
    },
  });
  return { apps: query.data?.apps ?? NO_APPS, drafts: query.data?.drafts ?? NO_DRAFTS, builds: query.data?.builds ?? NO_BUILDS, isLoading: client !== null && query.isPending, error: query.error };
}

/** What the firm shares as apps. `available` is false without a firm (or on a server from before apps). */
export function useFirmApps(client: LegalworkServerClient | null): { available: boolean; apps: FirmApp[]; isLoading: boolean } {
  const baseUrl = client?.baseUrl ?? null;
  const query = useQuery({
    queryKey: firmAppsQueryKey(baseUrl ?? ""),
    enabled: client !== null,
    queryFn: async () => {
      if (!client) throw new Error("No LegalWork server");
      try {
        return await client.firmApps();
      } catch (error) {
        if (unknownRoute(error)) return { available: false, apps: NO_FIRM_APPS };
        throw error;
      }
    },
  });
  return { available: query.data?.available ?? false, apps: query.data?.apps ?? NO_FIRM_APPS, isLoading: client !== null && query.isPending };
}

/** Re-read both lists: after a change made here, without waiting for the server's announcement. */
export function refreshApps(queryClient: QueryClient, baseUrl: string): Promise<void> {
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: appsQueryKey(baseUrl) }),
    queryClient.invalidateQueries({ queryKey: firmAppsQueryKey(baseUrl) }),
  ]).then(() => undefined);
}

function requireClient(client: LegalworkServerClient | null): LegalworkServerClient {
  if (!client) throw new Error("No LegalWork server");
  return client;
}

/** What the library does to the registry. Each re-reads the lists when it settles. */
export function useAppMutations(client: LegalworkServerClient | null) {
  const queryClient = useQueryClient();
  const onSettled = () => (client ? refreshApps(queryClient, client.baseUrl) : undefined);
  return {
    remove: useMutation({ mutationFn: (id: string) => requireClient(client).removeApp(id), onSettled }),
    /** A preview becomes the app, or its new version. */
    saveDraft: useMutation({ mutationFn: (id: string) => requireClient(client).saveAppDraft(id), onSettled }),
    discardDraft: useMutation({ mutationFn: (id: string) => requireClient(client).discardAppDraft(id), onSettled }),
    /** A discarded preview comes back from its files in the project; `ok: false` carries why it cannot. */
    showAgain: useMutation({
      mutationFn: (input: { path: string; workspaceId: string; sessionId: string }) => requireClient(client).registerApp(input),
      onSettled,
    }),
    rename: useMutation({ mutationFn: (input: { id: string; name: string }) => requireClient(client).renameApp(input.id, input.name), onSettled }),
    /** Publishes the app, with the values of the secrets named. */
    share: useMutation({ mutationFn: (input: { id: string; secrets: string[] }) => requireClient(client).shareApp(input.id, input.secrets), onSettled }),
    unshare: useMutation({ mutationFn: (id: string) => requireClient(client).unshareApp(id), onSettled }),
    setFirmAppAdded: useMutation({
      mutationFn: (input: { hubId: string; added: boolean }) => requireClient(client).setFirmAppAdded(input.hubId, input.added),
      onSuccess: (list) => { if (client) queryClient.setQueryData(firmAppsQueryKey(client.baseUrl), list); },
      onSettled,
    }),
  };
}

/** The secrets an app uses, by name, whose value it has and where each may go. Never a value. */
export function useAppSecrets(client: LegalworkServerClient | null, id: string | null): { secrets: AppSecretState[]; isLoading: boolean; error: unknown } {
  const query = useQuery({
    queryKey: appSecretsQueryKey(client?.baseUrl ?? "", id ?? ""),
    enabled: client !== null && id !== null,
    queryFn: async () => {
      if (!client || id === null) throw new Error("No LegalWork server");
      return client.appSecrets(id);
    },
  });
  return { secrets: query.data?.secrets ?? NO_SECRETS, isLoading: client !== null && id !== null && query.isPending, error: query.error };
}

/** Adds, changes and removes an app's secrets, and shares them with the firm or takes them back. Each answers with the list as it is now. */
export function useAppSecretMutations(client: LegalworkServerClient | null, id: string) {
  const queryClient = useQueryClient();
  const onSuccess = (list: AppSecretList) => { if (client) queryClient.setQueryData(appSecretsQueryKey(client.baseUrl, id), list); };
  // What the firm gets changed with it: the app's publication says so.
  const onSettled = () => (client ? refreshApps(queryClient, client.baseUrl) : undefined);
  return {
    set: useMutation({ mutationFn: (input: { name: string } & AppSecretInput) => requireClient(client).setAppSecret(id, input.name, { value: input.value, hosts: input.hosts }), onSuccess, onSettled }),
    remove: useMutation({ mutationFn: (name: string) => requireClient(client).removeAppSecret(id, name), onSuccess, onSettled }),
    share: useMutation({ mutationFn: (input: { name: string; shared: boolean }) => requireClient(client).shareAppSecret(id, input.name, input.shared), onSuccess, onSettled }),
  };
}
