import { useEffect, useRef } from "react";

/**
 * Live model list: on the Eigenwelt platform an admin turns models on and
 * off for the whole firm. Every entitlements poll (every few minutes and
 * when the window regains focus) makes the server re-pull the firm's list
 * and rebuild the engine config; the response says which model ids that
 * config now serves. When the engine's live provider list differs, reload
 * it once per poll, so the picker gains or loses the model and a
 * selection on a model that went off is moved by the auto-select.
 * A reload that still leaves them apart (it raced a config rebuild) is
 * retried on the next poll instead of never, which used to leave "Model no
 * longer available" up until the window was reloaded. Skipped while a task
 * runs (a dispose would interrupt it); the next poll retries.
 */
export function useServedModelsReload(input: {
  servedModelIds: string[] | undefined;
  servedModelIdsPolledAt: number;
  engineModelIds: string[] | null;
  modelsIncluded: boolean;
  /** A task is running. */
  blocked: boolean;
  /** An engine reload is already running. */
  reloading: () => boolean;
  reload: () => void;
}) {
  const { servedModelIds, servedModelIdsPolledAt, engineModelIds, modelsIncluded, blocked, reloading, reload } = input;
  const reloadedFor = useRef<string | null>(null);
  useEffect(() => {
    if (!servedModelIds || !engineModelIds || !modelsIncluded) return;
    const servedKey = [...servedModelIds].sort().join("\u0000");
    const engineKey = [...engineModelIds].sort().join("\u0000");
    if (servedKey === engineKey) return;
    const attempt = `${servedKey}\u0001${servedModelIdsPolledAt}`;
    if (reloadedFor.current === attempt) return; // one reload per poll
    if (blocked) return; // don't disrupt a running task
    reloadedFor.current = attempt;
    // Right after a sign-in the lists differ until the sign-in's own reload
    // lands. That reload is this poll's: a second one made both take longer.
    if (reloading()) return;
    reload();
  }, [servedModelIds, servedModelIdsPolledAt, engineModelIds, modelsIncluded, blocked, reloading, reload]);
}
