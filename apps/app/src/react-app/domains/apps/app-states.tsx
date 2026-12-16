import type { ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { AppWindow, ChevronRight, CircleAlert } from "lucide-react";
import { useNavigate } from "react-router-dom";
import type { AppIssue } from "@legalwork/types/apps";

import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { t } from "@/i18n";
import { cn } from "@/lib/utils";
import { PanelEmptyState } from "@/react-app/design-system/panel-chrome";
import { refreshApps } from "./app-queries";

/** What the registry or the running app found, in its own words: for whoever fixes the app. */
export function AppIssueList({ issues }: { issues: readonly AppIssue[] }) {
  return (
    <ul className="grid gap-2 text-left text-xs leading-5">
      {issues.map((issue, index) => (
        <li key={index} className="rounded-[var(--lw-radius-lg)] border border-border bg-muted/40 px-3 py-2">
          <p className="break-words text-foreground">{issue.message}{issue.count && issue.count > 1 ? ` (×${issue.count})` : ""}</p>
          {issue.file ? <p className="break-all font-mono text-[11px] text-muted-foreground">{issue.file}{issue.line ? `:${issue.line}` : ""}</p> : null}
          {issue.hint ? <p className="break-words text-muted-foreground">{issue.hint}</p> : null}
        </li>
      ))}
    </ul>
  );
}

/** The issues behind a calm message, shown on request. */
export function AppIssueDetails({ issues, align = "center" }: { issues: readonly AppIssue[]; align?: "center" | "start" }) {
  if (!issues.length) return null;
  return (
    <Collapsible className="w-full max-w-md">
      <CollapsibleTrigger className={cn("group flex items-center gap-1 rounded-[var(--lw-radius-sm)] text-xs text-muted-foreground hover:text-foreground", align === "center" && "mx-auto")}>
        <ChevronRight className="size-3.5 transition-transform group-data-[panel-open]:rotate-90" />
        {t("apps.frame.show_details")}
      </CollapsibleTrigger>
      <CollapsibleContent className="pt-3">
        <AppIssueList issues={issues} />
      </CollapsibleContent>
    </Collapsible>
  );
}

/** A state of an app that is not the app itself: what happened, and what to do next. */
export function AppNotice({ icon = <AppWindow />, title, description, issues = [], children }: {
  icon?: ReactNode;
  title: string;
  description?: ReactNode;
  issues?: readonly AppIssue[];
  children?: ReactNode;
}) {
  return (
    <PanelEmptyState icon={icon} title={title} description={description}>
      {children ? <div className="flex flex-wrap justify-center gap-2">{children}</div> : null}
      <AppIssueDetails issues={issues} />
    </PanelEmptyState>
  );
}

/** The list of apps could not be read, so whether this one is there is not known. */
export function AppsLoadFailed({ baseUrl }: { baseUrl: string }) {
  const queryClient = useQueryClient();
  return (
    <AppNotice icon={<CircleAlert />} title={t("apps.load_failed")}>
      <Button variant="outline" size="sm" onClick={() => void refreshApps(queryClient, baseUrl)}>{t("apps.frame.retry")}</Button>
    </AppNotice>
  );
}

/** An app that is not on this computer (any more): its page and its tabs show this. */
export function AppUnavailable() {
  const navigate = useNavigate();
  return (
    <AppNotice title={t("apps.unavailable.title")} description={t("apps.unavailable.body")}>
      <Button variant="outline" size="sm" onClick={() => navigate("/apps")}>{t("apps.unavailable.open_library")}</Button>
    </AppNotice>
  );
}
