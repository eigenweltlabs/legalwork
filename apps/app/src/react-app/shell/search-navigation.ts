import { create } from "zustand";
import type { ContentSearchResult } from "@legalwork/types/search";

type SearchDestination = ContentSearchResult & { query?: string };

// Keep the destination until the project/session surface has mounted and loaded it.
export const useSearchNavigation = create<{
  target: SearchDestination | null;
  setTarget: (target: SearchDestination | null) => void;
}>((set) => ({ target: null, setTarget: target => set({ target }) }));
