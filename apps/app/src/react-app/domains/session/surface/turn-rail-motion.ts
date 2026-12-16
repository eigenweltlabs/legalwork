type Aim = { clientY: number } | { index: number };

// Use the same continuous position for the preview and the markers. Only the
// text switches at a row boundary, and only nearby markers need a style update.
export function createTurnMotion(rail: HTMLElement, card: HTMLElement, preview: (index: number) => void) {
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
  let aim: Aim | null = null;
  let index = -1;
  let frame = 0;
  let previous = 0;
  let target = 0;
  let position = 0;
  let strength = 0;
  let first = 0;
  let step = 1;
  let height = 0;
  let lit: HTMLElement[] = [];

  function draw(now: number) {
    frame = 0;
    const dt = previous ? now - previous : 16;
    previous = now;
    // Time-based smoothing gives the same response on 60 and 120 Hz displays.
    const follow = (from: number, to: number, ms: number) =>
      reduced.matches ? to : to + (from - to) * Math.exp(-dt / ms);
    const goal = aim ? 1 : 0;
    position = follow(position, target, 22);
    strength = follow(strength, goal, aim ? 40 : 48);
    if (Math.abs(position - target) < .05) position = target;
    if (Math.abs(strength - goal) < .003) strength = goal;

    const center = (position - first) / step;
    const next: HTMLElement[] = [];
    if (strength) {
      const end = Math.min(rail.children.length - 1, center + 4);
      for (let i = Math.max(0, Math.ceil(center - 4)); i <= end; i++) {
        const tick = rail.children[i].firstElementChild;
        if (!(tick instanceof HTMLElement)) continue;
        const distance = i - center;
        const weight = strength * Math.exp(-distance * distance / 2.8);
        tick.style.setProperty("--proximity", weight.toFixed(4));
        next.push(tick);
      }
    }
    for (const tick of lit) if (!next.includes(tick)) tick.style.removeProperty("--proximity");
    lit = next;

    const y = Math.max(64, Math.min(height - 64, position));
    card.style.translate = `0 calc(${y}px - 50%)`;
    card.toggleAttribute("data-open", aim !== null);
    if (position !== target || strength !== goal) frame = requestAnimationFrame(draw);
    else previous = 0;
  }

  function show(next: Aim) {
    if (!rail.parentElement || !rail.firstElementChild) return;
    const parent = rail.parentElement.getBoundingClientRect();
    const row = rail.firstElementChild.getBoundingClientRect();
    height = parent.height;
    step = row.height || 1;
    first = row.top + step / 2 - parent.top;
    target = "index" in next ? first + next.index * step : next.clientY - parent.top;
    const nearest = Math.max(0, Math.min(rail.children.length - 1, Math.round((target - first) / step)));
    if (nearest !== index) {
      index = nearest;
      preview(index);
    }
    if (!aim) position = target;
    aim = next;
    if (!frame) frame = requestAnimationFrame(draw);
  }

  return {
    show,
    scroll() { if (aim) show(aim); },
    hide() {
      if (!aim) return;
      aim = null;
      if (!frame) frame = requestAnimationFrame(draw);
    },
    dispose() {
      cancelAnimationFrame(frame);
      for (const tick of lit) tick.style.removeProperty("--proximity");
    },
  };
}
