import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { AppSummary } from "@legalwork/types/apps";

import { createLegalworkServerClient, type LegalworkServerClient } from "@/app/lib/legalwork-server";
import { resolveLegalworkConnection } from "../../shell/legalwork-connection";
import { useDetachedWindow } from "../../shell/use-detached-window";
import { AppFrame } from "./app-frame";
import { useApps } from "./app-queries";

/** The server this window talks to, for what lives above the routes. Follows a server that comes up later or moves. */
export function useWindowClient(enabled: boolean): LegalworkServerClient | null {
  const [connection, setConnection] = useState<{ key: string; client: LegalworkServerClient } | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let stopped = false;
    const resolve = () => void resolveLegalworkConnection().then((resolved) => {
      if (stopped) return;
      const key = JSON.stringify([resolved.normalizedBaseUrl, resolved.resolvedToken, resolved.resolvedHostToken]);
      setConnection((current) => current?.key === key ? current : resolved.source === "empty" ? null : {
        key,
        client: createLegalworkServerClient({ baseUrl: resolved.normalizedBaseUrl, token: resolved.resolvedToken || undefined, hostToken: resolved.resolvedHostToken || undefined }),
      });
    }).catch(() => undefined);
    resolve();
    window.addEventListener("legalwork-server-settings-changed", resolve);
    return () => {
      stopped = true;
      window.removeEventListener("legalwork-server-settings-changed", resolve);
    };
  }, [enabled]);
  return enabled ? connection?.client ?? null : null;
}

/**
 * An app that only opens inside a project is tested inside one: the project
 * it was registered from when that is known, otherwise the first one.
 */
function useCheckProject(client: LegalworkServerClient | null, app: AppSummary | undefined) {
  const wanted = Boolean(app && !app.surfaces.includes("page"));
  const projects = useQuery({
    queryKey: ["app-check-projects", client?.baseUrl],
    enabled: client !== null && wanted,
    queryFn: async () => (await client?.listWorkspaces())?.items ?? [],
  });
  if (!wanted) return { ready: true, project: null };
  const source = app?.sourcePath;
  const project = projects.data?.find((item) => source && item.path && source.startsWith(item.path)) ?? projects.data?.[0];
  return { ready: !projects.isPending, project: project ? { id: project.id, name: project.displayName || project.name || project.id } : null };
}

/**
 * True from the window's first idle moment on. At start, what the member is
 * looking at comes first; an app that waits to be tried waits a moment longer.
 */
function useIdleStart(): boolean {
  const [idle, setIdle] = useState(typeof requestIdleCallback !== "function");
  useEffect(() => {
    if (typeof requestIdleCallback !== "function") return;
    const handle = requestIdleCallback(() => setIdle(true), { timeout: 1_000 });
    return () => cancelIdleCallback(handle);
  }, []);
  return idle;
}

/**
 * Gives every newly registered app its first real mount: one hidden test
 * mount at a time for each app the registry has not seen running yet, so the
 * agent that registered it learns within seconds whether it starts. Mounted
 * once, in the main window; a test mount writes nothing and shows nothing.
 */
export function AppCheckRunner() {
  const detached = useDetachedWindow();
  const client = useWindowClient(!detached);
  const { apps, drafts } = useApps(client);
  // Each registered version is tried once per window, also when its result could not be delivered.
  const [tried, setTried] = useState<readonly string[]>([]);
  // Previews first: an agent is waiting to hear whether what it just built starts.
  const preview = drafts.find((app) => app.health === "unchecked" && !tried.includes(app.digest));
  const next = preview ?? apps.find((app) => app.health === "unchecked" && !tried.includes(app.digest));
  const { ready, project } = useCheckProject(client, next);
  const idle = useIdleStart();
  if (!client || !next || !ready || !idle) return null;
  return (
    <AppFrame key={next.digest} client={client} appId={next.id} mode="check" draft={preview !== undefined}
      surface={next.surfaces.includes("page") ? "page" : "project"} project={project}
      onSettled={() => setTried((current) => [...current, next.digest])} />
  );
}
