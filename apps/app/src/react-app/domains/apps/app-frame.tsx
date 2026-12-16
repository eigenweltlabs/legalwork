import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CircleAlert, Database, Loader2 } from "lucide-react";
import { useNavigate } from "react-router-dom";
import { APP_FRAME_SANDBOX, appFrameDocument } from "@legalwork/app-kit/document";
import {
  APP_BRIDGE, AppBridgeNoticeSchema,
  type AppBridgeAsk, type AppBridgeBoot, type AppBridgeEvent, type AppBridgeResponse, type AppContext, type AppDataArea, type AppIssue, type AppLogEntry, type AppSummary, type AppSurface,
} from "@legalwork/types/apps";

import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { getResolvedThemeMode, subscribeToTheme } from "@/app/theme";
import { Button } from "@/components/ui/button";
import { toast } from "@/components/ui/sonner";
import { t } from "@/i18n";
import { useLocale } from "@/i18n/use-locale";
import { cn } from "@/lib/utils";
import { Surface } from "@/react-app/design-system/surface";
import { onSyncPoke } from "@/react-app/kernel/sync-events";
import { backOfficePathFor } from "../back-office/back-office-navigation";
import { usePanelTabDestination, useRequestPanelTab } from "../session/panel/panel-tab-destination";
import { projectViewTab } from "../session/panel/panel-tab-store";
import { askAssistantInProject } from "./app-ask-assistant";
import { announceAppDataChanged, createAppBridge, onAppDataChanged } from "./app-bridge";
import { useAppDataSetup, type AppDataSetup } from "./app-data";
import { AppIcon } from "./app-icon";
import { addAppInTab, addLiveApp, createAppAsker } from "./app-live";
import { createAppMount, type AppMountPhase } from "./app-mount";
import { useApps } from "./app-queries";
import { loadAppRuntime, type AppRuntime } from "./app-runtime";
import { AppSecretCard } from "./app-secret-card";
import { AppNotice, AppsLoadFailed, AppUnavailable } from "./app-states";

type AppProject = { id: string; name: string };

export type AppFrameProps = {
  client: LegalworkServerClient;
  appId: string;
  surface: AppSurface;
  /** The project whose tab the app is open in. */
  project?: AppProject | null;
  /** The project workbench this tab belongs to: there the member's assistant can use the running app. */
  workspaceId?: string | null;
  /** check: a hidden test mount that writes nothing and shows nothing. */
  mode?: AppContext["mode"];
  /** The app's preview (what an agent built and the member has not saved yet) instead of the saved app. */
  draft?: boolean;
  /** The app named its tab. */
  onTitle?: (title: string) => void;
  onReady?: () => void;
  /** The mount's first result reached the registry, or there will be none. */
  onSettled?: () => void;
  className?: string;
};

/**
 * A registered app, or its preview, running in its sandboxed frame. Mounts
 * again when what it shows changes (its digest): the agent changed the
 * preview, or the app was saved anew.
 */
export function AppFrame(props: AppFrameProps) {
  const { apps, drafts, isLoading, error } = useApps(props.client);
  const app = (props.draft ? drafts : apps).find((item) => item.id === props.appId);
  if (app && props.mode === "check") return <MountedApp key={versionKey(props.client, app)} {...props} app={app} />;
  if (app) return <SwappingApp {...props} app={app} />;
  if (props.mode === "check") return null;
  return (
    <div className={cn("flex size-full min-h-0 flex-col bg-background", props.className)}>
      {isLoading ? <AppLoading /> : error ? <AppsLoadFailed baseUrl={props.client.baseUrl} /> : <AppUnavailable />}
    </div>
  );
}

// Another server is another registry: everything mounts again.
const versionKey = (client: LegalworkServerClient, app: AppSummary) => `${client.baseUrl}:${app.id}:${app.digest}`;

/**
 * A new version (above all a preview the agent just changed) starts behind
 * the one shown and takes its place once it has something to show: running,
 * failed, or asking the member to set up its data. So the tab never goes
 * blank between versions, and a version that is outdated again before it
 * came up is dropped unseen. At most two frames: the one shown, the newest.
 */
