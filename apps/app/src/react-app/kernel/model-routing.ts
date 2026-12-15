import type { ModelClass, ModelRouting } from "@legalwork/types/model-routing";
import type { ModelRef } from "@/app/types";
import type { ModelSelection } from "./model-preferences";
import { compareProviders } from "../../app/utils/providers";

export const stops: ModelClass[] = ["small", "medium", "large"];
export type Choice = { tier: ModelClass; manual?: ModelRef; variant?: string | null };
export type Candidate = ModelRef & { title: string; provider: string; routing?: ModelRouting };

export function sameModel(a?: ModelRef | null, b?: ModelRef | null) {
  return !!a && !!b && a.modelID === b.modelID && a.providerID === b.providerID;
}

const listOrder: Record<ModelClass, number> = { medium: 0, large: 1, small: 2 };

function difficultyRank(model: Candidate) {
  const tier = model.routing?.tier ?? model.routing?.displayTier;
  return tier ? listOrder[tier] : 3;
}

export function groupModels(options: Candidate[], query: string) {
  type Group = { id: string; name: string; items: Candidate[] };
  const groups = new Map<string, Group>();
  for (const model of options) {
    if (query && ![model.title, model.provider, model.modelID].some(s => s.toLowerCase().includes(query))) continue;
    const group = groups.get(model.providerID) ?? { id: model.providerID, name: model.provider, items: [] };
    group.items.push(model);
    groups.set(group.id, group);
  }
  for (const group of groups.values()) {
    group.items.sort((a, b) => {
      const byTier = group.id === "eigenwelt" ? difficultyRank(a) - difficultyRank(b) : 0;
      return byTier || a.title.localeCompare(b.title, undefined, { numeric: true });
    });
  }
  return [...groups.values()].sort(compareProviders);
}

// The gateway ranks eligible models without exposing its rates or weights.
// Apply the firm's choice across classes, then fall back within the stage.
export function resolveClass(options: Candidate[], stage: ModelClass) {
  let cheapest: Candidate | null = null;
  let best = Infinity;
  for (const model of options) {
    if (model.providerID !== "eigenwelt" || !model.routing) continue;
    const { defaultFor, tier, rank } = model.routing;
    if (defaultFor.includes(stage)) return model;
    if (tier !== stage || rank === null) continue;
    if (rank < best || (rank === best && cheapest && model.modelID.localeCompare(cheapest.modelID) < 0)) {
      cheapest = model;
      best = rank;
    }
  }
  return cheapest;
}

// Run only on first use. Matching the regional ID matters when the firm
// allows both regions or picks a more expensive model as its default.
export function initialChoice(options: Candidate[], previous: ModelSelection | null): Choice {
  const model = previous?.model;
  if (!model || (model.providerID === "eigenwelt" && previous.autoSelected)) return { tier: "medium" };
  const available = options.find(m => sameModel(m, model));
  if (!available) return { tier: "medium" };
  const tier = available.routing?.tier ?? "medium";
  const match = [tier, ...stops].find(stage => sameModel(available, resolveClass(options, stage)));
  if (match) return { tier: match };
  return { tier, manual: { providerID: model.providerID, modelID: model.modelID }, variant: previous.variant };
}

export function resolvePicker(options: Candidate[], choice: Choice = { tier: "medium" }) {
  const choices = stops.map(tier => resolveClass(options, tier));
  const enabled = choices.map(Boolean);
  const index = [stops.indexOf(choice.tier), 1, 0, 2].find(i => enabled[i]);
  if (index === undefined) return null;
  const automatic = choices[index];
  if (!automatic) return null;
  // A deliberate pick stays manual even when it happens to be the automatic winner.
  const manual = choice.manual && options.find(m => sameModel(m, choice.manual));
  return {
    index, enabled, current: manual || automatic, automatic, manual: Boolean(manual),
    variant: manual ? choice.variant ?? null : null,
  };
}
