import { useEffect, useMemo } from "react";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import type { EigenweltEntitlementsView } from "@/app/lib/legalwork-server";
import type { ModelRef, ProviderListView } from "@/app/types";
import { modelDisplayName } from "@/app/utils/models";
import { getConnectedProviderItems } from "../infra/provider-list-query";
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

export function useClassPicker(
  view: EigenweltEntitlementsView | undefined, providers: ProviderListView | undefined,
  scope: string, previous: ModelSelection,
) {
  const account = JSON.stringify([view?.platformURL, view?.account?.orgId, view?.account?.userId]);
  const key = JSON.stringify([account, scope]);
  // Home's temporary choice travels with the first message. Keep its original
  // migration separate so starting a second chat never re-runs the migration.
  const initialKey = scope.startsWith("home:") ? JSON.stringify([account, scope, "initial"]) : key;
  const saved = usePreferences(s => s.chats[key] ?? s.chats[initialKey]);
  const options = useMemo(() => {
    const models: Candidate[] = [];
    if (!view?.modelRouting || !Object.keys(view.modelRouting).length) return models;
    for (const provider of getConnectedProviderItems(providers)) {
      for (const [id, model] of Object.entries(provider.models)) {
        const routing = provider.id === "eigenwelt" ? view.modelRouting[id] : undefined;
        // An older engine can still list a model the latest manifest removed.
        if (provider.id === "eigenwelt" && !routing) continue;
        models.push({ providerID: provider.id, modelID: id, title: modelDisplayName(id, model.name), provider: provider.name, routing });
      }
    }
    return models;
  }, [providers, view?.modelRouting]);
  const { model, variant, autoSelected } = previous;
  const choice = useMemo(() => saved ?? initialChoice(options, { model, variant, autoSelected }),
    [saved, options, model, variant, autoSelected]);
  const picker = resolvePicker(options, choice);
  const ready = Boolean(picker);
  // Persist the mode once, after both catalogs arrive. A later price change
  // can change the winning model but must never turn the dial into a manual pick.
  useEffect(() => {
    if (!ready || saved) return;
    usePreferences.setState(s => s.chats[key] || s.chats[initialKey] ? s :
      { chats: { ...s.chats, [initialKey]: choice } });
  }, [ready, saved, key, initialKey, choice]);
  if (!picker) return null;
  const tier = stops[picker.index];

  function setChoice(next: Choice) {
    usePreferences.setState(s => ({ chats: { ...s.chats, [key]: next } }));
  }

  return {
    ...picker, options, model: ref(picker.current),
    slide: (index: number) => { if (picker.enabled[index]) setChoice({ tier: stops[index] }); },
    select: (model: ModelRef, variant: string | null = null) => {
      const option = options.find(m => sameModel(m, model));
      if (option) setChoice({ tier, manual: ref(option), variant });
    },
    // The first Home prompt and subsequent messages belong to the same chat.
    moveToChat: (sessionId: string) => usePreferences.setState(s => {
      const chats = { ...s.chats };
      chats[JSON.stringify([account, sessionId])] = picker.manual
        ? { tier, manual: ref(picker.current), variant: picker.variant }
        : { tier };
      delete chats[key];
      return { chats };
    }),
  };
}

export type ClassPicker = NonNullable<ReturnType<typeof useClassPicker>>;
