import { useSyncExternalStore } from "react";
import type { AppContext } from "../types";

// Where the app runs. The runtime sets it when the app starts and again on
// every `context.changed` event from LegalWork.
let context: AppContext = {
  app: { id: "", name: "", version: "" },
  surface: "page",
  project: null,
  theme: "light",
  locale: "en",
  mode: "live",
};
const listeners = new Set<() => void>();

export function getContext(): AppContext {
  return context;
}

export function setContext(next: AppContext): void {
  context = next;
  for (const listener of [...listeners]) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useAppContext(): AppContext {
  return useSyncExternalStore(subscribe, getContext, getContext);
}

/** The context's locale as a tag Intl accepts. */
export function appLocale(): string {
  try {
    return Intl.getCanonicalLocales(context.locale)[0] ?? "en";
  } catch {
    return "en";
  }
}
