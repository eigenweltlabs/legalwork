import { useEffect, type RefObject } from "react";

const FOCUS_EVENT = "legalwork:focus-home-composer";
/** A Home composer that should take the cursor once it shows: a project's (its ID) or the global Home's (""). */
let request: { target: string; until: number } | null = null;

/** Puts the cursor in the project's Home composer, or in the global Home's without a project, as soon as it shows. */
export function focusHomeComposer(projectId: string | null) {
  request = { target: projectId ?? "", until: Date.now() + 2_000 };
  window.dispatchEvent(new Event(FOCUS_EVENT));
}

/** Whether the composer for `target` was asked to take the cursor; the request is answered once. */
export function takeHomeComposerFocus(target: string, now = Date.now()) {
  if (request?.target !== target || request.until < now) return false;
  request = null;
  return true;
}

/**
 * Focuses the prompt in `root` when it is asked to. A project's Home can be
 * open in a tab and on its page at once; only the one on screen answers, and
 * a newly opened tab answers once it has rendered.
 */
export function useHomeComposerFocus(target: string, root: RefObject<HTMLElement | null>) {
  useEffect(() => {
    let frame = 0;
    const answer = () => {
      cancelAnimationFrame(frame);
      let frames = 30;
      const attempt = () => {
        if (root.current?.offsetParent) { if (takeHomeComposerFocus(target)) root.current.querySelector<HTMLElement>('[contenteditable="true"]')?.focus(); }
        else if (request?.target === target && frames-- > 0) frame = requestAnimationFrame(attempt);
      };
      attempt();
    };
    answer();
    window.addEventListener(FOCUS_EVENT, answer);
    return () => { cancelAnimationFrame(frame); window.removeEventListener(FOCUS_EVENT, answer); };
  }, [target, root]);
}
