export type ModelClass = "small" | "medium" | "large";
export type ModelRouting = {
  tier: ModelClass | null;
  /** Dial label for manual-only models. Never used by the automatic picker. */
  displayTier?: ModelClass;
  /** Position in the gateway's price order for this class, or null if unranked. */
  rank: number | null;
  /** Admin choices are per stage, independent of automatic classification. */
  defaultFor: ModelClass[];
};
