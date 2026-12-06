import { memo, useState } from "react";
import { Expand, FileText } from "lucide-react";
import type { ReviewCell } from "@legalwork/types/reviews";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@/components/ui/popover";
import { t } from "@/i18n";
import { cn } from "@/lib/utils";
import { ReviewError, ReviewStatus, ReviewProbabilities, reviewAnswerProbability, reviewCellError, reviewAnswer, reviewResultReason } from "./review-ui";

type ReviewCellPreviewProps = { cell: ReviewCell; label: string; excluded?: boolean; onDetails: (cell: ReviewCell) => void };
const cellButtonClass = "flex h-11 w-full min-w-0 items-center gap-2 px-3 text-left text-xs outline-none transition-colors hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";

/**
 * Keep the grid compact; inspecting an answer does not resize its row.
 * A plain button until the cell is first opened: a popover per visible cell
 * made every scroll step mount hundreds of popover triggers.
 */
export const ReviewCellPreview = memo(function ReviewCellPreview(props: ReviewCellPreviewProps) {
  const [armed, setArmed] = useState(false);
  if (armed) return <ReviewCellPopover {...props} />;
  return <button type="button" aria-label={props.label} aria-haspopup="dialog" title={props.excluded ? t("review.jev_excluded_reason") : undefined} className={cellButtonClass} onClick={() => setArmed(true)}>
    <ReviewCellSummary {...props} />
  </button>;
});

function ReviewCellSummary({ cell, excluded = false }: ReviewCellPreviewProps) {
  const result = cell.result;
  const answer = result ? reviewAnswer(result) : null;
  const probability = result ? reviewAnswerProbability(result) : null;
  const typed = result?.prompt.kind !== "text";
  return result ? <>
        <span className={cn("min-w-0 truncate", typed && "rounded-md bg-muted px-1.5 py-0.5 font-medium", cell.status === "stale" && "text-muted-foreground")}>{answer}</span>
        <span className="ml-auto flex shrink-0 items-center gap-2 text-[11px] text-muted-foreground">
          {probability !== null && <span title={t("review.answer_probability", { answer: answer ?? "" })}>{Math.round(probability * 100)}%</span>}
          {!!result.citations.length && <span className="flex items-center gap-1" aria-label={t("review.source_count", { count: result.citations.length })}><FileText className="size-3" />{result.citations.length}</span>}
          {!excluded && cell.status !== "complete" && <ReviewStatus status={cell.status} />}
        </span>
      </> : excluded ? <span className="text-muted-foreground">{t("review.not_run")}</span> : <ReviewStatus status={cell.status} />;
}

function ReviewCellPopover(props: ReviewCellPreviewProps) {
  const { cell, label, excluded = false, onDetails } = props;
  // Mounted by the click that opens it.
  const [open, setOpen] = useState(true);
  const result = cell.result;
  const answer = result ? reviewAnswer(result) : null;
  return <Popover open={open} onOpenChange={setOpen}>
    <PopoverTrigger render={<button type="button" aria-label={label} title={excluded ? t("review.jev_excluded_reason") : undefined} className={cellButtonClass} />}>
      <ReviewCellSummary {...props} />
    </PopoverTrigger>
    <PopoverContent align="start" sideOffset={-2} className="w-80 gap-3 p-3">
      <PopoverTitle className="sr-only">{label}</PopoverTitle>
      <div className="max-h-64 space-y-3 overflow-auto text-sm leading-relaxed">
        {excluded && <p className="text-xs text-muted-foreground">{t("review.jev_excluded_reason")}</p>}
        {result ? <><p className="whitespace-pre-wrap">{answer}</p>{reviewResultReason(result) && <p className="text-xs text-muted-foreground">{reviewResultReason(result)}</p>}
          {!!result.citations.length && <p className="flex items-center gap-1.5 text-xs text-muted-foreground"><FileText className="size-3.5" />{t("review.source_count", { count: result.citations.length })}</p>}</> : !excluded && <ReviewStatus status={cell.status} />}
        {!excluded && <ReviewError error={reviewCellError(cell)} />}
        {result?.decision && <div className="border-t pt-3"><ReviewProbabilities result={result} /></div>}
      </div>
      <div className="flex justify-end border-t pt-2"><Button size="sm" variant="ghost" className="h-7 text-xs" onClick={() => { setOpen(false); onDetails(cell); }}><Expand className="size-3.5" />{t("review.see_details")}</Button></div>
    </PopoverContent>
  </Popover>;
}