function SwappingApp(props: AppFrameProps & { app: AppSummary }) {
  const wanted = props.app;
  const [shown, setShown] = useState(wanted);
  // The same version with a newer summary (health, issues, a name saved): the frame shown follows it.
  const current = versionKey(props.client, shown) === versionKey(props.client, wanted) ? wanted : shown;
  const versions = current === wanted ? [wanted] : [current, wanted];
  return (
    <div className={cn("relative flex size-full min-h-0 flex-col bg-background", props.className)}>
      {versions.map((version) => {
        const front = version === current;
        return (
          // Keyed by version: the frame that comes to the front is the one that started behind, never a new one.
          <div key={versionKey(props.client, version)} inert={!front} aria-hidden={!front || undefined}
            className={front ? "flex size-full min-h-0 flex-col" : "pointer-events-none absolute inset-0 flex min-h-0 flex-col opacity-0"}>
            <MountedApp {...props} app={version} className={undefined} onShowable={front ? undefined : () => setShown(version)} />
          </div>
        );
      })}
    </div>
  );
}

function AppLoading() {
  return (
    <div role="status" aria-label={t("apps.frame.loading")} className="flex size-full items-center justify-center">
      <Loader2 className="size-5 animate-spin text-muted-foreground" />
    </div>
  );
}

type MountedAppProps = AppFrameProps & {
  app: AppSummary;
  /** Behind the version shown: it has something to show now. */
  onShowable?: () => void;
};

function MountedApp({ client, app, surface, project = null, workspaceId = null, mode = "live", draft = false, onTitle, onReady, onSettled, onShowable, className }: MountedAppProps) {
  const check = mode === "check";
  // A test mount goes ahead whatever the model has: it tests the app, and reads of what is missing fail cleanly.
  const setup = useAppDataSetup(client, app, !check);
  const [attempt, setAttempt] = useState(0);
  const loaded = useQuery({
    queryKey: ["app-bundle", client.baseUrl, app.id, app.digest],
    enabled: setup.status === "ready",
    staleTime: Infinity,
    retry: false,
    queryFn: async () => {
      const [bundle, runtime] = await Promise.all([client.appBundle(app.id, draft), loadAppRuntime()]);
      return { bundle, runtime };
    },
  });
  const settle = useRef(onSettled);
  settle.current = onSettled;
  // An app that cannot even be loaded did not start: the registry hears of it like of any failed
  // start, so the assistant that built the app is told. `told` is whether that report arrived.
  const failure = loaded.isError ? (loaded.error instanceof Error ? loaded.error.message : String(loaded.error)) : null;
  const [told, setTold] = useState(false);
  const report = useRef({ client, app, mode });
  report.current = { client, app, mode };
  useEffect(() => {
    if (failure === null) return;
    let current = true;
    const { client: to, app: about, mode: how } = report.current;
    void to.reportAppMount(about.id, { digest: about.digest, mode: how, ok: false, issues: [loadIssue(failure)] }).then(() => true, () => false).then((arrived) => {
      if (!current) return;
      setTold(arrived);
      settle.current?.();
    });
    return () => {
      current = false;
    };
  }, [failure]);

  // This tab's mount tests the version: no hidden test mount repeats it.
  const appId = app.id, digest = app.digest;
  useEffect(() => (check ? undefined : addAppInTab(appId, digest)), [check, appId, digest]);
  const show = useRef(onShowable);
  show.current = onShowable;
  // What the member must see even while it does not run: data to set up, a server out of reach, a load that failed.
  const waiting = (setup.status !== "loading" && setup.status !== "ready") || failure !== null;
  useEffect(() => {
    if (waiting) show.current?.();
  }, [waiting]);

  const running = loaded.data
    ? <RunningApp key={attempt} client={client} app={loaded.data.bundle.app} code={loaded.data.bundle.code} entry={loaded.data.bundle.entry} runtime={loaded.data.runtime} surface={surface} project={project} mode={mode}
        draft={draft} workspaceId={workspaceId} onTitle={onTitle} onReady={onReady} onSettled={onSettled} onShowable={onShowable} onRetry={() => setAttempt((count) => count + 1)} />
    : null;
  if (check) return running;
  return (
    <div className={cn("relative flex size-full min-h-0 flex-col bg-background", className)}>
      {setup.status !== "ready" ? <AppDataSetupState app={app} setup={setup} />
        : running ?? (failure !== null ? (
          <AppNotice icon={<CircleAlert />} title={t("apps.frame.load_failed_title")} description={t(told ? "apps.frame.assistant_knows" : "apps.frame.load_failed_body")} issues={[loadIssue(failure)]}>
            <Button variant="outline" size="sm" onClick={() => void loaded.refetch()}>{t("apps.frame.retry")}</Button>
          </AppNotice>
        ) : <AppLoading />)}
    </div>
  );
}

