import { useEffect, useLayoutEffect, useReducer, useRef, useState } from "react";
import { Virtualizer, defaultRangeExtractor, elementScroll, observeElementOffset, observeElementRect, type PartialKeys, type Range, type VirtualizerOptions } from "@tanstack/react-virtual";

type ScrollVirtualizerOptions<TScroll extends Element, TItem extends Element> =
  PartialKeys<VirtualizerOptions<TScroll, TItem>, "observeElementRect" | "observeElementOffset" | "scrollToFn">;
type ScrollState = {
  /** `step`: the next render shows the current scroll position; `settle`: renders keep the last step's rows. */
  phase: "idle" | "step" | "settle";
  /** The visible range changed since the last step. */
  moved: boolean;
  /** Row indexes of the last step. */
  indexes: number[];
  /** The hook's last update whose commit moved the cycle on. */
  committed: number;
};

/**
 * `useVirtualizer` (without `flushSync`) that lets the rows' own follow-up work commit between two scroll steps.
 *
 * Rows mounted by a scroll step set state in their effects (avatars, tooltips), so that commit ends with work pending.
 * React counts consecutive commits that end with work pending and throws "Maximum update depth exceeded" (#185) after
 * 50. On a fast drag each render after a frame was the next scroll step, either outranking that work (scroll priority)
 * or merged with it, so every commit mounted rows and the count never reset. Here each scroll step is followed by a
 * settling render that keeps the step's rows: it carries the follow-up work, mounts nothing and so resets the count.
 * The next step starts once it has committed. Outside scrolling this behaves like `useVirtualizer`.
 */
export function useScrollVirtualizer<TScroll extends Element, TItem extends Element>(options: ScrollVirtualizerOptions<TScroll, TItem>) {
  const [version, update] = useReducer((value: number) => value + 1, 0);
  const scroll = useRef<ScrollState>({ phase: "idle", moved: false, indexes: [], committed: 0 });
  const extract = options.rangeExtractor ?? defaultRangeExtractor;
  const resolved: VirtualizerOptions<TScroll, TItem> = {
    observeElementRect, observeElementOffset, scrollToFn: elementScroll, ...options,
    rangeExtractor: (range: Range) => {
      const state = scroll.current;
      if (state.phase === "settle") return state.indexes.filter(index => index < range.count);
      state.indexes = extract(range);
      return state.indexes;
    },
    onChange: (instance, sync) => {
      const state = scroll.current;
      if (!instance.isScrolling) {
        state.phase = "idle";
        state.moved = false;
        update();
      } else if (state.phase === "idle") {
        state.phase = "step";
        update();
      } else state.moved = true;
      options.onChange?.(instance, sync);
    },
  };
  const [instance] = useState(() => new Virtualizer<TScroll, TItem>(resolved));
  instance.setOptions(resolved);
  useLayoutEffect(() => instance._didMount(), [instance]);
  useLayoutEffect(() => instance._willUpdate());
  useEffect(() => {
    const state = scroll.current;
    // Only a commit of this hook's own update moves the cycle on, not one caused by the rows' follow-up work.
    if (version === state.committed) return;
    state.committed = version;
    if (state.phase === "step") state.phase = "settle";
    else if (state.phase === "settle" && state.moved) {
      state.phase = "step";
      state.moved = false;
    } else {
      if (state.phase === "settle") state.phase = "idle";
      return;
    }
    // After the effects, at normal priority, so it joins the follow-up work instead of overtaking it.
    queueMicrotask(update);
  });
  return instance;
}
