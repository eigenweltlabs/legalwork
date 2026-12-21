import { useQuery, type QueryClient } from "@tanstack/react-query";
import type { SavedReview } from "@legalwork/types/reviews";
import type { LegalworkServerClient } from "@/app/lib/legalwork-server";
import type { ReviewPanelTab } from "../session/panel/panel-tab-store";
import { reviewKey } from "./review-ui";

export function useReviewList(client: LegalworkServerClient, workspaceId: string, active = true) {
  return useQuery({
    queryKey: reviewKey(workspaceId),
    queryFn: () => client.listReviews(workspaceId),
    enabled: active,
    refetchInterval: query => active && query.state.data?.reviews.some(review => review.status === "running") ? 3000 : false,
  });
}

export function refreshReview(cache: QueryClient, workspaceId: string, review: SavedReview) {
  cache.setQueryData(reviewKey(workspaceId, review.id), review);
  return cache.invalidateQueries({ queryKey: reviewKey(workspaceId) });
}

export function reviewTab(id: string, label: string): ReviewPanelTab {
  return { id: `review:${id}`, type: "review", reviewId: id, label };
}