/** The app's files could not be read into a frame: what the member sees and what the registry is told. */
function loadIssue(message: string): AppIssue {
  return {
    severity: "error", code: "app_load", message: `LegalWork could not load the app: ${message}`.slice(0, 4000),
    hint: "Register the app again. If the same message comes back, this is a fault of LegalWork and not of the app's files: tell the user so.",
  };
}

function AppDataSetupState({ app, setup }: { app: AppSummary; setup: Exclude<AppDataSetup, { status: "ready" }> }) {
  if (setup.status === "loading") return <AppLoading />;
  if (setup.status === "unreachable") {
    return (
      <AppNotice icon={<Database />} title={t("apps.setup.unreachable_title")} description={t("apps.setup.unreachable_body")}>
        <Button variant="outline" size="sm" onClick={setup.retry}>{t("apps.frame.retry")}</Button>
      </AppNotice>
    );
  }
  if (setup.status === "conflict")
    return <AppNotice icon={<Database />} title={t("apps.setup.conflict_title", { name: app.name })} description={t("apps.setup.conflict_body")} issues={setup.needs.conflicts} />;
  const { needs } = setup;
  return (
    <div className="flex size-full items-center justify-center overflow-auto p-6">
      <Surface className="grid w-full max-w-md gap-4 p-6">
        <div className="flex items-center gap-3">
          <AppIcon app={app} className="size-5 text-muted-foreground" />
          <h2 className="min-w-0 truncate text-base font-medium tracking-[-0.02em]">{t("apps.setup.title", { name: app.name })}</h2>
        </div>
        <p className="text-sm leading-relaxed text-muted-foreground">{t("apps.setup.body")}</p>
        <ul className="grid gap-1.5 text-sm leading-relaxed">
          {needs.objects.map((object) => <li key={`object:${object.label}`}>{t("apps.setup.new_object", { object: object.label, fields: object.fields.join(", ") })}</li>)}
          {needs.fields.map((group) => <li key={`fields:${group.object}`}>{t("apps.setup.new_fields", { object: group.object, fields: group.fields.join(", "), count: group.fields.length })}</li>)}
          {needs.options.map((group) => <li key={`options:${group.object}:${group.field}`}>{t("apps.setup.new_options", { object: group.object, field: group.field, options: group.options.join(", ") })}</li>)}
        </ul>
        {setup.error ? <p role="alert" className="text-sm text-destructive">{setup.error}</p> : null}
        {setup.canAdd
          ? <Button className="justify-self-start" disabled={setup.adding} aria-busy={setup.adding} onClick={setup.add}>{setup.adding ? <Loader2 className="animate-spin" /> : null}{t("apps.setup.add")}</Button>
          : <p className="text-sm text-muted-foreground">{t("apps.setup.ask_admin")}</p>}
      </Surface>
    </div>
  );
}

