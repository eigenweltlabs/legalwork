import { useEffect, useState } from "react";
import { createLegalworkServerClient } from "@/app/lib/legalwork-server";
import { isDesktopRuntime } from "@/app/utils";
import { t } from "@/i18n";
import { onSyncPoke } from "@/react-app/kernel/sync-events";
import { OwDotTicker } from "./dot-ticker";
import { useEngineReadinessStore } from "./engine-readiness";
import { resolveLegalworkConnection } from "./legalwork-connection";

type EngineState = "ready" | "reconnecting" | "error";

/** What the notice shows for the engine status /health reports. Until the
 * engine was connected once in this app session it is starting, not
 * reconnecting: Home opens before the engine is ready and start-up has its own
 * state ("AI is starting" on Send). Only a connection that was established and
 * then lost (crash, restart) shows "Reconnecting". */
export function engineNoticeState(status: string | undefined, connectedOnce: boolean): EngineState {
  if (status === "error") return "error";
  return status && status !== "ready" && connectedOnce ? "reconnecting" : "ready";
}

/** The engine was ready once in this app session (start-up saw it ready). */
export function engineConnectedOnce(): boolean {
  return useEngineReadinessStore.getState().status === "ready";
}

/** Reads the engine state only when the server says it changed, then once a
 * second while it is coming back. Shows a short notice instead of failed requests. */
export function EngineReconnectNotice() {
  const [state, setState] = useState<EngineState>("ready");
  useEffect(() => {
    if (!isDesktopRuntime()) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = async () => {
      clearTimeout(timer);
      let next: EngineState | undefined;
      // Read before the request: a check that started while the engine was
      // still starting must not turn into "Reconnecting" when it answers late.
      const connectedOnce = engineConnectedOnce();
      try {
        const connection = await resolveLegalworkConnection();
        if (!connection.normalizedBaseUrl) return;
        const client = createLegalworkServerClient({ baseUrl: connection.normalizedBaseUrl, token: connection.resolvedToken || undefined, hostToken: connection.resolvedHostToken || undefined });
        const status = (await client.health()).engine?.status;
        next = engineNoticeState(status, connectedOnce);
      } catch { /* Server busy: keep the current state and look again. */ }
      if (stopped) return;
      if (next) setState(next);
      if (next !== "ready" && next !== "error") timer = setTimeout(() => void check(), 1000);
    };
    const unsubscribe = onSyncPoke(poke => { if (poke.engine || poke.resync) void check(); });
    return () => { stopped = true; clearTimeout(timer); unsubscribe(); };
  }, []);
  if (state === "ready") return null;
  return (
    <div role="status" aria-live="polite" data-testid="engine-reconnect-notice"
      className="fixed bottom-4 left-1/2 z-[900] flex -translate-x-1/2 items-center gap-3 rounded-lg border border-dls-border bg-dls-surface px-4 py-2 text-[12px] leading-5 text-dls-secondary shadow-lg">
      {state === "reconnecting" ? <OwDotTicker size="sm" /> : null}
      <span className={state === "error" ? "text-red-11" : undefined}>{t(state === "error" ? "engine.reconnect_failed" : "engine.reconnecting")}</span>
    </div>
  );
}
