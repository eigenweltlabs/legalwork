import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { FileText, X } from "lucide-react";
import type { CiteCheckSourceReference } from "@legalwork/types/cite-check";
import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { Button } from "@/components/ui/button";
import { ArtifactFrame } from "../session/artifacts/artifact-frame";
import { ImagePreview, PreviewLoading } from "../session/artifacts/preview";
import { classifyOpenTarget } from "../session/artifacts/open-target";
import { useRequestPanelTab } from "../session/panel/panel-tab-destination";
import { t } from "@/i18n";

export function CiteCheckSourcePanel({ client, workspaceId, reference, initialPage = 1, name, onClose }: {
  client: LegalworkServerClient; workspaceId: string; reference: CiteCheckSourceReference; initialPage?: number; name: string; onClose: () => void;
}) {
  const [page, setPage] = useState(initialPage);
  const requestPanelTab = useRequestPanelTab();
  const query = useQuery({ queryKey: ["cite-check-source", workspaceId, reference, page, client.baseUrl], queryFn: () => client.citeCheckSourcePage(workspaceId, reference, page) });
  const source = query.data;
  return <ArtifactFrame title={name} icon={<FileText className="size-4" />} expandable meta={source ? t("review.page", { page: source.page }) : undefined} actions={<>
    {source && <Button variant="ghost" size="icon-sm" aria-label={t("review.open_source")} onClick={() => requestPanelTab({ id: `cite-check-full-source:${reference.documentId}:${reference.itemId}`, type: "artifact", label: name, value: source.path, preview: classifyOpenTarget(source.path, "file"), sourcePage: source.page })}><FileText className="size-4" /></Button>}
    <Button variant="ghost" size="icon-sm" onClick={onClose} aria-label={t("review.close")}><X className="size-4" /></Button>
  </>}>
    {query.isPending ? <PreviewLoading /> : query.error ? <p className="p-4 text-sm text-destructive">{query.error instanceof Error ? query.error.message : t("cite_check.source_error")}</p> : source && <>
      {source.quote && <blockquote className="shrink-0 border-b px-5 py-3 text-sm leading-relaxed text-muted-foreground">{source.quote}</blockquote>}
      <div className="flex shrink-0 items-center justify-between border-b px-4 py-2"><Button variant="outline" size="sm" disabled={page <= 1} onClick={() => setPage(value => value - 1)}>{t("review.previous_page")}</Button><span className="text-xs text-muted-foreground">{t("review.page", { page: source.page })} / {source.pageCount}</span><Button variant="outline" size="sm" disabled={page >= source.pageCount} onClick={() => setPage(value => value + 1)}>{t("review.next_page")}</Button></div>
      {source.verificationSource === "ocr" && <p className="border-b px-4 py-2 text-xs text-muted-foreground">{t("cite_check.ocr_evidence")}</p>}
      <ImagePreview src={source.image} alt={`${source.name} · ${t("review.page", { page: source.page })}`} regions={source.regions} />
    </>}
  </ArtifactFrame>;
}