function useAppContext(app: AppSummary, surface: AppSurface, project: AppProject | null, mode: AppContext["mode"]): AppContext {
  const theme = useSyncExternalStore(subscribeToTheme, getResolvedThemeMode, getResolvedThemeMode);
  const locale = useLocale();
  const projectId = project?.id, projectName = project?.name;
  return useMemo(() => ({
    app: { id: app.id, name: app.name, version: app.version },
    surface,
    project: projectId === undefined ? null : { id: projectId, name: projectName ?? "" },
    theme, locale, mode,
  }), [app.id, app.name, app.version, surface, projectId, projectName, theme, locale, mode]);
}

type RunningAppProps = Pick<MountedAppProps, "client" | "surface" | "onTitle" | "onReady" | "onSettled" | "onShowable"> & {
  app: AppSummary;
  draft: boolean;
  workspaceId: string | null;
  code: string;
  /** The module the frame starts: the manifest's entry. */
  entry: string;
  runtime: AppRuntime;
  project: AppProject | null;
  mode: AppContext["mode"];
  onRetry: () => void;
};

/**
 * The frame and this window's end of its bridge. The frame's document is a
 * constant (srcDoc, never a URL), its sandbox has no same-origin, and it is
 * handed text and plain data only: no token, no address of the local server,
 * nothing of this window it could call.
 */
