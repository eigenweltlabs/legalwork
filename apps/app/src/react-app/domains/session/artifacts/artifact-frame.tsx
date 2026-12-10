import { createContext, use, useState, type ReactNode } from "react";
import { Maximize2, Minimize2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { PanelHeader } from "@/react-app/design-system/panel-chrome";
import { t } from "@/i18n";
import { ExpandedDocumentBar } from "./expanded-document-bar";

export const ArtifactOriginContext = createContext<ReactNode>(null);

export function ArtifactFrame({ title, icon, meta, actions, expandable, children }: {
  title: string;
  icon?: ReactNode;
  meta?: ReactNode;
  actions: ReactNode;
  expandable: boolean;
  children: ReactNode;
}) {
  const [expanded, setExpanded] = useState(false);
  const origin = use(ArtifactOriginContext);
  return (
    <div
      data-artifact-expanded={expanded}
      onKeyDown={(event) => {
        if (!expanded || event.defaultPrevented || event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        setExpanded(false);
      }}
      className={expanded
        ? "fixed inset-0 z-40 flex min-h-0 min-w-0 flex-col overflow-hidden bg-background mac:top-11 windows:top-(--lw-window-bar-height)"
        : "flex h-full min-h-0 min-w-0 flex-col overflow-hidden bg-background"}
    >
      {expanded && <ExpandedDocumentBar label={t("artifact.exit_fullscreen")} onRestore={() => setExpanded(false)} />}
      {origin}
      <PanelHeader wrapActions title={title} icon={icon} meta={meta} afterTitle={<div className="flex flex-[1_0_auto] items-center gap-0.5" data-artifact-title-tools />}>
        {actions}
        {expandable && (
          <Tooltip>
            <TooltipTrigger render={(
              <Button variant="ghost" size="icon-sm" onClick={() => setExpanded(!expanded)} aria-label={expanded ? t("artifact.restore_panel") : t("artifact.expand_document")}>
                {expanded ? <Minimize2 /> : <Maximize2 />}
              </Button>
            )} />
            <TooltipContent>{expanded ? t("artifact.restore_panel") : t("artifact.expand_document")}</TooltipContent>
          </Tooltip>
        )}
      </PanelHeader>
      {children}
    </div>
  );
}
