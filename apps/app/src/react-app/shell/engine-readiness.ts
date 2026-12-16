import { create } from "zustand";

/** Whether the AI engine can take work. Routes mount as soon as the server
 * answers; anything that needs the engine (sending a message, chat lists)
 * reads this and waits while it is "starting". Web and remote servers have
 * no managed engine and stay "ready". */
export type EngineReadiness = "starting" | "ready" | "error";

export const useEngineReadinessStore = create<{ status: EngineReadiness }>(() => ({ status: "ready" }));

export function setEngineReadiness(status: EngineReadiness) {
  // Readable from outside (support, start-up measurements).
  if (typeof document !== "undefined") document.documentElement.dataset.engine = status;
  if (useEngineReadinessStore.getState().status !== status) useEngineReadinessStore.setState({ status });
}

export function useEngineStarting() {
  return useEngineReadinessStore(state => state.status === "starting");
}

/** Resolves when the engine is ready (at once when it already is). An engine
 * error resolves too: callers then get the engine's own error instead of waiting forever. */
export function whenEngineReady(): Promise<void> {
  if (useEngineReadinessStore.getState().status !== "starting") return Promise.resolve();
  return new Promise(resolve => {
    const unsubscribe = useEngineReadinessStore.subscribe(state => {
      if (state.status === "starting") return;
      unsubscribe();
      resolve();
    });
  });
}
