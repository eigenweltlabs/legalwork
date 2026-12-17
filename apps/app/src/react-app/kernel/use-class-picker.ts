import { useEffect, useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import type { EigenweltEntitlementsView, LegalworkServerClient } from "@/app/lib/legalwork-server";
import type { ModelRef, ProviderListView } from "@/app/types";
import { modelDisplayName } from "@/app/utils/models";
import { getConnectedProviderItems } from "../infra/provider-list-query";
import { startupModelRoutingKey } from "../domains/connections/eigenwelt-entitlements";
import type { ModelSelection } from "./model-preferences";
import { initialChoice, resolvePicker, sameModel, stops, type Choice, type Candidate } from "./model-routing";

type Preferences = {
  chats: Record<string, Choice>;
};
const usePreferences = create(persist<Preferences>(() => ({ chats: {} }), {
  name: "legalwork.model-classes.v1",
  // Drop legacy per-user slider defaults on the next write.
  partialize: ({ chats }) => ({ chats }),
}));

function ref({ providerID, modelID }: ModelRef) { return { providerID, modelID }; }

export type ModelPickerStartup = { position?: number; retry?: () => void };
type CatalogQuery<T> = { data: T | undefined; isError: boolean; refetch: () => void };

export function useClassPicker({ client, account, providers, scope, previous, inherit = false, assistant = false }: {
  client: LegalworkServerClient | null;
  account: CatalogQuery<EigenweltEntitlementsView>;
  providers: CatalogQuery<ProviderListView>;
  scope: string | null;
  previous: ModelSelection;
  inherit?: boolean;
  assistant?: boolean;
}) {
  // Keep the disk snapshot separate from live entitlements. In particular it
  // must never grant access to other features or override a fresh empty list.
  const cached = useQuery({
    queryKey: [...startupModelRoutingKey, client?.baseUrl, client?.credentialScope],
    enabled: Boolean(scope && client && !account.data),
    queryFn: () => client?.eigenweltCachedModelRouting() ?? null,
    networkMode: "always", staleTime: Infinity, gcTime: 0, retry: false,
  });
  const view = scope ? account.data ?? cached.data : undefined;
  const identity = JSON.stringify([view?.platformURL, view?.account?.orgId, view?.account?.userId]);
  const key = JSON.stringify([identity, scope]);
  const home = scope?.startsWith("home:");
  const initialKey = home ? JSON.stringify([identity, scope, "initial"]) : key;
  // Only an explicit pick changes what the next chat starts with. Keep the
  // previous Home migration as a fallback for people upgrading with a saved choice.
  const nextKey = JSON.stringify([identity, "next", assistant ? "assistant" : "chat"]);
  const saved = usePreferences(s => s.chats[key] ?? s.chats[initialKey]);
  const recent = usePreferences(s => home || (inherit && !saved) ? s.chats[nextKey] : undefined);
  const preferred = recent ?? saved;
  const options = useMemo(() => {
    const models: Candidate[] = [];
    if (!view?.modelRouting || !Object.keys(view.modelRouting).length) return models;
    for (const provider of getConnectedProviderItems(providers.data)) {
      for (const [id, model] of Object.entries(provider.models)) {
        const routing = provider.id === "eigenwelt" ? view.modelRouting[id] : undefined;
        // An older engine can still list a model the latest manifest removed.
        if (provider.id === "eigenwelt" && !routing) continue;
        models.push({ providerID: provider.id, modelID: id, title: modelDisplayName(id, model.name), provider: provider.name, routing });
      }
    }
    return models;
  }, [providers.data, view?.modelRouting]);
  const { model, variant, autoSelected } = previous;
  const choice = useMemo(() => preferred ?? initialChoice(options, { model, variant, autoSelected }),
    [preferred, options, model, variant, autoSelected]);
  const picker = resolvePicker(options, choice);
  // Don't permanently migrate an existing selection against a stale snapshot.
  // Explicit choices and the first prompt still use the displayed picker.
  const ready = Boolean(picker && (account.data || recent));
  useEffect(() => {
    if (!ready || saved || (home && recent)) return;
    usePreferences.setState(s => s.chats[key] || s.chats[initialKey] ? s :
      { chats: { ...s.chats, [initialKey]: choice } });
  }, [ready, saved, home, recent, key, initialKey, choice]);
  if (!picker) {
    // Only fall back to the ordinary picker once we know the project has no
    // usable dial. A cold engine or an empty pre-upgrade cache is inconclusive.
    let startup: ModelPickerStartup | undefined;
    if (scope) {
      const waiting = !providers.data ? providers
        : providers.data.connected.includes("eigenwelt") && !account.data ? account : null;
      if (waiting?.isError && !cached.isFetching) startup = { retry: () => waiting.refetch() };
      else if (waiting) startup = { position: preferred && !preferred.manual ? stops.indexOf(preferred.tier) : undefined };
    }
    return { picker: null, startup };
  }
  const tier = stops[picker.index];

  function setChoice(next: Choice) {
    usePreferences.setState(s => ({ chats: { ...s.chats, [key]: next, [nextKey]: next } }));
  }

  const resolved = {
    ...picker, options, model: ref(picker.current),
    slide: (index: number) => { if (picker.enabled[index]) setChoice({ tier: stops[index] }); },
    select: (model: ModelRef, variant: string | null = null) => {
      const option = options.find(m => sameModel(m, model));
      if (option) setChoice({ tier, manual: ref(option), variant });
    },
    // The first Home prompt and subsequent messages belong to the same chat.
    moveToChat: (sessionId: string) => usePreferences.setState(s => {
      const chats = { ...s.chats };
      chats[JSON.stringify([identity, sessionId])] = picker.manual
        ? { tier, manual: ref(picker.current), variant: picker.variant }
        : { tier };
      delete chats[key];
      return { chats };
    }),
  };
  return { picker: resolved, startup: undefined };
}

export type ClassPicker = NonNullable<ReturnType<typeof useClassPicker>["picker"]>;
