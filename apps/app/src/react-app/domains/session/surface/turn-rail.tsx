import { useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type RefObject } from "react";
import type { UIMessage } from "ai";
import { t } from "@/i18n";
import { chatTurns, prose } from "./find-in-chat";
import { createTurnMotion } from "./turn-rail-motion";

function tickStyle(prompt: string): CSSProperties & { "--rest": number } {
  return { "--rest": Math.min(16, 7 + Math.round(prompt.length / 9)) / 32 };
}

export function TurnRail({ messages, container, onJump }: {
  messages: UIMessage[]; container: RefObject<HTMLDivElement | null>; onJump: (id: string) => void;
}) {
  const turns = useMemo(() => chatTurns(messages), [messages]);
  const rail = useRef<HTMLDivElement>(null);
  const card = useRef<HTMLDivElement>(null);
  const motion = useRef<ReturnType<typeof createTurnMotion> | null>(null);
  const [inView, setInView] = useState<string[]>([]);
  const active = inView[0];
  const [previewIndex, setPreviewIndex] = useState(-1);
  const preview = turns[previewIndex];
  const reply = useMemo(() => prose(preview?.reply ?? ""), [preview?.reply]);
  const visible = turns.length >= 2;

  useLayoutEffect(() => {
    if (!rail.current || !card.current) return;
    const controller = createTurnMotion(rail.current, card.current, setPreviewIndex);
    motion.current = controller;
    return () => { controller.dispose(); motion.current = null; };
  }, [visible]);

  useLayoutEffect(() => {
    const root = container.current;
    if (!root || turns.length < 2) return;

    let frame = 0;
    const update = () => {
      frame = 0;
      const prompts = root.querySelectorAll<HTMLElement>('[data-message-role="user"][data-message-id]');
      const viewport = root.getBoundingClientRect();
      // Skip rows above the viewport, including the virtualizer's overscan.
      let low = 0;
      let high = prompts.length;
      while (low < high) {
        const mid = (low + high) >>> 1;
        if (prompts[mid].getBoundingClientRect().bottom <= viewport.top) low = mid + 1;
        else high = mid;
      }
      const ids: string[] = [];
      for (let i = low; i < prompts.length; i++) {
        const bounds = prompts[i].getBoundingClientRect();
        if (bounds.top >= viewport.bottom) break;
        const id = prompts[i].dataset.messageId;
        if (id && bounds.height > 0) ids.push(id);
      }
      // A long reply can fill the entire viewport without its prompt.
      const preceding = prompts[low - 1]?.dataset.messageId;
      if (!ids.length && preceding) ids.push(preceding);
      setInView(previous => previous.length === ids.length && previous.every((id, i) => id === ids[i]) ? previous : ids);
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(update); };
    update();
    const observer = new ResizeObserver(schedule);
    if (root.firstElementChild) observer.observe(root.firstElementChild);
    observer.observe(root);
    const changes = new MutationObserver(schedule);
    changes.observe(root, { subtree: true, childList: true });
    root.addEventListener("scroll", schedule);
    return () => { root.removeEventListener("scroll", schedule); observer.disconnect(); changes.disconnect(); cancelAnimationFrame(frame); };
  }, [container, turns]);

  useLayoutEffect(() => {
    const list = rail.current;
    const current = list?.querySelector<HTMLElement>('[aria-current="true"]');
    if (!list || !current || list.matches(":hover") || list.contains(document.activeElement)) return;
    list.scrollTop = current.offsetTop - (list.clientHeight - current.offsetHeight) / 2;
  }, [active, turns.length]);

  const buttons = useMemo(() => turns.map((turn, index) => (
    <button key={turn.id} type="button" aria-label={turn.prompt}
      data-in-view={inView.includes(turn.id) || undefined}
      aria-current={active === turn.id} tabIndex={active === turn.id || (!active && !index) ? 0 : -1}
      onFocus={event => {
        // A mouse click also focuses the button. Keep tracking the pointer between ticks.
        if (!event.currentTarget.matches(":hover")) motion.current?.show({ index });
      }}
      onClick={event => {
        if (event.detail === 0) motion.current?.hide(); // Keyboard activation
        onJump(turn.id);
      }}
      onKeyDown={event => {
        if (event.key === "Escape") { motion.current?.hide(); return; }
        if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
        event.preventDefault();
        const next = event.key === "ArrowUp" ? event.currentTarget.previousElementSibling : event.currentTarget.nextElementSibling;
        if (next instanceof HTMLElement) next.focus();
      }}>
      <span style={tickStyle(turn.prompt)} />
    </button>
  )), [active, inView, onJump, turns]);

  if (!visible) return null;
  const hide = () => motion.current?.hide();
  const point = (event: React.PointerEvent) => motion.current?.show({ clientY: event.clientY });
  return <>
    <div ref={rail} role="navigation" aria-label={t("session.turns")} className="lw-turn-rail"
      onPointerEnter={point} onPointerMove={point} onPointerLeave={hide} onPointerCancel={hide}
      onScroll={() => motion.current?.scroll()}
      onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) hide(); }}>
      {buttons}
    </div>
    <div ref={card} aria-hidden="true" className="lw-turn-preview pointer-events-none absolute z-30 rounded-xl border border-border bg-popover px-4 py-3 text-sm text-popover-foreground shadow-lg">
      <div className="truncate font-medium">{preview?.prompt}</div>
      {reply && <div className="mt-1 line-clamp-3 break-words leading-5 text-muted-foreground">{reply}</div>}
    </div>
  </>;
}