function RunningApp({ client, app, draft, workspaceId, code, entry, runtime, surface, project, mode, onTitle, onReady, onSettled, onShowable, onRetry }: RunningAppProps) {
  const frame = useRef<HTMLIFrameElement>(null);
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  // In a project's workbench a record opens beside the app, as a tab; on a page of its own, in Back Office.
  const requestTab = useRequestPanelTab();
  const inWorkbench = usePanelTabDestination()?.kind === "workspace";
  const context = useAppContext(app, surface, project, mode);
  const [mount, setMount] = useState<{ phase: AppMountPhase; issues: AppIssue[] }>({ phase: "starting", issues: [] });
  // Whether the registry has what this mount found: then the assistant has it too.
  const [told, setTold] = useState(false);
  // The listener lives as long as the frame and reads what is current through this:
  // the window makes a new client for the same server whenever its route state refreshes.
  const latest = useRef({ client, app, draft, context, workspaceId, onTitle, onReady, onSettled, navigate, requestTab, inWorkbench });
  latest.current = { client, app, draft, context, workspaceId, onTitle, onReady, onSettled, navigate, requestTab, inWorkbench };
  const booted = useRef(false);
  const asker = useRef<ReturnType<typeof createAppAsker> | null>(null);
  const baseUrl = client.baseUrl;

  // Keys the app's web.fetch found missing, asked for one after another beside the app: each once, however often the app sends.
  const secretAsks = useRef<{ name: string; answers: ((entered: boolean) => void)[] }[]>([]);
  const [askedSecret, setAskedSecret] = useState<string | null>(null);
  const requestSecret = useCallback((name: string) => new Promise<boolean>((resolve) => {
    const open = secretAsks.current.find((ask) => ask.name === name);
    if (open) open.answers.push(resolve);
    else secretAsks.current.push({ name, answers: [resolve] });
    setAskedSecret(secretAsks.current[0]?.name ?? null);
  }), []);
  const answerSecret = (entered: boolean) => {
    const [first, ...rest] = secretAsks.current;
    secretAsks.current = rest;
    for (const answer of first?.answers ?? []) answer(entered);
    setAskedSecret(rest[0]?.name ?? null);
  };
  // Closed with the app: whatever it still waits for is not entered.
  useEffect(() => () => {
    for (const ask of secretAsks.current.splice(0)) for (const answer of ask.answers) answer(false);
  }, []);

  // A layout effect: the listener is in place before the frame's document can post its first message.
  useLayoutEffect(() => {
    const post = (message: AppBridgeBoot | AppBridgeEvent | AppBridgeResponse | AppBridgeAsk) => frame.current?.contentWindow?.postMessage(message, "*");
    const questions = createAppAsker(post);
    asker.current = questions;
    const reports = createAppMount({
      mode,
      send: (result) => latest.current.client.reportAppMount(latest.current.app.id, { digest: latest.current.app.digest, mode, ...result })
        .then((sent) => { setTold(true); return sent; }, (error: unknown) => { setTold(false); throw error; }),
      onPhase: (phase, issues) => setMount({ phase, issues }),
      onSettled: () => latest.current.onSettled?.(),
      attached: () => frame.current?.isConnected === true,
    });
    const bridge = createAppBridge({
      client: {
        backOffice: (path, options) => latest.current.client.backOffice(path, options),
        appData: (id, path, options) => latest.current.client.appData(id, path, options),
      },
      app: latest.current.app,
      mode,
      context: () => latest.current.context,
      toast: (message, tone) => {
        if (tone === "success") toast.success(message);
        else if (tone === "warning") toast.warning(message);
        else if (tone === "danger") toast.error(message);
        else toast(message);
      },
      openRecord: (objectId, recordId) => {
        const path = backOfficePathFor({ objectId, recordId });
        if (!path) return;
        if (latest.current.inWorkbench) latest.current.requestTab(projectViewTab("back-office", t("sidebar.backOffice"), path), { besideChat: true });
        else latest.current.navigate(path);
      },
      // Beside the app in a project's workbench; from a page of its own, where LegalWork opens tasks.
      openTask: (taskId, title) => latest.current.requestTab({ id: `task:${taskId}`, type: "task", taskId, label: title }, { besideChat: true }),
      askAssistant: (prompt) => {
        // Only a project's tab has a chat beside it.
        const { workspaceId: project, inWorkbench } = latest.current;
        return project !== null && inWorkbench && askAssistantInProject(project, prompt);
      },
      // A hidden check mount asks nobody.
      ...(mode === "check" ? {} : { requestSecret }),
      onSaved: (area) => {
        // Tasks and the calendar reach this window's own views with the server's announcement of the change.
        if (area === "records") void queryClient.invalidateQueries({ queryKey: ["back-office", baseUrl] }, { cancelRefetch: false });
        announceAppDataChanged(area);
      },
    });
    // What a preview writes to its console goes to its log, for the agent that builds it: once a second at most.
    let lines: AppLogEntry[] = [];
    let linesDue: ReturnType<typeof setTimeout> | null = null;
    const sendLines = () => {
      linesDue = null;
      const entries = lines;
      lines = [];
      const { client: to, app: about } = latest.current;
      if (entries.length) void to.appLog(about.id, { digest: about.digest, mode, entries }).catch(() => undefined);
    };
    const onMessage = (event: MessageEvent) => {
      const source = frame.current?.contentWindow;
      // Only this app's own frame is heard, whatever else posts to the window, and only
      // while it holds a document of no origin: the fixed one, not a page it navigated to.
      if (!source || event.source !== source || event.origin !== "null") return;
      if (questions.receive(event.data)) return;
      const notice = AppBridgeNoticeSchema.safeParse(event.data);
      if (!notice.success) {
        void bridge(event.data).then((response) => {
          if (response && frame.current?.contentWindow === source) post(response);
        });
        return;
      }
      if (notice.data.notice === "boot") {
        booted.current = true;
        post({ lw: APP_BRIDGE, boot: { styles: runtime.styles, theme: runtime.theme, scripts: runtime.scripts, code, entry, context: latest.current.context } });
      } else if (notice.data.notice === "ready") {
        reports.ready();
        latest.current.onReady?.();
      } else if (notice.data.notice === "issue") reports.issue(notice.data.issue);
      else if (notice.data.notice === "title") latest.current.onTitle?.(notice.data.title);
      // A saved app's console is its own: only a preview's has a reader.
      else if (latest.current.draft) {
        lines.push(...notice.data.entries);
        linesDue ??= setTimeout(sendLines, 1_000);
      }
    };
    window.addEventListener("message", onMessage);
    // A hidden window pauses its reads (see kernel/sync-events.ts): the app hears of a change once, when the
    // window is shown again. While an assistant is at work the window counts as shown, so using an app goes on.
    const changedWhileHidden = new Set<AppDataArea>();
    const tellChanged = (areas: readonly AppDataArea[]) => {
      if (!booted.current) return;
      for (const area of areas) changedWhileHidden.add(area);
      if (document.visibilityState === "hidden" || !changedWhileHidden.size) return;
      post({ lw: APP_BRIDGE, event: "db.changed", areas: [...changedWhileHidden] });
      changedWhileHidden.clear();
    };
    const onShown = () => tellChanged([]);
    document.addEventListener("visibilitychange", onShown);
    const stopData = onAppDataChanged(tellChanged);
    const stopPokes = onSyncPoke((poke) => {
      // A due task shows in the calendar, and a project's change may be to what it is assigned to.
      const areas: AppDataArea[] = poke.resync ? ["records", "tasks", "calendar", "project"] : [
        ...(poke.backOffice ? ["records" as const, "project" as const] : []),
        ...(poke.tasks ? ["tasks" as const, "calendar" as const] : []),
        ...(poke.projects ? ["calendar" as const, "project" as const] : []),
      ];
      if (areas.length) announceAppDataChanged(...areas);
    });
    return () => {
      window.removeEventListener("message", onMessage);
      document.removeEventListener("visibilitychange", onShown);
      stopData();
      stopPokes();
      questions.dispose();
      asker.current = null;
      reports.dispose();
      if (linesDue) clearTimeout(linesDue);
      sendLines();
      booted.current = false;
    };
  }, [baseUrl, code, entry, runtime, mode, queryClient, requestSecret]);

  // Once the app runs in a project's tab, the member's assistant can read it and fill it in. Kept apart
  // from the frame's own lifetime: saving a preview changes what the app is called here, not the frame.
  const running = mode === "live" && mount.phase === "ready";
  const appId = app.id, appName = app.name, appVersion = app.version;
  useEffect(() => {
    if (!running || !workspaceId) return;
    return addLiveApp({
      appId, name: appName, version: appVersion, draft, workspaceId,
      ask: (method, params) => asker.current?.ask(method, params) ?? Promise.reject(new Error("The app was closed.")),
    });
  }, [running, workspaceId, draft, appId, appName, appVersion]);

  const show = useRef(onShowable);
  show.current = onShowable;
  const started = mount.phase !== "starting";
  useEffect(() => {
    if (started) show.current?.();
  }, [started]);

  // Theme, language or project changed under a running app.
  useEffect(() => {
    if (booted.current) frame.current?.contentWindow?.postMessage({ lw: APP_BRIDGE, event: "context.changed", context } satisfies AppBridgeEvent, "*");
  }, [context]);

  const view = <iframe ref={frame} sandbox={APP_FRAME_SANDBOX} srcDoc={appFrameDocument(app.permissions.internet)} title={app.name} referrerPolicy="no-referrer" className="block size-full border-0" />;
  // A test mount: in the window so it renders like any frame, but unseen, unreachable and out of the tab order.
  if (mode === "check") return <div inert aria-hidden className="pointer-events-none fixed left-0 top-0 -z-10 h-[720px] w-[1024px] opacity-0">{view}</div>;
  return (
    <div className="relative min-h-0 flex-1">
      {view}
      {askedSecret ? (
        <div className="absolute inset-0 z-10 flex items-center justify-center bg-background/60 p-6 backdrop-blur-sm">
          <div role="dialog" aria-modal="true" aria-label={t("apps.secrets.request_title", { app: app.name })} className="w-full max-w-md">
            <AppSecretCard key={askedSecret} request={{ appId: app.id, appName: app.name, name: askedSecret }} client={client} busy={false} onDone={answerSecret} />
          </div>
        </div>
      ) : null}
      {mount.phase === "ready" ? null : (
        <div className="absolute inset-0 flex flex-col bg-background">
          {mount.phase === "starting" ? <AppLoading /> : (
            <AppNotice icon={<CircleAlert />} title={t("apps.frame.failed_title")} description={t(told ? "apps.frame.assistant_knows" : "apps.frame.failed_body")} issues={mount.issues}>
              <Button variant="outline" size="sm" onClick={onRetry}>{t("apps.frame.retry")}</Button>
            </AppNotice>
          )}
        </div>
      )}
    </div>
  );
}
