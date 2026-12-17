import { useQueryClient } from "@tanstack/react-query";
import { ArrowUpRight, Plus, TableProperties } from "lucide-react";
import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import { Button } from "@/components/ui/button";
import { t } from "@/i18n";
import { SectionHeading, Surface } from "@/react-app/design-system/surface";
import { ReviewNameDialog } from "../reviews/review-documents";
import { refreshReview, reviewTab, useReviewList } from "../reviews/review-list";
import { ReviewError, ReviewStatus } from "../reviews/review-ui";
import { useProjectItemDrag, useRequestPanelTab } from "../session/panel/panel-tab-destination";
import { projectViewTab } from "../session/panel/panel-tab-store";

export function ProjectHomeReviews({ client, workspaceId, projectId, active, creating, onCreatingChange }: {
  client: LegalworkServerClient;
  workspaceId: string;
  projectId: string;
  active: boolean;
  creating: boolean;
  onCreatingChange: (open: boolean) => void;
}) {
  const requestTab = useRequestPanelTab({ kind: "workspace", workspaceId: projectId });
  const drag = useProjectItemDrag();
  const cache = useQueryClient();
  const listing = useReviewList(client, workspaceId, active);
  const reviews = listing.data?.reviews;
  const createLabel = t("projects.new_tabular_review");
  return <section aria-label={t("projects.tabular_reviews")}>
    <SectionHeading title={t("projects.tabular_reviews")} action={<>
      <Button variant="ghost" size="sm" className="text-xs text-muted-foreground" onClick={() => requestTab(projectViewTab("reviews", t("projects.tab_review")))}>
        {t("projects.view_all")}<ArrowUpRight className="size-3.5" />
      </Button>
      <Button variant="ghost" size="icon-sm" aria-label={createLabel} title={createLabel} onClick={() => onCreatingChange(true)}><Plus className="size-4" /></Button>
    </>} />
    <div className="mt-3">
      {listing.isPending ? <p role="status" className="p-4 text-sm text-muted-foreground">{t("review.loading")}</p>
        : listing.isError ? <div className="flex items-center justify-between gap-2">
          <ReviewError error={listing.error} />
          <Button size="sm" variant="outline" onClick={() => void listing.refetch()}>{t("workspace_files.try_again")}</Button>
        </div>
        : reviews?.length ? (
          <ul className="flex snap-x snap-proximity gap-3 overflow-x-auto overscroll-x-contain px-1 pb-3 pt-1" tabIndex={0} aria-label={t("projects.tabular_reviews")}>
            {reviews.map(review => {
              const tab = reviewTab(review.id, review.name);
              return <li key={review.id} className="w-44 shrink-0 snap-start">
                <Button variant="outline" className="group/review h-28 w-full flex-col items-start justify-start gap-1.5 whitespace-normal rounded-xl border-border/60 bg-muted/20 p-3 text-left font-normal shadow-none hover:bg-muted/50"
                  title={review.name} draggable={Boolean(drag)} onDragStart={event => drag?.(event.dataTransfer, tab)} onClick={() => requestTab(tab)}>
                  <span className="flex w-full items-center gap-2 text-muted-foreground">
                    <TableProperties className="size-3.5" /><ReviewStatus status={review.status} />
                    <ArrowUpRight className="ml-auto size-3.5 opacity-0 group-hover/review:opacity-100 group-focus-visible/review:opacity-100" />
                  </span>
                  <span className="w-full truncate text-sm font-medium leading-5">{review.name}</span>
                  <span className="line-clamp-2 w-full text-xs leading-4 text-muted-foreground">
                    {t(review.documents === 1 ? "review.card_document" : "review.card_documents", { count: review.documents })} · {t(review.columns === 1 ? "review.card_column" : "review.card_columns", { count: review.columns })}
                  </span>
                </Button>
              </li>;
            })}
          </ul>
        ) : (
          <Surface className="flex min-h-24 flex-wrap items-center gap-3 rounded-xl border-border/60 p-4 shadow-none">
            <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-muted/50 text-muted-foreground"><TableProperties className="size-4" /></span>
            <p className="min-w-36 flex-1 text-xs leading-5 text-muted-foreground">{t("projects.no_tabular_reviews")}</p>
            <Button variant="ghost" size="sm" className="text-xs" onClick={() => onCreatingChange(true)}><Plus className="size-3.5" />{createLabel}</Button>
          </Surface>
        )}
    </div>
    {creating && <ReviewNameDialog client={client} workspaceId={workspaceId} onClose={() => onCreatingChange(false)} onSaved={review => {
      void refreshReview(cache, workspaceId, review);
      requestTab(reviewTab(review.id, review.name));
    }} />}
  </section>;
}
