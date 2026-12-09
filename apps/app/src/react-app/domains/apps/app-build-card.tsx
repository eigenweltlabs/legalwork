import { useMemo, useState } from "react";
import type { DynamicToolUIPart } from "ai";
import { ArrowUpRight, Blocks, Loader2 } from "lucide-react";
import type { AppBuild, AppDraft, AppSummary } from "@legalwork/types/apps";
import { z } from "@legalwork/types/back-office";

import { useMessageList } from "@/components/chat/message-list-provider";
import { Button } from "@/components/ui/button";
import { t } from "@/i18n";
import { useRequestPanelTab } from "../session/panel/panel-tab-destination";
import { appPanelTab } from "../session/panel/panel-tab-store";
import { AppBuildInputSchema, appBuildPath } from "./app-build-part";
import { AppIcon } from "./app-icon";
import { useAppMutations, useApps } from "./app-queries";

const OutputSchema = z.object({
  ok: z.boolean().optional(),
  saved: z.boolean().optional(),
  app: z.object({ id: z.string(), name: z.string() }).nullable().optional(),
  issues: z.array(z.object({ severity: z.string() })).optional(),
  path: z.string().optional(),
});

function outcome(part: DynamicToolUIPart): z.infer<typeof OutputSchema> | null {
  if (part.state !== "output-available") return null;
  let value: unknown = part.output;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  return OutputSchema.safeParse(value).data ?? null;
}

type Status = { text: string; busy: boolean; tone: "muted" | "danger"; discarded?: boolean };

/** Where the app stands now: the call itself while it runs, then the build under way, the preview, or the library. */
function statusOf(part: DynamicToolUIPart, result: z.infer<typeof OutputSchema> | null, live: { build?: AppBuild; draft?: AppDraft; saved?: AppSummary }): Status {
  const copy = part.toolName === "legalwork_app_copy";
  const errors = (issues: readonly { severity: string }[] | undefined) => issues?.filter((issue) => issue.severity === "error").length ?? 0;
  if (part.state === "input-streaming" || part.state === "input-available") return { text: t(copy ? "apps.card.copying" : "apps.card.checking"), busy: true, tone: "muted" };
  if (part.state === "output-error") return { text: part.errorText, busy: false, tone: "danger" };
  const { build, draft, saved } = live;
  if (build?.state === "building") return { text: t("apps.card.building"), busy: true, tone: "muted" };
  if (build?.state === "failed") return { text: t("apps.card.build_failed", { count: errors(build.issues) }), busy: false, tone: "danger" };
  if (draft?.health === "unchecked") return { text: t("apps.card.starting"), busy: true, tone: "muted" };
  if (draft?.health === "failing") return { text: t("apps.card.failing"), busy: false, tone: "danger" };
  if (draft) return { text: t("apps.card.running"), busy: false, tone: "muted" };
  if (result?.ok === false) return { text: t("apps.card.refused", { count: errors(result.issues) }), busy: false, tone: "danger" };
  if (saved) return { text: t(copy ? "apps.card.copied" : "apps.card.in_library"), busy: false, tone: "muted" };
  return { text: t("apps.card.gone"), busy: false, tone: "muted", discarded: true };
}

/** The app's files are not in the project any more, as far as a check that was refused says. */
const FILES_GONE = ["folder_missing", "manifest_missing"];

/**
 * An app the agent builds or changes, in the chat: where it stands now (the
 * check, the build of its latest change, the preview starting or running) and
 * the way to open it beside the chat, where it follows every change. A preview
 * the member discarded comes back from its files with **Show again**. Nothing
 * of where its files are: the member asked for an app.
 */
export function AppBuildCard({ part }: { part: DynamicToolUIPart }) {
  const { legalworkClient, workspaceId, sessionId } = useMessageList();
  const { showAgain } = useAppMutations(legalworkClient);
  const [problem, setProblem] = useState<string | null>(null);
  const request = useRequestPanelTab();
  const { apps, drafts, builds } = useApps(legalworkClient);
  const result = useMemo(() => outcome(part), [part]);
  const path = appBuildPath(part);
  const input = AppBuildInputSchema.safeParse(part.input).data;
  const id = result?.app?.id ?? input?.id ?? builds.find((build) => build.workspaceId === workspaceId && build.path === path)?.id ?? null;
  const draft = id ? drafts.find((each) => each.id === id) : undefined;
  const saved = id ? apps.find((each) => each.id === id) : undefined;
  const build = id ? builds.find((each) => each.id === id && each.workspaceId === workspaceId) : undefined;
  const app = draft ?? saved;
  const stands = statusOf(part, result, { build, draft, saved });
  const status: Status = showAgain.isPending ? { text: t("apps.card.building"), busy: true, tone: "muted" }
    : stands.discarded && problem ? { text: problem, busy: false, tone: "danger", discarded: true } : stands;
  const name = app?.name ?? result?.app?.name ?? t("apps.card.app");
  const open = () => {
    if (id && app) request(appPanelTab(id, app.name), { besideChat: true });
  };
  const restore = () => {
    if (!path) return;
    setProblem(null);
    showAgain.mutate({ path, workspaceId, sessionId }, {
      onSuccess: (checked) => {
        if (checked.ok && checked.app) {
          request(appPanelTab(checked.app.id, checked.app.name), { besideChat: true });
          return;
        }
        const errors = checked.issues.filter((issue) => issue.severity === "error");
        setProblem(errors.some((issue) => FILES_GONE.includes(issue.code)) ? t("apps.card.files_gone") : t("apps.card.not_building", { count: errors.length }));
      },
      onError: (error) => setProblem(error instanceof Error ? error.message : t("apps.action_failed")),
    });
  };
  return (
    <div className="my-3 overflow-hidden rounded-xl border bg-card">
      <div className="flex flex-wrap items-center gap-3 p-4">
        <span className="grid size-9 shrink-0 place-items-center rounded-lg border bg-background text-muted-foreground">
          {app ? <AppIcon app={app} className="size-5" /> : <Blocks className="size-4" />}
        </span>
        <div className="min-w-0 flex-1 basis-40">
          <p className="truncate text-sm font-medium">{name}</p>
          <p role="status" className={status.tone === "danger" ? "text-xs text-destructive" : "text-xs text-muted-foreground"}>
            {status.busy ? <Loader2 className="mr-1 inline size-3 animate-spin align-[-2px]" /> : null}
            {status.text}
          </p>
        </div>
        {legalworkClient && id && app ? <Button size="sm" variant="outline" onClick={open}>{t("session.open")}<ArrowUpRight /></Button>
          : legalworkClient && path && status.discarded ? <Button size="sm" variant="outline" onClick={restore}>{t("apps.card.show_again")}</Button> : null}
      </div>
    </div>
  );
}
