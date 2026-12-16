import { useEffect, useRef, useState } from "react";
import { createLegalworkServerClient } from "../../app/lib/legalwork-server";
import { isDesktopRuntime } from "../../app/utils";
import { t } from "@/i18n";
import { useBootState } from "./boot-state";
import { resolveLegalworkConnection } from "./legalwork-connection";
import { setEngineReadiness } from "./engine-readiness";
import type { MigrationProgress, MigrationProgressResponse } from "@legalwork/types/migration-progress";

export type EngineStartupState =
  | { status: "starting" | "updating" | "ready"; progress?: MigrationProgress }
  | { status: "error"; message: string };

type EngineHealth = { engine?: { status: "starting" | "migrating" | "ready" | "error" } };

/** A busy machine can leave the in-process server silent for 10 s or more while
 * it starts. Failed health checks are retried with back-off for about a minute
 * (10 attempts of up to 3 s each, pauses 0.5 → 5 s) before the start counts as failed. */
const MAX_HEALTH_FAILURES = 10;
const healthRetryPauseMs = (failures: number) => Math.min(500 * 2 ** (failures - 1), 5000);

export function pauseStartupPoll(signal: AbortSignal, ms = 500) {
  return new Promise<void>((resolve, reject) => {
    const abort = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => { signal.removeEventListener("abort", abort); resolve(); }, ms);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
  });
}

/** A responsive migration has no deadline. Only failed health requests exhaust retries.
 * `onServerReady` is called once the server answers and no migration is running,
 * while the engine may still be starting; the wait goes on until it is ready. */
export async function waitForEngineReady(options: {
  health: () => Promise<EngineHealth>;
  onUpdating: (progress?: MigrationProgress) => void;
  onServerReady?: (engine: "starting" | "ready") => void;
  migration?: () => Promise<MigrationProgressResponse>;
  signal: AbortSignal;
  pause?: typeof pauseStartupPoll;
}) {
  let failures = 0;
  let progressSupported = true;
  let serverReady = false;
  while (true) {
    options.signal.throwIfAborted();
    let health: EngineHealth;
    try { health = await options.health(); failures = 0; }
    catch (error) {
      if (++failures >= MAX_HEALTH_FAILURES) throw error;
      await (options.pause ?? pauseStartupPoll)(options.signal, healthRetryPauseMs(failures));
      continue;
    }
    options.signal.throwIfAborted();
    if (health.engine?.status === "error") throw new Error("Engine startup failed");
    let progress: MigrationProgress | undefined;
    if (health.engine && options.migration && progressSupported) {
      try { progress = (await options.migration()).migration ?? undefined; }
      catch (error) {
        // Older servers keep their existing startup behavior. A temporary
        // progress-read failure must not hide a responsive migration.
        if (error instanceof Error && "status" in error && error.status === 404) progressSupported = false;
      }
      options.signal.throwIfAborted();
    }
    if (progress?.status === "error") throw new Error("Migration failed");
    // Servers without a managed engine have no migration to wait for.
    if (!health.engine || health.engine.status === "ready" && progress?.status !== "running") {
      if (!serverReady) options.onServerReady?.("ready");
      return;
    }
    if (health.engine.status === "migrating" || progress?.status === "running") options.onUpdating(progress);
    else if (!serverReady) { serverReady = true; options.onServerReady?.("starting"); }
    await (options.pause ?? pauseStartupPoll)(options.signal);
  }
}

/** Keep routes unmounted until the server answers and history is available
 * (no project storage upgrade or history migration running). The engine may
 * still be starting then; its state is in `engine-readiness`. */
export function useEngineStartup(): EngineStartupState {
  const { phase } = useBootState();
  const phaseRef = useRef(phase);
  phaseRef.current = phase;
  const [state, setState] = useState<EngineStartupState>({ status: "starting" });
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let updating = false;
    void (async () => {
      while (true) {
        signal.throwIfAborted();
        const connection = await resolveLegalworkConnection();
        signal.throwIfAborted();
        if (connection.normalizedBaseUrl && connection.resolvedToken) {
          const client = createLegalworkServerClient({
            baseUrl: connection.normalizedBaseUrl,
            token: connection.resolvedToken,
            hostToken: connection.resolvedHostToken || undefined,
          });
          await waitForEngineReady({ health: client.health, migration: client.migrationProgress, signal, onUpdating: (progress) => {
            setState(current => progress ? { status: "updating", progress } : current.status === "updating" ? current : { status: "updating" });
            updating = true;
          }, onServerReady: (engine) => {
            setEngineReadiness(engine);
            if (!signal.aborted) setState({ status: "ready" });
          } });
          setEngineReadiness("ready");
          break;
        }
        // Allow first-run setup and web clients with no configured server.
        if (!isDesktopRuntime() || phaseRef.current === "ready") break;
        if (phaseRef.current === "error") return;
        await pauseStartupPoll(signal);
      }
      if (!signal.aborted) setState({ status: "ready" });
    })().catch(() => {
      if (signal.aborted) return;
      setEngineReadiness("error");
      setState({ status: "error", message: t(updating ? "boot.update_failed" : "desktop.runtime_start_failed") });
    });
    return () => controller.abort();
  }, []);
  return state;
}
